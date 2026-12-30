/**
 * 管理端应用 CRUD（B4/E1）：保存即生效（registry 直读 DB）。
 * 安全校验：upstream 仅允许 localhost/内网地址（PRD 非功能需求），
 * 可用 APP_ALLOW_PUBLIC_UPSTREAM 显式放开（高级项）。
 */
import express, { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { DEFAULT_APP_GROUP_NAME } from '@aap/shared';
import { getDb } from '../db/index.js';
import { apps, llmAppTokens } from '../db/schema.js';
import { HttpError, h } from '../lib/httpError.js';
import { requireAdmin } from '../lib/auth.js';
import { isSlug, idConflictsWithGatewayPrefix, listApps, findApp, getAcl, setAcl } from '../gateway/registry.js';
import { writeHtmlApp, storePackageFiles, validateManifest, appSiteDir, appCurrentCodeDir } from '../gateway/staticApp.js';
import { checkPackageSignature, type SignatureObj } from '../lib/signing.js';
import { encryptSecret } from '../lib/cryptoSecrets.js';
import { getSettingBool, getSetting } from '../lib/settings.js';
import { audit } from '../lib/audit.js';
import { probeAll } from '../gateway/health.js';
import { evaluateDirectNetPolicy, normalizeDirectNetRules, stopPersistentFor } from '../lib/sandbox.js';
import { deployPackageRelease } from '../lib/appReleases.js';
import {
  countDefaultGroupApps,
  createAppGroup,
  deleteAppGroup,
  getAppGroupAppIds,
  listAppGroups,
  resolveAppGroupInput,
  setAppGroupApps,
  updateAppGroup,
} from '../lib/appGroups.js';

export const adminAppsRouter = Router();

adminAppsRouter.use('/admin/apps', requireAdmin);
adminAppsRouter.use('/admin/app-groups', requireAdmin);

interface AppPayload {
  id?: string;
  name?: string;
  description?: string;
  icon?: string;
  category?: string;
  groupId?: number | null;
  visibility?: string;
  passUser?: boolean;
  upstream?: string;
  urlSecret?: string;
  enabled?: boolean;
  sort?: number;
  kind?: string;
  /** kind=html 编辑页面内容（PUT 时生效） */
  html?: string;
  /** 仅管理员可配：kind=package 的直连网络白名单（host:port 或 *） */
  sandboxDirectNet?: string;
  /** 仅管理员可配：直连网络白名单是否强制要求可信签名（默认 true） */
  sandboxDirectNetRequireSig?: boolean;
  allowedGroupIds?: number[];
  allowedUserIds?: number[];
  allowGroupIds?: number[];
  allowUserIds?: number[];
}

const VISIBILITIES = new Set(['public', 'login', 'restricted', 'private']);

function ensureRestrictedAcl(visibility: string, allowGroupIds: number[], allowUserIds: number[]): void {
  if (visibility === 'restricted' && allowGroupIds.length === 0 && allowUserIds.length === 0) {
    throw new HttpError(400, 'ACL_EMPTY', '指定可见模式必须至少选择一个授权分组或账号');
  }
}

/** 内网/本机地址校验（字面量；DNS 主机名可用高级设置放开） */
export function isInternalUpstream(hostname: string): boolean {
  if (getSettingBool('APP_ALLOW_PUBLIC_UPSTREAM', false)) return true;
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h === '::1' || h.endsWith('.local') || h.endsWith('.lan')) return true;
  if (/^127\./.test(h)) return true;
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  const m = h.match(/^172\.(\d+)\./);
  if (m) {
    const second = Number(m[1]);
    if (second >= 16 && second <= 31) return true;
  }
  // IPv6 私有 fc00::/7
  if (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('[fc') || h.startsWith('[fd')) return true;
  return false;
}

