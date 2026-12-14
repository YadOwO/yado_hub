import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildCosAuthorization,
  cosSignatureFields,
  createCosStore,
  deleteCosObjects,
  listCosObjectsPage,
  parseCosListResponse,
  presignCosGetUrl,
  putCosObject,
} from './cos.js';
import {
  buildDeleteObjectsBody,
  contentMd5,
  deleteObjectsWithPrefix,
  StorageRequestError,
  type IStorageBucketConfig,
} from './object-storage.js';

/** 本项目的测试配置，密钥是假的 */
const CONFIG: IStorageBucketConfig = {
  bucket: 'yado-avatars-1250000000',
  region: 'na-siliconvalley',
  accessKeyId: 'AKIDtestid',
  accessKeySecret: 'test-secret',
};

/** 桶的访问域名 */
const HOST = 'yado-avatars-1250000000.cos.na-siliconvalley.myqcloud.com';

/** 固定的签名时间 */
const NOW = new Date('2026-12-14T08:00:00.000Z');

/** NOW 对应的 Unix 秒 */
const NOW_SECONDS = 1_797_235_200;

/** 一次假 fetch 收到的请求 */
interface IRecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  redirect: RequestInit['redirect'];
}

/** 返回固定响应并记录请求的假 fetch */
function recordingFetch(requests: IRecordedRequest[], responses: Array<{ status: number; body: string | null }> = []): typeof fetch {
  return (input, init) => {
    requests.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: init?.body,
      redirect: init?.redirect,
    });
    const response = responses.shift() ?? { status: 200, body: null };
    return Promise.resolve(new Response(response.body, { status: response.status }));
  };
}

/** 从 Authorization 或查询串里取出某个签名字段 */
function authField(authorization: string, name: string): string | undefined {
  return new URLSearchParams(authorization).get(name) ?? undefined;
}

/** 拼一页 GET Bucket 的响应 XML */
function listXml(keys: string[], nextMarker: string | null, isTruncated = nextMarker !== null): string {
  const contents = keys
    .map((key) => `<Contents><Key>${key}</Key><LastModified>2026-12-14T08:00:00.000Z</LastModified><Size>1</Size></Contents>`)
    .join('');
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult><Name>yado-avatars-1250000000</Name><Prefix>prod/yadoa/u1/</Prefix>' +
    `<Marker/><MaxKeys>1000</MaxKeys><IsTruncated>${isTruncated ? 'true' : 'false'}</IsTruncated>` +
    (nextMarker === null ? '' : `<NextMarker>${nextMarker}</NextMarker>`) +
    `${contents}</ListBucketResult>`
  );
}

describe('COS 签名', () => {
  it('与官方 Go SDK 的测试向量一致（cos-go-sdk-v5 TestNewAuthorization）', () => {
    const authorization = buildCosAuthorization(
      { accessKeyId: 'QmFzZTY0IGlzIGEgZ2VuZXJp', accessKeySecret: 'AKIDZfbOA78asKUYBcXFrJD0a1ICvR98JM' },
      {
        method: 'PUT',
        pathname: '/testfile2',
        query: [],
        headers: {
          host: 'testbucket-125000000.cos.ap-guangzhou.myqcloud.com',
          'x-cos-content-sha1': 'db8ac1c259eb89d4a131b253bacfca5f319d54f2',
          'x-cos-stroage-class': 'nearline',
        },
        startSeconds: 1480932292,
        endSeconds: 1481012292,
      },
    );
    assert.equal(
      authorization,
      'q-sign-algorithm=sha1&q-ak=QmFzZTY0IGlzIGEgZ2VuZXJp&q-sign-time=1480932292;1481012292' +
        '&q-key-time=1480932292;1481012292&q-header-list=host;x-cos-content-sha1;x-cos-stroage-class' +
        '&q-url-param-list=&q-signature=ce4ac0ecbcdb30538b3fee0a97cc6389694ce53a',
    );
  });

  it('查询参数与请求头的名转小写、按名排序，都列进签名名单', () => {
    const fields = new Map(
      cosSignatureFields(CONFIG, {
        method: 'GET',
        pathname: '/',
        query: [
          ['prefix', 'prod/yadoa/u1/'],
          ['Max-Keys', '1000'],
        ],
        headers: { 'X-Cos-B': '1', host: HOST },
        startSeconds: 1,
        endSeconds: 2,
      }),
    );
    assert.equal(fields.get('q-url-param-list'), 'max-keys;prefix');
    assert.equal(fields.get('q-header-list'), 'host;x-cos-b');
  });
});

