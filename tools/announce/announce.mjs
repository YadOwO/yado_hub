#!/usr/bin/env node
/**
 * 代发公告的命令行，给用户的 agent 用（用法见 README.md）。只用 Node 自带的能力，不用装依赖。
 *
 * 凭证只存在这台 Mac 的密钥文件夹，不打印、不进仓库；请求只发给下面写死的三个地址。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';

import { AnnounceError, confirmCode, contentCode, describeConflict, describeDraft, describeSent, formatTime, isSameAnnouncement, mapMedia, parseDraft, readMediaFile } from './lib.mjs';

/** 能发的服务器；写死地址，凭证不会发到别处 */
const SERVERS = {
  dev: { name: 'dev', url: 'https://dev-hub-api.yado1225.top' },
  cn: { name: '广州（线上）', url: 'https://cn-hub-api.yado1225.top' },
  us: { name: '美国（线上）', url: 'https://hub-api.yado1225.top' },
};

/** 凭证文件：{ 服务器代号: 凭证明文 } */
const TOKENS_PATH = join(homedir(), 'Library/Application Support/yado/keys/yado-hub/announce.json');

/** 在服务器的凭证名单里叫什么，也记进公告的发布人 */
const AGENT_NAME = 'claude-mac';

const USAGE = `用法：
  announce.mjs setup <dev|cn|us>                                   生成这台服务器的凭证，打印要写进 .env 的一行（只有哈希）
  announce.mjs check <草稿.json> --to cn,us                        显示要发的内容和确认码，不发送
  announce.mjs trial <草稿.json> --to cn,us                        试发：只有用户自己的账号收得到；正式发布前必须先试发
  announce.mjs publish <草稿.json> --to cn,us --code <确认码>      发给所有人；确认码来自 check
  announce.mjs draft <草稿.json> --to cn,us                        存成管理端的草稿，由用户改、选发给谁、发布
                                                                   用户改过的会先打印现在的内容，看过后加 --seen <时间> 再存
  announce.mjs drafts --to us                                      管理端里还没发的草稿
  announce.mjs list --to cn [--limit 10]                           最近的公告和总数
  announce.mjs stop <公告 ID> --to cn,us                           停用，不能恢复`;

/** 读凭证文件；还没有时是空的 */
function readTokens() {
  return existsSync(TOKENS_PATH) ? JSON.parse(readFileSync(TOKENS_PATH, 'utf8')) : {};
}

/** 解析 --to；必须写，没有默认值，免得发错地方 */
function parseTargets(value) {
  const targets = [...new Set((value ?? '').split(',').map((item) => item.trim()).filter(Boolean))];
  if (targets.length === 0 || targets.some((target) => !Object.hasOwn(SERVERS, target))) {
    throw new AnnounceError(`--to 要写发到哪：${Object.keys(SERVERS).join('、')}，多台用逗号分隔`);
  }
  if (targets.includes('dev') && targets.length > 1) {
    throw new AnnounceError('dev 和线上要分开发');
  }
  return targets;
}

