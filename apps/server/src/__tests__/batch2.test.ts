import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { WebSocketServer, WebSocket } from 'ws';
import { TRUST_COOKIE } from '@aap/shared';
import { setupTestDb, teardownTestDb, sessionCookieFor } from './testkit.js';
import { getDb, getSqlite } from '../db/index.js';
import { apps, browserTrusts, sessions, users } from '../db/schema.js';
import { createApp } from '../app.js';
import { handleUpgrade } from '../gateway/wsproxy.js';
import { writeLocalCredentials } from '../lib/bootstrap.js';
import { setSetting } from '../lib/settings.js';
import { evaluateAndIssueTrust, recoverSessionFromTrust } from '../lib/browserTrust.js';
import { hashToken, revokeAllUserSessionsAndTrust } from '../lib/session.js';
import { confirmTotp, enrollTotp } from '../lib/mfa.js';

let dir: string;
let server: http.Server;
let upServer: http.Server;
let wss: WebSocketServer;
let baseUrl: string;
let gwPort: number;
let upPort: number;
let adminId: number;
let userId: number;
let mfaUserId: number;
let adminCookie: string;

const DAY_MS = 86_400_000;

function extractCookies(res: Response): Record<string, { value: string; raw: string }> {
  const out: Record<string, { value: string; raw: string }> = {};
  const list = res.headers.getSetCookie?.() ?? [];
  for (const raw of list) {
    const first = raw.split(';')[0] ?? '';
    const idx = first.indexOf('=');
    if (idx > 0) {
      out[first.slice(0, idx).trim()] = { value: first.slice(idx + 1).trim(), raw };
    }
  }
  return out;
}

function makeMockReqRes(opts?: { cookies?: Record<string, string>; headers?: Record<string, string>; ip?: string }) {
  const setCookies: Record<string, { value: string; options: Record<string, unknown> }> = {};
  const cleared: string[] = [];
  const req = {
    cookies: opts?.cookies ?? {},
    headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/131.0.0.0 Safari/537.36', ...(opts?.headers ?? {}) },
    clientIp: opts?.ip ?? '10.0.0.5',
    secure: false,
    protocol: 'http',
  } as unknown as import('express').Request;
  const res = {
    cookie: (name: string, value: string, options: Record<string, unknown>) => {
      setCookies[name] = { value, options };
    },
    clearCookie: (name: string) => {
      cleared.push(name);
    },
  } as unknown as import('express').Response;
  return { req, res, setCookies, cleared };
}

beforeAll(async () => {
  ({ dir } = setupTestDb());
  const now = Date.now();
  const db = getDb();

  adminId = Number(
    db.insert(users).values({ kind: 'local', username: 'b2admin', name: 'B2Admin', role: 'admin', mfaEnabled: true, createdAt: now }).run().lastInsertRowid,
  );
  await writeLocalCredentials(adminId, 'AdminPass123!');

  userId = Number(
    db.insert(users).values({ kind: 'local', username: 'b2user', name: 'B2User', role: 'user', mfaEnabled: false, createdAt: now }).run().lastInsertRowid,
  );
  await writeLocalCredentials(userId, 'UserPass123!');

  mfaUserId = Number(
    db.insert(users).values({ kind: 'local', username: 'b2mfa', name: 'B2Mfa', role: 'user', mfaEnabled: false, createdAt: now }).run().lastInsertRowid,
  );
  await writeLocalCredentials(mfaUserId, 'MfaPass123!');

  adminCookie = sessionCookieFor(adminId);

  // 上游 WS 回声桩
  upServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>ok</body></html>');
  });
  wss = new WebSocketServer({ server: upServer });
  wss.on('connection', (ws) => {
    ws.on('message', (msg) => ws.send(`echo:${msg.toString()}`));
  });
  await new Promise<void>((resolve) => upServer.listen(0, '127.0.0.1', resolve));
  upPort = (upServer.address() as { port: number }).port;

  db.insert(apps)
    .values({
      id: 'b2ws',
      name: 'B2WS',
      visibility: 'login',
      kind: 'upstream',
      ownerUserId: adminId,
      upstream: `http://127.0.0.1:${upPort}`,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    })
    .run();

  const app = createApp();
  server = http.createServer(app);
  server.on('upgrade', handleUpgrade);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  gwPort = (server.address() as { port: number }).port;
  baseUrl = `http://127.0.0.1:${gwPort}`;
});

