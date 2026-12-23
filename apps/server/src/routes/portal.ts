import { Router } from 'express';
import { sql } from 'drizzle-orm';
import type { PortalBootstrap, RegistrationMode } from '@aap/shared';
import { requestBase } from '../lib/gatewayPrefix.js';
import { config } from '../config/index.js';
import { getDb } from '../db/index.js';
import { users } from '../db/schema.js';
import { getSetting, getSettingBool } from '../lib/settings.js';
import { oidcEnabled } from '../lib/oidc.js';
import { recomputeBalance } from '../lib/llm.js';
import { canAccess, isVisibleInPortal, listApps } from '../gateway/registry.js';

/**
 * 门户公共引导信息（未登录可读）：品牌数据（A1）+ 注册开关状态 + 初始化标记。
 * 管理端改品牌/注册策略后下次拉取即生效（保存即生效，E2-⑦）。
 */
export const portalRouter = Router();

const REGISTRATION_MODES: RegistrationMode[] = ['closed', 'open', 'invite'];

portalRouter.get('/portal/bootstrap', (_req, res) => {
  const mode = (getSetting('REGISTRATION_MODE') ?? 'closed') as RegistrationMode;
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
  const recentApps = listApps()
    .filter((a) => a.enabled && isVisibleInPortal(a, u) && canAccess(a, u))
    .slice(0, 12)
    .map((a) => ({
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
