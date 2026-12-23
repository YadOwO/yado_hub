import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import type { IAvatarStorageConfig } from '../../config/avatar-storage.js';
import { ContentModerationError, type IModerationVerdict } from '../../shared/aliyun-green.js';
import { AppError, ErrorCode, profileUpdateFailed } from '../../shared/errors.js';
import { isJpeg } from '../../shared/image.js';
import type { ILogtoProfilePatch } from '../../shared/logto-management.js';
import { changeAvatar, deleteUserAvatars, type IAvatarChangeDeps } from './avatar.js';

/** 测试用的存储配置，密钥是假的 */
const STORAGE: IAvatarStorageConfig = {
  provider: 'aliyun-oss',
  env: 'dev',
  bucket: 'yado-avatars',
  region: 'cn-guangzhou',
  accessKeyId: 'LTAItestid',
  accessKeySecret: 'test-secret',
  publicBaseUrl: 'https://avatar.yado1225.top',
};

/** 固定的文件名 */
const UUID = '5F0E9C1A-0C7B-4F7E-9D3A-2B1C4E5F6A7B';

/** 固定文件名对应的对象路径 */
const KEY = 'dev/yadoa/user_1/5f0e9c1a-0c7b-4f7e-9d3a-2b1c4e5f6a7b.jpg';

/** 一个最小的「JPEG」：只要开头标记对就行 */
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

/** 审核通过的结论 */
const ALLOWED: IModerationVerdict = { isAllowed: true, riskLevel: 'none', labels: [], requestId: 'r1' };

/** 审核不通过的结论 */
const REJECTED: IModerationVerdict = {
  isAllowed: false,
  riskLevel: 'high',
  labels: ['pornographic_adultContent'],
  requestId: 'r2',
};

/**
 * 换头像用的假 OSS：记录每个请求（`PUT key`、`GET prefix`、`POST delete keys`），列举时按前缀返回 existing 里的文件。
 */
class FakeAvatarOss {
  readonly calls: string[] = [];

  constructor(
    private readonly existing: string[] = [],
    private readonly putStatus = 200,
  ) {}

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    if (method === 'PUT') {
      const key = decodeURIComponent(url.pathname.slice(1));
      this.calls.push(`PUT ${key}`);
      return new Response(this.putStatus === 200 ? null : '<Error><Code>AccessDenied</Code></Error>', {
        status: this.putStatus,
      });
    }
    if (url.search === '?delete') {
      const body = typeof init?.body === 'string' ? init.body : '';
      const keys = [...body.matchAll(/<Key>([^<]+)<\/Key>/g)].map((match) => match[1]);
      this.calls.push(`POST delete ${keys.join(',')}`);
      return new Response(null, { status: 200 });
    }
    const prefix = url.searchParams.get('prefix') ?? '';
    this.calls.push(`GET ${prefix}`);
    return new Response(listXml(this.existing.filter((key) => key.startsWith(prefix))), { status: 200 });
  };
}

/** 按需组装换头像的依赖，记录写 Logto、审核与记录的调用 */
function buildDeps(
  oss: FakeAvatarOss,
  options: { moderate?: IAvatarChangeDeps['moderate']; logtoError?: Error } = {},
): IAvatarChangeDeps & { logtoCalls: ILogtoProfilePatch[]; recorded: IModerationVerdict[]; moderatedUrls: string[] } {
  const logtoCalls: ILogtoProfilePatch[] = [];
  const recorded: IModerationVerdict[] = [];
  const moderatedUrls: string[] = [];
  const moderate = options.moderate === undefined ? null : options.moderate;
  return {
    storage: STORAGE,
    logto: {
      updateUserProfile: (_userId, patch) => {
        logtoCalls.push(patch);
        return options.logtoError === undefined ? Promise.resolve() : Promise.reject(options.logtoError);
      },
    },
    moderate:
      moderate === null
        ? null
        : (imageUrl, dataId) => {
            moderatedUrls.push(imageUrl);
            return moderate(imageUrl, dataId);
          },
    recordModeration: (verdict) => {
      recorded.push(verdict);
      return Promise.resolve();
    },
    isUserDeleted: () => Promise.resolve(false),
    storageRequest: { fetch: oss.fetch, now: () => new Date('2026-12-14T08:00:00.000Z') },
    uuid: () => UUID,
    logtoCalls,
    recorded,
    moderatedUrls,
  };
}

