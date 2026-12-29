/** 公告和草稿的发布人标识：管理员是 Logto 用户 ID，agent 代发的是 `agent:<名字>`（Logto 用户 ID 里没有冒号，不会混）。 */

/** agent 的前缀 */
const AGENT_PREFIX = 'agent:';

/** agent 名字对应的发布人标识 */
export function agentAuthor(name: string): string {
  return AGENT_PREFIX + name;
}

/** 是不是 agent */
export function isAgentAuthor(author: string): boolean {
  return author.startsWith(AGENT_PREFIX);
}
