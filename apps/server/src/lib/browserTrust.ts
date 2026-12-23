/**
 * 无感「渐进式自动信任」双 Cookie 状态机（Batch 2）：
 *  - 独立 Cookie 名：aap_trust（HttpOnly、SameSite=Lax、Secure 协议自适应、Path 锁死 ${prefix}/api/auth）
 *  - 黑盒阶梯信任（后台 AUTO_TRUST_ENABLED 开关控制，默认关闭）：
 *      tier 1：首次交互登录 → 1 天绝对上限
 *      tier 2：7 天内第 2 次交互登录 → 7 天绝对上限
 *      tier 3：14 天内第 3 次及以上交互登录 → AUTO_TRUST_MAX_DAYS（默认 30 天）+ 7 天闲置上限
 *      本地管理员统一封顶 AUTO_TRUST_ADMIN_MAX_DAYS（默认 1 天，最高不超过 7 天）
 *  - 无感恢复支持 15 秒并发宽限期（prev_token_hash），防多标签页同时打开互踢；
 *    超过 15 秒再次使用旧凭据视为疑似重放，当场连根吊销信任链与关联会话。
 *  - 自动恢复出的会话 stepUpUntil 恒为 null（敏感操作必须现场步升验证）。
 */
import type { Request, Response } from 'express';
import { TRUST_COOKIE } from '@aap/shared';
import { config } from '../config/index.js';
import { getSqlite } from '../db/index.js';
import { audit, registerPurgeTask } from './audit.js';
import { getSettingBool, getSettingInt } from './settings.js';
import {
  cookiePath,
  createSession,
  generateToken,
  hashToken,
  isRequestSecure,
  sessionTtlSec,
} from './session.js';
import { disconnectSessionsSockets } from '../gateway/wsproxy.js';

const DAY_MS = 86_400_000;
const CONCURRENT_GRACE_MS = 15_000;

export function trustCookiePath(req?: Pick<Request, 'gatewayBase'> | null): string {
  const base = cookiePath(req);
  return base === '/' ? '/api/auth' : `${base.replace(/\/+$/, '')}/api/auth`;
}

export function clearTrustCookie(
  req: Pick<Request, 'secure' | 'protocol' | 'gatewayBase' | 'viaGatewaySocket' | 'headers'> | null | undefined,
  res: Response,
): void {
  const opts: { path: string; httpOnly: true; sameSite: 'lax'; secure?: true } = {
    path: trustCookiePath(req),
    httpOnly: true,
    sameSite: 'lax',
  };
  if (isRequestSecure(req)) opts.secure = true;
  res.clearCookie(TRUST_COOKIE, opts);
}

function setTrustCookie(
  req: Pick<Request, 'secure' | 'protocol' | 'gatewayBase' | 'viaGatewaySocket' | 'headers'> | null | undefined,
  res: Response,
  token: string,
  maxAgeMs: number,
): void {
  const opts: { path: string; httpOnly: true; sameSite: 'lax'; maxAge: number; secure?: true } = {
    path: trustCookiePath(req),
    httpOnly: true,
    sameSite: 'lax',
    maxAge: Math.max(1000, maxAgeMs),
  };
  if (isRequestSecure(req)) opts.secure = true;
  res.cookie(TRUST_COOKIE, token, opts);
}

interface TrustRow {
  id: number;
  token_hash: string;
  prev_token_hash: string | null;
  rotated_at: number | null;
  user_id: number;
  verify_history_json: string;
  tier: number;
  created_at: number;
  last_used_at: number;
  idle_expires_at: number;
  max_expires_at: number;
  user_agent: string | null;
  ip: string | null;
}

interface UserBasicRow {
  id: number;
  kind: string;
  username: string | null;
  email: string | null;
  phone: string | null;
  name: string;
  avatar: string | null;
  role: string;
  status: string;
  plan: string;
  mfa_enabled: number;
  must_change_password: number;
  created_at: number;
}