/** 判断是指定状态码与错误码的 AppError */
function isAppError(status: number, code: string): (error: unknown) => boolean {
  return (error) => error instanceof AppError && error.status === status && error.code === code;
}

describe('changeAvatar', () => {
  beforeEach(() => {
    mock.method(console, 'log', () => undefined);
    mock.method(console, 'error', () => undefined);
  });
  afterEach(() => {
    mock.restoreAll();
  });

  it('不审核时：存进 OSS → 写 Logto → 删掉各产品文件夹里的旧头像，返回公开地址', async () => {
    const oss = new FakeAvatarOss([KEY, 'dev/yadoa/user_1/old.jpg', 'dev/yadoi/user_1/older.jpg']);
    const deps = buildDeps(oss);
    const result = await changeAvatar(deps, 'yadoa', 'user_1', JPEG);
    assert.deepEqual(result, { avatarUrl: `https://avatar.yado1225.top/${KEY}` });
    assert.deepEqual(deps.logtoCalls, [{ avatar: `https://avatar.yado1225.top/${KEY}` }]);
    assert.deepEqual(oss.calls, [
      `PUT ${KEY}`,
      'GET dev/yadoa/user_1/',
      'POST delete dev/yadoa/user_1/old.jpg',
      'GET dev/yadoi/user_1/',
      'POST delete dev/yadoi/user_1/older.jpg',
    ]);
  });

  it('审核通过：用 5 分钟的临时下载地址送审、记下结论，再写 Logto', async () => {
    const oss = new FakeAvatarOss();
    const dataIds: string[] = [];
    const deps = buildDeps(oss, {
      moderate: (_url, dataId) => {
        dataIds.push(dataId);
        return Promise.resolve(ALLOWED);
      },
    });
    await changeAvatar(deps, 'yadoa', 'user_1', JPEG);
    const [imageUrl] = deps.moderatedUrls;
    assert.ok(imageUrl?.startsWith(`https://yado-avatars.oss-cn-guangzhou.aliyuncs.com/${KEY}?`));
    assert.equal(new URL(imageUrl ?? '').searchParams.get('x-oss-expires'), '300');
    assert.deepEqual(dataIds, ['5f0e9c1a-0c7b-4f7e-9d3a-2b1c4e5f6a7b']);
    assert.deepEqual(deps.recorded, [ALLOWED]);
    assert.equal(deps.logtoCalls.length, 1);
  });

  it('审核没通过：记下结论、删掉刚存的文件、不写 Logto，抛 422 CONTENT_REJECTED avatar', async () => {
    const oss = new FakeAvatarOss(['dev/yadoa/user_1/old.jpg']);
    const deps = buildDeps(oss, { moderate: () => Promise.resolve(REJECTED) });
    await assert.rejects(
      changeAvatar(deps, 'yadoa', 'user_1', JPEG),
      (error) =>
        isAppError(422, ErrorCode.ContentRejected)(error) &&
        error instanceof AppError &&
        JSON.stringify(error.details) === JSON.stringify({ field: 'avatar' }),
    );
    assert.deepEqual(deps.recorded, [REJECTED]);
    assert.deepEqual(deps.logtoCalls, []);
    // 旧头像不动
    assert.deepEqual(oss.calls, [`PUT ${KEY}`, `POST delete ${KEY}`]);
  });

  it('审核服务出错：删掉刚存的文件，抛 502 CONTENT_MODERATION_UNAVAILABLE；日志不带临时地址与签名', async () => {
    const errorLog = mock.method(console, 'error', () => undefined);
    const oss = new FakeAvatarOss();
    const deps = buildDeps(oss, {
      moderate: () => Promise.reject(new ContentModerationError('ImageModeration', 'HTTP 400 SignatureDoesNotMatch')),
    });
    await assert.rejects(
      changeAvatar(deps, 'yadoa', 'user_1', JPEG),
      isAppError(502, ErrorCode.ContentModerationUnavailable),
    );
    assert.deepEqual(deps.recorded, []);
    assert.deepEqual(deps.logtoCalls, []);
    assert.deepEqual(oss.calls, [`PUT ${KEY}`, `POST delete ${KEY}`]);
    const logged = errorLog.mock.calls.map((call) => JSON.stringify(call.arguments)).join('\n');
    assert.ok(logged.includes('SignatureDoesNotMatch'));
    assert.ok(!logged.includes('x-oss-signature'));
    assert.ok(!logged.includes(STORAGE.accessKeySecret));
  });

  it('写 Logto 失败：删掉刚存的文件，原样抛出', async () => {
    const oss = new FakeAvatarOss();
    const deps = buildDeps(oss, { logtoError: profileUpdateFailed() });
    await assert.rejects(changeAvatar(deps, 'yadoa', 'user_1', JPEG), isAppError(502, ErrorCode.ProfileUpdateFailed));
    assert.deepEqual(oss.calls, [`PUT ${KEY}`, `POST delete ${KEY}`]);
  });

  it('存完文件后发现用户已在注销名单里：删掉刚存的文件，不审、不写 Logto，抛 403 ACCOUNT_DELETED', async () => {
    const oss = new FakeAvatarOss();
    const deps = {
      ...buildDeps(oss, { moderate: () => Promise.resolve(ALLOWED) }),
      isUserDeleted: () => Promise.resolve(true),
    };
    await assert.rejects(changeAvatar(deps, 'yadoa', 'user_1', JPEG), isAppError(403, ErrorCode.AccountDeleted));
    assert.deepEqual(deps.moderatedUrls, []);
    assert.deepEqual(deps.recorded, []);
    assert.deepEqual(deps.logtoCalls, []);
    assert.deepEqual(oss.calls, [`PUT ${KEY}`, `POST delete ${KEY}`]);
  });

  it('存文件失败：抛 502 PROFILE_UPDATE_FAILED，不审、不写 Logto', async () => {
    const oss = new FakeAvatarOss([], 403);
    const deps = buildDeps(oss, { moderate: () => Promise.resolve(ALLOWED) });
    await assert.rejects(changeAvatar(deps, 'yadoa', 'user_1', JPEG), isAppError(502, ErrorCode.ProfileUpdateFailed));
    assert.deepEqual(deps.moderatedUrls, []);
    assert.deepEqual(deps.logtoCalls, []);
  });

  it('不是 JPEG、为空、超过 1 MiB、用户 ID 不能用作路径时什么都不发', async () => {
    const oss = new FakeAvatarOss();
    const deps = buildDeps(oss);
    await assert.rejects(changeAvatar(deps, 'yadoa', 'user_1', new Uint8Array([0x89, 0x50, 0x4e, 0x47])), isAppError(400, ErrorCode.BadRequest));
    await assert.rejects(changeAvatar(deps, 'yadoa', 'user_1', new Uint8Array()), isAppError(400, ErrorCode.BadRequest));
    const big = new Uint8Array(1_048_577);
    big.set(JPEG);
    await assert.rejects(changeAvatar(deps, 'yadoa', 'user_1', big), isAppError(413, ErrorCode.PayloadTooLarge));
    for (const userId of ['', 'a/b', '..', 'a.b', 'x'.repeat(129), '用户']) {
      await assert.rejects(changeAvatar(deps, 'yadoa', userId, JPEG), isAppError(400, ErrorCode.BadRequest), userId);
    }
    assert.deepEqual(oss.calls, []);
  });

  it('腾讯云 COS：存到 COS 的桶，送审用 COS 的临时下载地址，公开地址用桶的默认域名', async () => {
    const oss = new FakeAvatarOss(['dev/yadoa/user_1/old.jpg']);
    const hosts: string[] = [];
    const cosStorage: IAvatarStorageConfig = {
      provider: 'tencent-cos',
      env: 'dev',
      bucket: 'yado-avatars-1250000000',
      region: 'na-siliconvalley',
      accessKeyId: 'AKIDtest',
      accessKeySecret: 'test-secret',
      publicBaseUrl: 'https://yado-avatars-1250000000.cos.na-siliconvalley.myqcloud.com',
    };
    const deps = {
      ...buildDeps(oss, { moderate: () => Promise.resolve(ALLOWED) }),
      storage: cosStorage,
    };
    deps.storageRequest = {
      ...deps.storageRequest,
      fetch: (input, init) => {
        hosts.push(new URL(String(input)).host);
        return oss.fetch(input, init);
      },
    };
    const result = await changeAvatar(deps, 'yadoa', 'user_1', JPEG);
    assert.equal(result.avatarUrl, `https://yado-avatars-1250000000.cos.na-siliconvalley.myqcloud.com/${KEY}`);
    assert.ok(hosts.length > 0 && hosts.every((host) => host === 'yado-avatars-1250000000.cos.na-siliconvalley.myqcloud.com'));
    assert.ok(deps.moderatedUrls[0]?.includes('q-sign-algorithm=sha1'));
    assert.deepEqual(oss.calls.slice(0, 3), [`PUT ${KEY}`, 'GET dev/yadoa/user_1/', 'POST delete dev/yadoa/user_1/old.jpg']);
  });

  it('isJpeg 只看开头的标记', () => {
    assert.equal(isJpeg(JPEG), true);
    assert.equal(isJpeg(new Uint8Array([0xff, 0xd8])), false);
  });
});

