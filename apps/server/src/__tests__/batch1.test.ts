import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { parseUserAgent, sanitizeNextPath } from '@aap/shared';
import { setupTestDb, teardownTestDb, sessionCookieFor } from './testkit.js';
import { getDb } from '../db/index.js';
import { apps, users } from '../db/schema.js';
import { createApp } from '../app.js';
import { config } from '../config/index.js';
import { _resetMasterKeyForTest, initMasterKey } from '../lib/cryptoSecrets.js';
import { canAccess, findApp, findEmptyRestrictedApps, getAcl, setAcl } from '../gateway/registry.js';
import { setSetting } from '../lib/settings.js';
import { confirmOrder } from '../lib/billing.js';
import { recomputeBalance } from '../lib/llm.js';
import { cookieOptions, cookiePath, isRequestSecure, setSecureCookie } from '../lib/session.js';
import { injectChrome, portalChromeJs } from '../gateway/staticApp.js';

let dir: string;
let server: http.Server;
let baseUrl: string;
let adminId: number;
let userId: number;
let adminCookie: string;
let userCookie: string;

beforeAll(async () => {
  ({ dir } = setupTestDb());
  const now = Date.now();
  const db = getDb();
  adminId = Number(
    db.insert(users).values({ kind: 'local', username: 'b1admin', name: 'Admin', role: 'admin', mfaEnabled: true, createdAt: now }).run().lastInsertRowid,
  );
  userId = Number(
    db.insert(users).values({ kind: 'local', username: 'b1user', name: 'Alice', role: 'user', createdAt: now }).run().lastInsertRowid,
  );
  adminCookie = sessionCookieFor(adminId);
  userCookie = sessionCookieFor(userId);
  const app = createApp();
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  teardownTestDb(dir);
});

