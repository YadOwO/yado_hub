import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildDeleteObjectsBody,
  contentMd5,
  deleteObjectsWithPrefix,
  StorageRequestError,
  uriEncode,
  type IStorageBucketConfig,
} from './object-storage.js';
import {
  createOssStore,
  deleteOssObjects,
  deriveOssSigningKey,
  formatOssDateTime,
  listOssObjectsPage,
  parseListObjectsV2Response,
  presignOssGetUrl,
  presignOssRequest,
  putOssObject,
  signOssRequest,
} from './oss.js';

/** 阿里云官方 Go SDK（alibabacloud-oss-go-sdk-v2 的 oss/signer/signer_test.go）测试用的配置 */
const SDK_CONFIG: IStorageBucketConfig = { bucket: 'bucket', region: 'cn-hangzhou', accessKeyId: 'ak', accessKeySecret: 'sk' };

/** 本项目的测试配置，密钥是假的 */
const CONFIG: IStorageBucketConfig = {
  bucket: 'yado-avatars',
  region: 'cn-guangzhou',
  accessKeyId: 'LTAItestid',
  accessKeySecret: 'test-secret',
};

/** 固定的签名时间 */
const NOW = new Date('2026-11-23T12:00:00.000Z');

/** Go SDK 测试用例里的查询参数（值为空的只有参数名） */
const SDK_QUERY: ReadonlyArray<readonly [string, string]> = [
  ['param1', 'value1'],
  ['+param1', 'value3'],
  ['|param1', 'value4'],
  ['+param2', ''],
  ['|param2', ''],
  ['param2', ''],
];

describe('V4 签名', () => {
  it('时间格式是 ISO 8601 基本格式', () => {
    assert.equal(formatOssDateTime(new Date('2023-12-03T12:12:12.345Z')), '20231203T121212Z');
  });

  it('签名密钥：aliyun_v4+Secret 依次 HMAC 日期、地域、oss、aliyun_v4_request', () => {
    // 期望值由独立脚本按文档步骤算出，固定下来防止推导被改坏
    assert.equal(
      deriveOssSigningKey('test-secret', '20261123', 'cn-guangzhou').toString('hex'),
      '9be17e973188eed786d31b0d92a4c94a465d10757f2a5b840fea5cf6f476478e',
    );
  });

  it('RFC 3986 编码：路径保留 /，查询参数编码 /，! * ( ) \' 也要编码', () => {
    assert.equal(uriEncode('a b/c+d~e.f_g-h', true), 'a%20b/c%2Bd~e.f_g-h');
    assert.equal(uriEncode('a/b', false), 'a%2Fb');
    assert.equal(uriEncode("!*()'", false), '%21%2A%28%29%27');
    assert.equal(uriEncode('头像', true), '%E5%A4%B4%E5%83%8F');
  });

  it('与官方 Go SDK 的测试向量一致（TestV4AuthHeader）', () => {
    const signed = signOssRequest(SDK_CONFIG, {
      method: 'PUT',
      objectKey: '1234+-/123/1.txt',
      query: SDK_QUERY,
      // abc、zabc、xyz 不是 x-oss-* 也不是 content-type / content-md5，不参与签名
      headers: { 'x-oss-head1': 'value', abc: 'value', zabc: 'value', xyz: 'value', 'content-type': 'text/plain' },
      date: new Date(1_702_743_657_000),
    });
    assert.equal(
      signed.headers.authorization,
      'OSS4-HMAC-SHA256 Credential=ak/20231216/cn-hangzhou/oss/aliyun_v4_request,' +
        'Signature=e21d18daa82167720f9b1047ae7e7f1ce7cb77a31e8203a7d5f4624fa0284afe',
    );
    assert.equal(signed.headers['x-oss-date'], '20231216T162057Z');
    assert.equal(signed.headers['x-oss-content-sha256'], 'UNSIGNED-PAYLOAD');
  });

  it('与官方 Go SDK 的测试向量一致（TestV4AuthHeaderToken，带 x-oss-security-token）', () => {
    const signed = signOssRequest(SDK_CONFIG, {
      method: 'PUT',
      objectKey: '1234+-/123/1.txt',
      query: SDK_QUERY,
      headers: { 'x-oss-head1': 'value', 'content-type': 'text/plain', 'x-oss-security-token': 'token' },
      date: new Date(1_702_784_856_000),
    });
    assert.equal(
      signed.headers.authorization,
      'OSS4-HMAC-SHA256 Credential=ak/20231217/cn-hangzhou/oss/aliyun_v4_request,' +
        'Signature=b94a3f999cf85bcdc00d332fbd3734ba03e48382c36fa4d5af5df817395bd9ea',
    );
  });

  it('桶级请求：规范 URI 是 /{bucket}/，地址里的查询串与签名时的编码一致', () => {
    const signed = signOssRequest(CONFIG, {
      method: 'GET',
      query: [
        ['list-type', '2'],
        ['prefix', 'dev/yadoa/user_1/'],
        ['max-keys', '1000'],
      ],
      headers: {},
      date: NOW,
    });
    assert.equal(
      signed.url,
      'https://yado-avatars.oss-cn-guangzhou.aliyuncs.com/?list-type=2&prefix=dev%2Fyadoa%2Fuser_1%2F&max-keys=1000',
    );
    assert.equal(
      signed.headers.authorization,
      'OSS4-HMAC-SHA256 Credential=LTAItestid/20261123/cn-guangzhou/oss/aliyun_v4_request,' +
        'Signature=50a04fbc846c995fdd43f05ab84b549a28c882b2b2da5ede244a91e81b32e1d0',
    );
  });

  it('只有参数名的查询（?delete）地址里不带 =', () => {
    const signed = signOssRequest(CONFIG, { method: 'POST', query: [['delete', '']], headers: {}, date: NOW });
    assert.equal(signed.url, 'https://yado-avatars.oss-cn-guangzhou.aliyuncs.com/?delete');
  });
});