afterAll(async () => {
  wss.close();
  await new Promise<void>((resolve) => upServer.close(() => resolve()));
  await new Promise<void>((resolve) => server.close(() => resolve()));
  teardownTestDb(dir);
});

describe('Batch 2: 渐进式自动信任时间线、并发宽限与步升隔离', () => {
  it('默认关闭 AUTO_TRUST_ENABLED 不签发信任；开启后 1d → 7d → 30d 进阶、7d 闲置失效、管理员上限封顶', () => {
    setSetting('AUTO_TRUST_ENABLED', 'false');
    const userObj = { id: userId, kind: 'local', role: 'user', status: 'active' };
    const t0 = 1_700_000_000_000;

    // 开关关闭：不发信任
    const off = makeMockReqRes();
    expect(evaluateAndIssueTrust(off.req, off.res, userObj, t0)).toBeNull();
    expect(off.setCookies[TRUST_COOKIE]).toBeUndefined();

    // 开启开关
    setSetting('AUTO_TRUST_ENABLED', 'true');
    setSetting('AUTO_TRUST_IDLE_DAYS', '7');
    setSetting('AUTO_TRUST_MAX_DAYS', '30');
    setSetting('AUTO_TRUST_ADMIN_MAX_DAYS', '1');

    // 第 1 次登录 → tier 1 (1d)
    const m1 = makeMockReqRes();
    const tid1 = evaluateAndIssueTrust(m1.req, m1.res, userObj, t0);
    expect(tid1).not.toBeNull();
    const tok1 = m1.setCookies[TRUST_COOKIE]!.value;
    expect(m1.setCookies[TRUST_COOKIE]!.options.path).toBe('/api/auth');
    let row = getDb().select().from(browserTrusts).where(eq(browserTrusts.id, tid1!)).get()!;
    expect(row.tier).toBe(1);
    expect(row.maxExpiresAt - t0).toBe(1 * DAY_MS);

    // 第 2 次登录（20h 后，在 7 天内）→ tier 2 (7d)
    const t1 = t0 + 20 * 3600_000;
    const m2 = makeMockReqRes({ cookies: { [TRUST_COOKIE]: tok1 } });
    const tid2 = evaluateAndIssueTrust(m2.req, m2.res, userObj, t1);
    expect(tid2).toBe(tid1);
    const tok2 = m2.setCookies[TRUST_COOKIE]!.value;
    row = getDb().select().from(browserTrusts).where(eq(browserTrusts.id, tid1!)).get()!;
    expect(row.tier).toBe(2);
    expect(row.maxExpiresAt - t1).toBe(7 * DAY_MS);

    // 第 3 次登录（第 3 天，在 14 天内）→ tier 3 (30d max, 7d idle)
    const t2 = t1 + 2 * DAY_MS;
    const m3 = makeMockReqRes({ cookies: { [TRUST_COOKIE]: tok2 } });
    evaluateAndIssueTrust(m3.req, m3.res, userObj, t2);
    const tok3 = m3.setCookies[TRUST_COOKIE]!.value;
    row = getDb().select().from(browserTrusts).where(eq(browserTrusts.id, tid1!)).get()!;
    expect(row.tier).toBe(3);
    expect(row.maxExpiresAt - t2).toBe(30 * DAY_MS);
    expect(row.idleExpiresAt - t2).toBe(7 * DAY_MS);

    // 后台轮询带 X-AAP-Background: 1 不延长闲置期
    const tBg = t2 + 2 * DAY_MS;
    const mBg = makeMockReqRes({ cookies: { [TRUST_COOKIE]: tok3 }, headers: { 'x-aap-background': '1' } });
    const bgRec = recoverSessionFromTrust(mBg.req, mBg.res, tBg);
    expect(bgRec.ok).toBe(true);
    const tokBg = mBg.setCookies[TRUST_COOKIE]!.value;
    row = getDb().select().from(browserTrusts).where(eq(browserTrusts.id, tid1!)).get()!;
    expect(row.idleExpiresAt).toBe(t2 + 7 * DAY_MS); // 未延长

    // 真实恢复（5 天后，仍未超过 7d 闲置）→ 恢复成功，延长闲置期，且 stepUpUntil 恒为 null
    const tRec = t2 + 5 * DAY_MS;
    const mRec = makeMockReqRes({ cookies: { [TRUST_COOKIE]: tokBg } });
    const rec = recoverSessionFromTrust(mRec.req, mRec.res, tRec);
    expect(rec.ok).toBe(true);
    if (!rec.ok) throw new Error('expected ok');
    const sessRow = getDb().select().from(sessions).where(eq(sessions.tokenHash, hashToken(rec.sessionToken))).get()!;
    expect(sessRow.stepUpUntil).toBeNull();
    const tokAfterRot = mRec.setCookies[TRUST_COOKIE]!.value;

    // 15 秒并发宽限期：另一标签拿旧 tokBg 在 5 秒后并发恢复 → 成功不互踢！
    const mTab2 = makeMockReqRes({ cookies: { [TRUST_COOKIE]: tokBg } });
    const tab2Rec = recoverSessionFromTrust(mTab2.req, mTab2.res, tRec + 5_000);
    expect(tab2Rec.ok).toBe(true);
    if (tab2Rec.ok) expect(tab2Rec.graceHit).toBe(true);

    // 超过 15 秒再次拿旧 tokBg 恢复 → 疑似重放，当场吊销信任链与关联会话！
    const mReplay = makeMockReqRes({ cookies: { [TRUST_COOKIE]: tokBg } });
    const rep = recoverSessionFromTrust(mReplay.req, mReplay.res, tRec + 20_000);
    expect(rep.ok).toBe(false);
    if (!rep.ok) expect(rep.reason).toBe('replay_detected');
    expect(getDb().select().from(browserTrusts).where(eq(browserTrusts.id, tid1!)).get()).toBeUndefined();
    // 刚签发的新 token 也随整链作废
    const mDead = makeMockReqRes({ cookies: { [TRUST_COOKIE]: tokAfterRot } });
    expect(recoverSessionFromTrust(mDead.req, mDead.res, tRec + 21_000).ok).toBe(false);

    // 管理员账号上限封顶 AUTO_TRUST_ADMIN_MAX_DAYS=1（即使登录 3 次仍封顶 1 天）
    const adminObj = { id: adminId, kind: 'local', role: 'admin', status: 'active' };
    let aTok = '';
    let aTid: number | null = null;
    for (let i = 0; i < 3; i++) {
      const m = makeMockReqRes({ cookies: aTok ? { [TRUST_COOKIE]: aTok } : {} });
      aTid = evaluateAndIssueTrust(m.req, m.res, adminObj, t0 + i * 3600_000);
      aTok = m.setCookies[TRUST_COOKIE]!.value;
    }
    const adminRow = getDb().select().from(browserTrusts).where(eq(browserTrusts.id, aTid!)).get()!;
    expect(adminRow.maxExpiresAt - (t0 + 2 * 3600_000)).toBe(1 * DAY_MS);

    // 超过 7 天闲置即失效
    const idleM1 = makeMockReqRes();
    const idleTid = evaluateAndIssueTrust(idleM1.req, idleM1.res, userObj, t0);
    const idleTok = idleM1.setCookies[TRUST_COOKIE]!.value;
    const idleM2 = makeMockReqRes({ cookies: { [TRUST_COOKIE]: idleTok } });
    const expRes = recoverSessionFromTrust(idleM2.req, idleM2.res, t0 + 8 * DAY_MS);
    expect(expRes.ok).toBe(false);
    expect(getDb().select().from(browserTrusts).where(eq(browserTrusts.id, idleTid!)).get()).toBeUndefined();
  });
});

