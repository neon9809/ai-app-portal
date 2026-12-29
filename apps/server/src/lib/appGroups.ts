/**
 * 应用分组（首页分类展示）+ 用户置顶与最近使用（首页顶部快捷区）。
 *
 * 设计要点：
 * - 未归入任何自定义分组的应用（apps.group_id IS NULL）统一归属内置「默认分组」。
 * - 删除自定义分组时在事务内将归属应用回退到「默认分组」，再删分组行（兼容外键约束）。
 * - 最近使用记录按 (sqlite实例, userId) 做 30s 同应用去抖：同页静态资源/轮询不刷库，
 *   切换到不同应用立即落库保证最近顺序精确。
 */
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { DEFAULT_APP_GROUP_NAME } from '@aap/shared';
import { getDb, getSqlite } from '../db/index.js';
import { appGroups, apps, userPinnedApps, userRecentApps } from '../db/schema.js';
import { HttpError } from './httpError.js';

export interface AppGroupRow {
  id: number;
  name: string;
  sort: number;
  createdAt: number;
  appCount: number;
}

function normalizeGroupName(raw: string): string {
  const name = raw.trim().slice(0, 64);
  if (!name) throw new HttpError(400, 'INVALID_NAME', '分组名称不能为空');
  if (name === DEFAULT_APP_GROUP_NAME) {
    throw new HttpError(400, 'RESERVED_GROUP_NAME', `「${DEFAULT_APP_GROUP_NAME}」为内置默认分组，请使用其他名称`);
  }
  return name;
}

function normalizeSort(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') return 0;
  const n = Math.trunc(Number(raw));
  return Number.isFinite(n) ? Math.max(-9999, Math.min(9999, n)) : 0;
}

/** 查询全部自定义应用分组（按 sort 升序，同 sort 按名称字母序，再按 id） */
export function listAppGroups(): AppGroupRow[] {
  const rows = getDb()
    .select({
      id: appGroups.id,
      name: appGroups.name,
      sort: appGroups.sort,
      createdAt: appGroups.createdAt,
      appCount: sql<number>`(select count(*) from apps a where a.group_id = app_groups.id)`,
    })
    .from(appGroups)
    .orderBy(asc(appGroups.sort), asc(appGroups.id))
    .all();

  return rows.sort(
    (a, b) =>
      a.sort - b.sort ||
      a.name.localeCompare(b.name, 'zh-CN', { sensitivity: 'base', numeric: true }) ||
      a.id - b.id,
  );
}

/** 统计归属内置「默认分组」（group_id IS NULL）的应用数 */
export function countDefaultGroupApps(): number {
  return (
    getDb()
      .select({ n: sql<number>`count(*)` })
      .from(apps)
      .where(isNull(apps.groupId))
      .get()?.n ?? 0
  );
}

export function findAppGroup(id: number): typeof appGroups.$inferSelect | null {
  if (!Number.isInteger(id) || id <= 0) return null;
  return getDb().select().from(appGroups).where(eq(appGroups.id, id)).get() ?? null;
}

/** 解析并校验可选 groupId（null/undefined/'' → null 默认分组；非空必须指向已存在分组） */
export function resolveAppGroupInput(raw: unknown): { groupId: number | null; groupName: string } {
  if (raw === null || raw === undefined || raw === '') {
    return { groupId: null, groupName: DEFAULT_APP_GROUP_NAME };
  }
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    throw new HttpError(400, 'INVALID_APP_GROUP', '无效的应用分组');
  }
  const grp = findAppGroup(id);
  if (!grp) throw new HttpError(400, 'INVALID_APP_GROUP', '所选应用分组不存在');
  return { groupId: grp.id, groupName: grp.name };
}

export function createAppGroup(rawName: string, rawSort?: unknown): number {
  const name = normalizeGroupName(rawName);
  const sort = normalizeSort(rawSort);
  const exists = getDb().select({ id: appGroups.id }).from(appGroups).where(eq(appGroups.name, name)).get();
  if (exists) throw new HttpError(409, 'APP_GROUP_EXISTS', '同名应用分组已存在');
  const info = getDb()
    .insert(appGroups)
    .values({ name, sort, createdAt: Date.now() })
    .run();
  return Number(info.lastInsertRowid);
}

export function updateAppGroup(id: number, patch: { name?: string; sort?: unknown }): void {
  const existing = findAppGroup(id);
  if (!existing) throw new HttpError(404, 'APP_GROUP_NOT_FOUND', '应用分组不存在');
  const set: Partial<typeof appGroups.$inferInsert> = {};
  let nextName: string | null = null;
  if (patch.name !== undefined) {
    nextName = normalizeGroupName(patch.name);
    const dup = getDb().select({ id: appGroups.id }).from(appGroups).where(eq(appGroups.name, nextName)).get();
    if (dup && dup.id !== id) throw new HttpError(409, 'APP_GROUP_EXISTS', '同名应用分组已存在');
    set.name = nextName;
  }
  if (patch.sort !== undefined) {
    set.sort = normalizeSort(patch.sort);
  }
  if (Object.keys(set).length === 0) return;

  const tx = getSqlite().transaction(() => {
    getDb().update(appGroups).set(set).where(eq(appGroups.id, id)).run();
    if (nextName !== null) {
      getDb().update(apps).set({ category: nextName }).where(eq(apps.groupId, id)).run();
    }
  });
  tx();
}

export function deleteAppGroup(id: number): void {
  const existing = findAppGroup(id);
  if (!existing) throw new HttpError(404, 'APP_GROUP_NOT_FOUND', '应用分组不存在');
  const tx = getSqlite().transaction(() => {
    // 先将组内应用退回默认分组，再删分组行（严格满足外键约束）
    getDb()
      .update(apps)
      .set({ groupId: null, category: DEFAULT_APP_GROUP_NAME, updatedAt: Date.now() })
      .where(eq(apps.groupId, id))
      .run();
    getDb().delete(appGroups).where(eq(appGroups.id, id)).run();
  });
  tx();
}