/** 拼一页 ListObjectsV2 的响应 XML */
function listXml(keys: string[], nextToken: string | null = null): string {
  const contents = keys.map((key) => `<Contents><Key>${key}</Key><Size>1</Size></Contents>`).join('');
  return (
    `<ListBucketResult><IsTruncated>${nextToken === null ? 'false' : 'true'}</IsTruncated>` +
    (nextToken === null ? '' : `<NextContinuationToken>${nextToken}</NextContinuationToken>`) +
    `${contents}</ListBucketResult>`
  );
}

/** 假的 OSS：按前缀返回文件列表，记录请求；可指定某种请求返回的状态码 */
class FakeOss {
  /** 收到的请求，形如 `GET dev/yadoa/u1/`、`POST delete` */
  readonly calls: string[] = [];

  constructor(
    private readonly filesByPrefix: Record<string, string[]>,
    private readonly failing: { operation: 'list' | 'delete'; status: number } | null = null,
  ) {}

  readonly fetch: typeof fetch = (input, init) => {
    const url = new URL(String(input));
    if (url.search === '?delete') {
      this.calls.push('POST delete');
      const status = this.failing?.operation === 'delete' ? this.failing.status : 200;
      return Promise.resolve(new Response(status === 200 ? null : '<Error><Code>AccessDenied</Code></Error>', { status }));
    }
    const prefix = url.searchParams.get('prefix') ?? '';
    this.calls.push(`${init?.method ?? 'GET'} ${prefix}`);
    if (this.failing?.operation === 'list') {
      return Promise.resolve(new Response('<Error><Code>AccessDenied</Code></Error>', { status: this.failing.status }));
    }
    return Promise.resolve(new Response(listXml(this.filesByPrefix[prefix] ?? []), { status: 200 }));
  };
}