describe('Batch 2: 待验证短会话 + MFA 升格轮换 Token + 退出连根清信任 + ?next= 直达恢复', () => {
  it('登录→退出连根销毁信任；无感恢复后步升拦截；直达 /app/<id>/ 按 HTML 导航触发恢复或 /login?next=', async () => {
    setSetting('AUTO_TRUST_ENABLED', 'true');

    // 正常登录获得 aap_sid 与 aap_trust
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ username: 'b2user', password: 'UserPass123!' }),
    });
    expect(loginRes.status).toBe(200);
    const ck = extractCookies(loginRes);
    expect(ck.aap_sid?.value).toBeTruthy();
    expect(ck[TRUST_COOKIE]?.value).toBeTruthy();

    // 模拟 aap_sid 过期，仅带 aap_trust 调用 POST /api/auth/recover → 无感恢复成功且 stepUpUntil = null
    const recRes = await fetch(`${baseUrl}/api/auth/recover`, {
      method: 'POST',
      headers: { origin: baseUrl, cookie: `${TRUST_COOKIE}=${ck[TRUST_COOKIE]!.value}` },
    });
    expect(recRes.status).toBe(200);
    const recInfo = (await recRes.json()) as { stepUpUntil: number | null };
    expect(recInfo.stepUpUntil).toBeNull();
    const recCk = extractCookies(recRes);
    const newSid = recCk.aap_sid!.value;
    const newTrust = recCk[TRUST_COOKIE]!.value;

    // 恢复出来的会话调敏感步升接口（换绑邮箱）→ 403 STEP_UP_REQUIRED
    const stepUpCheck = await fetch(`${baseUrl}/api/user/email/change/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: `aap_sid=${newSid}` },
      body: JSON.stringify({ newEmail: 'new@example.com' }),
    });
    expect(stepUpCheck.status).toBe(403);
    expect(((await stepUpCheck.json()) as { error: { code: string } }).error.code).toBe('STEP_UP_REQUIRED');

    // 网关直达链接（带 Accept: text/html）：未登录带 AUTO_TRUST_ENABLED=true → 302 到 /api/auth/recover?next=...
    const navRes = await fetch(`${baseUrl}/app/b2ws/`, {
      headers: { accept: 'text/html' },
      redirect: 'manual',
    });
    expect(navRes.status).toBe(302);
    expect(navRes.headers.get('location')).toBe('/api/auth/recover?next=%2Fapp%2Fb2ws%2F');

    // GET /api/auth/recover?next=/app/b2ws/ 带信任 Cookie → 302 直达 /app/b2ws/ 并重种 aap_sid
    const bounceRes = await fetch(`${baseUrl}/api/auth/recover?next=%2Fapp%2Fb2ws%2F`, {
      headers: { cookie: `${TRUST_COOKIE}=${newTrust}` },
      redirect: 'manual',
    });
    expect(bounceRes.status).toBe(302);
    expect(bounceRes.headers.get('location')).toBe('/app/b2ws/');
    const bounceCk = extractCookies(bounceRes);
    expect(bounceCk.aap_sid?.value).toBeTruthy();
    const finalTrust = bounceCk[TRUST_COOKIE]!.value;

    // 恶意外部 ?next= 被 sanitizeNextPath 拒绝回退到 /
    const evilBounce = await fetch(`${baseUrl}/api/auth/recover?next=${encodeURIComponent('//evil.com')}`, {
      redirect: 'manual',
    });
    expect(evilBounce.status).toBe(302);
    expect(evilBounce.headers.get('location')).toBe('/login?next=%2F');

    // 点退出登录 → 连根清除会话与信任
    const loRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { origin: baseUrl, cookie: `aap_sid=${bounceCk.aap_sid!.value}; ${TRUST_COOKIE}=${finalTrust}` },
    });
    expect(loRes.status).toBe(200);

    // 退出后再拿 finalTrust 恢复 → 401
    const afterLoRec = await fetch(`${baseUrl}/api/auth/recover`, {
      method: 'POST',
      headers: { origin: baseUrl, cookie: `${TRUST_COOKIE}=${finalTrust}` },
    });
    expect(afterLoRec.status).toBe(401);
  });

  it('MFA 待验证短会话（Max-Age=300）且 MFA 验证通过后强制轮换 Token（旧 Token 立即作废）', async () => {
    setSetting('SESSION_PENDING_TTL', '300');
    const { secret } = enrollTotp(mfaUserId, 'AAP', 'b2mfa');
    const { generate } = await import('otplib');
    const code1 = await generate({ secret });
    await confirmTotp(mfaUserId, code1);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ username: 'b2mfa', password: 'MfaPass123!' }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as { mfaRequired: boolean };
    expect(loginBody.mfaRequired).toBe(true);
    const ck = extractCookies(loginRes);
    expect(ck.aap_sid!.raw).toContain('Max-Age=300');
    const oldToken = ck.aap_sid!.value;

    // 完成 TOTP 二验（使用不同时间步或恢复码）
    const totpCode = await generate({ secret, epoch: Math.floor(Date.now() / 1000) + 30 });
    const verifyRes = await fetch(`${baseUrl}/api/auth/mfa/login/totp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: `aap_sid=${oldToken}` },
      body: JSON.stringify({ token: totpCode }),
    });
    expect(verifyRes.status).toBe(200);
    const ck2 = extractCookies(verifyRes);
    const rotatedToken = ck2.aap_sid!.value;
    expect(rotatedToken).toBeTruthy();
    expect(rotatedToken).not.toBe(oldToken);

    // 旧 Token 已被轮换失效
    const oldMe = await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: `aap_sid=${oldToken}` } });
    expect(oldMe.status).toBe(401);
    // 新 Token 正常可用
    const newMe = await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: `aap_sid=${rotatedToken}` } });
    expect(newMe.status).toBe(200);
  });
});