/** 调一台服务器的代发接口；出错时说清楚是哪台、为什么 */
async function call(target, path, { method = 'GET', json, file } = {}) {
  const token = readTokens()[target];
  if (token === undefined) {
    throw new AnnounceError(`还没有 ${SERVERS[target].name} 的凭证，先运行 setup ${target}`);
  }
  const headers = { Authorization: `Bearer ${token}` };
  if (json !== undefined || file !== undefined) {
    headers['Content-Type'] = file?.contentType ?? 'application/json';
  }
  let response;
  try {
    response = await fetch(`${SERVERS[target].url}/v1/announcement-publisher${path}`, {
      method,
      headers,
      body: file?.body ?? (json === undefined ? undefined : JSON.stringify(json)),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new AnnounceError(`${SERVERS[target].name}连不上（${error.cause?.code ?? error.name}）`);
  }
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const details = body?.details === undefined ? '' : ` ${JSON.stringify(body.details)}`;
    throw Object.assign(new AnnounceError(`${SERVERS[target].name}返回 ${response.status}：${body?.message ?? '没有说明'}${details}`), { code: body?.code });
  }
  return body;
}

/** 把草稿里的视频图片传到一台服务器，返回请求里的 media */
function uploadMedia(target, draft, draftPath) {
  return mapMedia(draft.media, async (file) => {
    const { url } = await call(target, `/media?product=${draft.product}`, { method: 'POST', file: readMediaFile(draftPath, file) });
    return url;
  });
}

/** 草稿存在哪台：线上只存在美国 hub，dev 存在 dev hub */
const draftServer = (targets) => (targets.includes('dev') ? 'dev' : 'us');

/** 管理端里还没发的草稿 */
async function fetchDrafts(targets) {
  const { items } = await call(draftServer(targets), '/drafts?product=yadoa');
  return items;
}

/**
 * 存成管理端的草稿：视频图片每台各传一份，草稿只存一处。
 *
 * 用户改过的草稿，没带对看到的那一版的时间就存不进去：报错里写上现在的内容和怎么再存，不会没看过就盖掉。
 */
async function saveDraft(targets, draft, draftPath, seenUpdatedAt) {
  // 管理端里 dev 的代号也是 us
  const serverId = (target) => (target === 'dev' ? 'us' : target);
  const media = {};
  if (draft.media !== null) {
    for (const target of targets) {
      media[serverId(target)] = await uploadMedia(target, draft, draftPath);
    }
  }
  const { id, ...content } = draft;
  try {
    await call(draftServer(targets), `/drafts/${id}`, {
      method: 'POST',
      json: { ...content, targets: targets.map(serverId), trialIds: {}, media: draft.media === null ? null : media, seenUpdatedAt },
    });
  } catch (error) {
    const current = error.code === 'ANNOUNCEMENT_DRAFT_CONFLICT' ? (await fetchDrafts(targets)).find((item) => item.id === id) : undefined;
    throw current === undefined ? error : new AnnounceError(`${error.message}\n${describeConflict(current)}`);
  }
}

/** 挨台执行，一台失败不影响下一台；有失败时退出码为 1 */
async function forEachTarget(targets, run) {
  for (const target of targets) {
    try {
      console.log(`✓ ${SERVERS[target].name}：${await run(target)}`);
    } catch (error) {
      if (!(error instanceof AnnounceError)) {
        throw error;
      }
      console.error(`✗ ${error.message}`);
      process.exitCode = 1;
    }
  }
}

/** 生成一台服务器的凭证；已经有了就不动，要换先手动删掉那一项 */
function setup(target) {
  if (!Object.hasOwn(SERVERS, target ?? '')) {
    throw new AnnounceError(`要写哪台：${Object.keys(SERVERS).join('、')}`);
  }
  const tokens = readTokens();
  if (tokens[target] === undefined) {
    tokens[target] = randomBytes(32).toString('hex');
    mkdirSync(dirname(TOKENS_PATH), { recursive: true, mode: 0o700 });
    writeFileSync(`${TOKENS_PATH}.new`, `${JSON.stringify(tokens, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${TOKENS_PATH}.new`, TOKENS_PATH);
  }
  console.log(`ANNOUNCEMENT_PUBLISHER_TOKENS=${AGENT_NAME}:${createHash('sha256').update(tokens[target]).digest('hex')}`);
}

/** 读草稿；没写 id 时补一个写回去，这样重试时还是同一条，不会多发 */
function loadDraft(path) {
  if (path === undefined) {
    throw new AnnounceError('要写草稿文件');
  }
  if (!existsSync(path)) {
    throw new AnnounceError(`没有这个文件：${path}`);
  }
  const raw = readFileSync(path, 'utf8');
  const draft = parseDraft(raw);
  const value = JSON.parse(raw);
  if (value.id === undefined) {
    writeFileSync(path, `${JSON.stringify({ id: draft.id, ...value }, null, 2)}\n`);
  }
  return draft;
}

/** 把试发的结果记进草稿文件，正式发布时要用 */
function saveTrial(path, target, trial) {
  const value = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, `${JSON.stringify({ ...value, trials: { ...value.trials, [target]: trial } }, null, 2)}\n`);
}

