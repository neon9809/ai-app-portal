/**
 * @aap/shared — 前后端共享类型与 API 契约（单一来源）。
 *
 * 原则：本包只放「契约」——类型、常量、纯函数；不放任何依赖 Node/浏览器
 * 运行时的代码。前后端都从这里 import，避免契约漂移。
 */

// ---------- API 错误契约 ----------

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
    /** 需要客户端补充动作（如 pow 挑战 / mfa 挑战 / 步升认证）时给出 */
    action?: string;
    [k: string]: unknown;
  };
}

// ---------- 用户与会话 ----------

export type UserKind = 'local' | 'oidc';
export type UserRole = 'admin' | 'user';
export type UserStatus = 'active' | 'disabled' | 'deletion_pending' | 'pending_approval';
export type AuthState = 'password_ok' | 'mfa_pending' | 'full';

/** 门户自身用户（不含任何凭据字段，凭据不下发） */
export interface PublicUser {
  id: number;
  kind: UserKind;
  username: string | null;
  email: string | null;
  phone: string | null;
  name: string;
  avatar: string | null;
  role: UserRole;
  status: UserStatus;
  mfaEnabled: boolean;
  /** M3 接入：会员计划（free/member），M1 恒为 free */
  plan: 'free' | 'member';
  createdAt: number;
}

/** 登录态下的会话信息（/api/auth/me 等返回） */
export interface SessionInfo {
  user: PublicUser;
  authState: AuthState;
  /** 敏感操作步升认证的到期时间（未步升为 null） */
  stepUpUntil: number | null;
  /** 强制流程标记：改密 / 绑 MFA（首始 F3 用） */
  mustChangePassword: boolean;
  mustEnrollMfa: boolean;
}

// ---------- 门户品牌（A1，数据化品牌） ----------

export interface BrandingInfo {
  siteName: string;
  tagline: string;
  logo: string | null;
  themeId: string;
  /** 自定义强调色（覆盖主题强调色），null 用主题默认 */
  accentColor: string | null;
  footerText: string;
  /** ICP 备案号（组件自动带工信部查询链接） */
  icpNumber: string | null;
  /** 公安备案号（组件自动带公安备案查询链接） */
  policeNumber: string | null;
}

/** 注册开关三档：closed 关闭 / open 开放 / invite 开放+邀请码 */
export type RegistrationMode = 'closed' | 'open' | 'invite';

/** 未登录访客在门户首页可见的应用范围（私有应用始终隐藏） */
export type GuestAppVisibility = 'all' | 'public_only';

/** 门户公共引导信息（未登录可读） */
export interface PortalBootstrap {
  branding: BrandingInfo;
  registration: {
    mode: RegistrationMode;
    turnstileEnabled: boolean;
  };
  /** 首个账号尚未创建 → 前端引导「初始化管理员」流程 */
  needsInit: boolean;
  /** OIDC 单点登录是否已配置启用 */
  oidc: { enabled: boolean };
  /** 登录页可选能力开关 */
  auth?: {
    passkeyLoginEnabled: boolean;
  };
  /** 门户首页展示与可见性配置 */
  portal?: {
    guestAppVisibility: GuestAppVisibility;
    showVisibilityBadge: boolean;
  };
}

// ---------- 应用（B4 / 门户卡片墙） ----------

export type AppVisibility = 'public' | 'login' | 'restricted' | 'private';
export type AppStatus = 'ok' | 'down' | 'unknown';

/** 内置默认应用分组名（未分配自定义分组的应用统一归属此组） */
export const DEFAULT_APP_GROUP_NAME = '默认分组';

/** 应用分组信息（门户首页分类展示） */
export interface AppGroupInfo {
  id: number;
  name: string;
  sort: number;
  appCount?: number;
}

/** 卡片墙 / 列表用的应用公开视图（不含 upstream/urlSecret 等敏感字段） */
export interface AppCard {
  id: string;
  name: string;
  description: string;
  icon: string | null;
  /** 展示分组名（已分配自定义分组为分组名，未分配为「默认分组」） */
  category: string;
  /** 所属应用分组 ID（null 表示内置默认分组） */
  groupId: number | null;
  /** 所属应用分组名称（默认分组为「默认分组」） */
  groupName: string;
  /** 分组排序值（默认分组为 null） */
  groupSort: number | null;
  visibility: AppVisibility;
  /** 当前用户是否可访问（服务端按会话计算） */
  accessible: boolean;
  status: AppStatus;
  sort: number;
  /** 应用形态（python 包的执行入口区分） */
  kind?: 'upstream' | 'html' | 'package';
  runtimeMode?: 'invoked' | 'persistent' | null;
}

/** GET /api/apps 门户卡片墙响应契约 */
export interface AppsListResponse {
  apps: AppCard[];
  /** 已配置的自定义应用分组（按 sort 升序、名称字母序） */
  groups: AppGroupInfo[];
  /** 当前登录用户置顶的应用 ID（按置顶顺序；未登录为空） */
  pinnedAppIds: string[];
  /** 当前登录用户最近使用的应用 ID（按最近使用倒序；未登录为空） */
  recentAppIds: string[];
}

// ---------- 常量 ----------

/** 平台版本（随根 package.json 同步） */
export const AAP_VERSION = '0.3.4';

