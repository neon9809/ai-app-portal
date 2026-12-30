/**
 * .neon-aap 运行与审核（M4，G3/G4/G5）：
 *  - POST /api/apps/:id/run            invoked 执行（requireAuth + 可见性门禁；运行记录入 app_runs + 审计）
 *  - GET  /api/apps/:id/meta           执行页元数据（入参 schema 等；匿名按可见性门禁可读公开应用）
 *  - POST /api/apps/submit             用户上传 .neon-aap（requireAuth；默认私有可见，归属=上传者；
 *                                      正式目录写入一律在归属校验之后，防止同名包清空他人应用）
 *  - POST /api/apps/:id/submit-review  提交审核（requireAuth；版本更新=重新审核）
 *  - GET  /api/apps/mine               我的应用（requireAuth，含审核状态）
 *  - 管理端：GET /api/admin/review/pending、approve / reject（驳回带理由）
 */
import fs, { statfsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import express, { Router } from 'express';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { getDb, getSqlite } from '../db/index.js';
import { appRuns, apps } from '../db/schema.js';
import { HttpError, h } from '../lib/httpError.js';
import { requireAdmin, requireAuth } from '../lib/auth.js';
import { canAccess, getAcl, setAcl } from '../gateway/registry.js';
import { canRunPythonApp, loopbackPlatformPort, runInvoked, stopPersistentFor } from '../lib/sandbox.js';
import { config } from '../config/index.js';
import { parseEnvSpec, type ManifestEnvVar } from '../gateway/staticApp.js';
import {
  activateLatestReleaseOnApprove,
  deployPackageRelease,
  listAppReleases,
  rollbackAppRelease,
} from '../lib/appReleases.js';
import { audit } from '../lib/audit.js';
import { encryptSecret, decryptSecret } from '../lib/cryptoSecrets.js';
import { missingRequiredEnv } from '../lib/appEnv.js';
import { recordRecentAppUse, resolveAppGroupInput } from '../lib/appGroups.js';
import { getSettingInt } from '../lib/settings.js';
import { appEnvVars } from '../db/schema.js';

// ---------- 上传限频（每用户每日；内存计数，重启归零，软防护） ----------

const uploadHits = new Map<number, { day: number; n: number }>();

function uploadAllowed(uid: number): boolean {
  const max = getSettingInt('UPLOAD_PER_USER_PER_DAY', 20);
  if (max <= 0) return true;
  const day = Math.floor(Date.now() / 86_400_000);
  const rec = uploadHits.get(uid);
  if (!rec || rec.day !== day) {
    uploadHits.set(uid, { day, n: 1 });
    if (uploadHits.size > 10_000) {
      for (const [k, v] of uploadHits) if (v.day !== day) uploadHits.delete(k);
    }
    return true;
  }
  rec.n += 1;
  return rec.n <= max;
}

export const appsRunRouter = Router();

function loadApp(id: string) {
  return getDb().select().from(apps).where(eq(apps.id, id)).get();
}

// ---------- 执行页元数据 ----------

appsRunRouter.get(
  '/apps/:id/meta',
  h(async (req, res) => {
    const app = loadApp(String(req.params.id));
    if (!app || !app.enabled || !canAccess(app, req.user ?? null)) {
      throw new HttpError(404, 'APP_NOT_FOUND', '应用不存在或不可访问');
    }
    if (req.user && req.user.authState === 'full') {
      recordRecentAppUse(req.user.id, app.id);
    }
    let inputSchema: unknown = null;
    if (app.inputSchema) {
      try {
        inputSchema = JSON.parse(app.inputSchema);
      } catch {
        inputSchema = null;
      }
    }
    res.json({
      id: app.id,
      name: app.name,
      description: app.description,
      kind: app.kind,
      runtimeMode: app.runtimeMode,
      inputSchema,
    });
  }),
);

// ---------- invoked 执行（G5） ----------

appsRunRouter.post(
  '/apps/:id/run',
  requireAuth,
  h(async (req, res) => {
    const app = loadApp(String(req.params.id));
    if (!app || !app.enabled || app.kind !== 'package') {
      throw new HttpError(404, 'APP_NOT_FOUND', '应用不存在或不是可执行包');
    }
    if (!canAccess(app, req.user ?? null)) {
      throw new HttpError(403, 'FORBIDDEN', '无权访问该应用');
    }
    if (app.runtimeMode !== 'invoked') {
      throw new HttpError(400, 'NOT_INVOKED', '该应用为持久服务，请经 /app/<id>/ 访问');
    }
    const runGate = canRunPythonApp(app);
    if (!runGate.ok) {
      throw new HttpError(403, runGate.code, runGate.message);
    }
    let manifest: { entry?: string } = {};
    try {
      manifest = JSON.parse(app.manifestJson ?? '{}');
    } catch {
      /* ignore */
    }
    const entry = manifest.entry || 'mod.py';
    const input = (req.body ?? {}) as { input?: unknown };
    const userId = req.user!.id;
    recordRecentAppUse(userId, app.id);

    // 必填环境变量未配置 → 明确报错（而不是让包在运行时莫名拿不到配置）
    const missing = missingRequiredEnv(app.id);
    if (missing.length > 0) {
      throw new HttpError(400, 'ENV_MISSING', `缺少必填环境变量：${missing.join('、')}（请在应用的环境变量配置中填写后重试）`);
    }

    const started = Date.now();
    // 平台地址取明文 HTTP 环回口（TLS 到达时回落 config.port，见
    // loopbackPlatformPort）。绝不能用请求 Host——那会注入沙箱的净网守卫
    // 放行面，也是 AAP_TOKEN 的外泄目标（渗透测试 P1-8 关联项）
    const platformBase = `http://127.0.0.1:${loopbackPlatformPort(req.socket.localPort, config)}`;
    const result = await runInvoked(app.id, entry, input.input ?? {}, { userId, timeoutMs: 30_000, platformBase });

    getDb()
      .insert(appRuns)
      .values({
        appId: app.id,
        userId,
        ts: Date.now(),
        durationMs: result.durationMs,
        status: result.status,
        error: result.error ?? null,
        logs: result.logs ?? null,
      })
      .run();
    audit(`user:${userId}`, req.clientIp ?? null, 'app.run', {
      appId: app.id,
      status: result.status,
      durationMs: result.durationMs,
    });

    res.json({
      status: result.status,
      result: result.result ?? null,
      error: result.error ?? null,
      logs: result.logs ?? '',
      durationMs: result.durationMs,
    });
  }),
);

// ---------- 应用环境变量 / 机密（G6：manifest.env 声明，AES-256-GCM 落盘，沙箱启动注入） ----------

function envSpecOfStored(appId: string): Record<string, ManifestEnvVar> {
  const app = loadApp(appId);
  if (!app?.manifestJson) return {};
  try {
    const m = JSON.parse(app.manifestJson) as Record<string, unknown>;
    return parseEnvSpec(m.env);
  } catch {
    return {};
  }
}

function canManageEnv(app: { ownerUserId: number | null }, user: { id: number; role: string }): boolean {
  return user.role === 'admin' || (app.ownerUserId != null && app.ownerUserId === user.id);
}

appsRunRouter.get(
  '/apps/:id/env',
  requireAuth,
  h(async (req, res) => {
    const app = loadApp(String(req.params.id));
    if (!app) throw new HttpError(404, 'APP_NOT_FOUND', '应用不存在');
    if (!canManageEnv(app, req.user!)) throw new HttpError(403, 'FORBIDDEN', '只有归属者或管理员可以查看环境变量');
    if (app.kind !== 'package') throw new HttpError(400, 'NOT_PACKAGE', '环境变量仅对 .neon-aap 包生效');

    const spec = envSpecOfStored(app.id);
    const rows = getDb()
      .select({ name: appEnvVars.name, valueEnc: appEnvVars.valueEnc, isSecret: appEnvVars.isSecret })
      .from(appEnvVars)
      .where(eq(appEnvVars.appId, app.id))
      .all();
    const byName = new Map(rows.map((r) => [r.name, r]));

    const declared = Object.entries(spec).map(([name, s]) => {
      const row = byName.get(name);
      const configured = row != null;
      const entry: Record<string, unknown> = {
        name,
        required: s.required,
        secret: s.secret,
        description: s.description,
        pattern: s.pattern,
        default: s.default,
        configured,
      };
      if (configured) {
        if (s.secret) {
          // 机密永不回明文：只给配置状态 + 尾 4 位提示（帮助确认配的是哪个 key）
          try {
            const v = decryptSecret(row!.valueEnc);
            entry.hint = `••••${v.slice(-4)}`;
          } catch {
            entry.hint = '••••';
          }
        } else {
          try {
            entry.value = decryptSecret(row!.valueEnc);
          } catch {
            entry.value = '';
          }
        }
      }
      return entry;
    });
    // 存储里还有、当前 manifest 已不声明的（版本更新删了声明）：列出便于清理
    const undeclared = rows.filter((r) => !(r.name in spec)).map((r) => r.name);
    res.json({ declared, undeclared });
  }),
);

appsRunRouter.put(
  '/apps/:id/env',
  requireAuth,
  h(async (req, res) => {
    const app = loadApp(String(req.params.id));
    if (!app) throw new HttpError(404, 'APP_NOT_FOUND', '应用不存在');
    if (!canManageEnv(app, req.user!)) throw new HttpError(403, 'FORBIDDEN', '只有归属者或管理员可以修改环境变量');
    if (app.kind !== 'package') throw new HttpError(400, 'NOT_PACKAGE', '环境变量仅对 .neon-aap 包生效');

    const spec = envSpecOfStored(app.id);
    const body = (req.body ?? {}) as { values?: Record<string, unknown> };
    const values = body.values ?? {};
    if (typeof values !== 'object' || Array.isArray(values)) throw new HttpError(400, 'INVALID_BODY', 'values 必须是对象');
    const names = Object.keys(values);
    if (names.length > 64) throw new HttpError(400, 'INVALID_BODY', '单次最多更新 64 个变量');

    const now = Date.now();
    const saved: string[] = [];
    const cleared: string[] = [];
    for (const name of names) {
      const s = spec[name];
      if (!s) throw new HttpError(400, 'ENV_VAR_NOT_DECLARED', `变量未在 manifest.env 中声明: ${name}`);
      const value = values[name];
      if (typeof value !== 'string') throw new HttpError(400, 'INVALID_BODY', `变量值必须是字符串: ${name}`);
      if (value.length > 8192) throw new HttpError(400, 'INVALID_BODY', `变量值过长（上限 8192 字符）: ${name}`);
      if (value === '') {
        // 空串 = 清除该变量配置
        getDb().delete(appEnvVars).where(and(eq(appEnvVars.appId, app.id), eq(appEnvVars.name, name))).run();
        cleared.push(name);
        continue;
      }
      if (s.pattern) {
        try {
          if (!new RegExp(s.pattern).test(value)) {
            throw new HttpError(400, 'ENV_PATTERN_MISMATCH', `变量 ${name} 不满足格式要求${s.description ? `（${s.description}）` : ''}`);
          }
        } catch (err) {
          if (err instanceof HttpError) throw err;
          throw new HttpError(400, 'ENV_PATTERN_MISMATCH', `变量 ${name} 的格式校验规则无效`);
        }
      }
      getDb()
        .insert(appEnvVars)
        .values({ appId: app.id, name, valueEnc: encryptSecret(value), isSecret: s.secret, updatedAt: now })
        .onConflictDoUpdate({
          target: [appEnvVars.appId, appEnvVars.name],
          set: { valueEnc: encryptSecret(value), isSecret: s.secret, updatedAt: now },
        })
        .run();
      saved.push(name);
    }

    // persistent 进程已带旧环境在跑：杀掉，下次访问以新环境重新拉起
    if (saved.length + cleared.length > 0 && app.runtimeMode === 'persistent') stopPersistentFor(app.id);
    if (saved.length + cleared.length > 0) {
      audit(`${req.user!.kind}:${req.user!.id}`, req.clientIp ?? null, 'app.env.set', {
        appId: app.id,
        saved,
        cleared,
      });
    }
    res.json({ ok: true, saved, cleared });
  }),
);

// ---------- 用户提交 .neon-aap（默认私有；版本更新=重新审核） ----------

appsRunRouter.post(
  '/apps/submit',
  requireAuth,
  // 大包体解析在鉴权之后（匿名 15MB JSON 解析 DoS 面收敛）
  express.json({ limit: '15mb' }),
  h(async (req, res) => {
    // 每用户每日上传上限（内存计数，重启归零——软防护，防脚本化刷包写满数据卷；
    // admin 上传路径不设限，管理员可信）
    if (!uploadAllowed(req.user!.id)) {
      throw new HttpError(429, 'UPLOAD_RATE_LIMITED', `今日上传次数已达上限（${getSettingInt('UPLOAD_PER_USER_PER_DAY', 20)}），请明日再试`);
    }
    // 磁盘水位：托管数据卷剩余空间不足时拒绝新包（防解压写满盘拖垮整站）
    try {
      const st = statfsSync(config.dataDir);
      const freeMb = (Number(st.bavail) * Number(st.bsize)) / (1024 * 1024);
      const minFreeMb = getSettingInt('UPLOAD_MIN_FREE_MB', 512);
      if (minFreeMb > 0 && freeMb < minFreeMb) {
        throw new HttpError(503, 'DISK_ALMOST_FULL', '存储空间不足，请联系管理员扩容后再试');
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
      // statfs 不可用（异常挂载）时不阻断上传——包体上限与限频仍在
    }

    const body = (req.body ?? {}) as { filename?: string; dataBase64?: string };
    if (!body.dataBase64) throw new HttpError(400, 'INVALID_PACKAGE', '缺少包文件内容');
    let zipBuf: Buffer;
    try {
      zipBuf = Buffer.from(body.dataBase64, 'base64');
    } catch {
      throw new HttpError(400, 'INVALID_PACKAGE', '包内容不是合法的 base64');
    }

    // 解压与 manifest 校验、依赖安装与多版本原子切换统一收敛在 deployPackageRelease
    const deployed = await deployPackageRelease({
      zipBuf,
      actorUserId: req.user!.id,
      actorRole: req.user!.role,
      actorLabel: `user:${req.user!.id}`,
      ip: req.clientIp ?? null,
      channel: 'user',
    });
    res.json({
      ok: true,
      id: deployed.appId,
      releaseId: deployed.releaseId,
      activated: deployed.activated,
      review: deployed.reviewStatus,
    });
  }),
);

function safeParse(v: string | null): Record<string, unknown> | null {
  if (!v) return null;
  try {
    return JSON.parse(v) as Record<string, unknown>;
  } catch {
    return null;
  }
}

// ---------- 版本历史与一键回滚（Batch 3） ----------

appsRunRouter.get(
  '/apps/:id/releases',
  requireAuth,
  h(async (req, res) => {
    const id = String(req.params.id);
    const app = loadApp(id);
    if (!app) throw new HttpError(404, 'APP_NOT_FOUND', '应用不存在');
    if (req.user!.role !== 'admin' && app.ownerUserId !== req.user!.id) {
      throw new HttpError(403, 'FORBIDDEN', '只有应用归属者或管理员可查看版本历史');
    }
    res.json({ releases: listAppReleases(id) });
  }),
);

appsRunRouter.post(
  '/apps/:id/rollback',
  requireAuth,
  h(async (req, res) => {
    const id = String(req.params.id);
    const body = (req.body ?? {}) as { releaseId?: string };
    const releaseId = String(body.releaseId ?? '').trim();
    if (!releaseId) throw new HttpError(400, 'INVALID_RELEASE', '请指定要回滚的版本 ID');
    const result = rollbackAppRelease(id, releaseId, {
      id: req.user!.id,
      role: req.user!.role,
      label: `${req.user!.kind}:${req.user!.id}`,
      ip: req.clientIp ?? null,
    });
    res.json({ ok: true, ...result });
  }),
);

// ---------- 我的应用（归属者视角） ----------

appsRunRouter.get(
  '/apps/mine',
  requireAuth,
  h(async (req, res) => {
    const uid = req.user!.id;
    const rows = getDb()
      .select()
      .from(apps)
      .where(and(eq(apps.ownerUserId, uid), inArray(apps.kind, ['package', 'html'])))
      .orderBy(sql`updated_at DESC`)
      .all();
    res.json({
      apps: rows.map((r) => ({
        id: r.id,
        name: r.name,
        kind: r.kind,
        runtimeMode: r.runtimeMode,
        visibility: r.visibility,
        reviewStatus: r.reviewStatus,
        reviewNote: r.reviewNote,
        signatureStatus: r.signatureStatus,
        signatureKeyId: r.signatureKeyId,
        enabled: r.enabled,
        updatedAt: r.updatedAt,
      })),
    });
  }),
);

// ---------- 提交审核 / 取消审核 ----------

appsRunRouter.post(
  '/apps/:id/submit-review',
  requireAuth,
  h(async (req, res) => {
    const app = loadApp(String(req.params.id));
    if (!app) throw new HttpError(404, 'APP_NOT_FOUND', '应用不存在');
    if (app.ownerUserId !== req.user!.id && req.user!.role !== 'admin') {
      throw new HttpError(403, 'FORBIDDEN', '只有归属者可以提交审核');
    }
    if (app.kind !== 'package' && app.kind !== 'html') {
      throw new HttpError(400, 'NOT_PACKAGE', '仅 .neon-aap 托管应用可提交审核');
    }
    // 官方签名（信任公钥命中）→ 免审：直接 approved（G4）
    const auto = app.signatureStatus === 'verified';
    getDb()
      .update(apps)
      .set({
        reviewStatus: auto ? 'approved' : 'pending',
        reviewNote: auto ? '官方签名免审' : null,
        submittedAt: Date.now(),
        updatedAt: Date.now(),
      })
      .where(eq(apps.id, app.id))
      .run();
    audit(`user:${req.user!.id}`, req.clientIp ?? null, auto ? 'app.review.auto_approved' : 'app.review.submit', {
      appId: app.id,
    });
    res.json({ ok: true, review: auto ? 'approved' : 'pending' });
  }),
);

// ---------- 管理端审核 ----------

appsRunRouter.get(
  '/admin/review/pending',
  requireAdmin,
  h(async (_req, res) => {
    const rows = getDb()
      .select()
      .from(apps)
      .where(eq(apps.reviewStatus, 'pending'))
      .orderBy(sql`submitted_at DESC`)
      .all();
    res.json({
      pending: rows.map((r) => {
        const acl = getAcl(r.id);
        return {
          id: r.id,
          name: r.name,
          description: r.description,
          kind: r.kind,
          runtimeMode: r.runtimeMode,
          ownerUserId: r.ownerUserId,
          visibility: r.visibility,
          signatureStatus: r.signatureStatus,
          signatureKeyId: r.signatureKeyId,
          allowGroupIds: acl.allowGroupIds,
          allowUserIds: acl.allowUserIds,
          manifest: safeParse(r.manifestJson),
          submittedAt: r.submittedAt,
        };
      }),
    });
  }),
);

const REVIEW_VISIBILITIES = new Set(['public', 'login', 'restricted', 'private']);

appsRunRouter.post(
  '/admin/review/:id/approve',
  requireAdmin,
  h(async (req, res) => {
    const body = (req.body ?? {}) as {
      visibility?: string;
      groupId?: number | null;
      allowGroupIds?: number[];
      allowUserIds?: number[];
      allowedGroupIds?: number[];
      allowedUserIds?: number[];
    };
    const id = String(req.params.id);
    const app = loadApp(id);
    if (!app) throw new HttpError(404, 'APP_NOT_FOUND', '应用不存在');
    if (body.visibility !== undefined && !REVIEW_VISIBILITIES.has(body.visibility)) {
      throw new HttpError(400, 'INVALID_VISIBILITY', '访问策略必须是 public/login/restricted/private');
    }
    const visibility = body.visibility ?? app.visibility;
    const groupPatch =
      body.groupId !== undefined
        ? (() => {
            const g = resolveAppGroupInput(body.groupId);
            return { groupId: g.groupId, category: g.groupName };
          })()
        : {};
    const currentAcl = getAcl(id);
    const hasAclPatch =
      body.allowGroupIds !== undefined ||
      body.allowUserIds !== undefined ||
      body.allowedGroupIds !== undefined ||
      body.allowedUserIds !== undefined;
    const nextAcl = {
      allowGroupIds: body.allowGroupIds ?? body.allowedGroupIds ?? currentAcl.allowGroupIds,
      allowUserIds: body.allowUserIds ?? body.allowedUserIds ?? currentAcl.allowUserIds,
    };
    if (visibility === 'restricted' && nextAcl.allowGroupIds.length === 0 && nextAcl.allowUserIds.length === 0) {
      throw new HttpError(400, 'ACL_EMPTY', '指定可见模式必须至少选择一个授权分组或账号');
    }

    const tx = getSqlite().transaction(() => {
      getDb()
        .update(apps)
        .set({
          reviewStatus: 'approved',
          reviewNote: null,
          enabled: true,
          visibility,
          ...groupPatch,
          updatedAt: Date.now(),
        })
        .where(eq(apps.id, id))
        .run();
      if (hasAclPatch || visibility === 'restricted') {
        setAcl(id, nextAcl);
      }
    });
    tx();
    const activatedRelease = activateLatestReleaseOnApprove(id);
    audit(`admin:${req.user!.id}`, req.clientIp ?? null, 'app.review.approved', {
      appId: id,
      visibility,
      ...(activatedRelease ? { activatedRelease } : {}),
      ...(visibility === 'restricted' ? nextAcl : {}),
    });
    res.json({ ok: true, visibility, ...(activatedRelease ? { activatedRelease } : {}) });
  }),
);

appsRunRouter.post(
  '/admin/review/:id/reject',
  requireAdmin,
  h(async (req, res) => {
    const body = (req.body ?? {}) as { note?: string };
    const id = String(req.params.id);
    const app = loadApp(id);
    if (!app) throw new HttpError(404, 'APP_NOT_FOUND', '应用不存在');
    getDb()
      .update(apps)
      .set({ reviewStatus: 'rejected', reviewNote: String(body.note ?? '').slice(0, 300), updatedAt: Date.now() })
      .where(eq(apps.id, id))
      .run();
    audit(`admin:${req.user!.id}`, req.clientIp ?? null, 'app.review.rejected', { appId: id, note: body.note });
    res.json({ ok: true });
  }),
);