describe('presignCosGetUrl', () => {
  it('GET 对象路径，签名参数都在查询串里、只签 host，; 编码成 %3B，不带密钥', () => {
    const url = presignCosGetUrl(CONFIG, 'prod/yadoa/u1/a.jpg', NOW, 300);
    assert.ok(url.startsWith(`https://${HOST}/prod/yadoa/u1/a.jpg?q-sign-algorithm=sha1&q-ak=AKIDtestid&`));
    assert.ok(url.includes(`q-sign-time=${NOW_SECONDS - 60}%3B${NOW_SECONDS + 300}`));
    assert.ok(url.includes('q-header-list=host&q-url-param-list=&q-signature='));
    assert.ok(!url.includes('test-secret'));
    const expected = new Map(
      cosSignatureFields(CONFIG, {
        method: 'GET',
        pathname: '/prod/yadoa/u1/a.jpg',
        query: [],
        headers: { host: HOST },
        startSeconds: NOW_SECONDS - 60,
        endSeconds: NOW_SECONDS + 300,
      }),
    );
    assert.equal(new URL(url).searchParams.get('q-signature'), expected.get('q-signature'));
  });

  it('有效期不在 1 秒～7 天之间时拒绝', () => {
    assert.throws(() => presignCosGetUrl(CONFIG, 'a.jpg', NOW, 0));
    assert.throws(() => presignCosGetUrl(CONFIG, 'a.jpg', NOW, 7 * 24 * 3600 + 1));
  });
});

describe('putCosObject', () => {
  it('PUT 对象路径，带 Content-Type、Content-MD5、禁止覆盖与 Cache-Control，全部参与签名，不跟随重定向', async () => {
    const requests: IRecordedRequest[] = [];
    const body = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    await putCosObject(
      CONFIG,
      { objectKey: 'prod/yadoa/u1/a.jpg', body, contentType: 'image/jpeg', cacheControl: 'public, max-age=31536000' },
      { fetch: recordingFetch(requests), now: () => NOW },
    );
    const [request] = requests;
    assert.equal(request?.method, 'PUT');
    assert.equal(request?.url, `https://${HOST}/prod/yadoa/u1/a.jpg`);
    assert.equal(request?.body, body);
    assert.equal(request?.redirect, 'error');
    assert.equal(request?.headers['content-md5'], contentMd5(body));
    assert.equal(request?.headers['x-cos-forbid-overwrite'], 'true');
    assert.equal(request?.headers['cache-control'], 'public, max-age=31536000');
    assert.equal(request?.headers.host, undefined);
    const authorization = request?.headers.authorization ?? '';
    assert.equal(authField(authorization, 'q-ak'), 'AKIDtestid');
    assert.equal(authField(authorization, 'q-header-list'), 'cache-control;content-md5;content-type;host;x-cos-forbid-overwrite');
    assert.equal(authField(authorization, 'q-sign-time'), `${NOW_SECONDS - 60};${NOW_SECONDS + 900}`);
    const expected = buildCosAuthorization(CONFIG, {
      method: 'PUT',
      pathname: '/prod/yadoa/u1/a.jpg',
      query: [],
      headers: {
        'content-type': 'image/jpeg',
        'content-md5': contentMd5(body),
        'x-cos-forbid-overwrite': 'true',
        'cache-control': 'public, max-age=31536000',
        host: HOST,
      },
      startSeconds: NOW_SECONDS - 60,
      endSeconds: NOW_SECONDS + 900,
    });
    assert.equal(authorization, expected);
  });

  it('同名文件已存在（409 FileAlreadyExists）抛 StorageRequestError，不带 Message', async () => {
    const fetchConflict = recordingFetch([], [
      { status: 409, body: '<Error><Code>FileAlreadyExists</Code><Message>File already exists.</Message></Error>' },
    ]);
    await assert.rejects(
      putCosObject(CONFIG, { objectKey: 'a.jpg', body: new Uint8Array([1]), contentType: 'image/jpeg' }, { fetch: fetchConflict }),
      (error) =>
        error instanceof StorageRequestError &&
        error.operation === 'put_object' &&
        error.detail === 'HTTP 409 FileAlreadyExists' &&
        !error.message.includes('already exists.'),
    );
  });
});

describe('parseCosListResponse', () => {
  it('取出每个 Key，还原 XML 实体；没截断时没有下一页', () => {
    assert.deepEqual(parseCosListResponse(listXml(['prod/yadoa/u1/a.jpg', 'prod/yadoa/u1/b&amp;c.jpg'], null)), {
      keys: ['prod/yadoa/u1/a.jpg', 'prod/yadoa/u1/b&c.jpg'],
      nextCursor: null,
    });
  });

  it('截断时取 NextMarker；没有 NextMarker 时用最后一个 Key；什么都没有时抛错', () => {
    assert.equal(parseCosListResponse(listXml(['prod/a/1.jpg'], 'prod/a/1.jpg')).nextCursor, 'prod/a/1.jpg');
    assert.equal(parseCosListResponse(listXml(['prod/a/1.jpg', 'prod/a/2.jpg'], null, true)).nextCursor, 'prod/a/2.jpg');
    assert.throws(() => parseCosListResponse(listXml([], null, true)));
    assert.throws(() => parseCosListResponse('<Error><Code>AccessDenied</Code></Error>'));
  });
});