describe('带签名的 URL', () => {
  /** 从 URL 里取一个查询参数（已解码） */
  function queryOf(url: string, name: string): string | null {
    return new URL(url).searchParams.get(name);
  }

  it('与官方 Go SDK 的测试向量一致（TestV4AuthQuery）', () => {
    const url = presignOssRequest(SDK_CONFIG, {
      method: 'PUT',
      objectKey: '1234+-/123/1.txt',
      query: SDK_QUERY,
      headers: { 'x-oss-head1': 'value', abc: 'value', zabc: 'value', xyz: 'value', 'content-type': 'application/octet-stream' },
      date: new Date(1_702_781_677_000),
      expiresSeconds: 599,
    });
    assert.equal(queryOf(url, 'x-oss-signature-version'), 'OSS4-HMAC-SHA256');
    assert.equal(queryOf(url, 'x-oss-expires'), '599');
    assert.equal(queryOf(url, 'x-oss-credential'), 'ak/20231217/cn-hangzhou/oss/aliyun_v4_request');
    assert.equal(queryOf(url, 'x-oss-signature'), 'a39966c61718be0d5b14e668088b3fa07601033f6518ac7b523100014269c0fe');
    assert.equal(queryOf(url, 'x-oss-additional-headers'), null);
  });

  it('与官方 Go SDK 的测试向量一致（TestV4AuthQueryToken，带 x-oss-security-token）', () => {
    const url = presignOssRequest(SDK_CONFIG, {
      method: 'PUT',
      objectKey: '1234+-/123/1.txt',
      query: [...SDK_QUERY, ['x-oss-security-token', 'token']],
      headers: { 'x-oss-head1': 'value', abc: 'value', zabc: 'value', xyz: 'value', 'content-type': 'application/octet-stream' },
      date: new Date(1_702_785_388_000),
      expiresSeconds: 599,
    });
    assert.equal(queryOf(url, 'x-oss-date'), '20231217T035628Z');
    assert.equal(queryOf(url, 'x-oss-signature'), '3817ac9d206cd6dfc90f1c09c00be45005602e55898f26f5ddb06d7892e1f8b5');
  });

  it('临时下载地址：GET 对象路径，签名参数都在查询串里，不带密钥', () => {
    const url = presignOssGetUrl(CONFIG, 'prod/yadoa/u1/a.jpg', NOW, 300);
    assert.ok(url.startsWith('https://yado-avatars.oss-cn-guangzhou.aliyuncs.com/prod/yadoa/u1/a.jpg?'));
    assert.equal(queryOf(url, 'x-oss-date'), '20261123T120000Z');
    assert.equal(queryOf(url, 'x-oss-expires'), '300');
    assert.equal(queryOf(url, 'x-oss-credential'), 'LTAItestid/20261123/cn-guangzhou/oss/aliyun_v4_request');
    assert.match(queryOf(url, 'x-oss-signature') ?? '', /^[0-9a-f]{64}$/);
    assert.ok(!url.includes('test-secret'));
  });

  it('有效期不在 1 秒～7 天之间时拒绝', () => {
    assert.throws(() => presignOssGetUrl(CONFIG, 'a.jpg', NOW, 0));
    assert.throws(() => presignOssGetUrl(CONFIG, 'a.jpg', NOW, 7 * 24 * 3600 + 1));
    assert.throws(() => presignOssGetUrl(CONFIG, 'a.jpg', NOW, 1.5));
  });
});