export function getAppGroupAppIds(groupId: number): string[] {
  if (!findAppGroup(groupId)) throw new HttpError(404, 'APP_GROUP_NOT_FOUND', '应用分组不存在');
  return getDb()
    .select({ id: apps.id })
    .from(apps)
    .where(eq(apps.groupId, groupId))
    .all()
    .map((r) => r.id);
}

/** 全量替换某应用分组包含的应用（未选中的原成员退回默认分组，新选中的从原分组迁入） */
export function setAppGroupApps(groupId: number, appIds: string[]): void {
  const grp = findAppGroup(groupId);
  if (!grp) throw new HttpError(404, 'APP_GROUP_NOT_FOUND', '应用分组不存在');
  const uniqueIds = [...new Set(appIds.map((s) => String(s).trim()).filter(Boolean))];
  const now = Date.now();
  const tx = getSqlite().transaction(() => {
    // 先把当前组全部成员解绑回默认分组，再把新集合归入本组
    getDb()
      .update(apps)
      .set({ groupId: null, category: DEFAULT_APP_GROUP_NAME, updatedAt: now })
      .where(eq(apps.groupId, groupId))
      .run();
    if (uniqueIds.length > 0) {
      getDb()
        .update(apps)
        .set({ groupId: grp.id, category: grp.name, updatedAt: now })
        .where(inArray(apps.id, uniqueIds))
        .run();
    }
  });
  tx();
}

// ---------- 用户置顶应用 ----------

export function listUserPinnedAppIds(userId: number): string[] {
  return getDb()
    .select({ appId: userPinnedApps.appId })
    .from(userPinnedApps)
    .where(eq(userPinnedApps.userId, userId))
    .orderBy(asc(userPinnedApps.sort), asc(userPinnedApps.createdAt))
    .all()
    .map((r) => r.appId);
}

export function pinUserApp(userId: number, appId: string): string[] {
  const db = getDb();
  const existing = db
    .select({ appId: userPinnedApps.appId })
    .from(userPinnedApps)
    .where(and(eq(userPinnedApps.userId, userId), eq(userPinnedApps.appId, appId)))
    .get();
  if (!existing) {
    const maxRow = db
      .select({ maxSort: sql<number>`coalesce(max(${userPinnedApps.sort}), -1)` })
      .from(userPinnedApps)
      .where(eq(userPinnedApps.userId, userId))
      .get();
    const nextSort = (maxRow?.maxSort ?? -1) + 1;
    db.insert(userPinnedApps)
      .values({ userId, appId, sort: nextSort, createdAt: Date.now() })
      .onConflictDoNothing()
      .run();
  }
  return listUserPinnedAppIds(userId);
}

export function unpinUserApp(userId: number, appId: string): string[] {
  getDb()
    .delete(userPinnedApps)
    .where(and(eq(userPinnedApps.userId, userId), eq(userPinnedApps.appId, appId)))
    .run();
  return listUserPinnedAppIds(userId);
}

export function setUserPinnedApps(userId: number, appIds: string[]): string[] {
  const uniqueIds = [...new Set(appIds)].slice(0, 50);
  const now = Date.now();
  const tx = getSqlite().transaction(() => {
    const db = getDb();
    db.delete(userPinnedApps).where(eq(userPinnedApps.userId, userId)).run();
    uniqueIds.forEach((appId, idx) => {
      db.insert(userPinnedApps)
        .values({ userId, appId, sort: idx, createdAt: now + idx })
        .onConflictDoNothing()
        .run();
    });
  });
  tx();
  return listUserPinnedAppIds(userId);
}

// ---------- 用户最近使用应用 ----------

const RECENT_THROTTLE_MS = 30_000;
/** 按 sqlite 实例隔离的每用户去抖表：测试库隔离零泄漏，换应用立即写库 */
const recentThrottleByDb = new WeakMap<object, Map<number, { appId: string; ts: number }>>();

function recentThrottleMap(): Map<number, { appId: string; ts: number }> {
  const key = getSqlite();
  let map = recentThrottleByDb.get(key);
  if (!map) {
    map = new Map();
    recentThrottleByDb.set(key, map);
  }
  return map;
}

export function recordRecentAppUse(userId: number, appId: string, now = Date.now()): void {
  try {
    const throttle = recentThrottleMap();
    const prev = throttle.get(userId);
    if (prev && prev.appId === appId && now - prev.ts < RECENT_THROTTLE_MS) {
      return;
    }
    if (throttle.size > 10_000) throttle.clear();
    throttle.set(userId, { appId, ts: now });

    getDb()
      .insert(userRecentApps)
      .values({ userId, appId, lastUsedAt: now, useCount: 1 })
      .onConflictDoUpdate({
        target: [userRecentApps.userId, userRecentApps.appId],
        set: {
          lastUsedAt: now,
          useCount: sql`${userRecentApps.useCount} + 1`,
        },
      })
      .run();
  } catch {
    // 非关键埋点：静默忽略（例如并发删应用外键竞态），绝不阻断应用访问
  }
}

export function listUserRecentAppIds(userId: number, limit = 8): string[] {
  return getDb()
    .select({ appId: userRecentApps.appId })
    .from(userRecentApps)
    .where(eq(userRecentApps.userId, userId))
    .orderBy(desc(userRecentApps.lastUsedAt))
    .limit(Math.max(1, Math.min(50, limit)))
    .all()
    .map((r) => r.appId);
}
