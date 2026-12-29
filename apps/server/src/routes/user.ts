/**
 * 用户中心（A4）：个人资料、邮箱换绑（验证码通道 + 步升认证）、
 * 登录会话列表与踢下线、账单占位（M3）、注销（7 天冷静期可撤回）。
 */
import { Router } from 'express';
import { and, eq, gt, ne, sql } from 'drizzle-orm';
import { getDb } from '../db/index.js';
import { llmLedger, membershipPlans, sessions, users } from '../db/schema.js';
import { HttpError, h } from '../lib/httpError.js';
import { requireAuth, requireStepUp } from '../lib/auth.js';
import { publicUserOf } from './shared.js';
import { registerPurgeTask } from '../lib/audit.js';
import { getSetting, getSettingBool, getSettingInt } from '../lib/settings.js';
import { issueCode, verifyCode } from '../lib/verification.js';
import { cancelOrder } from '../lib/billing.js';
import { redeem as redeemCodeLib } from '../lib/redeem.js';
import { audit } from '../lib/audit.js';
import { recomputeBalance } from '../lib/llm.js';

export const userRouter = Router();

userRouter.use('/user', requireAuth);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_AVATAR_BYTES = 100 * 1024;

userRouter.get(
  '/user/profile',
  h(async (req, res) => {
    const row = getDb().select().from(users).where(eq(users.id, req.user!.id)).get();
    if (!row) throw new HttpError(404, 'USER_NOT_FOUND', '用户不存在');
    res.json({ user: publicUserOf(row) });
  }),
);

userRouter.patch(
  '/user/profile',
  h(async (req, res) => {
    const body = (req.body ?? {}) as { name?: string; avatar?: string | null };
    const patch: Partial<typeof users.$inferInsert> = {};
    if (body.name !== undefined) {
      const name = body.name.trim().slice(0, 64);
      if (!name) throw new HttpError(400, 'INVALID_NAME', '昵称不能为空');
      patch.name = name;
    }
    if (body.avatar !== undefined) {
      if (body.avatar === null || body.avatar === '') {
        patch.avatar = null;
      } else {
        // 仅接受 data URI（头像内联存储，限制大小防滥用）
        if (!body.avatar.startsWith('data:image/')) throw new HttpError(400, 'INVALID_AVATAR', '头像必须是图片');
        if (body.avatar.length > MAX_AVATAR_BYTES) throw new HttpError(400, 'AVATAR_TOO_LARGE', '头像图片过大（≤100KB）');
        patch.avatar = body.avatar;
      }
    }
    getDb().update(users).set(patch).where(eq(users.id, req.user!.id)).run();
    audit(`user:${req.user!.id}`, req.clientIp ?? null, 'user.profile.update', { keys: Object.keys(patch) });
    const row = getDb().select().from(users).where(eq(users.id, req.user!.id)).get();
    res.json({ user: publicUserOf(row!) });
  }),
);

// ---------- 邮箱换绑（验证码发到新邮箱；敏感操作需步升认证） ----------

userRouter.post(
  '/user/email/change/start',
  requireStepUp,
  h(async (req, res) => {
    const body = (req.body ?? {}) as { newEmail?: string; powToken?: string };
    const newEmail = String(body.newEmail ?? '').trim().toLowerCase();
    if (!EMAIL_RE.test(newEmail)) throw new HttpError(400, 'INVALID_EMAIL', '邮箱格式不正确');
    const taken = getDb().select({ id: users.id }).from(users).where(eq(users.email, newEmail)).get();
    if (taken && taken.id !== req.user!.id) throw new HttpError(409, 'EMAIL_TAKEN', '邮箱已被其他账号占用');
    const issued = await issueCode('email', newEmail, 'bind', req.clientIp ?? null);
    res.json({ sentTo: issued.sentTo, resendAfterMs: issued.resendAfterMs, viaLogFallback: issued.viaLogFallback });
  }),
);

userRouter.post(
  '/user/email/change/verify',
  requireStepUp,
  h(async (req, res) => {
    const body = (req.body ?? {}) as { newEmail?: string; code?: string };
    const newEmail = String(body.newEmail ?? '').trim().toLowerCase();
    const result = verifyCode('email', newEmail, 'bind', String(body.code ?? '').trim());
    if (!result.ok) throw new HttpError(400, result.error === 'CODE_MISMATCH' ? 'CODE_MISMATCH' : 'CODE_INVALID', '验证码错误或已过期');
    const taken = getDb().select({ id: users.id }).from(users).where(eq(users.email, newEmail)).get();
    if (taken && taken.id !== req.user!.id) throw new HttpError(409, 'EMAIL_TAKEN', '邮箱已被其他账号占用');
    getDb().update(users).set({ email: newEmail }).where(eq(users.id, req.user!.id)).run();
    audit(`user:${req.user!.id}`, req.clientIp ?? null, 'user.email.changed', {});
    res.json({ ok: true });
  }),
);

