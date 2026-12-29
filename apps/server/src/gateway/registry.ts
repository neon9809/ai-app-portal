/**
 * 应用注册表（B4）：DB 为唯一事实源，SQLite 本地读足够快（无网络），
 * 每次读取即拿到最新数据 → 管理 CRUD「保存即生效」天然成立。
 * urlSecret AES-256-GCM 加密落盘，转发时才解密拼入，绝不下发浏览器。
 */
import { eq } from 'drizzle-orm';
import { getDb } from '../db/index.js';
import { apps, appAcl, appReleases } from '../db/schema.js';
import { decryptSecret } from '../lib/cryptoSecrets.js';
import { userGroupIds } from '../lib/groups.js';
import { getSetting } from '../lib/settings.js';
import { config } from '../config/index.js';

export type AppRow = typeof apps.$inferSelect;

export interface AppAcl {
  allowGroupIds: number[];
  allowUserIds: number[];
}

function aclOf(appId: string): AppAcl {
  const row = getDb().select().from(appAcl).where(eq(appAcl.appId, appId)).get();
  const parse = (v: string): number[] => {
    try {
      const arr = JSON.parse(v) as unknown;
      return Array.isArray(arr) ? arr.map(Number) : [];
    } catch {
      return [];
    }
  };
  return row
    ? { allowGroupIds: parse(row.allowGroupIds), allowUserIds: parse(row.allowUserIds) }
    : { allowGroupIds: [], allowUserIds: [] };
}

export function getAcl(appId: string): AppAcl {
  return aclOf(appId);
}

export function setAcl(appId: string, acl: AppAcl): void {
  getDb()
    .insert(appAcl)
    .values({ appId, allowGroupIds: JSON.stringify(acl.allowGroupIds), allowUserIds: JSON.stringify(acl.allowUserIds) })
    .onConflictDoUpdate({
      target: appAcl.appId,
      set: { allowGroupIds: JSON.stringify(acl.allowGroupIds), allowUserIds: JSON.stringify(acl.allowUserIds) },
    })
    .run();
}

export const PATH_SECRET_KEY = '__path__';

export interface UrlSecret {
  /** query 型：参数名；path 型：null */
  name: string | null;
  /** query 型：参数值；path 型：上游子路径（如 /chat/xxx） */
  value: string;
}

export function isSlug(id: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(id);
}

/**
 * FPK 统一网关形态下，应用 ID 不得与网关前缀末段相同（GATEWAY_PREFIX=/app/ai-app-portal
 * 时即禁止 id=ai-app-portal）：入口层会把 /app/<末段>/... 整体剥前缀进门户路由，
 * 同名应用的反代路径将永远不可达。端口/容器形态（未配置前缀）不受限。
 */
export function idConflictsWithGatewayPrefix(id: string, prefix = config.gatewayPrefix): boolean {
  const last = prefix?.split('/').filter(Boolean).pop();
  return !!last && id.toLowerCase() === last.toLowerCase();
}

export function listApps(): AppRow[] {
  return getDb().select().from(apps).orderBy(apps.sort, apps.id).all();
}

/** 找出可见性为 restricted 但未配置任何分组/账号的应用（v0.3 fail-closed 拦截预警） */
export function findEmptyRestrictedApps(): AppRow[] {
  return listApps().filter((a) => {
    if (a.visibility !== 'restricted') return false;
    const acl = aclOf(a.id);
    return acl.allowGroupIds.length === 0 && acl.allowUserIds.length === 0;
  });
}

export function findApp(id: string): AppRow | null {
  return getDb().select().from(apps).where(eq(apps.id, id)).get() ?? null;
}

/** 解析 urlSecret 密文；未配置返回 null */
export function getUrlSecret(app: AppRow): UrlSecret | null {
  if (!app.urlSecretEnc) return null;
  try {
    const raw = decryptSecret(app.urlSecretEnc);
    if (raw.startsWith(PATH_SECRET_KEY + '=')) {
      return { name: null, value: raw.slice(PATH_SECRET_KEY.length + 1) };
    }
    const eqi = raw.indexOf('=');
    if (eqi <= 0) return null;
    return { name: raw.slice(0, eqi), value: raw.slice(eqi + 1) };
  } catch (err) {
    console.error(`[registry] app ${app.id} urlSecret 解密失败:`, err);
    return null;
  }
}