function parseHistory(json: string | null | undefined): number[] {
  if (!json) return [];
  try {
    const arr = JSON.parse(json) as unknown;
    if (!Array.isArray(arr)) return [];
    return arr.map(Number).filter((n) => Number.isFinite(n) && n > 0);
  } catch {
    return [];
  }
}

function computeTierAndLimits(
  history: number[],
  role: string,
  now: number,
): { tier: number; idleExpiresAt: number; maxExpiresAt: number } {
  const count7d = history.filter((ts) => now - ts <= 7 * DAY_MS).length;
  const count14d = history.filter((ts) => now - ts <= 14 * DAY_MS).length;

  const normalMaxDays = Math.max(1, getSettingInt('AUTO_TRUST_MAX_DAYS', 30));
  const idleDays = Math.max(1, getSettingInt('AUTO_TRUST_IDLE_DAYS', 7));

  let tier = 1;
  let maxDays = 1;
  if (count14d >= 3) {
    tier = 3;
    maxDays = normalMaxDays;
  } else if (count7d >= 2) {
    tier = 2;
    maxDays = Math.min(7, normalMaxDays);
  } else {
    tier = 1;
    maxDays = 1;
  }

  if (role === 'admin') {
    const adminCap = Math.min(7, Math.max(1, getSettingInt('AUTO_TRUST_ADMIN_MAX_DAYS', 1)));
    maxDays = Math.min(maxDays, adminCap);
  }

  const maxExpiresAt = now + maxDays * DAY_MS;
  const idleExpiresAt = Math.min(now + idleDays * DAY_MS, maxExpiresAt);
  return { tier, idleExpiresAt, maxExpiresAt };
}

/**
 * 交互式完整登录成功后评估并签发/升档浏览器自动信任凭据。
 * 仅在 AUTO_TRUST_ENABLED=true 且账号为 local + active 时生效。
 */
