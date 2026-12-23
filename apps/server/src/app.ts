/**
 * Express 应用装配（与监听分离，便于测试）。
 * 中间件顺序约定（移植自参考实现并保留其理由）：
 *  - 代理流量（/app/...）绝不走 express.json——请求体被消费后流式转发拿到空 body，
 *    SSE/WS/POST 全挂（W5 挂代理路由时沿用此约束）。
 *  - CSRF Origin 校验只挂 /api 的写方法（W2）。
 */
import fs from 'node:fs';
import path from 'node:path';
import express, { type Express } from 'express';
import cookieParser from 'cookie-parser';
import { type AapConfig, config } from './config/index.js';
import './types.js';
import { applySecurityHeaders } from './lib/securityHeaders.js';
import { getClientIp } from './lib/security.js';
import { sessionMiddleware, forceFlowGate } from './lib/session.js';
import { requestBase, rewriteSpaIndexHtml } from './lib/gatewayPrefix.js';
import { csrfOriginCheck } from './lib/csrf.js';
import { healthRouter } from './routes/health.js';
import { portalRouter } from './routes/portal.js';
import { authRouter } from './routes/auth.js';
import { mfaRouter } from './routes/mfa.js';
import { appsRouter } from './routes/apps.js';
import { adminAppsRouter } from './routes/adminApps.js';
import { adminTlsRouter } from './routes/adminTls.js';
import { userRouter } from './routes/user.js';
import { adminRouter } from './routes/admin.js';
import { guideRouter } from './routes/guide.js';
import { portalChromeJs } from './gateway/staticApp.js';
import { appsRunRouter } from './routes/appsRun.js';
import { aapRouter } from './routes/aap.js';
import { mcpRouter } from './routes/mcp.js';
import { llmGatewayRouter } from './routes/llmGateway.js';
import { adminLlmRouter } from './routes/adminLlm.js';
import { adminBillingRouter } from './routes/adminBilling.js';
import { gatewayRouter } from './gateway/proxy.js';
import { acmeChallengeResponse } from './gateway/tls.js';
import { getSettingBool, getSetting } from './lib/settings.js';
import { HttpError, toBody } from './lib/httpError.js';