describe('Batch 1: master.key 主密钥保护（fail-closed）', () => {
  it('ENOENT 原子创建 0600 密钥；文件损坏/截断时拒启且不覆盖原文件；宽权限自动收紧为 0600', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aap-mk-'));
    try {
      const keyFile = path.join(tmp, 'master.key');
      _resetMasterKeyForTest();
      const k1 = initMasterKey(tmp);
      expect(k1.length).toBe(32);
      expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);

      // 放宽权限到 0644 → 重载后自动收紧回 0600
      fs.chmodSync(keyFile, 0o644);
      _resetMasterKeyForTest();
      const k2 = initMasterKey(tmp);
      expect(k2.equals(k1)).toBe(true);
      expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);

      // 截断/损坏 → 必须抛错，且绝不覆盖磁盘内容
      fs.writeFileSync(keyFile, 'deadbeef\n', { mode: 0o600 });
      _resetMasterKeyForTest();
      expect(() => initMasterKey(tmp)).toThrow(/损坏|长度非法/);
      expect(fs.readFileSync(keyFile, 'utf8')).toBe('deadbeef\n');
    } finally {
      _resetMasterKeyForTest();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Batch 1: 审核解耦 & 空 restricted 拒绝越权', () => {
  it('空 restricted 对非归属者/非管理员拒绝访问；审核不传 visibility 保持原值；restricted 缺受众返回 400 ACL_EMPTY', async () => {
    const now = Date.now();
    getDb()
      .insert(apps)
      .values({
        id: 'empty-rest',
        name: 'EmptyRestricted',
        visibility: 'restricted',
        kind: 'html',
        ownerUserId: adminId,
        upstream: '',
        enabled: true,
        reviewStatus: 'none',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    setAcl('empty-rest', { allowGroupIds: [], allowUserIds: [] });

    const row = findApp('empty-rest')!;
    expect(canAccess(row, { id: userId, authState: 'full', role: 'user' })).toBe(false);
    expect(canAccess(row, { id: adminId, authState: 'full', role: 'admin' })).toBe(true);
    expect(findEmptyRestrictedApps().map((a) => a.id)).toContain('empty-rest');

    // 创建待审私有应用
    getDb()
      .insert(apps)
      .values({
        id: 'rev-app',
        name: 'ReviewApp',
        visibility: 'private',
        kind: 'package',
        ownerUserId: userId,
        upstream: '',
        enabled: true,
        reviewStatus: 'pending',
        submittedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // restricted 且空受众 → 400 ACL_EMPTY
    const badRes = await fetch(`${baseUrl}/api/admin/review/rev-app/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: adminCookie },
      body: JSON.stringify({ visibility: 'restricted', allowGroupIds: [], allowUserIds: [] }),
    });
    expect(badRes.status).toBe(400);
    expect(((await badRes.json()) as { error: { code: string } }).error.code).toBe('ACL_EMPTY');

    // 不传 visibility → 保持原 private（不再默认变 public）
    const keepRes = await fetch(`${baseUrl}/api/admin/review/rev-app/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: adminCookie },
      body: JSON.stringify({}),
    });
    expect(keepRes.status).toBe(200);
    expect(findApp('rev-app')!.visibility).toBe('private');

    // 重新置 pending，用 restricted + allowUserIds 审批通过并保存 ACL
    getDb().update(apps).set({ reviewStatus: 'pending' }).where(eq(apps.id, 'rev-app')).run();
    const okRes = await fetch(`${baseUrl}/api/admin/review/rev-app/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: adminCookie },
      body: JSON.stringify({ visibility: 'restricted', allowUserIds: [userId] }),
    });
    expect(okRes.status).toBe(200);
    expect(findApp('rev-app')!.visibility).toBe('restricted');
    expect(getAcl('rev-app').allowUserIds).toEqual([userId]);
    expect(findEmptyRestrictedApps().map((a) => a.id)).not.toContain('rev-app');
  });
});

describe('Batch 1: 充值报价统一与锁价', () => {
  it('GET /user/billing 返回 topupQuote；POST /user/topup 校验 expectedTokensPerFen 并在变动时返回 409 QUOTE_CHANGED', async () => {
    setSetting('TOPUP_TOKENS_PER_FEN', '1000');
    const bRes = await fetch(`${baseUrl}/api/user/billing`, { headers: { cookie: userCookie } });
    expect(bRes.status).toBe(200);
    const b = (await bRes.json()) as { topupQuote: { tokensPerFen: number; minFen: number } };
    expect(b.topupQuote).toEqual({ tokensPerFen: 1000, minFen: 100 });

    // 按当前报价下单 10 元（1000 分）→ 1,000,000 额度
    const okOrder = await fetch(`${baseUrl}/api/user/topup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: userCookie },
      body: JSON.stringify({ priceFen: 1000, expectedTokensPerFen: 1000 }),
    });
    expect(okOrder.status).toBe(200);
    const orderData = (await okOrder.json()) as { orderId: string; tokens: number };
    expect(orderData.tokens).toBe(1_000_000);

    // 管理员改单价为 500 → 客户端旧报价下单返回 409 QUOTE_CHANGED
    setSetting('TOPUP_TOKENS_PER_FEN', '500');
    const staleRes = await fetch(`${baseUrl}/api/user/topup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: userCookie },
      body: JSON.stringify({ priceFen: 1000, expectedTokensPerFen: 1000 }),
    });
    expect(staleRes.status).toBe(409);
    const staleBody = (await staleRes.json()) as { error: { code: string; details: { tokensPerFen: number } } };
    expect(staleBody.error.code).toBe('QUOTE_CHANGED');
    expect(staleBody.error.details.tokensPerFen).toBe(500);

    // 确认旧订单 → 按下单时锁死的 1,000,000 入账，不受后改单价影响
    confirmOrder(orderData.orderId, adminId);
    expect(recomputeBalance(userId)).toBe(1_000_000);
  });
});

describe('Batch 1: Logout CSRF 修复与悬浮条上下文', () => {
  it('GET /api/auth/logout 返回 404；POST /api/auth/logout 正常退出；chrome-context 返回余额与应用', async () => {
    const getLo = await fetch(`${baseUrl}/api/auth/logout`, { headers: { cookie: userCookie } });
    expect(getLo.status).toBe(404);

    // 登录态拉取 chrome-context
    const ctxRes = await fetch(`${baseUrl}/api/portal/chrome-context`, { headers: { cookie: userCookie } });
    expect(ctxRes.status).toBe(200);
    const ctx = (await ctxRes.json()) as { user: { name: string } | null; tokenBalance: number; lowBalance: boolean };
    expect(ctx.user?.name).toBe('Alice');
    expect(ctx.tokenBalance).toBe(1_000_000);
    expect(ctx.lowBalance).toBe(false);

    // 未登录拉取 chrome-context
    const anonRes = await fetch(`${baseUrl}/api/portal/chrome-context`);
    expect(((await anonRes.json()) as { user: unknown }).user).toBeNull();

    // portalChromeJs 体积 < 4KB、走 POST logout 且用 __aapNativeFetch 绕过反代猴补丁
    const js = portalChromeJs();
    expect(Buffer.byteLength(js, 'utf8')).toBeLessThan(4096);
    expect(js).toContain("method:'POST'");
    expect(js).toContain('window.__aapNativeFetch');
    // 默认收起为悬浮球、点击展开；悬浮条不再渲染额度（额度到个人中心查看）
    expect(js).toContain("'aap-chrome-ball'");
    expect(js).toContain('#aap-chrome.on{display:flex}');
    expect(js).not.toContain('tokenBalance');
    expect(js).not.toContain('额度');
    expect(injectChrome('<html><body>hi</body></html>', 'demo')).toContain('data-aap-base=');
    // 幂等与防误判：内联脚本里的 "/portal-chrome.js" 和 "</body>" 字面量不得阻断或错位注入
    const withInline = '<html><head><script>var s="/portal-chrome.js",t="</body>";</script></head><body>ok</body></html>';
    const injectedOnce = injectChrome(withInline, 'demo', '/app/ai-app-portal');
    expect(injectedOnce).toContain(
      'ok<script src="/app/ai-app-portal/portal-chrome.js" data-aap-app="demo" data-aap-base="/app/ai-app-portal" defer></script></body>',
    );
    expect(injectChrome(injectedOnce, 'demo', '/app/ai-app-portal')).toBe(injectedOnce);

    // 反代上游 HTML 注入的 routeFix 绝不可豁免 /api/auth/（防劫持上游应用自身的 /api/auth/* 身份接口），
    // 且 routeFix 中的 "/portal-chrome.js" 字面量不得抑制悬浮条 <script src="/portal-chrome.js"> 注入
    const mockUp = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head></head><body>ok</body></html>');
    });
    await new Promise<void>((r) => mockUp.listen(0, '127.0.0.1', r));
    try {
      const upPort = (mockUp.address() as { port: number }).port;
      const now = Date.now();
      getDb()
        .insert(apps)
        .values({
          id: 'up-auth-test',
          name: 'UpstreamAuthTest',
          visibility: 'login',
          kind: 'upstream',
          upstream: `http://127.0.0.1:${upPort}`,
          passUser: true,
          enabled: true,
          reviewStatus: 'none',
          createdAt: now,
          updatedAt: now,
        })
        .run();
      const proxied = await fetch(`${baseUrl}/app/up-auth-test/`, { headers: { cookie: userCookie } });
      expect(proxied.status).toBe(200);
      const html = await proxied.text();
      expect(html).toContain('window.__aapNativeFetch');
      expect(html).not.toContain('/api/auth/');
      expect(html).toContain('<script src="/portal-chrome.js" data-aap-app="up-auth-test" data-aap-base="" defer></script>');
    } finally {
      mockUp.closeAllConnections();
      await new Promise<void>((r) => mockUp.close(() => r()));
    }

    // POST /api/auth/logout 正常退出
    const tempCookie = sessionCookieFor(userId);
    const postLo = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { origin: baseUrl, cookie: tempCookie },
    });
    expect(postLo.status).toBe(200);
    const afterLo = await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: tempCookie } });
    expect(afterLo.status).toBe(401);
  });
});