import { parseUserAgent } from '@aap/shared';
import { revokeAllUserSessionsAndTrust, revokeSessionByHash } from '../lib/session.js';

// ---------- 登录会话列表 / 踢下线 ----------

userRouter.get(
  '/user/sessions',
  h(async (req, res) => {
    const uid = req.user!.id;
    const rows = getDb()
      .select()
      .from(sessions)
      .where(and(eq(sessions.userId, uid), gt(sessions.expiresAt, Date.now())))
      .orderBy(sql`last_seen_at DESC`)
      .all();
    res.json({
      sessions: rows.map((s) => ({
        id: s.tokenHash.slice(0, 12),
        current: s.tokenHash === req.user!.sessionId,
        ip: s.ip,
        userAgent: s.userAgent,
        deviceName: parseUserAgent(s.userAgent),
        trusted: s.trustId != null,
        createdAt: s.createdAt,
        lastSeenAt: s.lastSeenAt,
        expiresAt: s.expiresAt,
      })),
    });
  }),
);

userRouter.post(
  '/user/sessions/revoke-others',
  h(async (req, res) => {
    const uid = req.user!.id;
    revokeAllUserSessionsAndTrust(uid, req.user!.sessionId);
    audit(`user:${uid}`, req.clientIp ?? null, 'user.sessions.revoked_others', {});
    res.json({ ok: true });
  }),
);

userRouter.delete(
  '/user/sessions/:id',
  h(async (req, res) => {
    const uid = req.user!.id;
    const prefix = String(req.params.id ?? '');
    const rows = getDb()
      .select()
      .from(sessions)
      .where(and(eq(sessions.userId, uid), gt(sessions.expiresAt, Date.now())))
      .all();
    const target = rows.find((r) => r.tokenHash.startsWith(prefix));
    if (!target) throw new HttpError(404, 'SESSION_NOT_FOUND', '会话不存在或已过期');
    if (target.tokenHash === req.user!.sessionId) {
      throw new HttpError(400, 'CURRENT_SESSION', '不能踢除当前会话（请用退出登录）');
    }
    revokeSessionByHash(target.tokenHash);
    audit(`user:${uid}`, req.clientIp ?? null, 'user.session.revoked', { sessionId: prefix });
    res.json({ ok: true });
  }),
);

// ---------- 账单（M3 占位） ----------

userRouter.get(
  '/user/billing',
  h(async (req, res) => {
    const uid = req.user!.id;
    const row = getDb().select({ plan: users.plan }).from(users).where(eq(users.id, uid)).get();
    // M2：余额与用量来自 LLM 网关账本（M3 接充值与结算引擎）
    const balance = recomputeBalance(uid);
    const usage = getDb()
      .select()
      .from(llmLedger)
      .where(and(eq(llmLedger.userId, uid), eq(llmLedger.kind, 'usage')))
      .orderBy(sql`id DESC`)
      .limit(10)
      .all();
    const tokensPerFen = getSettingInt('TOPUP_TOKENS_PER_FEN', 1000);
    res.json({
      plan: row?.plan ?? 'free',
      tokenBalance: balance,
      showTopupPanel: getSettingBool('SHOW_TOPUP_PANEL', true),
      topupQuote: {
        tokensPerFen,
        minFen: 100,
      },
      recentUsage: usage.map((u) => ({
        ts: u.ts,
        model: u.model,
        appId: u.appId,
        promptTokens: u.promptTokens,
        completionTokens: u.completionTokens,
        delta: u.delta,
      })),
      note: '额度充值与功能订阅订单经管理员确认到账后生效',
    });
  }),
);

// ---------- 会员与充值（M3） ----------

userRouter.get(
  '/user/membership',
  h(async (req, res) => {
    const { listPlans, listUserOrders } = await import('../lib/billing.js');
    const me = getDb().select().from(users).where(eq(users.id, req.user!.id)).get();
    const planName = (() => {
      if (!me?.membershipPlanId) return null;
      const p = getDb().select().from(membershipPlans).where(eq(membershipPlans.id, me.membershipPlanId)).get();
      return p?.name ?? null;
    })();
    res.json({
      membership: me?.membershipExpiresAt && me.membershipExpiresAt > Date.now()
        ? { planName, expiresAt: me.membershipExpiresAt }
        : null,
      plans: listPlans(true),
      orders: listUserOrders(req.user!.id),
    });
  }),
);

