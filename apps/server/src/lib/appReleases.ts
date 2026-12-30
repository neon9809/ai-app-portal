/**
 * 应用数据物理隔离 + 多版本快照 + 统一发布与一键回滚服务（Batch 3）：
 *
 * 目录拓扑：
 *   data/
 *     appdata/<appId>/            # 持久化数据区（更新/回滚绝不触碰）
 *       app.sqlite
 *       storage/
 *     appsites/<appId>/           # 版本代码区
 *       current -> releases/<id>  # 原子软链接（不支持软链环境回退 .current 指针文件）
 *       releases/<relId>/         # 包代码 + 版本独立 .deps/
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { config } from '../config/index.js';
import { getDb, getSqlite } from '../db/index.js';
import { appReleases, apps } from '../db/schema.js';
import { HttpError } from './httpError.js';
import { getSettingInt } from './settings.js';
import { checkPackageSignature, type SignatureCheck, type SignatureObj } from './signing.js';
import { ensureAutoProvisionedToken } from './llm.js';
import { encryptSecret } from './cryptoSecrets.js';
import { audit } from './audit.js';
import { canOrdinaryUserUploadPython, stopPersistentFor } from './sandbox.js';
import { installPyDepsAtDir } from './pydeps.js';
import {
  appSiteDir,
  storePackageFilesToDir,
  validateManifest,
} from '../gateway/staticApp.js';
import { findApp, setAcl } from '../gateway/registry.js';
import { resolveAppGroupInput } from './appGroups.js';

const VERSION_SAFE_RE = /^[A-Za-z0-9._+-]{1,32}$/;
const POINTER_FILE = '.current';

export function appDataDir(appId: string): string {
  return path.join(config.dataDir, 'appdata', appId);
}

export function appDbPath(appId: string): string {
  return path.join(appDataDir(appId), 'app.sqlite');
}

export function appStorageDir(appId: string): string {
  return path.join(appDataDir(appId), 'storage');
}

export function appReleasesRoot(appId: string): string {
  return path.join(appSiteDir(appId), 'releases');
}

export function appReleaseDir(appId: string, releaseId: string): string {
  return path.join(appReleasesRoot(appId), releaseId);
}

/** 确保持久化数据目录存在并收紧权限（告别粗暴 0777） */
export function ensureAppDataDir(appId: string): string {
  const dir = appDataDir(appId);
  const storage = appStorageDir(appId);
  fs.mkdirSync(storage, { recursive: true });
  const sandboxUid = Number(process.env.SANDBOX_UID);
  const sandboxGid = Number(process.env.SANDBOX_GID);
  if (Number.isInteger(sandboxUid) && sandboxUid > 0) {
    try {
      fs.chownSync(dir, sandboxUid, Number.isInteger(sandboxGid) && sandboxGid > 0 ? sandboxGid : sandboxUid);
      fs.chownSync(storage, sandboxUid, Number.isInteger(sandboxGid) && sandboxGid > 0 ? sandboxGid : sandboxUid);
      fs.chmodSync(dir, 0o700);
      fs.chmodSync(storage, 0o700);
    } catch {
      // 非 root 环境无法 chown 时退回 0750
      try {
        fs.chmodSync(dir, 0o750);
        fs.chmodSync(storage, 0o750);
      } catch {
        /* ignore */
      }
    }
  } else {
    try {
      fs.chmodSync(dir, 0o750);
      fs.chmodSync(storage, 0o750);
    } catch {
      /* ignore */
    }
  }
  return dir;
}

/** 解析当前生效的代码目录：优先 current 软链接 → .current 指针文件 → 旧扁平目录兜底 */
export function appCurrentCodeDir(appId: string): string {
  const siteDir = appSiteDir(appId);
  const linkPath = path.join(siteDir, 'current');
  try {
    const stat = fs.lstatSync(linkPath);
    if (stat.isSymbolicLink() || stat.isDirectory()) {
      return fs.realpathSync(linkPath);
    }
  } catch {
    /* 不存在则检查指针文件 */
  }
  const pointerPath = path.join(siteDir, POINTER_FILE);
  try {
    const relId = fs.readFileSync(pointerPath, 'utf8').trim();
    if (relId) {
      const target = appReleaseDir(appId, relId);
      if (fs.existsSync(target)) return target;
    }
  } catch {
    /* 不存在则回落旧扁平目录 */
  }
  return siteDir;
}