describe('Batch 2: WebSocket 实时断连 + 管理员会话强踢 + 角色变更全吊销', () => {
  it('会话被吊销或角色变更时立即断开存活 WS 连接，管理端 GET/DELETE sessions 正常', async () => {
    const cookie = sessionCookieFor(userId);
    // 建立 WS 连接
    const ws = new WebSocket(`ws://127.0.0.1:${gwPort}/app/b2ws/echo`, { headers: { cookie } });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    // 验证回声通畅
    const echo = await new Promise<string>((resolve, reject) => {
      ws.once('message', (d) => resolve(d.toString()));
      ws.once('error', reject);
      ws.send('ping');
    });
    expect(echo).toBe('echo:ping');

    // 管理端查看用户会话
    const listRes = await fetch(`${baseUrl}/api/admin/users/${userId}/sessions`, { headers: { cookie: adminCookie } });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { sessions: Array<{ id: string; deviceName: string }> };
    expect(listBody.sessions.length).toBeGreaterThanOrEqual(1);

    // 管理员一键强制下线 → WS 必须立刻关闭！
    const closedPromise = new Promise<boolean>((resolve) => {
      const t = setTimeout(() => resolve(false), 3000);
      ws.once('close', () => {
        clearTimeout(t);
        resolve(true);
      });
    });
    const kickRes = await fetch(`${baseUrl}/api/admin/users/${userId}/sessions`, {
      method: 'DELETE',
      headers: { origin: baseUrl, cookie: adminCookie },
    });
    expect(kickRes.status).toBe(200);
    expect(await closedPromise).toBe(true);

    // 角色变更也触发全端会话与自动信任吊销
    const s2 = sessionCookieFor(userId);
    const roleRes = await fetch(`${baseUrl}/api/admin/users/${userId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: adminCookie },
      body: JSON.stringify({ role: 'admin' }),
    });
    expect(roleRes.status).toBe(200);
    expect((await fetch(`${baseUrl}/api/auth/me`, { headers: { cookie: s2 } })).status).toBe(401);

    // 还原角色
    await fetch(`${baseUrl}/api/admin/users/${userId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: adminCookie },
      body: JSON.stringify({ role: 'user' }),
    });
    void revokeAllUserSessionsAndTrust;
    void getSqlite;
  });
});