/** 身份注入头（passUser；移植自参考实现，剥离单位指纹后更名） */
export const IDENTITY_HEADER = 'x-aap-identity';
export const IDENTITY_SIG_HEADER = 'x-aap-identity-sig';
/** 身份头 TTL：10 分钟 */
export const IDENTITY_TTL_MS = 10 * 60 * 1000;

/** 会话 cookie 名 */
export const SESSION_COOKIE = 'aap_sid';
/** 无感渐进式自动信任 cookie 名 */
export const TRUST_COOKIE = 'aap_trust';

export const APP_PATH_PREFIX = '/app';

/** 内置主题 id 契约（web 端 theme 包实现，品牌 settings 引用 id） */
export const BUILTIN_THEME_IDS = [
  'ocean',
  'aurora',
  'forest',
  'sunset',
  'sakura',
  'graphite',
] as const;
export type BuiltinThemeId = (typeof BUILTIN_THEME_IDS)[number];

// ---------- 共享纯函数：站内安全回跳校验 & 轻量 UA 设备解析 ----------

const NEXT_ALLOWED_PREFIXES = ['/app', '/run', '/open', '/guide', '/account', '/agent-publish'];
const NEXT_DENIED_PREFIXES = ['/login', '/register', '/forgot', '/initialize', '/mfa-setup'];

/**
 * 校验登录前目标路径（?next=）是否为安全的站内相对路径（防开放重定向）。
 * 仅允许单 `/` 开头且命中门户白名单路径（/、/app/...、/run/...、/open/...、/guide、/account、/agent-publish）。
 */
export function sanitizeNextPath(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length > 2048) return null;
  // 拒绝控制字符与反斜杠（防 CRLF / /\evil.com 浏览器归一化绕过）
  if (/[\x00-\x1f\x7f\\]/.test(s)) return null;
  if (!s.startsWith('/') || s.startsWith('//')) return null;

  // 拆出 pathname（在首个 ? 或 # 之前）
  const qIdx = s.indexOf('?');
  const hIdx = s.indexOf('#');
  const cut =
    qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : qIdx >= 0 ? qIdx : hIdx >= 0 ? hIdx : s.length;
  const pathname = s.slice(0, cut);
  const rest = s.slice(cut);

  // 路径段拒绝 . / .. 与编码后的反斜杠或协议样式，防归一化逃逸白名单
  if (!pathname.startsWith('/') || pathname.startsWith('//')) return null;
  const segs = pathname.split('/');
  for (const seg of segs) {
    if (seg === '.' || seg === '..') return null;
    try {
      const dec = decodeURIComponent(seg);
      if (dec === '.' || dec === '..' || dec.includes('/') || dec.includes('\\') || /[\x00-\x1f\x7f]/.test(dec)) {
        return null;
      }
    } catch {
      return null;
    }
  }

  // 拒绝认证流程自身页面，避免循环重定向
  if (NEXT_DENIED_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`))) {
    return null;
  }
  const allowed =
    pathname === '/' ||
    NEXT_ALLOWED_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
  if (!allowed) return null;

  return `${pathname}${rest}`;
}

/** 轻量零依赖 User-Agent 解析器：转为「浏览器 · 系统」可读设备名 */
export function parseUserAgent(ua: string | null | undefined): string {
  const s = (ua ?? '').trim();
  if (!s) return '未知设备';

  let browser = '';
  let m: RegExpMatchArray | null = null;
  if ((m = /Edg(?:A|iOS)?\/(\d+)/.exec(s))) {
    browser = `Edge ${m[1]}`;
  } else if ((m = /OPR\/(\d+)/.exec(s))) {
    browser = `Opera ${m[1]}`;
  } else if ((m = /MicroMessenger\/(\d+(?:\.\d+)?)/.exec(s))) {
    browser = `微信 ${m[1]}`;
  } else if ((m = /DingTalk\/(\d+(?:\.\d+)?)/.exec(s))) {
    browser = `钉钉 ${m[1]}`;
  } else if ((m = /Firefox\/(\d+)/.exec(s)) || (m = /FxiOS\/(\d+)/.exec(s))) {
    browser = `Firefox ${m[1]}`;
  } else if ((m = /(?:Chrome|CriOS)\/(\d+)/.exec(s))) {
    browser = `Chrome ${m[1]}`;
  } else if (/Safari\//.test(s) && (m = /Version\/(\d+)/.exec(s))) {
    browser = `Safari ${m[1]}`;
  } else if (/Safari\//.test(s)) {
    browser = 'Safari';
  } else if ((m = /^(curl|python-requests|httpx|node|undici)\/?([\d.]*)/i.exec(s))) {
    browser = m[2] ? `${m[1]} ${m[2]}` : m[1]!;
  } else {
    browser = '浏览器';
  }

  let os = '';
  if (/iPhone/.test(s)) {
    os = 'iPhone';
  } else if (/iPad/.test(s)) {
    os = 'iPad';
  } else if (/Android/i.test(s)) {
    os = 'Android';
  } else if (/Macintosh|Mac OS X/i.test(s)) {
    os = 'macOS';
  } else if (/Windows NT/i.test(s)) {
    os = 'Windows';
  } else if (/CrOS/.test(s)) {
    os = 'ChromeOS';
  } else if (/Linux/i.test(s)) {
    os = 'Linux';
  }

  return os ? `${browser} · ${os}` : browser;
}