/** 原子切换 current 软链接（不支持软链环境回退指针文件）并更新 app_releases.is_current */
export function switchCurrentRelease(appId: string, releaseId: string): void {
  const siteDir = appSiteDir(appId);
  const targetRel = path.join('releases', releaseId);
  const targetAbs = appReleaseDir(appId, releaseId);
  if (!fs.existsSync(targetAbs)) {
    throw new HttpError(404, 'RELEASE_DIR_MISSING', `版本目录不存在: ${releaseId}`);
  }
  fs.mkdirSync(siteDir, { recursive: true });
  const linkPath = path.join(siteDir, 'current');
  const tmpLink = path.join(siteDir, `.current.tmp.${randomBytes(4).toString('hex')}`);
  let symlinkOk = false;
  try {
    fs.symlinkSync(targetRel, tmpLink, 'dir');
    fs.renameSync(tmpLink, linkPath);
    symlinkOk = true;
  } catch {
    try {
      fs.rmSync(tmpLink, { force: true });
    } catch {
      /* ignore */
    }
  }
  // 始终写入指针文件兜底（便于跨平台或软链失效时回退）
  const pointerTmp = path.join(siteDir, `.current.ptr.${randomBytes(4).toString('hex')}`);
  fs.writeFileSync(pointerTmp, `${releaseId}\n`, 'utf8');
  fs.renameSync(pointerTmp, path.join(siteDir, POINTER_FILE));
  if (!symlinkOk) {
    try {
      fs.rmSync(linkPath, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  // 更新 DB 标记
  const tx = getSqlite().transaction(() => {
    getDb().update(appReleases).set({ isCurrent: false }).where(eq(appReleases.appId, appId)).run();
    getDb()
      .update(appReleases)
      .set({ isCurrent: true })
      .where(and(eq(appReleases.appId, appId), eq(appReleases.releaseId, releaseId)))
      .run();
  });
  tx();
}

function formatTs(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  );
}

/** 计算唯一 release_id（无版本号或重名版本号自动追加时间戳+随机后缀兜底，永不拦截上传） */
export function resolveReleaseId(appId: string, rawDeclaredVersion: string | null | undefined, now = Date.now()): string {
  const declared = String(rawDeclaredVersion ?? '').trim();
  const suffix = `${formatTs(now)}-${randomBytes(2).toString('hex')}`;
  const existingRows = getDb()
    .select({ releaseId: appReleases.releaseId })
    .from(appReleases)
    .where(eq(appReleases.appId, appId))
    .all();
  const existingSet = new Set(existingRows.map((r) => r.releaseId));

  const valid = VERSION_SAFE_RE.test(declared);
  if (!valid || (declared === '0.0.0' && existingSet.size > 0)) {
    return `unversioned-${suffix}`;
  }
  if (existingSet.has(declared) || fs.existsSync(appReleaseDir(appId, declared))) {
    return `${declared}-${suffix}`;
  }
  return declared;
}

/** 清理超出 APP_KEEP_RELEASES 上限的更早非当前快照（保留当前版与待审最新版） */
export function pruneOldReleases(appId: string): number {
  const keep = Math.max(1, getSettingInt('APP_KEEP_RELEASES', 5));
  const rows = getDb()
    .select()
    .from(appReleases)
    .where(eq(appReleases.appId, appId))
    .orderBy(desc(appReleases.createdAt), desc(appReleases.id))
    .all();
  if (rows.length <= keep) return 0;

  const app = findApp(appId);
  const latestId = rows[0]?.id;
  let removed = 0;
  let kept = 0;
  for (const r of rows) {
    const protectedRow = r.isCurrent || (app?.reviewStatus === 'pending' && r.id === latestId);
    if (protectedRow || kept < keep) {
      kept++;
      continue;
    }
    try {
      fs.rmSync(appReleaseDir(appId, r.releaseId), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    getDb().delete(appReleases).where(eq(appReleases.id, r.id)).run();
    removed++;
  }
  return removed;
}

/** 将单个存量扁平目录平滑迁移到 appdata/<id> + appsites/<id>/releases/legacy-initial */
export function migrateSingleLegacyApp(appId: string): boolean {
  const siteDir = appSiteDir(appId);
  if (!fs.existsSync(siteDir) || !fs.statSync(siteDir).isDirectory()) return false;
  if (fs.existsSync(appReleasesRoot(appId))) return false; // 已是新结构

  const entries = fs.readdirSync(siteDir);
  if (entries.length === 0) return false;

  const dataDir = ensureAppDataDir(appId);
  // 1. 搬迁持久化数据（app.sqlite* 与 storage/）到 data/appdata/<appId>/
  for (const name of ['app.sqlite', 'app.sqlite-wal', 'app.sqlite-shm', 'storage']) {
    const src = path.join(siteDir, name);
    const dst = path.join(dataDir, name);
    if (!fs.existsSync(src)) continue;
    if (name === 'storage' && fs.existsSync(dst)) {
      // 合并而非覆盖已有 storage
      fs.cpSync(src, dst, { recursive: true, force: false });
      fs.rmSync(src, { recursive: true, force: true });
    } else if (!fs.existsSync(dst)) {
      fs.renameSync(src, dst);
    }
  }

  // 2. 收拢原代码进 releases/legacy-initial/
  const relId = 'legacy-initial';
  const relDir = appReleaseDir(appId, relId);
  fs.mkdirSync(relDir, { recursive: true });
  for (const name of fs.readdirSync(siteDir)) {
    if (name === 'releases' || name === 'current' || name === POINTER_FILE) continue;
    const src = path.join(siteDir, name);
    const dst = path.join(relDir, name);
    fs.renameSync(src, dst);
  }

  // 3. 写入初始 app_releases 记录（若 apps 表已有该应用）并建 current 指针
  const existingApp = findApp(appId);
  let manifestJson = existingApp?.manifestJson ?? '{}';
  const manifestFile = path.join(relDir, 'manifest.json');
  if (fs.existsSync(manifestFile)) {
    try {
      manifestJson = fs.readFileSync(manifestFile, 'utf8');
    } catch {
      /* ignore */
    }
  }
  let declaredVersion = '0.0.0';
  try {
    const parsed = JSON.parse(manifestJson) as { version?: string };
    if (parsed.version) declaredVersion = String(parsed.version);
  } catch {
    /* ignore */
  }

  if (existingApp) {
    getDb()
      .insert(appReleases)
      .values({
        appId,
        releaseId: relId,
        declaredVersion,
        manifestJson,
        signatureStatus: existingApp.signatureStatus,
        createdBy: existingApp.ownerUserId,
        isCurrent: true,
        createdAt: existingApp.updatedAt || Date.now(),
      })
      .onConflictDoNothing()
      .run();
  }
  switchCurrentRelease(appId, relId);
  return true;
}

/** 启动时扫描 data/appsites/*，平滑迁移全部存量扁平应用（幂等无损） */
export function migrateLegacyAppSites(): number {
  const root = path.join(config.dataDir, 'appsites');
  if (!fs.existsSync(root)) return 0;
  let migrated = 0;
  for (const name of fs.readdirSync(root)) {
    if (name.includes('_tmp_')) continue;
    try {
      if (migrateSingleLegacyApp(name)) {
        migrated++;
        console.log(`[releases] 已平滑迁移存量应用: ${name}`);
      }
    } catch (err) {
      console.error(`[releases] 迁移应用 ${name} 失败:`, err);
    }
  }
  return migrated;
}

export interface DeployReleaseOptions {
  zipBuf: Buffer;
  actorUserId: number;
  actorRole: 'admin' | 'user';
  actorLabel: string;
  ip: string | null;
  channel: 'admin' | 'user' | 'mcp';
  visibility?: string;
  groupId?: number | null;
  allowGroupIds?: number[];
  allowUserIds?: number[];
  passUser?: boolean;
  urlSecret?: string;
}

export interface DeployReleaseResult {
  appId: string;
  releaseId: string;
  declaredVersion: string;
  isNew: boolean;
  activated: boolean;
  reviewStatus: string;
  visibility: string;
  signatureStatus: SignatureCheck['status'];
  manifest: ReturnType<typeof validateManifest>;
  rawManifest: Record<string, unknown>;
  llmProvisioned: boolean;
}

function safeParseJson(v: string | null): Record<string, unknown> | null {
  if (!v) return null;
  try {
    return JSON.parse(v) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * 统一发布核心服务：管理后台上传、用户提交、MCP 直推共用此链路。
 * 保证持久化目录 appdata/<id> 永不被覆盖；依赖装入 releases/<relId>/.deps；
 * 失败自动清理新版本目录，线上旧版毫发无损。
 */
export async function deployPackageRelease(opts: DeployReleaseOptions): Promise<DeployReleaseResult> {
  const stagingRoot = path.join(config.dataDir, 'appsites', `_stage_tmp_${randomBytes(8).toString('hex')}`);
  let rawManifest: Record<string, unknown>;
  let manifest: ReturnType<typeof validateManifest>;
  let signatureCheck: SignatureCheck;

  try {
    const r = storePackageFilesToDir(stagingRoot, opts.zipBuf);
    rawManifest = r.manifest;
    manifest = validateManifest(r.manifest);
    signatureCheck = checkPackageSignature(r.entries, r.signature as SignatureObj | null);
  } catch (err) {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'PACKAGE_INVALID', err instanceof Error ? err.message : '包校验失败');
  }

  if (signatureCheck.status === 'invalid') {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
    throw new HttpError(400, 'PACKAGE_TAMPERED', `包签名校验失败：${signatureCheck.reason ?? '签名无效'}`);
  }

  const appId = manifest.name;
  const existing = findApp(appId);
  const isAdmin = opts.actorRole === 'admin';

  // Fail-Closed 门禁：非管理员上传/推送 Python 包必须在强隔离生效且管理员开启开关后才放行
  // （在落盘正式版本目录与 pip 安装依赖之前拦截；纯 HTML 静态包不拉起服务端进程，不受此限）
  if (manifest.type === 'python' && !isAdmin) {
    const gate = canOrdinaryUserUploadPython();
    if (!gate.ok) {
      fs.rmSync(stagingRoot, { recursive: true, force: true });
      throw new HttpError(403, gate.code, gate.message);
    }
  }

  if (existing) {
    const isOwner = existing.ownerUserId === opts.actorUserId;
    if (opts.channel === 'mcp' ? !isOwner : !isOwner && !isAdmin) {
      fs.rmSync(stagingRoot, { recursive: true, force: true });
      throw new HttpError(409, 'APP_EXISTS', '同名应用已被其他用户占用，请更换 manifest.name');
    }
    // 存量扁平老应用在更新前先无损搬迁
    migrateSingleLegacyApp(appId);
    // 若既有应用尚无任何 app_releases 记录（例如通过简单 HTML 页接入后转为包更新），补记基线当前版
    const hasAnyRel = getDb()
      .select({ id: appReleases.id })
      .from(appReleases)
      .where(eq(appReleases.appId, appId))
      .get();
    if (!hasAnyRel) {
      const curDir = appCurrentCodeDir(appId);
      const baseRelId = path.basename(curDir) !== appId ? path.basename(curDir) : 'legacy-initial';
      getDb()
        .insert(appReleases)
        .values({
          appId,
          releaseId: baseRelId,
          declaredVersion: '0.0.0',
          manifestJson: existing.manifestJson ?? JSON.stringify({ name: appId, display_name: existing.name, version: '0.0.0' }),
          signatureStatus: existing.signatureStatus ?? 'unsigned',
          signatureKeyId: existing.signatureKeyId ?? null,
          createdBy: existing.ownerUserId ?? null,
          isCurrent: true,
          createdAt: existing.createdAt,
        })
        .run();
    }
  }

  ensureAppDataDir(appId);
  const now = Date.now();
  const rawDeclared = rawManifest.version != null ? String(rawManifest.version) : '';
  const releaseId = resolveReleaseId(appId, rawDeclared, now);
  const releaseDir = appReleaseDir(appId, releaseId);
  fs.mkdirSync(path.dirname(releaseDir), { recursive: true });
  fs.renameSync(stagingRoot, releaseDir);

  // 声明制依赖安装（统一覆盖管理通道、用户提交与 MCP 直推）：装入该版本独立的 .deps/
  // 失败仅删除本新版本目录，线上旧版完全不受影响！
  if (manifest.type === 'python' && manifest.requirements.length > 0) {
    try {
      await installPyDepsAtDir(releaseDir, manifest.requirements);
    } catch (err) {
      fs.rmSync(releaseDir, { recursive: true, force: true });
      throw err;
    }
  }

  const mergedManifest = JSON.stringify({
    ...(existing ? safeParseJson(existing.manifestJson) || {} : {}),
    ...rawManifest,
    ...manifest,
  });
  const isHtml = manifest.type === 'html';
  const verified = signatureCheck.status === 'verified';
  const sigKeyId = signatureCheck.keyId ?? null;

  if (!existing) {
    const visibility = opts.channel === 'mcp' ? 'private' : (opts.visibility ?? 'private');
    const reviewStatus = opts.channel === 'mcp' ? 'none' : opts.channel === 'admin' || verified ? 'approved' : 'none';
    const resolvedGroup = resolveAppGroupInput(opts.channel === 'admin' ? opts.groupId : null);
    const tx = getSqlite().transaction(() => {
      getDb()
        .insert(apps)
        .values({
          id: appId,
          name: manifest.displayName,
          description: String(rawManifest.description ?? ''),
          category: resolvedGroup.groupName,
          groupId: resolvedGroup.groupId,
          visibility,
          kind: isHtml ? 'html' : 'package',
          ownerUserId: opts.actorUserId,
          passUser: opts.passUser ?? manifest.capabilities.includes('llm'),
          upstream: '',
          urlSecretEnc: opts.urlSecret ? encryptSecret(opts.urlSecret) : null,
          manifestJson: mergedManifest,
          runtimeMode: isHtml ? null : manifest.runtime,
          signatureStatus: signatureCheck.status,
          signatureKeyId: sigKeyId,
          reviewStatus,
          enabled: true,
          createdAt: now,
          updatedAt: now,
        })
        .run();
      if (opts.allowGroupIds || opts.allowUserIds) {
        setAcl(appId, {
          allowGroupIds: opts.allowGroupIds ?? [],
          allowUserIds: opts.allowUserIds ?? [],
        });
      }
      getDb()
        .insert(appReleases)
        .values({
          appId,
          releaseId,
          declaredVersion: manifest.version,
          manifestJson: mergedManifest,
          signatureStatus: signatureCheck.status,
          signatureKeyId: sigKeyId,
          createdBy: opts.actorUserId,
          isCurrent: true,
          createdAt: now,
        })
        .run();
    });
    tx();
    switchCurrentRelease(appId, releaseId);
    ensureAutoProvisionedToken(appId);
    audit(opts.actorLabel, opts.ip, 'app.package.create', {
      name: appId,
      releaseId,
      version: manifest.version,
      channel: opts.channel,
      signature: signatureCheck.status,
      ...(sigKeyId ? { signatureKeyId: sigKeyId } : {}),
    });
    return {
      appId,
      releaseId,
      declaredVersion: manifest.version,
      isNew: true,
      activated: true,
      reviewStatus,
      visibility,
      signatureStatus: signatureCheck.status,
      manifest,
      rawManifest,
      llmProvisioned: manifest.capabilities.includes('llm'),
    };
  }

  // 更新已有应用：
  // 若已非私有且由普通归属者或 MCP 通道推送未签名/非可信新版 → 仅落入 app_releases 待审，不切换线上 current 也不停服！
  const needsStagedReview =
    opts.channel === 'mcp'
      ? !verified && existing.visibility !== 'private'
      : !isAdmin && !verified && existing.visibility !== 'private';

  if (needsStagedReview) {
    const tx = getSqlite().transaction(() => {
      getDb()
        .insert(appReleases)
        .values({
          appId,
          releaseId,
          declaredVersion: manifest.version,
          manifestJson: mergedManifest,
          signatureStatus: signatureCheck.status,
          signatureKeyId: sigKeyId,
          createdBy: opts.actorUserId,
          isCurrent: false,
          createdAt: now,
        })
        .run();
      getDb()
        .update(apps)
        .set({
          reviewStatus: 'pending',
          submittedAt: now,
          updatedAt: now,
        })
        .where(eq(apps.id, appId))
        .run();
    });
    tx();
    pruneOldReleases(appId);
    audit(opts.actorLabel, opts.ip, 'app.package.update_staged', {
      name: appId,
      releaseId,
      version: manifest.version,
      channel: opts.channel,
      signature: signatureCheck.status,
      ...(sigKeyId ? { signatureKeyId: sigKeyId } : {}),
    });
    return {
      appId,
      releaseId,
      declaredVersion: manifest.version,
      isNew: false,
      activated: false,
      reviewStatus: 'pending',
      visibility: existing.visibility,
      signatureStatus: signatureCheck.status,
      manifest,
      rawManifest,
      llmProvisioned: manifest.capabilities.includes('llm'),
    };
  }

  // 立即切换生效（私有应用 / 管理员通道 / 官方签名免审）
  const nextReview = isAdmin || verified ? 'approved' : existing.reviewStatus;
  const groupPatch =
    opts.channel === 'admin' && opts.groupId !== undefined
      ? (() => {
          const g = resolveAppGroupInput(opts.groupId);
          return { groupId: g.groupId, category: g.groupName };
        })()
      : {};
  const tx = getSqlite().transaction(() => {
    getDb()
      .insert(appReleases)
      .values({
        appId,
        releaseId,
        declaredVersion: manifest.version,
        manifestJson: mergedManifest,
        signatureStatus: signatureCheck.status,
        signatureKeyId: sigKeyId,
        createdBy: opts.actorUserId,
        isCurrent: false,
        createdAt: now,
      })
      .run();
    getDb()
      .update(apps)
      .set({
        name: manifest.displayName || existing.name,
        description: String(rawManifest.description ?? existing.description),
        kind: isHtml ? 'html' : 'package',
        runtimeMode: isHtml ? null : manifest.runtime,
        manifestJson: mergedManifest,
        signatureStatus: signatureCheck.status,
        signatureKeyId: sigKeyId,
        reviewStatus: nextReview,
        ...groupPatch,
        ...(opts.channel === 'admin' && opts.visibility ? { visibility: opts.visibility } : {}),
        ...(opts.passUser !== undefined ? { passUser: opts.passUser } : {}),
        ...(opts.urlSecret !== undefined ? { urlSecretEnc: opts.urlSecret ? encryptSecret(opts.urlSecret) : null } : {}),
        submittedAt: now,
        updatedAt: now,
      })
      .where(eq(apps.id, appId))
      .run();
    if (opts.channel === 'admin' && (opts.allowGroupIds || opts.allowUserIds)) {
      setAcl(appId, {
        allowGroupIds: opts.allowGroupIds ?? [],
        allowUserIds: opts.allowUserIds ?? [],
      });
    }
  });
  tx();
  switchCurrentRelease(appId, releaseId);
  stopPersistentFor(appId);
  ensureAutoProvisionedToken(appId);
  pruneOldReleases(appId);
  audit(opts.actorLabel, opts.ip, 'app.package.update', {
    name: appId,
    releaseId,
    version: manifest.version,
    channel: opts.channel,
    signature: signatureCheck.status,
    ...(sigKeyId ? { signatureKeyId: sigKeyId } : {}),
  });
  return {
    appId,
    releaseId,
    declaredVersion: manifest.version,
    isNew: false,
    activated: true,
    reviewStatus: nextReview,
    visibility: opts.channel === 'admin' && opts.visibility ? opts.visibility : existing.visibility,
    signatureStatus: signatureCheck.status,
    manifest,
    rawManifest,
    llmProvisioned: manifest.capabilities.includes('llm'),
  };
}

/** 管理员审批通过时，若有待生效的新版本快照，正式将 current 切换到该新版并重启沙箱 */
export function activateLatestReleaseOnApprove(appId: string): string | null {
  const rows = getDb()
    .select()
    .from(appReleases)
    .where(eq(appReleases.appId, appId))
    .orderBy(desc(appReleases.createdAt), desc(appReleases.id))
    .all();
  const latest = rows[0];
  if (!latest || latest.isCurrent) return null;
  if (!fs.existsSync(appReleaseDir(appId, latest.releaseId))) return null;

  let runtimeMode: string | null = null;
  let kind: string | undefined;
  let description: string | undefined;
  try {
    const m = JSON.parse(latest.manifestJson) as { type?: string; runtime?: string; description?: string };
    if (m.type === 'html') {
      kind = 'html';
      runtimeMode = null;
    } else if (m.type === 'python') {
      kind = 'package';
      runtimeMode = m.runtime ?? 'invoked';
    }
    if (typeof m.description === 'string') description = m.description;
  } catch {
    /* ignore */
  }

  switchCurrentRelease(appId, latest.releaseId);
  getDb()
    .update(apps)
    .set({
      manifestJson: latest.manifestJson,
      signatureStatus: latest.signatureStatus,
      signatureKeyId: latest.signatureKeyId,
      ...(kind ? { kind, runtimeMode } : {}),
      ...(description !== undefined ? { description } : {}),
      updatedAt: Date.now(),
    })
    .where(eq(apps.id, appId))
    .run();
  stopPersistentFor(appId);
  pruneOldReleases(appId);
  return latest.releaseId;
}

/** 列出某应用的全部版本快照（最新在前） */
export function listAppReleases(appId: string) {
  migrateSingleLegacyApp(appId);
  const rows = getDb()
    .select()
    .from(appReleases)
    .where(eq(appReleases.appId, appId))
    .orderBy(desc(appReleases.createdAt), desc(appReleases.id))
    .all();
  const app = findApp(appId);
  return rows.map((r, idx) => ({
    id: r.id,
    releaseId: r.releaseId,
    declaredVersion: r.declaredVersion,
    signatureStatus: r.signatureStatus,
    signatureKeyId: r.signatureKeyId,
    createdBy: r.createdBy,
    isCurrent: r.isCurrent,
    pendingActivation: idx === 0 && !r.isCurrent && app?.reviewStatus === 'pending',
    existsOnDisk: fs.existsSync(appReleaseDir(appId, r.releaseId)),
    createdAt: r.createdAt,
  }));
}

/** 一键回滚到指定 releaseId（持久化 appdata/<id> 原封不动保留） */
export function rollbackAppRelease(
  appId: string,
  releaseId: string,
  actor: { id: number; role: 'admin' | 'user'; label: string; ip: string | null },
): { releaseId: string; declaredVersion: string } {
  const app = findApp(appId);
  if (!app) throw new HttpError(404, 'APP_NOT_FOUND', '应用不存在');
  if (actor.role !== 'admin' && app.ownerUserId !== actor.id) {
    throw new HttpError(403, 'FORBIDDEN', '只有应用归属者或管理员可以回滚版本');
  }
  const target = getDb()
    .select()
    .from(appReleases)
    .where(and(eq(appReleases.appId, appId), eq(appReleases.releaseId, releaseId)))
    .get();
  if (!target) throw new HttpError(404, 'RELEASE_NOT_FOUND', '目标版本快照不存在');
  if (!fs.existsSync(appReleaseDir(appId, releaseId))) {
    throw new HttpError(404, 'RELEASE_DIR_MISSING', '目标版本目录已清理，无法回滚');
  }

  // 非管理员不允许对公开/非私有应用用「回滚」接口绕过审核激活待审新版
  if (actor.role !== 'admin' && app.visibility !== 'private' && app.reviewStatus === 'pending') {
    const latest = getDb()
      .select()
      .from(appReleases)
      .where(eq(appReleases.appId, appId))
      .orderBy(desc(appReleases.createdAt), desc(appReleases.id))
      .limit(1)
      .get();
    if (latest && latest.id === target.id && !target.isCurrent) {
      throw new HttpError(403, 'REVIEW_REQUIRED', '该新版本尚未通过审核，不能直接上线');
    }
  }

  let runtimeMode = app.runtimeMode;
  let kind = app.kind;
  try {
    const m = JSON.parse(target.manifestJson) as { type?: string; runtime?: string };
    if (m.type === 'html') {
      kind = 'html';
      runtimeMode = null;
    } else if (m.type === 'python') {
      kind = 'package';
      runtimeMode = m.runtime ?? 'invoked';
    }
  } catch {
    /* ignore */
  }

  switchCurrentRelease(appId, target.releaseId);
  getDb()
    .update(apps)
    .set({
      kind,
      runtimeMode,
      manifestJson: target.manifestJson,
      signatureStatus: target.signatureStatus,
      signatureKeyId: target.signatureKeyId,
      updatedAt: Date.now(),
    })
    .where(eq(apps.id, appId))
    .run();
  stopPersistentFor(appId);
  audit(actor.label, actor.ip, 'app.release.rollback', { appId, releaseId: target.releaseId });
  return { releaseId: target.releaseId, declaredVersion: target.declaredVersion };
}