describe('listCosObjectsPage / deleteCosObjects', () => {
  it('列举：GET /?prefix=…&max-keys=1000，有翻页标记时带 marker，查询参数都参与签名', async () => {
    const requests: IRecordedRequest[] = [];
    await listCosObjectsPage(CONFIG, 'prod/yadoa/u1/', 'prod/yadoa/u1/a b.jpg', {
      fetch: recordingFetch(requests, [{ status: 200, body: listXml([], null) }]),
      now: () => NOW,
    });
    const [request] = requests;
    assert.equal(request?.method, 'GET');
    assert.equal(
      request?.url,
      `https://${HOST}/?prefix=prod%2Fyadoa%2Fu1%2F&max-keys=1000&marker=prod%2Fyadoa%2Fu1%2Fa%20b.jpg`,
    );
    assert.equal(authField(request?.headers.authorization ?? '', 'q-url-param-list'), 'marker;max-keys;prefix');
  });

  it('删除：POST /?delete，请求体与 Content-MD5、Content-Type 一致且参与签名', async () => {
    const requests: IRecordedRequest[] = [];
    await deleteCosObjects(CONFIG, ['prod/yadoa/u1/a.jpg'], {
      fetch: recordingFetch(requests, [{ status: 200, body: '<DeleteResult/>' }]),
      now: () => NOW,
    });
    const [request] = requests;
    assert.equal(request?.method, 'POST');
    assert.equal(request?.url, `https://${HOST}/?delete`);
    assert.equal(request?.body, buildDeleteObjectsBody(['prod/yadoa/u1/a.jpg']));
    assert.equal(request?.headers['content-md5'], contentMd5(buildDeleteObjectsBody(['prod/yadoa/u1/a.jpg'])));
    const authorization = request?.headers.authorization ?? '';
    assert.equal(authField(authorization, 'q-url-param-list'), 'delete');
    assert.equal(authField(authorization, 'q-header-list'), 'content-md5;content-type;host');
  });

  it('简单模式的响应里出现 Error 元素、非 2xx、网络错误都抛 StorageRequestError', async () => {
    const partial = recordingFetch([], [{ status: 200, body: '<DeleteResult><Error><Key>a</Key><Code>AccessDenied</Code></Error></DeleteResult>' }]);
    await assert.rejects(deleteCosObjects(CONFIG, ['a'], { fetch: partial }), StorageRequestError);
    const denied = recordingFetch([], [{ status: 403, body: '<Error><Code>AccessDenied</Code><Message>secret stuff</Message></Error>' }]);
    await assert.rejects(
      listCosObjectsPage(CONFIG, 'prod/', null, { fetch: denied }),
      (error) => error instanceof StorageRequestError && error.detail === 'HTTP 403 AccessDenied',
    );
    const failing: typeof fetch = () => Promise.reject(new TypeError('fetch failed'));
    await assert.rejects(
      deleteCosObjects(CONFIG, ['a'], { fetch: failing }),
      (error) => error instanceof StorageRequestError && error.detail === 'TypeError',
    );
  });

  it('按前缀删除：按 marker 翻页、逐页删除，返回删除的文件数', async () => {
    const requests: IRecordedRequest[] = [];
    const fetchPages = recordingFetch(requests, [
      { status: 200, body: listXml(['prod/yadoa/u1/a.jpg', 'prod/yadoa/u1/b.jpg'], 'prod/yadoa/u1/b.jpg') },
      { status: 200, body: '<DeleteResult/>' },
      { status: 200, body: listXml(['prod/yadoa/u1/c.jpg'], null) },
      { status: 200, body: '<DeleteResult/>' },
    ]);
    assert.equal(await deleteObjectsWithPrefix(createCosStore(CONFIG), 'prod/yadoa/u1/', { fetch: fetchPages }), 3);
    assert.deepEqual(
      requests.map((request) => `${request.method} ${new URL(request.url).search}`),
      [
        'GET ?prefix=prod%2Fyadoa%2Fu1%2F&max-keys=1000',
        'POST ?delete',
        'GET ?prefix=prod%2Fyadoa%2Fu1%2F&max-keys=1000&marker=prod%2Fyadoa%2Fu1%2Fb.jpg',
        'POST ?delete',
      ],
    );
  });
});
