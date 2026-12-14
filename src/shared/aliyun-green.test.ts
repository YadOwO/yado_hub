import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  ContentModerationError,
  formatGreenTimestamp,
  moderateAvatarImage,
  moderateNickname,
  parseModerationResponse,
  signAliyunRpc,
  type IGreenConfig,
} from './aliyun-green.js';

/** 测试配置，密钥是假的 */
const CONFIG: IGreenConfig = { region: 'cn-shanghai', accessKeyId: 'LTAItestid', accessKeySecret: 'test-secret' };

/** 固定的签名时间 */
const NOW = new Date('2026-12-14T08:00:00.123Z');

/** 一次假 fetch 收到的请求 */
interface IRecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  form: URLSearchParams;
  redirect: RequestInit['redirect'];
}

/** 返回固定响应并记录请求的假 fetch */
function fakeFetch(status: number, body: unknown, requests: IRecordedRequest[] = []): typeof fetch {
  return (input, init) => {
    requests.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      form: new URLSearchParams(typeof init?.body === 'string' ? init.body : ''),
      redirect: init?.redirect,
    });
    return Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));
  };
}

/** 审核通过的响应 */
const PASS_BODY = {
  Code: 200,
  Msg: 'OK',
  RequestId: 'ABCD-1234',
  Data: { DataId: 'd1', RiskLevel: 'none', Result: [{ Label: 'nonLabel', Description: '未检测出风险' }] },
};

describe('RPC 签名', () => {
  it('与阿里云文档「RPC 风格 API 签名」的示例一致', () => {
    // 文档示例：GET DescribeRegions，AccessKey Secret 为 testsecret
    const signature = signAliyunRpc(
      'GET',
      {
        AccessKeyId: 'testid',
        Action: 'DescribeRegions',
        Format: 'XML',
        SignatureMethod: 'HMAC-SHA1',
        SignatureNonce: '3ee8c1b8-83d3-44af-a94f-4e0ad82fd6cf',
        SignatureVersion: '1.0',
        Timestamp: '2016-02-23T12:46:24Z',
        Version: '2014-05-26',
      },
      'testsecret',
    );
    assert.equal(signature, 'OLeaidS1JvxuMvnyHOwuJ+uX5qY=');
  });

  it('时间戳是不带毫秒的 UTC', () => {
    assert.equal(formatGreenTimestamp(NOW), '2026-12-14T08:00:00Z');
  });
});

describe('parseModerationResponse', () => {
  it('RiskLevel 为 none 或 low 算通过，nonLabel 不记', () => {
    const verdict = parseModerationResponse('ImageModeration', PASS_BODY);
    assert.deepEqual(verdict, { isAllowed: true, riskLevel: 'none', labels: [], requestId: 'ABCD-1234' });
    const low = parseModerationResponse('ImageModeration', {
      ...PASS_BODY,
      Data: { RiskLevel: 'low', Result: [{ Label: 'sexual_suggestiveContent', Confidence: 60 }] },
    });
    assert.equal(low.isAllowed, true);
    assert.deepEqual(low.labels, ['sexual_suggestiveContent']);
  });

  it('high、medium 和没见过的取值都算不通过', () => {
    for (const level of ['high', 'medium', 'whatever']) {
      const verdict = parseModerationResponse('TextModerationPlus', {
        Code: 200,
        Data: { RiskLevel: level, Result: [{ Label: 'political_content', RiskWords: '不该进日志' }] },
      });
      assert.equal(verdict.isAllowed, false, level);
      assert.deepEqual(verdict.labels, ['political_content']);
    }
  });

  it('业务 Code 不是 200、缺少 RiskLevel 时抛错', () => {
    assert.throws(
      () => parseModerationResponse('ImageModeration', { Code: 408, Msg: 'permission denied' }),
      (error) => error instanceof ContentModerationError && error.detail === 'Code 408',
    );
    assert.throws(
      () => parseModerationResponse('ImageModeration', { Code: 200, Data: {} }),
      (error) => error instanceof ContentModerationError && error.detail === '响应缺少 Data.RiskLevel',
    );
  });
});

describe('moderateAvatarImage / moderateNickname', () => {
  it('图片：POST 到 green-cip.{地域}，表单带公共参数、服务名与 ServiceParameters，签名可复算，不跟随重定向', async () => {
    const requests: IRecordedRequest[] = [];
    const verdict = await moderateAvatarImage(CONFIG, 'https://example.com/a.jpg?sig=1', 'img-1', {
      fetch: fakeFetch(200, PASS_BODY, requests),
      now: () => NOW,
      nonce: () => 'nonce-1',
    });
    assert.equal(verdict.isAllowed, true);
    const [request] = requests;
    assert.equal(request?.url, 'https://green-cip.cn-shanghai.aliyuncs.com/');
    assert.equal(request?.method, 'POST');
    assert.equal(request?.redirect, 'error');
    assert.equal(request?.headers['content-type'], 'application/x-www-form-urlencoded');
    const form = request?.form ?? new URLSearchParams();
    assert.equal(form.get('Action'), 'ImageModeration');
    assert.equal(form.get('Version'), '2022-03-02');
    assert.equal(form.get('Service'), 'profilePhotoCheck');
    assert.deepEqual(JSON.parse(form.get('ServiceParameters') ?? ''), {
      imageUrl: 'https://example.com/a.jpg?sig=1',
      dataId: 'img-1',
    });
    assert.equal(form.get('Timestamp'), '2026-12-14T08:00:00Z');
    assert.equal(form.get('SignatureNonce'), 'nonce-1');
    const params = Object.fromEntries([...form.entries()].filter(([name]) => name !== 'Signature'));
    assert.equal(form.get('Signature'), signAliyunRpc('POST', params, 'test-secret'));
    assert.ok(!(request?.form.toString() ?? '').includes('test-secret'));
  });

  it('昵称：TextModerationPlus + nickname_detection_pro', async () => {
    const requests: IRecordedRequest[] = [];
    await moderateNickname(CONFIG, '小芽', 'name-1', { fetch: fakeFetch(200, PASS_BODY, requests) });
    const form = requests[0]?.form ?? new URLSearchParams();
    assert.equal(form.get('Action'), 'TextModerationPlus');
    assert.equal(form.get('Service'), 'nickname_detection_pro');
    assert.deepEqual(JSON.parse(form.get('ServiceParameters') ?? ''), { content: '小芽', dataId: 'name-1' });
  });

  it('HTTP 非 200：错误只带状态码与阿里云错误码，不带 Message', async () => {
    const body = { Code: 'SignatureDoesNotMatch', Message: 'string to sign is POST&%2F&...', RequestId: 'r1' };
    await assert.rejects(
      moderateNickname(CONFIG, 'x', 'n', { fetch: fakeFetch(400, body) }),
      (error) =>
        error instanceof ContentModerationError &&
        error.detail === 'HTTP 400 SignatureDoesNotMatch' &&
        !error.message.includes('string to sign'),
    );
  });

  it('网络错误、响应不是 JSON 时抛 ContentModerationError', async () => {
    const failing: typeof fetch = () => Promise.reject(new TypeError('fetch failed'));
    await assert.rejects(
      moderateNickname(CONFIG, 'x', 'n', { fetch: failing }),
      (error) => error instanceof ContentModerationError && error.detail === 'TypeError',
    );
    await assert.rejects(
      moderateNickname(CONFIG, 'x', 'n', { fetch: fakeFetch(200, '<html>') }),
      (error) => error instanceof ContentModerationError && error.detail === 'Code 缺失',
    );
  });
});