export function createApp(cfg: AapConfig = config): Express {
  const app = express();
  app.disable('x-powered-by');
  // TRUST_PROXY 语义（参考实现）：无前置代理置 false，防伪造 XFF 绕过封禁；
  // 有前置代理置 1，只信第一跳。
  app.set('trust proxy', cfg.trustProxy ? 1 : false);

  applySecurityHeaders(app);
  app.use(cookieParser());

  // 真实客户端 IP（封禁/PoW/审计/限流全部依赖）
  app.use((req, _res, next) => {
    req.clientIp = getClientIp(req);
    next();
  });

  // 会话装载（cookie → sessions 表 → req.user）
  app.use(sessionMiddleware);

  // /api 下的 JSON body 与 CSRF Origin 校验；/app 代理路径不经过这里（W5 起独立挂载）。
  // 大包体路径（.neon-aap 上传 / MCP 直推）不在全局解析：由路由内在鉴权之后用 15mb 解析器处理，
  // 避免匿名 15MB JSON 解析 DoS 面（渗透测试排除项之一）
  const LARGE_BODY_PATHS = new Set([
    '/api/admin/apps/package',
    '/api/admin/apps/package/preview',
    '/api/apps/submit',
    '/api/mcp',
  ]);
  app.use('/api', (req, res, next) => {
    const p = (req.originalUrl ?? req.url).split('?')[0]!;
    if (LARGE_BODY_PATHS.has(p)) return next();
    express.json({ limit: '1mb' })(req, res, next);
  });

  app.use('/api', csrfOriginCheck);

  // 强制流程门禁（F3/A3）：mustChangePassword / admin 未绑 MFA 的会话，
  // 除白名单（me/logout/change-password/mfa/step-up/bootstrap）外一律 403
  app.use('/api', forceFlowGate);

  // ACME HTTP-01 挑战应答（80/HTTP 端口直达本服务或反代转发均可）
  app.get('/.well-known/acme-challenge/:token', (req, res) => {
    const ka = acmeChallengeResponse(String(req.params.token));
    if (ka) {
      res.type('text/plain').send(ka);
      return;
    }
    res.status(404).end();
  });

  // HTTP → HTTPS 跳转开关（B3；默认关，ACME 挑战已在上方处理）
  app.use((req, res, next) => {
    const exempt = req.path.startsWith('/.well-known/acme-challenge/') || req.path === '/api/health';
    if (getSettingBool('HTTPS_REDIRECT', false) && !exempt) {
      const proto = req.protocol;
      if (proto === 'http') {
        const hostname = (req.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
        // 平台内部调用（沙箱 runner 的 egress / LLM 代理、FPK 统一网关）走 loopback
        // Host：重定向到公网域名会让 urllib/undici 跟随 302 并把 POST 降级为 GET，
        // 打挂所有沙箱出站（ip-analyzer 实测）。豁免判断只读 Host，不回显（P2-11
        // 的禁令约束的是「跳转目标」，targetHost 逻辑保持不变）。
        if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1') {
          next();
          return;
        }
        // Host 白名单（P2-11）：跳转目标只认配置域名，不反射请求 Host——
        // 直达源 IP 场景可被利用做钓鱼/缓存投毒。ACME_DOMAIN 未配置时退回
        // Host 回显（纯门户模式无已知域名，保持旧行为）。
        const host = (req.headers.host ?? '').replace(/:\d+$/, '');
        const domain = (getSetting('ACME_DOMAIN') ?? '').trim().toLowerCase();
        const targetHost = domain && host.toLowerCase() !== domain ? domain : host;
        res.redirect(302, `https://${targetHost}${req.originalUrl}`);
        return;
      }
    }
    next();
  });

  app.use('/api', healthRouter);
  app.use('/api', portalRouter);
  app.use('/api', authRouter);
  app.use('/api', mfaRouter);
  app.use('/api', appsRouter);
  app.use('/api', adminAppsRouter);
  app.use('/api', adminTlsRouter);
  app.use('/api', userRouter);
  app.use('/api', adminRouter);
  app.use('/api', guideRouter);
  app.use('/api', adminLlmRouter);
  app.use('/api', adminBillingRouter);
  app.use('/api', appsRunRouter);
  app.use('/api/aap', aapRouter);
  app.use('/api', mcpRouter);

  // 应用网关（B1）：/app/<id>/ 路径反代。必须在 SPA 兜底之前挂载；
  // 不经过 express.json（流式 body 保真），CSRF 不适用（仅 /api 挂载）。
  // 统一页面元素脚本（P3）：被注入到所有门户代理/托管的 HTML 应用
  app.get('/portal-chrome.js', (_req, res) => {
    res.type('text/javascript; charset=utf-8').send(portalChromeJs());
  });

  // LLM 网关（M2，C1）：/v1/* OpenAI 兼容端点，独立于 /api（SDK 直连，无 cookie/CSRF）
  app.use('/v1', express.json({ limit: '2mb' }));
  app.use(llmGatewayRouter);

  app.use(gatewayRouter);

  // 未知 API 一律 JSON 404（避免 SPA 兜底吞掉打错的接口）
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: '接口不存在' } });
  });

  // 生产托管前端构建产物 + SPA 兜底（目录不存在则跳过——开发时由 Vite 提供）
  const webIndex = cfg.webDist ? path.join(cfg.webDist, 'index.html') : null;
  if (cfg.webDist && webIndex && fs.existsSync(webIndex)) {
    const rawIndexHtml = fs.readFileSync(webIndex, 'utf8');
    app.use(express.static(cfg.webDist, { index: false }));
    app.get('*', (req, res) => {
      const base = requestBase(req);
      if (!base) {
        res.sendFile(webIndex);
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.type('text/html; charset=utf-8').send(rewriteSpaIndexHtml(rawIndexHtml, base));
    });
  }

  // 全局错误处理：JSON 错误契约 { error: { code, message } }；不向客户端泄漏堆栈
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (typeof err === 'object' && err !== null && 'type' in err && (err as { type?: string }).type === 'entity.parse.failed') {
      res.status(400).json({ error: { code: 'BAD_JSON', message: '请求体不是合法 JSON' } });
      return;
    }
    if (err instanceof HttpError) {
      const { status, body } = toBody(err);
      res.status(status).json(body);
      return;
    }
    console.error('[server] unhandled error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: { code: 'INTERNAL', message: '服务器内部错误' } });
    } else {
      res.end();
    }
  });

  return app;
}
