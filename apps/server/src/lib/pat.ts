/**
 * 个人访问令牌（PAT，user_pats 表）：
 *  - 用于编码 Agent 通过内置 MCP Server（/api/mcp）直推应用
 *  - 令牌明文格式 aap_pat_<32B base64url>，数据库仅存 SHA-256 哈希
 *  - 固定最小作用域 mcp:publish，步升认证后方可签发
 *  - 账号禁用 / 改密 / 过期 / 吊销即刻失效
 */
import { createHash, randomBytes } from 'node:crypto';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { getDb } from '../db/index.js';
import { userPats, users } from '../db/schema.js';
import { HttpError } from './httpError.js';

export const PAT_PREFIX = 'aap_pat_';
export const PAT_SCOPE = 'mcp:publish';
const MAX_ACTIVE_PATS_PER_USER = 20;
const TOUCH_INTERVAL_MS = 60_000;

const patTouchAt = new Map<number, number>();

export function hashPat(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

export interface CreatedPat {
  id: number;
  name: string;
  tokenPrefix: string;
  token: string;
  scopes: string;
  expiresAt: number;
  createdAt: number;
}

export interface PatListItem {
  id: number;
  name: string;
  tokenPrefix: string;
  scopes: string;
  lastUsedAt: number | null;
  lastIp: string | null;
  expiresAt: number;
  revokedAt: number | null;
  createdAt: number;
  active: boolean;
}

export interface ResolvedPat {
  pat: typeof userPats.$inferSelect;
  user: typeof users.$inferSelect;
}

export function createUserPat(
  userId: number,
  rawName: string,
  ttlDays = 30,
  now = Date.now(),
): CreatedPat {
  const name = rawName.trim();
  if (!name || name.length > 64) {
    throw new HttpError(400, 'INVALID_PAT_NAME', '令牌备注长度须为 1–64 个字符');
  }
  const days = Math.round(Number(ttlDays));
  if (!Number.isFinite(days) || days < 1 || days > 365) {
    throw new HttpError(400, 'INVALID_PAT_TTL', '有效期须在 1–365 天之间');
  }

  const db = getDb();
  const activeCount = db
    .select({ id: userPats.id, expiresAt: userPats.expiresAt })
    .from(userPats)
    .where(and(eq(userPats.userId, userId), isNull(userPats.revokedAt)))
    .all()
    .filter((r) => r.expiresAt > now).length;
  if (activeCount >= MAX_ACTIVE_PATS_PER_USER) {
    throw new HttpError(400, 'PAT_LIMIT_REACHED', `最多同时保留 ${MAX_ACTIVE_PATS_PER_USER} 个有效令牌，请先吊销不再使用的令牌`);
  }

  const token = `${PAT_PREFIX}${randomBytes(32).toString('base64url')}`;
  const tokenPrefix = token.slice(0, 14);
  const tokenHash = hashPat(token);
  const expiresAt = now + days * 86_400_000;

  const info = db
    .insert(userPats)
    .values({
      userId,
      name,
      tokenPrefix,
      tokenHash,
      scopes: PAT_SCOPE,
      expiresAt,
      createdAt: now,
    })
    .run();

  return {
    id: Number(info.lastInsertRowid),
    name,
    tokenPrefix,
    token,
    scopes: PAT_SCOPE,
    expiresAt,
    createdAt: now,
  };
}

export function listUserPats(userId: number, now = Date.now()): PatListItem[] {
  const rows = getDb()
    .select()
    .from(userPats)
    .where(eq(userPats.userId, userId))
    .orderBy(desc(userPats.createdAt), desc(userPats.id))
    .all();

  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    tokenPrefix: r.tokenPrefix,
    scopes: r.scopes,
    lastUsedAt: r.lastUsedAt ?? null,
    lastIp: r.lastIp ?? null,
    expiresAt: r.expiresAt,
    revokedAt: r.revokedAt ?? null,
    createdAt: r.createdAt,
    active: r.revokedAt == null && r.expiresAt > now,
  }));
}

export function revokeUserPat(userId: number, patId: number, now = Date.now()): void {
  const db = getDb();
  const row = db
    .select()
    .from(userPats)
    .where(and(eq(userPats.id, patId), eq(userPats.userId, userId)))
    .get();
  if (!row) {
    throw new HttpError(404, 'PAT_NOT_FOUND', '令牌不存在');
  }
  if (row.revokedAt == null) {
    db.update(userPats).set({ revokedAt: now }).where(eq(userPats.id, patId)).run();
  }
  patTouchAt.delete(patId);
}

/** 校验 Bearer PAT 并返回所属活跃用户；失败返回 null */
export function resolveUserPat(rawToken: string, ip: string | null, now = Date.now()): ResolvedPat | null {
  if (!rawToken || !rawToken.startsWith(PAT_PREFIX) || rawToken.length < 24 || rawToken.length > 160) {
    return null;
  }
  const db = getDb();
  const pat = db.select().from(userPats).where(eq(userPats.tokenHash, hashPat(rawToken))).get();
  if (!pat) return null;
  if (pat.revokedAt != null || pat.expiresAt <= now) return null;

  const user = db.select().from(users).where(eq(users.id, pat.userId)).get();
  if (!user || user.status !== 'active') return null;

  // 节流更新最近使用时间与 IP（60s 内只写一次库，避免高频 MCP 调用写锁竞争）
  const lastTouch = patTouchAt.get(pat.id) ?? 0;
  if (now - lastTouch >= TOUCH_INTERVAL_MS || pat.lastUsedAt == null) {
    patTouchAt.set(pat.id, now);
    try {
      db.update(userPats).set({ lastUsedAt: now, lastIp: ip }).where(eq(userPats.id, pat.id)).run();
    } catch {
      /* 忽略偶发写冲突 */
    }
  }

  return { pat, user };
}