describe('Batch 1: Cookie Secure 自适应与 Path 隔离 + 共享工具函数', () => {
  it('局域网 HTTP 无 Secure；HTTPS/反代下有 Secure；gatewayPrefix 隔离 Cookie Path', () => {
    setSecureCookie(null);
    const origTrust = config.trustProxy;
    const origPrefix = config.gatewayPrefix;
    try {
      (config as { trustProxy: boolean }).trustProxy = false;
      (config as { gatewayPrefix: string | null }).gatewayPrefix = null;
      expect(isRequestSecure({ secure: false, protocol: 'http' })).toBe(false);
      expect(cookieOptions({ secure: false, protocol: 'http' }).secure).toBeUndefined();
      expect(cookiePath()).toBe('/');

      expect(isRequestSecure({ secure: true, protocol: 'https' })).toBe(true);
      expect(cookieOptions({ secure: true, protocol: 'https' }).secure).toBe(true);

      (config as { trustProxy: boolean }).trustProxy = true;
      expect(isRequestSecure({ secure: false, protocol: 'https' })).toBe(true);
      expect(isRequestSecure({ secure: false, protocol: 'http' })).toBe(false);

      (config as { gatewayPrefix: string | null }).gatewayPrefix = '/app/portal';
      expect(cookiePath()).toBe('/app/portal');
      expect(cookieOptions({ secure: false, protocol: 'http' }).path).toBe('/app/portal');
    } finally {
      (config as { trustProxy: boolean }).trustProxy = origTrust;
      (config as { gatewayPrefix: string | null }).gatewayPrefix = origPrefix;
    }
  });

  it('sanitizeNextPath 拒绝外部/异常路径并放行站内白名单；parseUserAgent 解析常见浏览器', () => {
    expect(sanitizeNextPath('/app/demo/')).toBe('/app/demo/');
    expect(sanitizeNextPath('/run/tool?x=1')).toBe('/run/tool?x=1');
    expect(sanitizeNextPath('/account?tab=myapps')).toBe('/account?tab=myapps');
    expect(sanitizeNextPath('/agent-publish')).toBe('/agent-publish');
    expect(sanitizeNextPath('//evil.com')).toBeNull();
    expect(sanitizeNextPath('/\\evil.com')).toBeNull();
    expect(sanitizeNextPath('https://evil.com')).toBeNull();
    expect(sanitizeNextPath('/login')).toBeNull();
    expect(sanitizeNextPath('/app/../admin')).toBeNull();
    expect(sanitizeNextPath('/app/a\r\nb')).toBeNull();

    expect(parseUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36')).toBe('Chrome 131 · macOS');
    expect(parseUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0')).toBe('Edge 130 · Windows');
    expect(parseUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile/15E148 Safari/604.1')).toBe('Safari 18 · iPhone');
    expect(parseUserAgent('')).toBe('未知设备');
  });
});