function parseUpstream(upstream: string): URL {
  let url: URL;
  try {
    url = new URL(upstream);
  } catch {
    throw new HttpError(400, 'INVALID_UPSTREAM', '上游地址不是合法 URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HttpError(400, 'INVALID_UPSTREAM', '上游协议必须是 http/https');
  }
  if (!isInternalUpstream(url.hostname)) {
    throw new HttpError(400, 'UPSTREAM_NOT_INTERNAL', '上游仅允许本机/内网地址（可在高级设置中放开）');
  }
  return url;
}

adminAppsRouter.get(
  '/admin/apps',
  h(async (_req, res) => {
    const groupById = new Map(listAppGroups().map((g) => [g.id, g]));
    res.json({
      // passUser 身份链验签密钥（同「安全 → 高级项」AAP_SIGN_SECRET）：前端在应用
      // 表单勾选 passUser 时展示，供上游应用复制配置；沙箱侧由 baseEnv 自动注入
      signSecret: getSetting('AAP_SIGN_SECRET') ?? '',
      apps: listApps().map((a) => {
        const acl = getAcl(a.id);
        const grp = a.groupId != null ? groupById.get(a.groupId) : undefined;
        const groupName = grp ? grp.name : DEFAULT_APP_GROUP_NAME;
        return {
          id: a.id,
          name: a.name,
          description: a.description,
          icon: a.icon,
          category: groupName,
          groupId: grp ? grp.id : null,
          groupName,
          visibility: a.visibility,
          passUser: a.passUser,
          upstream: a.upstream,
          kind: a.kind,
          runtimeMode: a.runtimeMode,
          ownerUserId: a.ownerUserId,
          signatureStatus: a.signatureStatus,
          signatureKeyId: a.signatureKeyId,
          sandboxDirectNet: a.sandboxDirectNet ?? '',
          sandboxDirectNetRequireSig: a.sandboxDirectNetRequireSig !== false,
          directNetStatus: a.kind === 'package' ? evaluateDirectNetPolicy(a.id) : null,
          hasUrlSecret: Boolean(a.urlSecretEnc),
          enabled: a.enabled,
          sort: a.sort,
          healthState: a.healthState,
          lastProbeAt: a.lastProbeAt,
          allowGroupIds: acl.allowGroupIds,
          allowUserIds: acl.allowUserIds,
        };
      }),
    });
  }),
);

adminAppsRouter.post(
  '/admin/apps',
  h(async (req, res) => {
    const body = (req.body ?? {}) as AppPayload;
    const id = String(body.id ?? '').trim();
    if (!isSlug(id)) throw new HttpError(400, 'INVALID_ID', '应用 ID 需为小写字母/数字/连字符（字母或数字开头）');
    if (idConflictsWithGatewayPrefix(id))
      throw new HttpError(400, 'INVALID_ID', '该应用 ID 与 FPK 统一网关入口路径冲突，请更换 ID');
    if (findApp(id)) throw new HttpError(409, 'APP_EXISTS', '应用 ID 已存在');
    if (!body.name?.trim()) throw new HttpError(400, 'INVALID_NAME', '请填写应用名称');
    const kind = (body.kind as string) ?? 'upstream';
    if (kind === 'upstream') {
      if (!body.upstream) throw new HttpError(400, 'INVALID_UPSTREAM', '请填写上游地址');
      parseUpstream(body.upstream);
    }
    const visibility = (body.visibility as string) ?? 'login';
    if (!VISIBILITIES.has(visibility)) {
      throw new HttpError(400, 'INVALID_VISIBILITY', '访问策略必须是 public/login/restricted/private');
    }
    const resolvedGroup = resolveAppGroupInput(body.groupId);
    const allowGroupIds = body.allowedGroupIds ?? body.allowGroupIds ?? [];
    const allowUserIds = body.allowedUserIds ?? body.allowUserIds ?? [];
    ensureRestrictedAcl(visibility, allowGroupIds, allowUserIds);

    const now = Date.now();
    getDb()
      .insert(apps)
      .values({
        id,
        name: body.name.trim(),
        description: body.description?.trim() ?? '',
        icon: body.icon ?? null,
        category: resolvedGroup.groupName,
        groupId: resolvedGroup.groupId,
        visibility,
        kind: (body.kind as string) ?? 'upstream',
        ownerUserId: req.user!.id,
        passUser: body.passUser ?? false,
        upstream: body.upstream ?? '',
        urlSecretEnc: body.urlSecret ? encryptSecret(body.urlSecret) : null,
        enabled: body.enabled ?? true,
        sort: body.sort ?? 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    setAcl(id, { allowGroupIds, allowUserIds });
    audit(`${req.user!.kind}:${req.user!.id}`, req.clientIp ?? null, 'app.create', { id });
    void probeAll();
    res.json({ ok: true, id });
  }),
);

adminAppsRouter.get(
  '/admin/apps/:id/html',
  h(async (req, res) => {
    const app = findApp(String(req.params.id ?? ''));
    if (!app) throw new HttpError(404, 'APP_NOT_FOUND', '应用不存在');
    if (app.kind !== 'html') throw new HttpError(400, 'NOT_HTML', '仅门户托管的 HTML 应用可读取页面内容');
    const file = path.join(appCurrentCodeDir(app.id), 'index.html');
    if (!fs.existsSync(file)) throw new HttpError(404, 'NO_CONTENT', '该应用尚无页面文件');
    res.json({ html: fs.readFileSync(file, 'utf8') });
  }),
);

adminAppsRouter.put(
  '/admin/apps/:id',
  h(async (req, res) => {
    const id = String(req.params.id ?? '');
    const existing = findApp(id);
    if (!existing) throw new HttpError(404, 'APP_NOT_FOUND', '应用不存在');
    const body = (req.body ?? {}) as AppPayload;

    // HTML 页面内容更新（保存即生效；仅 kind=html）
    if (body.html !== undefined) {
      if (existing.kind !== 'html') throw new HttpError(400, 'NOT_HTML', '仅门户托管的 HTML 应用可更新页面内容');
      const html = String(body.html);
      if (!html.trim()) throw new HttpError(400, 'INVALID_HTML', '页面内容不能为空');
      if (html.length > 2 * 1024 * 1024) throw new HttpError(400, 'HTML_TOO_LARGE', '页面过大（≤2MB）');
      writeHtmlApp(id, html);
      audit(`${req.user!.kind}:${req.user!.id}`, req.clientIp ?? null, 'app.html.update', { id, bytes: html.length });
    }

    const patch: Partial<typeof apps.$inferInsert> = { updatedAt: Date.now() };
    if (body.name !== undefined) patch.name = body.name.trim();
    if (body.description !== undefined) patch.description = body.description;
    if (body.icon !== undefined) patch.icon = body.icon;
    if (body.groupId !== undefined) {
      const resolvedGroup = resolveAppGroupInput(body.groupId);
      patch.groupId = resolvedGroup.groupId;
      patch.category = resolvedGroup.groupName;
    } else if (body.category !== undefined) {
      patch.category = body.category;
    }
    if (body.visibility !== undefined) {
      if (!VISIBILITIES.has(body.visibility)) throw new HttpError(400, 'INVALID_VISIBILITY', '访问策略必须是 public/login/restricted/private');
      patch.visibility = body.visibility;
    }
    if (body.passUser !== undefined) {
      // 开关变化即停掉 persistent 进程：沙箱 env 里的 AAP_SIGN_SECRET 随下次访问
      // 以新配置重新拉起（env 是 spawn 时定格的）
      if (body.passUser !== existing.passUser) stopPersistentFor(id);
      patch.passUser = body.passUser;
    }
    if (body.upstream !== undefined) {
      parseUpstream(body.upstream);
      patch.upstream = body.upstream;
    }
    if (body.urlSecret !== undefined) {
      // 空串 = 清除；undefined = 保持不变
      patch.urlSecretEnc = body.urlSecret ? encryptSecret(body.urlSecret) : null;
    }
    if (body.enabled !== undefined) patch.enabled = body.enabled;
    if (body.sort !== undefined) patch.sort = body.sort;

    let sandboxPolicyChanged = false;
    if (body.sandboxDirectNet !== undefined || body.sandboxDirectNetRequireSig !== undefined) {
      if (existing.kind !== 'package') {
        throw new HttpError(400, 'NOT_PACKAGE', '直连网络白名单仅对 Python .neon-aap 应用生效');
      }
      if (body.sandboxDirectNet !== undefined) {
        const normalized = normalizeDirectNetRules(body.sandboxDirectNet);
        const nextVal = normalized || null;
        if (nextVal !== (existing.sandboxDirectNet ?? null)) sandboxPolicyChanged = true;
        patch.sandboxDirectNet = nextVal;
      }
      if (body.sandboxDirectNetRequireSig !== undefined) {
        const nextReq = Boolean(body.sandboxDirectNetRequireSig);
        if (nextReq !== (existing.sandboxDirectNetRequireSig !== false)) sandboxPolicyChanged = true;
        patch.sandboxDirectNetRequireSig = nextReq;
      }
    }

    const currentAcl = getAcl(id);
    const hasAclPatch =
      body.allowedGroupIds !== undefined ||
      body.allowedUserIds !== undefined ||
      body.allowGroupIds !== undefined ||
      body.allowUserIds !== undefined;
    const nextAcl = {
      allowGroupIds: body.allowedGroupIds ?? body.allowGroupIds ?? currentAcl.allowGroupIds,
      allowUserIds: body.allowedUserIds ?? body.allowUserIds ?? currentAcl.allowUserIds,
    };
    const nextVisibility = patch.visibility ?? existing.visibility;
    if (body.visibility !== undefined || hasAclPatch) {
      ensureRestrictedAcl(nextVisibility, nextAcl.allowGroupIds, nextAcl.allowUserIds);
    }

    getDb().update(apps).set(patch).where(eq(apps.id, id)).run();
    if (sandboxPolicyChanged) {
      stopPersistentFor(id);
      const evalRes = evaluateDirectNetPolicy(id);
      audit(`${req.user!.kind}:${req.user!.id}`, req.clientIp ?? null, 'admin.app.sandbox_policy', {
        id,
        sandboxDirectNet: evalRes.configured,
        sandboxDirectNetRequireSig: evalRes.requireSig,
        effective: Boolean(evalRes.effective),
        ...(evalRes.blockedReason ? { blockedReason: evalRes.blockedReason } : {}),
        ...(evalRes.verifiedKeyId ? { verifiedKeyId: evalRes.verifiedKeyId } : {}),
      });
    }
    // ACL 受众更新：任一侧提交即生效，未提交的一侧保留现有值
    //（回归：PUT 曾从不写 ACL，restricted 收窄受众「保存成功」实际无效）
    if (hasAclPatch) {
      setAcl(id, nextAcl);
      audit(`${req.user!.kind}:${req.user!.id}`, req.clientIp ?? null, 'app.acl.update', { id, ...nextAcl });
    }
    audit(`${req.user!.kind}:${req.user!.id}`, req.clientIp ?? null, 'app.update', { id });
    void probeAll();
    res.json({ ok: true });
  }),
);

adminAppsRouter.delete(
  '/admin/apps/:id',
  h(async (req, res) => {
    const id = String(req.params.id ?? '');
    if (!findApp(id)) throw new HttpError(404, 'APP_NOT_FOUND', '应用不存在');
    stopPersistentFor(id);
    getDb().delete(apps).where(eq(apps.id, id)).run();
    // 网关能力闸以 apps 行为准（appLlmAllowed）：应用删除必须连带吊销全部
    // 网关凭据，否则残留凭据因「应用行已不存在」反而脱离能力闸（审计 F1 配套）
    getDb().delete(llmAppTokens).where(eq(llmAppTokens.appId, id)).run();
    audit(`${req.user!.kind}:${req.user!.id}`, req.clientIp ?? null, 'app.delete', { id });
    res.json({ ok: true });
  }),
);

adminAppsRouter.post(
  '/admin/apps/:id/test',
  h(async (req, res) => {
    const app = findApp(String(req.params.id ?? ''));
    if (!app) throw new HttpError(404, 'APP_NOT_FOUND', '应用不存在');
    // 门户托管应用（html/package）没有独立上游，由门户自身直接服务
    if (app.kind !== 'upstream') {
      return res.json({ ok: true, status: 200, latencyMs: 0, note: '门户托管应用（无独立上游，由门户直接服务）' });
    }
    const started = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const up = await fetch(app.upstream, { method: 'HEAD', redirect: 'manual', signal: ctrl.signal });
      up.body?.cancel();
      res.json({
        ok: up.status < 500,
        status: up.status,
        latencyMs: Date.now() - started,
      });
    } catch (err) {
      res.json({
        ok: false,
        error: err instanceof Error ? err.message : 'unknown',
        latencyMs: Date.now() - started,
      });
    } finally {
      clearTimeout(timer);
    }
  }),
);


// ---------- 简单 HTML 页接入（P4） ----------

adminAppsRouter.post(
  '/admin/apps/html',
  h(async (req, res) => {
    const body = (req.body ?? {}) as {
      id?: string;
      name?: string;
      description?: string;
      html?: string;
      groupId?: number | null;
      visibility?: string;
      allowedGroupIds?: number[];
      allowedUserIds?: number[];
      allowGroupIds?: number[];
      allowUserIds?: number[];
    };
    const id = String(body.id ?? '').trim();
    if (!isSlug(id)) throw new HttpError(400, 'INVALID_ID', '应用 ID 需为小写字母/数字/连字符');
    if (idConflictsWithGatewayPrefix(id))
      throw new HttpError(400, 'INVALID_ID', '该应用 ID 与 FPK 统一网关入口路径冲突，请更换 ID');
    if (findApp(id)) throw new HttpError(409, 'APP_EXISTS', '应用 ID 已存在');
    if (!body.name?.trim()) throw new HttpError(400, 'INVALID_NAME', '请填写应用名称');
    const html = String(body.html ?? '');
    if (!html.trim()) throw new HttpError(400, 'INVALID_HTML', '页面内容不能为空');
    if (html.length > 2 * 1024 * 1024) throw new HttpError(400, 'HTML_TOO_LARGE', '页面过大（≤2MB）');
    const visibility = body.visibility ?? 'login';
    if (!VISIBILITIES.has(visibility)) throw new HttpError(400, 'INVALID_VISIBILITY', '访问策略非法');
    const resolvedGroup = resolveAppGroupInput(body.groupId);
    const allowGroupIds = body.allowedGroupIds ?? body.allowGroupIds ?? [];
    const allowUserIds = body.allowedUserIds ?? body.allowUserIds ?? [];
    ensureRestrictedAcl(visibility, allowGroupIds, allowUserIds);

    writeHtmlApp(id, html);
    const now = Date.now();
    getDb()
      .insert(apps)
      .values({
        id,
        name: body.name.trim(),
        description: body.description?.trim() ?? '',
        category: resolvedGroup.groupName,
        groupId: resolvedGroup.groupId,
        visibility,
        kind: 'html',
        ownerUserId: req.user!.id,
        upstream: '',
        enabled: true,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    setAcl(id, { allowGroupIds, allowUserIds });
    audit(`${req.user!.kind}:${req.user!.id}`, req.clientIp ?? null, 'app.html.create', { id });
    res.json({ ok: true, id });
  }),
);

// ---------- .neon-aap 包上传（校验完整性 + manifest 提取；python 运行时 M4） ----------

/** 上传前预解析：仅校验与提取 manifest/签名信息，不落正式目录、不建应用。
 *  供管理端选包后即时展示解析结果（临时目录用后即删）。 */
adminAppsRouter.post(
  '/admin/apps/package/preview',
  express.json({ limit: '15mb' }),
  h(async (req: express.Request, res: express.Response) => {
    const body = (req.body ?? {}) as { filename?: string; dataBase64?: string };
    if (!body.dataBase64) throw new HttpError(400, 'INVALID_PACKAGE', '缺少包文件内容');
    let zipBuf: Buffer;
    try {
      zipBuf = Buffer.from(body.dataBase64, 'base64');
    } catch {
      throw new HttpError(400, 'INVALID_PACKAGE', '包内容不是合法的 base64');
    }
    const tmpDir = `preview_tmp_${randomBytes(8).toString('hex')}`;
    try {
      const r = storePackageFiles(tmpDir, zipBuf);
      const manifest = validateManifest(r.manifest);
      const sig = checkPackageSignature(r.entries, r.signature as SignatureObj | null);
      const existing = findApp(manifest.name);
      res.json({
        id: manifest.name,
        displayName: manifest.displayName,
        version: manifest.version,
        type: manifest.type,
        runtime: manifest.type === 'python' ? manifest.runtime : null,
        capabilities: manifest.capabilities,
        network: manifest.network,
        requirements: manifest.requirements,
        env: Object.entries(manifest.env).map(([name, s]) => ({
          name,
          required: s.required,
          secret: s.secret,
          description: s.description,
        })),
        signature: sig.status,
        signatureKeyId: sig.keyId ?? null,
        signatureAllowDirectNet: Boolean(sig.allowDirectNet),
        /** 同名应用已存在：接入将作为版本更新（需归属者或管理员） */
        exists: Boolean(existing),
        existingKind: existing?.kind ?? null,
      });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, 'PACKAGE_INVALID', err instanceof Error ? err.message : '包校验失败');
    } finally {
      fs.rmSync(appSiteDir(tmpDir), { recursive: true, force: true });
    }
  }),
);

adminAppsRouter.post(
  '/admin/apps/package',
  express.json({ limit: '15mb' }),
  h(async (req: express.Request, res: express.Response) => {
    const body = (req.body ?? {}) as {
      filename?: string;
      dataBase64?: string;
      visibility?: string;
      groupId?: number | null;
      allowedGroupIds?: number[];
      allowedUserIds?: number[];
      allowGroupIds?: number[];
      allowUserIds?: number[];
      passUser?: boolean;
      urlSecret?: string;
    };
    if (!body.dataBase64) throw new HttpError(400, 'INVALID_PACKAGE', '缺少包文件内容');
    let zipBuf: Buffer;
    try {
      zipBuf = Buffer.from(body.dataBase64, 'base64');
    } catch {
      throw new HttpError(400, 'INVALID_PACKAGE', '包内容不是合法的 base64');
    }
    if (!body.filename?.toLowerCase().endsWith('.zip') && !body.filename?.toLowerCase().endsWith('.neon-aap')) {
      throw new HttpError(400, 'INVALID_PACKAGE_EXT', '包文件必须是 .zip / .neon-aap');
    }
    if (body.visibility !== undefined && !VISIBILITIES.has(body.visibility)) {
      throw new HttpError(400, 'INVALID_VISIBILITY', '访问策略非法');
    }
    const allowGroupIds = body.allowedGroupIds ?? body.allowGroupIds;
    const allowUserIds = body.allowedUserIds ?? body.allowUserIds;
    if (body.visibility === 'restricted') {
      ensureRestrictedAcl('restricted', allowGroupIds ?? [], allowUserIds ?? []);
    }

    const deployed = await deployPackageRelease({
      zipBuf,
      actorUserId: req.user!.id,
      actorRole: 'admin',
      actorLabel: `${req.user!.kind}:${req.user!.id}`,
      ip: req.clientIp ?? null,
      channel: 'admin',
      visibility: body.visibility,
      groupId: body.groupId,
      allowGroupIds,
      allowUserIds,
      passUser: body.passUser,
      urlSecret: body.urlSecret,
    });
    const isHtml = deployed.manifest.type === 'html';
    res.json({
      ok: true,
      updated: !deployed.isNew,
      releaseId: deployed.releaseId,
      llmProvisioned: deployed.llmProvisioned,
      app: {
        id: deployed.manifest.name,
        displayName: deployed.manifest.displayName,
        version: deployed.manifest.version,
        releaseId: deployed.releaseId,
        type: deployed.manifest.type,
        entry: deployed.manifest.entry,
        runtime: deployed.manifest.runtime,
        capabilities: deployed.manifest.capabilities,
        network: deployed.manifest.network,
        route: deployed.manifest.route,
        enabled: isHtml,
        pendingRuntime: !isHtml,
      },
    });
  }),
);

// ---------- 应用分组管理（首页分类展示） ----------

adminAppsRouter.get(
  '/admin/app-groups',
  h(async (_req, res) => {
    res.json({
      defaultGroupName: DEFAULT_APP_GROUP_NAME,
      defaultGroupAppCount: countDefaultGroupApps(),
      groups: listAppGroups(),
    });
  }),
);

adminAppsRouter.post(
  '/admin/app-groups',
  h(async (req, res) => {
    const body = (req.body ?? {}) as { name?: string; sort?: number };
    const id = createAppGroup(String(body.name ?? ''), body.sort);
    audit(`${req.user!.kind}:${req.user!.id}`, req.clientIp ?? null, 'admin.app_group.create', {
      id,
      name: String(body.name ?? '').trim(),
    });
    res.json({ ok: true, id });
  }),
);

adminAppsRouter.put(
  '/admin/app-groups/:id',
  h(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'INVALID_ID', '无效的分组 ID');
    const body = (req.body ?? {}) as { name?: string; sort?: number; appIds?: string[] };
    if (body.name !== undefined || body.sort !== undefined) {
      updateAppGroup(id, { name: body.name, sort: body.sort });
    }
    if (body.appIds !== undefined) {
      if (!Array.isArray(body.appIds)) throw new HttpError(400, 'INVALID_APP_IDS', 'appIds 必须是数组');
      setAppGroupApps(id, body.appIds);
    }
    audit(`${req.user!.kind}:${req.user!.id}`, req.clientIp ?? null, 'admin.app_group.update', { id });
    res.json({ ok: true });
  }),
);

adminAppsRouter.delete(
  '/admin/app-groups/:id',
  h(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'INVALID_ID', '无效的分组 ID');
    deleteAppGroup(id);
    audit(`${req.user!.kind}:${req.user!.id}`, req.clientIp ?? null, 'admin.app_group.delete', { id });
    res.json({ ok: true });
  }),
);

adminAppsRouter.get(
  '/admin/app-groups/:id/apps',
  h(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'INVALID_ID', '无效的分组 ID');
    res.json({ appIds: getAppGroupAppIds(id) });
  }),
);