/** 开通会员：建订单（manual 渠道），管理员确认到账后生效 */
userRouter.post(
  '/user/membership/subscribe',
  h(async (req, res) => {
    const { createOrder, listPlans } = await import('../lib/billing.js');
    const body = (req.body ?? {}) as { planId?: number };
    const plan = listPlans(true).find((p) => p.id === Number(body.planId));
    if (!plan) throw new HttpError(404, 'PLAN_NOT_FOUND', '套餐不存在或已下架');
    const order = createOrder(req.user!.id, 'membership', { priceFen: plan.priceFen, planId: plan.id });
    res.json({ ok: true, orderId: order.id, priceFen: order.priceFen });
  }),
);

/** 额度充值：建订单，tokens 按单价折算并锁单；支持 expectedTokensPerFen 报价一致性校验 */
userRouter.post(
  '/user/topup',
  h(async (req, res) => {
    const { createOrder } = await import('../lib/billing.js');
    const body = (req.body ?? {}) as { priceFen?: number; expectedTokensPerFen?: number };
    const priceFen = Math.round(Number(body.priceFen ?? 0));
    const perFen = getSettingInt('TOPUP_TOKENS_PER_FEN', 1000);
    if (priceFen < 100) throw new HttpError(400, 'INVALID_AMOUNT', '最低充值 1.00 元');
    if (body.expectedTokensPerFen !== undefined && Number(body.expectedTokensPerFen) !== perFen) {
      throw new HttpError(409, 'QUOTE_CHANGED', '充值单价已更新，请核对最新报价后再确认下单', {
        details: { tokensPerFen: perFen, minFen: 100 },
      });
    }
    const order = createOrder(req.user!.id, 'tokens', { priceFen, tokens: priceFen * perFen });
    res.json({ ok: true, orderId: order.id, tokens: order.tokens, priceFen: order.priceFen, tokensPerFen: perFen });
  }),
);

const redeemHits = new Map<number, { start: number; count: number }>();

/** 兑换卡券码（额度/会员）；按用户限速 10/分 防穷举 */
userRouter.post(
  '/user/redeem',
  h(async (req, res) => {
    const uid = req.user!.id;
    const now = Date.now();
    const hit = redeemHits.get(uid);
    if (!hit || now - hit.start >= 60_000) {
      redeemHits.set(uid, { start: now, count: 1 });
    } else {
      hit.count++;
      if (hit.count > 10) throw new HttpError(429, 'TOO_MANY_REQUESTS', '兑换太频繁，请稍后再试');
    }
    const body = (req.body ?? {}) as { code?: string };
    const result = redeemCodeLib(uid, String(body.code ?? ''), req.clientIp ?? null);
    res.json({ ok: true, ...result });
  }),
);

userRouter.post(
  '/user/orders/:id/cancel',
  h(async (req, res) => {
    cancelOrder(String(req.params.id), req.user!.id, false);
    res.json({ ok: true });
  }),
);

// ---------- 注销（7 天冷静期可撤回 → 数据匿名化） ----------

userRouter.post(
  '/user/delete/request',
  requireStepUp,
  h(async (req, res) => {
    const uid = req.user!.id;
    const now = Date.now();
    getDb()
      .update(users)
      .set({ status: 'deletion_pending', deletionRequestedAt: now })
      .where(eq(users.id, uid))
      .run();
    // 踢除其他会话及全部浏览器自动信任并断 WS，保留当前会话（供撤回）
    revokeAllUserSessionsAndTrust(uid, req.user!.sessionId);
    audit(`user:${uid}`, req.clientIp ?? null, 'user.delete.requested', {
      cooldownDays: getSettingInt('DELETION_COOLDOWN_DAYS', 7),
    });
    res.json({ ok: true });
  }),
);

userRouter.post(
  '/user/delete/cancel',
  h(async (req, res) => {
    const uid = req.user!.id;
    const row = getDb().select().from(users).where(eq(users.id, uid)).get();
    if (row?.status === 'deletion_pending') {
      getDb().update(users).set({ status: 'active', deletionRequestedAt: null }).where(eq(users.id, uid)).run();
      audit(`user:${uid}`, req.clientIp ?? null, 'user.delete.cancelled', {});
    }
    res.json({ ok: true });
  }),
);

// ---------- Agent 一键直推个人访问令牌（PAT，Batch 4，#35） ----------

userRouter.get(
  '/user/pats',
  h(async (req, res) => {
    const { listUserPats } = await import('../lib/pat.js');
    res.json({ pats: listUserPats(req.user!.id) });
  }),
);

