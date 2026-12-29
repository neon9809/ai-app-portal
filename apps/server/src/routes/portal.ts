import { Router } from 'express';
import { sql } from 'drizzle-orm';
import type { GuestAppVisibility, PortalBootstrap, RegistrationMode } from '@aap/shared';
import { requestBase } from '../lib/gatewayPrefix.js';
import { config } from '../config/index.js';
import { getDb } from '../db/index.js';
import { users } from '../db/schema.js';
import { getSetting, getSettingBool } from '../lib/settings.js';
import { oidcEnabled } from '../lib/oidc.js';
import { recomputeBalance } from '../lib/llm.js';
import { listUserPinnedAppIds, listUserRecentAppIds } from '../lib/appGroups.js';
import { canAccess, isVisibleInPortal, listApps } from '../gateway/registry.js';

/**
 * 门户公共引导信息（未登录可读）：品牌数据（A1）+ 注册开关状态 + 初始化标记 + 首页展示策略。
 * 管理端改品牌/注册策略/首页展示后下次拉取即生效（保存即生效，E2-⑦）。
 */
export const portalRouter = Router();

const REGISTRATION_MODES: RegistrationMode[] = ['closed', 'open', 'invite'];

portalRouter.get('/portal/bootstrap', (_req, res) => {
  const mode = (getSetting('REGISTRATION_MODE') ?? 'closed') as RegistrationMode;
  const guestAppVisibility: GuestAppVisibility =
    getSetting('GUEST_APP_VISIBILITY') === 'public_only' ? 'public_only' : 'all';
  const bootstrap: PortalBootstrap = {
    branding: {
      siteName: getSetting('SITE_NAME') || 'AI应用门户',
      tagline: getSetting('SITE_TAGLINE') || '',
      logo: getSetting('LOGO') || null,
      themeId: getSetting('THEME_ID') || 'ocean',
      accentColor: getSetting('ACCENT_COLOR') || null,
      footerText: getSetting('FOOTER_TEXT') || '',
      icpNumber: getSetting('ICP_NUMBER') || null,
      policeNumber: getSetting('POLICE_NUMBER') || null,
    },
    registration: {
      mode: REGISTRATION_MODES.includes(mode) ? mode : 'closed',
      turnstileEnabled: Boolean(getSetting('TURNSTILE_SITE_KEY')),
    },
    needsInit: (getDb().select({ n: sql<number>`count(*)` }).from(users).get()?.n ?? 0) === 0,
    oidc: { enabled: oidcEnabled() },
    auth: {
      passkeyLoginEnabled: getSettingBool('PASSKEY_LOGIN_ENABLED', false),
    },
    portal: {
      guestAppVisibility,
      showVisibilityBadge: getSettingBool('SHOW_APP_VISIBILITY_BADGE', true),
    },
  };
  res.json(bootstrap);
});

/** 悬浮条轻量聚合上下文（#33）：一次拉取登录态、剩余额度与可快速切换的应用列表 */
portalRouter.get('/portal/chrome-context', (req, res) => {
  const u = req.user;
  if (!u || u.authState !== 'full') {
    res.json({ user: null });
    return;
  }
  const base = requestBase(req);
  const tokenBalance = recomputeBalance(u.id);
  const accessible = listApps().filter((a) => a.enabled && isVisibleInPortal(a, u) && canAccess(a, u));
  const byId = new Map(accessible.map((a) => [a.id, a]));
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const id of [...listUserPinnedAppIds(u.id), ...listUserRecentAppIds(u.id, 12)]) {
    if (byId.has(id) && !seen.has(id)) {
      seen.add(id);
      orderedIds.push(id);
    }
  }
  const remaining = accessible
    .filter((a) => !seen.has(a.id))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { sensitivity: 'base', numeric: true }) || a.id.localeCompare(b.id));
  const ordered = [...orderedIds.map((id) => byId.get(id)!), ...remaining].slice(0, 12);

  const recentApps = ordered.map((a) => ({
    id: a.id,
    name: a.name,
    icon: a.icon,
    targetUrl:
      a.kind === 'package' && a.runtimeMode === 'invoked'
        ? `${base}/run/${encodeURIComponent(a.id)}`
        : `${base}/app/${encodeURIComponent(a.id)}/`,
  }));
  res.json({
    user: { name: u.name, role: u.role },
    tokenBalance,
    lowBalance: tokenBalance < 5000,
    recentApps,
  });
});