/** 判断是 502 ACCOUNT_DELETION_FAILED，且 details.step 是 avatars */
function isAvatarsFailure(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.status === 502 &&
    error.code === ErrorCode.AccountDeletionFailed &&
    JSON.stringify(error.details) === JSON.stringify({ step: 'avatars' })
  );
}

describe('deleteUserAvatars', () => {
  beforeEach(() => {
    mock.method(console, 'error', () => undefined);
  });
  afterEach(() => {
    mock.restoreAll();
  });

  it('按产品依次列出本环境下的文件夹并删除，返回删除的文件数', async () => {
    const oss = new FakeOss({ 'dev/yadoa/u1/': ['dev/yadoa/u1/a.jpg', 'dev/yadoa/u1/b.jpg'] });
    assert.equal(await deleteUserAvatars(STORAGE, 'u1', { fetch: oss.fetch }), 2);
    assert.deepEqual(oss.calls, ['GET dev/yadoa/u1/', 'POST delete', 'GET dev/yadoi/u1/']);
  });

  it('只动本环境的文件夹', async () => {
    const oss = new FakeOss({});
    await deleteUserAvatars({ ...STORAGE, env: 'prod' }, 'u1', { fetch: oss.fetch });
    assert.deepEqual(oss.calls, ['GET prod/yadoa/u1/', 'GET prod/yadoi/u1/']);
  });

  it('已经没有文件也算成功，可以重复调用', async () => {
    const oss = new FakeOss({});
    assert.equal(await deleteUserAvatars(STORAGE, 'u1', { fetch: oss.fetch }), 0);
    assert.equal(await deleteUserAvatars(STORAGE, 'u1', { fetch: oss.fetch }), 0);
  });

  it('用户 ID 不能用作路径时什么都不发，返回 0', async () => {
    const oss = new FakeOss({});
    assert.equal(await deleteUserAvatars(STORAGE, 'a/b', { fetch: oss.fetch }), 0);
    assert.deepEqual(oss.calls, []);
  });

  it('列举或删除失败抛 502 avatars，后面的产品不再处理；日志不带密钥与签名', async () => {
    const errorLog = mock.method(console, 'error', () => undefined);
    const listFailing = new FakeOss({}, { operation: 'list', status: 403 });
    await assert.rejects(deleteUserAvatars(STORAGE, 'u1', { fetch: listFailing.fetch }), isAvatarsFailure);
    assert.deepEqual(listFailing.calls, ['GET dev/yadoa/u1/']);

    const deleteFailing = new FakeOss({ 'dev/yadoa/u1/': ['dev/yadoa/u1/a.jpg'] }, { operation: 'delete', status: 500 });
    await assert.rejects(deleteUserAvatars(STORAGE, 'u1', { fetch: deleteFailing.fetch }), isAvatarsFailure);
    assert.deepEqual(deleteFailing.calls, ['GET dev/yadoa/u1/', 'POST delete']);

    const logged = errorLog.mock.calls.map((call) => JSON.stringify(call.arguments)).join('\n');
    assert.ok(logged.includes('avatar_deletion_failed'));
    assert.ok(logged.includes('HTTP 403 AccessDenied'));
    assert.ok(!logged.includes(STORAGE.accessKeySecret));
    assert.ok(!logged.includes('Signature='));
  });

  it('网络错误抛 502 avatars', async () => {
    const failing: typeof fetch = () => Promise.reject(new TypeError('fetch failed'));
    await assert.rejects(deleteUserAvatars(STORAGE, 'u1', { fetch: failing }), isAvatarsFailure);
  });

  it('单个请求超时或整步超过总时限都抛 502 avatars', async () => {
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    // AbortSignal.timeout 的计时器不占住事件循环；服务里有 HTTP 监听占着，测试里要自己占住，否则进程会提前结束
    const keepAlive = setInterval(() => undefined, 1_000);
    try {
      await assert.rejects(
        deleteUserAvatars(STORAGE, 'u1', { fetch: hangingFetch, requestTimeoutMs: 20 }),
        isAvatarsFailure,
      );
      await assert.rejects(
        deleteUserAvatars(STORAGE, 'u1', { fetch: hangingFetch, requestTimeoutMs: 10_000, totalTimeoutMs: 20 }),
        isAvatarsFailure,
      );
    } finally {
      clearInterval(keepAlive);
    }
  });
});