/** 命令入口 */
async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { to: { type: 'string' }, code: { type: 'string' }, limit: { type: 'string', default: '10' }, seen: { type: 'string' } },
  });
  const [command, subject] = positionals;
  if (command === 'setup') {
    return setup(subject);
  }
  if (!['check', 'draft', 'drafts', 'trial', 'publish', 'list', 'stop'].includes(command)) {
    throw new AnnounceError(USAGE);
  }
  const targets = parseTargets(values.to);
  if (command === 'list') {
    return forEachTarget(targets, async (target) => {
      const { items } = await call(target, `?product=yadoa&limit=${Number(values.limit)}`);
      return items.length === 0 ? '还没有公告' : `\n${items.map((item) => describeSent(item)).join('\n')}`;
    });
  }
  if (command === 'drafts') {
    const items = await fetchDrafts(targets);
    console.log(items.length === 0 ? '没有草稿' : items.map((item) => `${item.id}  ${item.isByAgent ? 'Agent 写的' : '用户写的'}「${item.texts['zh-Hans']?.title || '没写标题'}」 ${formatTime(item.updatedAt)}改`).join('\n'));
    return;
  }
  if (command === 'stop') {
    if (!/^[0-9a-f-]{36}$/i.test(subject ?? '')) {
      throw new AnnounceError('要写公告 ID');
    }
    return forEachTarget(targets, async (target) => describeSent(await call(target, `/${subject}/stop`, { method: 'POST' })));
  }
  const draft = loadDraft(subject);
  if (command === 'draft') {
    await saveDraft(targets, draft, subject, values.seen ?? null);
    const host = targets.includes('dev') ? 'dev-console' : 'console';
    console.log(`${describeDraft(draft, [])}\n✓ 已存成草稿：https://${host}.yado1225.top/announcements`);
    return;
  }
  const code = await confirmCode(draft, subject, targets);
  if (command === 'check') {
    console.log(`${describeDraft(draft, targets.map((target) => SERVERS[target].name))}\n确认码：${code}`);
    return;
  }
  if (command === 'trial') {
    const tried = await contentCode(draft, subject);
    return forEachTarget(targets, async (target) => {
      const media = await uploadMedia(target, draft, subject);
      // 每次试发都是新的一条，不占正式那条的 ID；一天后由服务器结束
      const sent = await call(target, '', { method: 'POST', json: { ...draft, id: randomUUID(), media, isTrial: true } });
      saveTrial(subject, target, { id: sent.id, code: tried });
      return describeSent(sent);
    });
  }
  if (values.code !== code) {
    throw new AnnounceError('确认码对不上：内容、视频或发到哪改过了，重新 check、给用户看过再发');
  }
  const trials = JSON.parse(readFileSync(subject, 'utf8')).trials ?? {};
  const current = await contentCode(draft, subject);
  const untried = targets.filter((target) => trials[target]?.code !== current);
  if (untried.length > 0) {
    throw new AnnounceError(`${untried.map((target) => SERVERS[target].name).join('、')}还没试发过这份内容，先 trial、等用户在手机上看过再发`);
  }
  return forEachTarget(targets, async (target) => {
    // 视频用试发时传的那份：服务器要求正式发的和试发的一模一样
    const trial = await call(target, `/${trials[target].id}`);
    const sent = await call(target, '', { method: 'POST', json: { ...draft, media: trial.media, isTrial: false, trialId: trials[target].id } });
    // 同一 ID 重发时服务器返回原来那条，内容不会变；对不上说明这份草稿改过，用户看到的还是旧的。
    // 和试发那条比，不和草稿比：服务器会去掉文字首尾的空白。最低版本和结束时间试发后可以改，以草稿为准
    if (!isSameAnnouncement(sent, { ...trial, minVersion: draft.minVersion, endsAt: draft.endsAt })) {
      throw new AnnounceError(`${SERVERS[target].name}早就用这个 ID 发过另一份内容，这次没有生效。要换成新内容，先 stop 旧的那条，再删掉草稿里的 id，重新 check、trial`);
    }
    return describeSent(sent);
  });
}

try {
  await main();
} catch (error) {
  console.error(error instanceof AnnounceError ? error.message : error);
  process.exitCode = 1;
}