userRouter.post(
  '/user/pats',
  requireStepUp,
  h(async (req, res) => {
    const { createUserPat } = await import('../lib/pat.js');
    const body = (req.body ?? {}) as { name?: string; ttlDays?: number };
    const created = createUserPat(req.user!.id, String(body.name ?? ''), body.ttlDays ?? 30);
    audit(`user:${req.user!.id}`, req.clientIp ?? null, 'user.pat.created', {
      patId: created.id,
      name: created.name,
      tokenPrefix: created.tokenPrefix,
      expiresAt: created.expiresAt,
    });
    res.json({ ok: true, pat: created });
  }),
);

userRouter.delete(
  '/user/pats/:id',
  h(async (req, res) => {
    const { revokeUserPat } = await import('../lib/pat.js');
    const patId = Number(req.params.id);
    if (!Number.isFinite(patId) || patId <= 0) {
      throw new HttpError(400, 'INVALID_PAT_ID', '无效的令牌 ID');
    }
    revokeUserPat(req.user!.id, patId);
    audit(`user:${req.user!.id}`, req.clientIp ?? null, 'user.pat.revoked', { patId });
    res.json({ ok: true });
  }),
);

import { listUserPinnedAppIds, listUserRecentAppIds, pinUserApp, setUserPinnedApps, unpinUserApp } from '../lib/appGroups.js';
import { findApp, isVisibleInPortal, listApps } from '../gateway/registry.js';

// ---------- 首页置顶应用与最近使用（登录态） ----------

function visibleAppIdSetFor(user: { id: number; role: string; authState: string }): Set<string> {
  return new Set(
    listApps()
      .filter((a) => a.enabled && isVisibleInPortal(a, user))
      .map((a) => a.id),
  );
}

userRouter.get(
  '/user/pinned-apps',
  h(async (req, res) => {
    const u = req.user!;
    const visible = visibleAppIdSetFor(u);
    res.json({
      pinnedAppIds: listUserPinnedAppIds(u.id).filter((id) => visible.has(id)),
      recentAppIds: listUserRecentAppIds(u.id, 8).filter((id) => visible.has(id)),
    });
  }),
);

userRouter.post(
  '/user/pinned-apps/:appId',
  h(async (req, res) => {
    const u = req.user!;
    const appId = String(req.params.appId ?? '').trim();
    const app = findApp(appId);
    if (!app || !app.enabled || !isVisibleInPortal(app, u)) {
      throw new HttpError(404, 'APP_NOT_FOUND', '应用不存在或不可见');
    }
    const visible = visibleAppIdSetFor(u);
    const pinnedAppIds = pinUserApp(u.id, appId).filter((id) => visible.has(id));
    res.json({ ok: true, pinnedAppIds });
  }),
);

userRouter.delete(
  '/user/pinned-apps/:appId',
  h(async (req, res) => {
    const u = req.user!;
    const appId = String(req.params.appId ?? '').trim();
    const visible = visibleAppIdSetFor(u);
    const pinnedAppIds = unpinUserApp(u.id, appId).filter((id) => visible.has(id));
    res.json({ ok: true, pinnedAppIds });
  }),
);

userRouter.put(
  '/user/pinned-apps',
  h(async (req, res) => {
    const u = req.user!;
    const body = (req.body ?? {}) as { appIds?: unknown };
    if (!Array.isArray(body.appIds)) {
      throw new HttpError(400, 'INVALID_APP_IDS', 'appIds 必须是数组');
    }
    const visible = visibleAppIdSetFor(u);
    const valid = body.appIds.map((v) => String(v ?? '').trim()).filter((id) => visible.has(id));
    const pinnedAppIds = setUserPinnedApps(u.id, valid).filter((id) => visible.has(id));
    res.json({ ok: true, pinnedAppIds });
  }),
);

/** 冷静期到期 → 匿名化：删除用户行（级联会话/凭据/MFA），审计保留脱敏记录 */
registerPurgeTask((now) => {
  const cooldownMs = getSettingInt('DELETION_COOLDOWN_DAYS', 7) * 86_400_000;
  const due = getDb()
    .select()
    .from(users)
    .where(and(eq(users.status, 'deletion_pending'), sql`deletion_requested_at < ${now - cooldownMs}`))
    .all();
  for (const u of due) {
    getDb().delete(users).where(eq(users.id, u.id)).run();
    audit(`deleted:${u.id}`, null, 'user.deleted.anonymized', {
      // 脱敏保留：仅留 ID 与时间，不留用户名/邮箱
      registeredAt: u.createdAt,
      deletedAt: now,
    });
  }
});

void getSetting;