/** 管理员可见一切（含 private） */
function isAdminUser(user: { role: string } | null | undefined): boolean {
  return Boolean(user && user.role === 'admin');
}

/** 判断是否处于「线上 current 仍为已审旧版、仅新版本快照在等待审核」的无停服过渡态 */
function hasStagedPendingUpdate(appId: string): boolean {
  const rows = getDb()
    .select({ id: appReleases.id, isCurrent: appReleases.isCurrent })
    .from(appReleases)
    .where(eq(appReleases.appId, appId))
    .all();
  if (rows.length < 2) return false;
  const cur = rows.find((r) => r.isCurrent);
  if (!cur) return false;
  // 存在比当前生效版更新且未激活的待审快照
  return rows.some((r) => !r.isCurrent && r.id > cur.id);
}

/**
 * 可见性模型（P）：
 *  - public：全员（含匿名）
 *  - login：全部登录用户
 *  - restricted：登录 + 指定分组/指定账号任一命中；ACL 为空一律拒绝（fail-closed）；归属者与管理员始终可见
 *  - private：仅归属者（用户自建应用默认）
 * 审核门禁（G3/G4）：pending/rejected 的应用仅归属者与管理员可访问——
 * 例外：已上线应用推送未审新版进入多版本待审快照时（hasStagedPendingUpdate），
 * 线上 current 仍指向已审核的旧版，允许原授权用户继续使用旧版不停服。
 * reviewStatus='none' 视为免审（历史/管理员自建/官方签名通道外的默认态）。
 */
export function canAccess(
  app: AppRow,
  user: { id: number; authState: string; role: string } | null | undefined,
): boolean {
  if (isAdminUser(user)) return true;
  const stagedPending = app.reviewStatus === 'pending' && app.enabled && hasStagedPendingUpdate(app.id);
  if (
    ((app.reviewStatus === 'pending' && !stagedPending) || app.reviewStatus === 'rejected') &&
    !(user && user.authState === 'full' && app.ownerUserId === user.id)
  ) {
    return false;
  }
  switch (app.visibility) {
    case 'public':
      return true;
    case 'login':
      return Boolean(user && user.authState === 'full');
    case 'private':
      return Boolean(user && user.authState === 'full' && app.ownerUserId === user.id);
    case 'restricted': {
      if (!user || user.authState !== 'full') return false;
      if (app.ownerUserId === user.id) return true;
      const acl = aclOf(app.id);
      if (acl.allowGroupIds.length === 0 && acl.allowUserIds.length === 0) return false;
      if (acl.allowUserIds.includes(user.id)) return true;
      const groupIds = userGroupIds(user.id);
      return acl.allowGroupIds.some((g) => groupIds.has(g));
    }
    default:
      return false;
  }
}

/** 门户卡片是否对该用户展示：
 *  - 管理员可见一切
 *  - 待审/驳回对非归属者隐藏（已上线旧版待审新版除外）
 *  - private 对非归属者始终隐藏（无论任何配置，访客永不可见私有应用）
 *  - 未登录访客（!user 或 authState !== 'full'）：按配置 GUEST_APP_VISIBILITY 决定
 *    展示全部非私有应用（all）或仅公开应用（public_only）
 */
export function isVisibleInPortal(
  app: AppRow,
  user: { id: number; role: string; authState?: string } | null | undefined,
): boolean {
  const fullUser = user && (user.authState === undefined || user.authState === 'full') ? user : null;
  if (isAdminUser(fullUser)) return true;
  const stagedPending = app.reviewStatus === 'pending' && app.enabled && hasStagedPendingUpdate(app.id);
  if (
    ((app.reviewStatus === 'pending' && !stagedPending) || app.reviewStatus === 'rejected') &&
    app.ownerUserId !== fullUser?.id
  ) {
    return false;
  }
  if (app.visibility === 'private') {
    return Boolean(fullUser && app.ownerUserId === fullUser.id);
  }
  if (!fullUser) {
    const mode = getSetting('GUEST_APP_VISIBILITY') ?? 'all';
    if (mode === 'public_only') return app.visibility === 'public';
  }
  return true;
}