export function evaluateAndIssueTrust(
  req: Request,
  res: Response,
  user: { id: number; kind: string; role: string; status: string },
  now = Date.now(),
): number | null {
  const rawCookie = typeof req.cookies?.[TRUST_COOKIE] === 'string' ? req.cookies[TRUST_COOKIE] : '';
  const enabled = getSettingBool('AUTO_TRUST_ENABLED', false);
  const s = getSqlite();

  if (!enabled || user.kind !== 'local' || user.status !== 'active') {
    if (rawCookie) {
      const h = hashToken(rawCookie);
      s.prepare('DELETE FROM browser_trusts WHERE token_hash = ? OR prev_token_hash = ?').run(h, h);
      clearTrustCookie(req, res);
    }
    return null;
  }

  let existing: TrustRow | undefined;
  if (rawCookie) {
    const h = hashToken(rawCookie);
    const row = s
      .prepare('SELECT * FROM browser_trusts WHERE token_hash = ? OR prev_token_hash = ?')
      .get(h, h) as TrustRow | undefined;
    if (row) {
      if (row.user_id === user.id && row.max_expires_at > now && row.idle_expires_at > now) {
        existing = row;
      } else {
        // 属于其他账号或已过期的残留信任记录，立即清理
        s.prepare('DELETE FROM browser_trusts WHERE id = ?').run(row.id);
      }
    }
  }

  const prevHistory = existing ? parseHistory(existing.verify_history_json) : [];
  // 保留最近 14 天内的交互验证时间戳链（兼容 7 天内 2 次 / 14 天内 3 次阶梯判定）
  const history = [...prevHistory.filter((ts) => now - ts <= 14 * DAY_MS), now].slice(-20);
  const { tier, idleExpiresAt, maxExpiresAt } = computeTierAndLimits(history, user.role, now);

  const newToken = generateToken();
  const newHash = hashToken(newToken);
  const ip = req.clientIp ?? null;
  const ua = String(req.headers['user-agent'] ?? '').slice(0, 255);

  let trustId: number;
  if (existing) {
    s.prepare(
      `UPDATE browser_trusts
       SET token_hash = ?, prev_token_hash = NULL, rotated_at = NULL,
           verify_history_json = ?, tier = ?, last_used_at = ?,
           idle_expires_at = ?, max_expires_at = ?, user_agent = ?, ip = ?
       WHERE id = ?`,
    ).run(
      newHash,
      JSON.stringify(history),
      tier,
      now,
      idleExpiresAt,
      maxExpiresAt,
      ua,
      ip,
      existing.id,
    );
    trustId = existing.id;
  } else {
    const info = s
      .prepare(
        `INSERT INTO browser_trusts(token_hash, prev_token_hash, rotated_at, user_id, verify_history_json, tier, created_at, last_used_at, idle_expires_at, max_expires_at, user_agent, ip)
         VALUES (?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        newHash,
        user.id,
        JSON.stringify(history),
        tier,
        now,
        now,
        idleExpiresAt,
        maxExpiresAt,
        ua,
        ip,
      );
    trustId = Number(info.lastInsertRowid);
  }

  setTrustCookie(req, res, newToken, maxExpiresAt - now);
  return trustId;
}

export type RecoverResult =
  | {
      ok: true;
      user: UserBasicRow;
      trustId: number;
      tier: number;
      graceHit: boolean;
      sessionToken: string;
    }
  | {
      ok: false;
      reason: 'no_cookie' | 'disabled' | 'not_found' | 'user_inactive' | 'expired' | 'replay_detected';
    };

/**
 * 凭 aap_trust Cookie 无感恢复完整会话（stepUpUntil 恒为 null）：
 *  - 命中当前 token_hash：轮换凭据 + 写入 prev_token_hash/rotated_at，开启 15s 并发宽限期；
 *  - 命中 prev_token_hash 且 ≤15s：多标签并发恢复，直接签发会话不互踢；
 *  - 命中 prev_token_hash 且 >15s：疑似重放，连根吊销信任记录与全部关联会话。
 */
export function recoverSessionFromTrust(req: Request, res: Response, now = Date.now()): RecoverResult {
  const rawCookie = typeof req.cookies?.[TRUST_COOKIE] === 'string' ? req.cookies[TRUST_COOKIE] : '';
  if (!rawCookie) return { ok: false, reason: 'no_cookie' };

  const s = getSqlite();
  const h = hashToken(rawCookie);

  if (!getSettingBool('AUTO_TRUST_ENABLED', false)) {
    s.prepare('DELETE FROM browser_trusts WHERE token_hash = ? OR prev_token_hash = ?').run(h, h);
    clearTrustCookie(req, res);
    return { ok: false, reason: 'disabled' };
  }

  const row = s
    .prepare('SELECT * FROM browser_trusts WHERE token_hash = ? OR prev_token_hash = ?')
    .get(h, h) as TrustRow | undefined;

  if (!row) {
    clearTrustCookie(req, res);
    return { ok: false, reason: 'not_found' };
  }

  const user = s
    .prepare(
      `SELECT id, kind, username, email, phone, name, avatar, role, status, plan, mfa_enabled, must_change_password, created_at
       FROM users WHERE id = ?`,
    )
    .get(row.user_id) as UserBasicRow | undefined;

  if (!user || user.kind !== 'local' || user.status !== 'active') {
    s.prepare('DELETE FROM browser_trusts WHERE id = ?').run(row.id);
    clearTrustCookie(req, res);
    return { ok: false, reason: 'user_inactive' };
  }

  if (now >= row.idle_expires_at || now >= row.max_expires_at) {
    s.prepare('DELETE FROM browser_trusts WHERE id = ?').run(row.id);
    clearTrustCookie(req, res);
    return { ok: false, reason: 'expired' };
  }

  const ip = req.clientIp ?? null;
  const ua = String(req.headers['user-agent'] ?? '').slice(0, 255);
  const isBackground = String(req.headers['x-aap-background'] ?? '') === '1';
  const idleDays = Math.max(1, getSettingInt('AUTO_TRUST_IDLE_DAYS', 7));

  // 命中 prev_token_hash：区分 15s 并发宽限期 vs 重放攻击
  if (row.token_hash !== h && row.prev_token_hash === h) {
    if (row.rotated_at != null && now - row.rotated_at <= CONCURRENT_GRACE_MS) {
      const capMs = Math.min(now + sessionTtlSec() * 1000, row.idle_expires_at, row.max_expires_at);
      const ttlSec = Math.max(1, Math.floor((capMs - now) / 1000));
      const sessionToken = createSession(res, { id: user.id }, {
        ip,
        userAgent: ua,
        authState: 'full',
        ttlSec,
        grantStepUp: false,
        trustId: row.id,
        req,
        now,
      });
      return { ok: true, user, trustId: row.id, tier: row.tier, graceHit: true, sessionToken };
    }
    // 超过 15 秒仍用旧 token 换会话 → 疑似重放，整条信任链与关联会话全吊销
    const linked = s
      .prepare('SELECT token_hash FROM sessions WHERE trust_id = ?')
      .all(row.id) as Array<{ token_hash: string }>;
    s.prepare('DELETE FROM sessions WHERE trust_id = ?').run(row.id);
    s.prepare('DELETE FROM browser_trusts WHERE id = ?').run(row.id);
    disconnectSessionsSockets(linked.map((r) => r.token_hash));
    clearTrustCookie(req, res);
    audit(`user:${user.id}`, ip, 'trust.replay_revoked', { trustId: row.id });
    return { ok: false, reason: 'replay_detected' };
  }

  // 正常命中当前 token_hash：轮换凭据并保留旧哈希 15s
  const newToken = generateToken();
  const newHash = hashToken(newToken);
  const nextIdleExpiresAt = isBackground
    ? row.idle_expires_at
    : Math.min(now + idleDays * DAY_MS, row.max_expires_at);

  s.prepare(
    `UPDATE browser_trusts
     SET token_hash = ?, prev_token_hash = ?, rotated_at = ?,
         last_used_at = ?, idle_expires_at = ?, ip = ?, user_agent = ?
     WHERE id = ?`,
  ).run(
    newHash,
    row.token_hash,
    now,
    isBackground ? row.last_used_at : now,
    nextIdleExpiresAt,
    ip,
    ua,
    row.id,
  );

  const capMs = Math.min(now + sessionTtlSec() * 1000, nextIdleExpiresAt, row.max_expires_at);
  const ttlSec = Math.max(1, Math.floor((capMs - now) / 1000));
  const sessionToken = createSession(res, { id: user.id }, {
    ip,
    userAgent: ua,
    authState: 'full',
    ttlSec,
    grantStepUp: false,
    trustId: row.id,
    req,
    now,
  });

  setTrustCookie(req, res, newToken, row.max_expires_at - now);
  audit(`user:${user.id}`, ip, 'trust.recover', { trustId: row.id, tier: row.tier });
  return { ok: true, user, trustId: row.id, tier: row.tier, graceHit: false, sessionToken };
}

/** 根据请求携带的 aap_trust 删除对应信任记录 */
export function revokeTrustByCookie(req: Request, res: Response): void {
  const raw = typeof req.cookies?.[TRUST_COOKIE] === 'string' ? req.cookies[TRUST_COOKIE] : '';
  if (raw) {
    const h = hashToken(raw);
    getSqlite().prepare('DELETE FROM browser_trusts WHERE token_hash = ? OR prev_token_hash = ?').run(h, h);
  }
  clearTrustCookie(req, res);
}

/** 注册周期清理：自动清除过期浏览器信任记录 */
registerPurgeTask((now) => {
  getSqlite()
    .prepare('DELETE FROM browser_trusts WHERE idle_expires_at < ? OR max_expires_at < ?')
    .run(now, now);
});

void config;
