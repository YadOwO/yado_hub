/**
 * 应用组装。
 *
 * modules/ 下每个功能一个文件夹（feedback……），用户端路由挂在 /v1/<功能> 下，产品代号作为路径参数；
 * 管理端路由统一经 modules/admin 挂在 /v1/admin 下。功能之间不互相引用（汇总各功能的 modules/admin、
 * modules/account 除外），需要复用的逻辑下沉到 shared/。
 */
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';

import { splitCommaSeparated } from './config/comma-separated.js';
import { env } from './config/env.js';
import { pingDb } from './db/index.js';
import accountRoutes from './modules/account/routes.js';
import adminRoutes from './modules/admin/index.js';
import agentRoutes from './modules/agents/routes.js';
import announcementPublisherRoutes from './modules/announcements/publisher-routes.js';
import announcementRoutes from './modules/announcements/routes.js';
import exchangeRatesRoutes from './modules/exchange-rates/routes.js';
import feedbackRoutes from './modules/feedback/routes.js';
import linksRoutes from './modules/links/routes.js';
import profileRoutes from './modules/profile/routes.js';
import skinRoutes from './modules/skins/routes.js';
import { handleError } from './shared/errors.js';
import { createApp } from './shared/openapi.js';

/** 服务主应用，统一装配跨域、错误处理与各功能路由 */
const app = createApp();

const requestLogger = logger();
// Mac 上的 agentd 每分钟来问一次指令，成功的请求不记日志，免得把其他日志挤掉；出错的照记
app.use('*', async (c, next) => {
  if (!c.req.path.startsWith('/v1/agents/')) {
    return requestLogger(c, next);
  }
  await next();
  if (c.res.status >= 400) {
    console.log(`--> ${c.req.method} ${c.req.path} ${c.res.status}`);
  }
});
app.use(
  '*',
  cors({
    origin: env.CORS_ORIGINS === '*' ? '*' : splitCommaSeparated(env.CORS_ORIGINS),
    allowMethods: ['GET', 'POST', 'OPTIONS'],
    allowHeaders: ['Authorization', 'Content-Type'],
    maxAge: 86_400,
  }),
);

app.onError(handleError);

/**
 * 健康检查：供反向代理与监控使用，不需要鉴权。
 * 数据库不通不算不健康，只在 db 字段中体现，避免部署脚本因此判定失败。
 */
app.get('/health', async (c) => {
  return c.json(
    {
      status: 'ok',
      db: (await pingDb()) ? 'up' : 'down',
      time: new Date().toISOString(),
    },
    200,
  );
});

// 声明 Bearer 认证方式，供 OpenAPI 文档与客户端代码生成使用。
// 业务路由通过 security: [{ Bearer: [] }] 引用它。
app.openAPIRegistry.registerComponent('securitySchemes', 'Bearer', {
  type: 'http',
  scheme: 'bearer',
  bearerFormat: 'JWT',
});

// 鉴权挂在各路由的 middleware 字段上，不在此处用 app.use。
app.route('/v1/feedback', feedbackRoutes);
// 数据联动：用户授权后，hub 用机器凭证向来源产品后端要汇总数
app.route('/v1/links', linksRoutes);
// 注销账号：hub 统一编排，删完 hub 与各下游服务的数据后删除 Logto 用户
app.route('/v1/account', accountRoutes);
// 个人资料：换头像、改昵称，大陆服务器先过内容审核再写进 Logto；注销时由 account 删掉头像与审核记录
app.route('/v1/profile', profileRoutes);
// 汇率：公开数据，不需要登录（离线模式的用户也要记外币账）
app.route('/v1/exchange-rates', exchangeRatesRoutes);
// 公告：没登录也能收到（只有发给所有人的），登录后走 /mine、记看过没有、领礼物
app.route('/v1/announcements', announcementRoutes);
// 皮肤（节日装饰）：公开数据，不需要登录，管理端在 /v1/admin/skins
app.route('/v1/skins', skinRoutes);
// agent 代发公告：用单独的机器凭证，只能发、停用、看总数
app.route('/v1/announcement-publisher', announcementPublisherRoutes);
// agent 同步接口用机器凭证鉴权，只给 Mac 上的 agentd 用；管理端在 /v1/admin/agents
app.route('/v1/agents', agentRoutes);
app.route('/v1/admin', adminRoutes);

/**
 * OpenAPI 文档。
 * iOS 客户端由此文件生成网络层代码，避免手写请求与模型。
 */
app.doc('/openapi.json', {
  openapi: '3.0.0',
  info: {
    title: 'yado Hub API',
    version: '0.1.0',
    description: '芽豆系列产品共用的通用业务接口',
  },
});

export default app;