/** 拼一页 ListObjectsV2 的响应 XML */
function listXml(keys: string[], nextToken: string | null): string {
  const contents = keys
    .map(
      (key) =>
        `<Contents><Key>${key}</Key><LastModified>2026-11-23T12:00:00.000Z</LastModified>` +
        '<ETag>"ABC"</ETag><Size>1024</Size><StorageClass>Standard</StorageClass></Contents>',
    )
    .join('');
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult><Name>yado-avatars</Name><Prefix>dev/yadoa/u1/</Prefix>' +
    `<MaxKeys>1000</MaxKeys><IsTruncated>${nextToken === null ? 'false' : 'true'}</IsTruncated>` +
    (nextToken === null ? '' : `<NextContinuationToken>${nextToken}</NextContinuationToken>`) +
    `${contents}<KeyCount>${keys.length}</KeyCount></ListBucketResult>`
  );
}

describe('parseListObjectsV2Response', () => {
  it('取出每个 Key，还原 XML 实体', () => {
    const page = parseListObjectsV2Response(listXml(['dev/yadoa/u1/a.jpg', 'dev/yadoa/u1/b&amp;c&#x4E2D;.jpg'], null));
    assert.deepEqual(page, { keys: ['dev/yadoa/u1/a.jpg', 'dev/yadoa/u1/b&c中.jpg'], nextCursor: null });
  });

  it('没有文件时返回空列表', () => {
    assert.deepEqual(parseListObjectsV2Response(listXml([], null)), { keys: [], nextCursor: null });
  });

  it('IsTruncated 为 true 时取出翻页标记', () => {
    assert.equal(parseListObjectsV2Response(listXml(['dev/yadoa/u1/a.jpg'], 'CgJiYw--')).nextCursor, 'CgJiYw--');
  });

  it('IsTruncated 为 true 却没有翻页标记、不是 ListBucketResult 时抛错', () => {
    assert.throws(() =>
      parseListObjectsV2Response('<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>'),
    );
    assert.throws(() => parseListObjectsV2Response('<Error><Code>AccessDenied</Code></Error>'));
  });
});

describe('批量删除的请求体', () => {
  it('简单模式，Key 做 XML 转义，Content-MD5 是请求体 MD5 的 Base64', () => {
    const body = buildDeleteObjectsBody(['dev/yadoa/u1/a.jpg', 'a&b<c>.jpg']);
    assert.equal(
      body,
      '<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>' +
        '<Object><Key>dev/yadoa/u1/a.jpg</Key></Object><Object><Key>a&amp;b&lt;c&gt;.jpg</Key></Object></Delete>',
    );
    // 期望值由独立脚本算出
    assert.equal(contentMd5(body), 'VvfnEw3/xYeLQrx/Asxgpw==');
  });
});

/** 一次假 fetch 收到的请求 */
interface IRecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  redirect: RequestInit['redirect'];
}

/** 把 RequestInit 的 headers 转成普通对象，名字统一小写 */
function plainHeaders(init: RequestInit | undefined): Record<string, string> {
  return Object.fromEntries(new Headers(init?.headers).entries());
}

/**
 * 假的 OSS：列举按 pages 依次返回，删除按 deleteStatuses 依次返回（默认 200 空正文），并记录收到的请求。
 */
class FakeOss {
  readonly requests: IRecordedRequest[] = [];

  constructor(
    private readonly pages: string[],
    private readonly deleteStatuses: number[] = [],
  ) {}

  readonly fetch: typeof fetch = (input, init) => {
    const url = String(input);
    const body = typeof init?.body === 'string' ? init.body : null;
    this.requests.push({ url, method: init?.method ?? 'GET', headers: plainHeaders(init), body, redirect: init?.redirect });
    if (url.includes('?delete')) {
      const status = this.deleteStatuses.shift() ?? 200;
      return Promise.resolve(
        new Response(status === 200 ? null : '<Error><Code>AccessDenied</Code><Message>secret stuff</Message></Error>', {
          status,
        }),
      );
    }
    const page = this.pages.shift();
    return Promise.resolve(new Response(page ?? listXml([], null), { status: 200 }));
  };
}

describe('listOssObjectsPage / deleteOssObjects', () => {
  it('列举：GET 带 list-type=2、prefix、max-keys，有翻页标记时带 continuation-token，不跟随重定向', async () => {
    const oss = new FakeOss([listXml([], null)]);
    await listOssObjectsPage(CONFIG, 'dev/yadoa/u1/', 'tok/en+=', { fetch: oss.fetch, now: () => NOW });
    const [request] = oss.requests;
    assert.equal(request?.method, 'GET');
    assert.equal(
      request?.url,
      'https://yado-avatars.oss-cn-guangzhou.aliyuncs.com/?list-type=2&prefix=dev%2Fyadoa%2Fu1%2F&max-keys=1000' +
        '&continuation-token=tok%2Fen%2B%3D',
    );
    assert.equal(request?.redirect, 'error');
    assert.match(request?.headers.authorization ?? '', /^OSS4-HMAC-SHA256 Credential=LTAItestid\/20261123\//);
  });

  it('删除：POST /?delete，请求体与 Content-MD5、Content-Type 一致且参与签名', async () => {
    const oss = new FakeOss([]);
    await deleteOssObjects(CONFIG, ['dev/yadoa/u1/a.jpg'], { fetch: oss.fetch, now: () => NOW });
    const [request] = oss.requests;
    assert.equal(request?.method, 'POST');
    assert.equal(request?.url, 'https://yado-avatars.oss-cn-guangzhou.aliyuncs.com/?delete');
    assert.equal(request?.body, buildDeleteObjectsBody(['dev/yadoa/u1/a.jpg']));
    assert.equal(request?.headers['content-md5'], contentMd5(request?.body ?? ''));
    assert.equal(request?.headers['content-type'], 'application/xml');
  });

  it('非 2xx 抛 StorageRequestError，只带状态码与 OSS 错误码，不带正文', async () => {
    const oss = new FakeOss([], [403]);
    await assert.rejects(
      deleteOssObjects(CONFIG, ['dev/yadoa/u1/a.jpg'], { fetch: oss.fetch }),
      (error: unknown) =>
        error instanceof StorageRequestError &&
        error.operation === 'delete_objects' &&
        error.detail === 'HTTP 403 AccessDenied' &&
        !error.message.includes('secret stuff'),
    );
  });

  it('简单模式的响应里出现 Error 元素时按失败处理', async () => {
    const fetchWithErrors: typeof fetch = () =>
      Promise.resolve(new Response('<DeleteResult><Error><Key>a</Key></Error></DeleteResult>', { status: 200 }));
    await assert.rejects(deleteOssObjects(CONFIG, ['a'], { fetch: fetchWithErrors }), StorageRequestError);
  });

  it('一次删除超过 1000 个或 0 个时拒绝', async () => {
    const oss = new FakeOss([]);
    await assert.rejects(deleteOssObjects(CONFIG, [], { fetch: oss.fetch }));
    await assert.rejects(deleteOssObjects(CONFIG, Array.from({ length: 1001 }, (_, index) => `k${index}`), { fetch: oss.fetch }));
    assert.equal(oss.requests.length, 0);
  });

  it('网络错误抛 StorageRequestError，带错误名', async () => {
    const failing: typeof fetch = () => Promise.reject(new TypeError('fetch failed'));
    await assert.rejects(
      listOssObjectsPage(CONFIG, 'dev/yadoa/u1/', null, { fetch: failing }),
      (error: unknown) => error instanceof StorageRequestError && error.detail === 'TypeError',
    );
  });
});

describe('putOssObject', () => {
  it('PUT 对象路径，带 Content-Type、Content-MD5、禁止覆盖与 Cache-Control，请求体原样发出', async () => {
    const requests: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown }> = [];
    const fakeFetch: typeof fetch = (input, init) => {
      requests.push({ url: String(input), method: init?.method ?? 'GET', headers: plainHeaders(init), body: init?.body });
      return Promise.resolve(new Response(null, { status: 200 }));
    };
    const body = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    await putOssObject(
      CONFIG,
      { objectKey: 'prod/yadoa/u1/a.jpg', body, contentType: 'image/jpeg', cacheControl: 'public, max-age=31536000' },
      { fetch: fakeFetch, now: () => NOW },
    );
    const [request] = requests;
    assert.equal(request?.method, 'PUT');
    assert.equal(request?.url, 'https://yado-avatars.oss-cn-guangzhou.aliyuncs.com/prod/yadoa/u1/a.jpg');
    assert.equal(request?.body, body);
    assert.equal(request?.headers['content-type'], 'image/jpeg');
    assert.equal(request?.headers['content-md5'], contentMd5(body));
    assert.equal(request?.headers['x-oss-forbid-overwrite'], 'true');
    assert.equal(request?.headers['cache-control'], 'public, max-age=31536000');
    assert.match(request?.headers.authorization ?? '', /^OSS4-HMAC-SHA256 Credential=LTAItestid\//);
  });

  it('非 2xx 抛 StorageRequestError（put_object），带 OSS 错误码', async () => {
    const fakeFetch: typeof fetch = () =>
      Promise.resolve(new Response('<Error><Code>FileAlreadyExists</Code></Error>', { status: 409 }));
    await assert.rejects(
      putOssObject(CONFIG, { objectKey: 'a.jpg', body: new Uint8Array([1]), contentType: 'image/jpeg' }, { fetch: fakeFetch }),
      (error) => error instanceof StorageRequestError && error.operation === 'put_object' && error.detail === 'HTTP 409 FileAlreadyExists',
    );
  });
});

describe('deleteObjectsWithPrefix（OSS）', () => {
  it('按页列举、逐页删除，返回删除的文件数', async () => {
    const oss = new FakeOss([
      listXml(['dev/yadoa/u1/a.jpg', 'dev/yadoa/u1/b.jpg'], 'page-2'),
      listXml(['dev/yadoa/u1/c.jpg'], null),
    ]);
    const count = await deleteObjectsWithPrefix(createOssStore(CONFIG), 'dev/yadoa/u1/', { fetch: oss.fetch });
    assert.equal(count, 3);
    assert.deepEqual(
      oss.requests.map((request) => `${request.method} ${new URL(request.url).search}`),
      [
        'GET ?list-type=2&prefix=dev%2Fyadoa%2Fu1%2F&max-keys=1000',
        'POST ?delete',
        'GET ?list-type=2&prefix=dev%2Fyadoa%2Fu1%2F&max-keys=1000&continuation-token=page-2',
        'POST ?delete',
      ],
    );
    assert.match(oss.requests[1]?.body ?? '', /a\.jpg.*b\.jpg/);
    assert.match(oss.requests[3]?.body ?? '', /c\.jpg/);
  });

  it('没有文件时只列一次、不发删除，返回 0', async () => {
    const oss = new FakeOss([listXml([], null)]);
    assert.equal(await deleteObjectsWithPrefix(createOssStore(CONFIG), 'dev/yadoa/u1/', { fetch: oss.fetch }), 0);
    assert.equal(oss.requests.length, 1);
  });

  it('列表里出现前缀以外的文件时不删，直接失败', async () => {
    const oss = new FakeOss([listXml(['dev/yadoa/u10/a.jpg'], null)]);
    await assert.rejects(deleteObjectsWithPrefix(createOssStore(CONFIG), 'dev/yadoa/u1/', { fetch: oss.fetch }), StorageRequestError);
    assert.equal(oss.requests.length, 1);
  });

  it('前缀必须是以 / 结尾的文件夹，不能是根', async () => {
    const oss = new FakeOss([]);
    await assert.rejects(deleteObjectsWithPrefix(createOssStore(CONFIG), '', { fetch: oss.fetch }));
    await assert.rejects(deleteObjectsWithPrefix(createOssStore(CONFIG), '/', { fetch: oss.fetch }));
    await assert.rejects(deleteObjectsWithPrefix(createOssStore(CONFIG), 'dev/yadoa/u1', { fetch: oss.fetch }));
    assert.equal(oss.requests.length, 0);
  });
});
