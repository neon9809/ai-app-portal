/**
 * Drizzle schema — SQLite 方言起步。
 *
 * 设计要点：
 * - 统一 users 表（kind 列区分 local/oidc），相对参考实现的双表是刻意改进：
 *   M2 OIDC 共表后彻底消除「仅按 uid 隔离会同号串号」问题；对外身份头仍按
 *   (kind, uid) 契约（shared.IDENTITY_*）。
 * - 会话只存 token 的 SHA-256 哈希，DB 泄露也不能伪造会话。
 * - W1+W2 首批迁移：settings / users / local_credentials / sessions /
 *   login_attempts / ip_bans / pow_* / audit_logs。
 */
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const users = sqliteTable(
  'users',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    /** 'local' | 'oidc'（M2） */
    kind: text('kind').notNull().default('local'),
    /** local 唯一；oidc 为 null */
    username: text('username'),
    /** OIDC IdP 的 subject（稳定标识，唯一；local 为 null） */
    subject: text('subject'),
    email: text('email'),
    phone: text('phone'),
    name: text('name').notNull().default(''),
    avatar: text('avatar'),
    /** 'admin' | 'user'（M1 简化 RBAC；细粒度角色后继按需扩表） */
    role: text('role').notNull().default('user'),
    /** 'active' | 'disabled' | 'deletion_pending'（注销冷静期） */
    status: text('status').notNull().default('active'),
    /** 'free' | 'member'（M3 计费接入，M1 恒 free） */
    plan: text('plan').notNull().default('free'),
    /** 当前生效会员套餐（到期自动清空并移出对应分组） */
    membershipPlanId: integer('membership_plan_id'),
    /** 会员到期时间（null = 未开通/已过期） */
    membershipExpiresAt: integer('membership_expires_at'),
    mfaEnabled: integer('mfa_enabled', { mode: 'boolean' }).notNull().default(false),
    mustChangePassword: integer('must_change_password', { mode: 'boolean' }).notNull().default(false),
    deletionRequestedAt: integer('deletion_requested_at'),
    createdAt: integer('created_at').notNull(),
    lastLoginAt: integer('last_login_at'),
    lastIp: text('last_ip'),
  },
  (t) => [
    uniqueIndex('users_username_uq').on(t.username),
    // 邮箱/手机唯一（A2：邮箱或手机号唯一）；允许多个 NULL（OIDC 用户等）
    uniqueIndex('users_email_uq')
      .on(t.email)
      .where(sql`email IS NOT NULL`),
    uniqueIndex('users_phone_uq')
      .on(t.phone)
      .where(sql`phone IS NOT NULL`),
    uniqueIndex('users_subject_uq')
      .on(t.subject)
      .where(sql`subject IS NOT NULL`),
  ],
);

export const localCredentials = sqliteTable('local_credentials', {
  userId: integer('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  passwordHash: text('password_hash').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const sessions = sqliteTable(
  'sessions',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    tokenHash: text('token_hash').notNull().unique(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** 'password_ok' | 'mfa_pending' | 'full'（登录状态机，W4） */
    authState: text('auth_state').notNull().default('full'),
    /** 步升认证到期时间（敏感操作重验一次因子，5 分钟复用窗口） */
    stepUpUntil: integer('step_up_until'),
    createdAt: integer('created_at').notNull(),
    lastSeenAt: integer('last_seen_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    ip: text('ip'),
    userAgent: text('user_agent'),
    /** 关联的浏览器自动信任记录 id（可空，便于联动吊销与设备聚合展示） */
    trustId: integer('trust_id'),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
);

export const loginAttempts = sqliteTable(
  'login_attempts',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    ip: text('ip').notNull(),
    /** 账号键：'local:<username>'（oidc 后续 'oidc:<subject>'） */
    userKey: text('user_key').notNull(),
    success: integer('success', { mode: 'boolean' }).notNull(),
    reason: text('reason'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('login_attempts_ip_idx').on(t.ip, t.createdAt),
    index('login_attempts_user_idx').on(t.userKey, t.createdAt),
  ],
);

export const ipBans = sqliteTable('ip_bans', {
  ip: text('ip').primaryKey(),
  bannedUntil: integer('banned_until').notNull(),
  /** 累犯计数：每次到期后再犯 +1，封禁时长 = base * multiplier^repeat */
  repeatCount: integer('repeat_count').notNull().default(0),
  createdAt: integer('created_at').notNull(),
});

export const powChallenges = sqliteTable('pow_challenges', {
  id: text('id').primaryKey(),
  seed: text('seed').notNull(),
  difficulty: integer('difficulty').notNull(),
  ip: text('ip').notNull(),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
});

export const powTokens = sqliteTable('pow_tokens', {
  token: text('token').primaryKey(),
  ip: text('ip').notNull(),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
});

export const auditLogs = sqliteTable(
  'audit_logs',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    ts: integer('ts').notNull(),
    actor: text('actor').notNull(),
    ip: text('ip'),
    action: text('action').notNull(),
    /** JSON 序列化的明细 */
    detail: text('detail'),
  },
  (t) => [index('audit_logs_ts_idx').on(t.ts)],
);

// ---------- A2：注册体系 ----------

/** 验证码（6 位、5 分钟、哈希存储、单次有效） */
export const verificationCodes = sqliteTable(
  'verification_codes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    /** 'email' | 'phone'（M1 首发邮件；phone 为短信通道预留） */
    channel: text('channel').notNull(),
    target: text('target').notNull(),
    /** 'register' | 'reset' | 'bind' */
    purpose: text('purpose').notNull(),
    /** sha256(salt:code)，salt:hash 存本列 */
    codeHash: text('code_hash').notNull(),
    ip: text('ip'),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    consumedAt: integer('consumed_at'),
  },
  (t) => [index('verification_codes_target_idx').on(t.channel, t.target, t.createdAt)],
);

/** 待激活注册（验证邮箱/手机通过后才建 users 行；废弃 N 天清理）。
 *  completed_at：注册完成时间——完成后保留行（而非删除），使同 IP 24h
 *  注册上限涵盖已完成注册（终审 P1-5）；完成行超过 24h 由清理任务删除。 */
export const registrations = sqliteTable(
  'registrations',
  {
    id: text('id').primaryKey(),
    username: text('username').notNull(),
    passwordHash: text('password_hash').notNull(),
    email: text('email'),
    phone: text('phone'),
    inviteCode: text('invite_code'),
    ip: text('ip'),
    /** 验证码尝试次数（≥5 作废整个注册） */
    attempts: integer('attempts').notNull().default(0),
    /** 注册完成时间（null = 待激活）；完成行继续计入同 IP 24h 名额 */
    completedAt: integer('completed_at'),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [index('registrations_created_idx').on(t.createdAt)],
);

/** 邀请码（注册开关第三档；管理员签发，单次使用） */
export const inviteCodes = sqliteTable('invite_codes', {
  code: text('code').primaryKey(),
  createdBy: integer('created_by'),
  note: text('note'),
  usedBy: integer('used_by'),
  usedAt: integer('used_at'),
  createdAt: integer('created_at').notNull(),
});

// ---------- 应用分组（首页分类展示；未归组应用归属内置「默认分组」） ----------

export const appGroups = sqliteTable('app_groups', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull().unique(),
  sort: integer('sort').notNull().default(0),
  createdAt: integer('created_at').notNull(),
});

// ---------- B4：应用注册 ----------

export const apps = sqliteTable('apps', {
  id: text('id').primaryKey(), // [a-z0-9][a-z0-9-]*，即 /app/<id>/ 前缀
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  icon: text('icon'),
  category: text('category').notNull().default('未分类'),
  /** 所属应用分组 ID（null = 默认分组；分组被删时置 null 回到默认分组） */
  groupId: integer('group_id').references(() => appGroups.id, { onDelete: 'set null' }),
  /** 'public' 公开 | 'login' 需登录 | 'restricted' 指定分组与账号 | 'private' 仅归属者 */
  visibility: text('visibility').notNull().default('login'),
  /** 应用形态：upstream 反代上游 | html 门户托管的静态页（简单 HTML / .neon-aap html 包） */
  kind: text('kind').notNull().default('upstream'),
  /** 归属者（用户自建应用默认私有可见的依据；管理员创建 = 该管理员 id） */
  ownerUserId: integer('owner_user_id'),
  // ---- G：.neon-aap 包元数据（kind=package 时生效） ----
  manifestJson: text('manifest_json'),
  runtimeMode: text('runtime_mode'),
  reviewStatus: text('review_status').notNull().default('none'),
  reviewNote: text('review_note'),
  submittedAt: integer('submitted_at'),
  /** 包签名状态（Ed25519 信任链）：verified | untrusted | unsigned | invalid；官方签名免审（G4） */
  signatureStatus: text('signature_status'),
  /** 当前生效版本的签名公钥 key_id（SHA256:...），用于关联 trusted_signing_keys 核验可信身份与特权资格 */
  signatureKeyId: text('signature_key_id'),
  /** 仅管理员可配置的单应用直连网络白名单（逗号/换行分隔 host:port 或 *；默认 null 严禁直连） */
  sandboxDirectNet: text('sandbox_direct_net'),
  /** 启用直连网络白名单时是否强制要求可信签名校验（默认 true：需命中带直连资格的信任公钥且实时验签通过） */
  sandboxDirectNetRequireSig: integer('sandbox_direct_net_require_sig', { mode: 'boolean' }).notNull().default(true),
  inputSchema: text('input_schema'),
  /** 是否向上游注入签名身份头（X-AAP-Identity） */
  passUser: integer('pass_user', { mode: 'boolean' }).notNull().default(false),
  /** 上游地址 http(s)://host[:port]/path?query（凭据不写这里，走 urlSecret） */
  upstream: text('upstream').notNull(),
  /** urlSecret 加密落盘：query 型 'token=xxx' / path 型 '__path__=/chat/xxx' */
  urlSecretEnc: text('url_secret_enc'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  sort: integer('sort').notNull().default(0),
  /** 'ok' | 'down' | 'unknown'（管理端状态仪表卡） */
  healthState: text('health_state').notNull().default('unknown'),
  lastProbeAt: integer('last_probe_at'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

// ---------- 用户分组（会员等级 / 自定义组；应用可见性的目标集合） ----------

export const userGroups = sqliteTable('user_groups', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull().unique(),
  note: text('note').notNull().default(''),
  createdAt: integer('created_at').notNull(),
});

export const userGroupMembers = sqliteTable(
  'user_group_members',
  {
    groupId: integer('group_id')
      .notNull()
      .references(() => userGroups.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.groupId, t.userId] })],
);

/** 应用可见性 ACL（visibility=restricted 时生效：任一命中即可见；两者皆空 = 全部登录用户） */
export const appAcl = sqliteTable('app_acl', {
  appId: text('app_id')
    .primaryKey()
    .references(() => apps.id, { onDelete: 'cascade' }),
  allowGroupIds: text('allow_group_ids').notNull().default('[]'), // JSON number[]
  allowUserIds: text('allow_user_ids').notNull().default('[]'), // JSON number[]
});

// ---------- 应用环境变量 / 机密（G6：manifest.env 声明，AES-256-GCM 加密落盘，沙箱启动注入） ----------

/** 值统一加密存储（含非密钥）：GET 对 secret 只回配置状态与尾 4 位提示，永不回明文 */
export const appEnvVars = sqliteTable(
  'app_env_vars',
  {
    appId: text('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    /** 变量名（manifest.env 已校验：非保留名） */
    name: text('name').notNull(),
    /** encryptSecret() 密文（v1:iv:tag:cipher） */
    valueEnc: text('value_enc').notNull(),
    isSecret: integer('is_secret', { mode: 'boolean' }).notNull().default(false),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.appId, t.name] })],
);

// ---------- 包签名信任链（G4，Ed25519；设计参照 fnos-dashboard 的 ndash 方案） ----------

/** 受信任的签名公钥：key_id 命中 → verified（官方/可信签名者可免审）；builtin 内置不可删 */
export const trustedSigningKeys = sqliteTable('trusted_signing_keys', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  /** 'SHA256:' + sha256(public_key) 前 16 字节 hex */
  keyId: text('key_id').notNull().unique(),
  name: text('name').notNull().default(''),
  /** base64 的 32 字节 Ed25519 公钥 */
  publicKey: text('public_key').notNull(),
  builtin: integer('builtin', { mode: 'boolean' }).notNull().default(false),
  /** 是否授予此签名公钥「可启用单应用直连网络白名单」的可信身份资格（默认 false；内置官方公钥自动开启，管理员可随时吊销） */
  allowDirectNet: integer('allow_direct_net', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at').notNull(),
});

// ---------- A3：MFA ----------

/** TOTP 密钥（AES-256-GCM 加密落盘；±1 窗口 + 计数器重放拒绝） */
export const totpSecrets = sqliteTable('totp_secrets', {
  userId: integer('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  /** 加密后的 base32 密钥（secrets 加密见 lib/cryptoSecrets.ts） */
  secretEnc: text('secret_enc').notNull(),
  /** 值 = TOTP 周期步数（30s 一步）；重放拒绝：只接受 > 此值的匹配 */
  lastUsedCounter: integer('last_used_counter').notNull().default(-1),
  /** enroll 未确认前不生效 */
  confirmed: integer('confirmed', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at').notNull(),
});

/** 恢复码（10 枚、哈希存储、一枚一用） */
export const recoveryCodes = sqliteTable(
  'recovery_codes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    usedAt: integer('used_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('recovery_codes_user_idx').on(t.userId)],
);

/** Passkey 凭据（二次因子 + 无密码主登录双角色；多凭据） */
export const passkeys = sqliteTable(
  'passkeys',
  {
    /** WebAuthn credential ID（base64url） */
    id: text('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    publicKey: text('public_key').notNull(), // base64url
    counter: integer('counter').notNull().default(0),
    transports: text('transports'), // JSON 数组
    deviceType: text('device_type'),
    backedUp: integer('backedUp', { mode: 'boolean' }).notNull().default(false),
    nickname: text('nickname').notNull().default(''),
    createdAt: integer('created_at').notNull(),
    lastUsedAt: integer('last_used_at'),
  },
  (t) => [index('passkeys_user_idx').on(t.userId)],
);

// ---------- C：LLM 网关（M2） ----------

/** 上游（OpenAI 兼容端点；真实 key 加密落盘，永不下发） */
export const llmUpstreams = sqliteTable('llm_upstreams', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  baseUrl: text('base_url').notNull(), // 如 https://dashscope.aliyuncs.com/compatible-mode/v1
  apiKeyEnc: text('api_key_enc').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  createdAt: integer('created_at').notNull(),
});

/** 模型路由：公开模型名 → 上游实际模型；同 model 多行 = failover 候选（priority 小者优先，同优先级按 weight 加权） */
export const llmRoutes = sqliteTable(
  'llm_routes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    model: text('model').notNull(), // 应用请求里的 model 名（公开目录名）
    upstreamId: integer('upstream_id')
      .notNull()
      .references(() => llmUpstreams.id, { onDelete: 'cascade' }),
    upstreamModel: text('upstream_model').notNull(), // 上游侧真实模型名
    multiplier: integer('multiplier').notNull().default(100), // 计费倍率（千分比，100 = 1:1），M3 定价沿用
    /** 上游成本价（每 1k token 的成本，单位=分；毛利 = 收入倍率 − 成本价） */
    costPer1k: integer('cost_per_1k').notNull().default(0),
    priority: integer('priority').notNull().default(100),
    weight: integer('weight').notNull().default(100),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('llm_routes_model_idx').on(t.model)],
);

/** 网关凭据（应用级；只存 SHA-256，明文仅创建时展示一次；可吊销可限额） */
export const llmAppTokens = sqliteTable(
  'llm_app_tokens',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    tokenHash: text('token_hash').notNull().unique(),
    appId: text('app_id').notNull(), // apps.id 或外部应用标识
    name: text('name').notNull().default(''),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    perMinuteLimit: integer('per_minute_limit'), // 应用级限流（请求/分），null = 默认
    /** manifest 声明 llm 能力的包：上传时自动签发，明文加密保存供运行时注入（M4） */
    auto: integer('auto', { mode: 'boolean' }).notNull().default(false),
    tokenEnc: text('token_enc'),
    createdAt: integer('created_at').notNull(),
    lastUsedAt: integer('last_used_at'),
  },
  (t) => [index('llm_tokens_app_idx').on(t.appId)],
);

/** 用量/调额账本（append-only，只记不判；余额 = SUM(delta)） */
export const llmLedger = sqliteTable(
  'llm_ledger',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    ts: integer('ts').notNull(),
    userId: integer('user_id'), // null = 纯应用级调用（无用户归因）
    appId: text('app_id'),
    kind: text('kind').notNull(), // 'usage' | 'grant' | 'adjust'
    model: text('model'),
    promptTokens: integer('prompt_tokens'),
    completionTokens: integer('completion_tokens'),
    /** 有符号变动量（usage 为负；grant/adjust 为正）；余额 = SUM(delta) */
    delta: integer('delta').notNull(),
    latencyMs: integer('latency_ms'),
    status: text('status').notNull().default('ok'), // usage 行：ok | error
    requestId: text('request_id'),
    note: text('note'),
  },
  (t) => [
    index('llm_ledger_user_idx').on(t.userId, t.ts),
    index('llm_ledger_app_idx').on(t.appId, t.ts),
  ],
);

/** 余额缓存（C6 预检闸门；由结算/事件失效重算，非账本） */
export const llmBalanceCache = sqliteTable('llm_balance_cache', {
  userId: integer('user_id').primaryKey(),
  balance: integer('balance').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

/** OIDC 登录状态（state/nonce/PKCE，一次性） */
export const oidcStates = sqliteTable('oidc_states', {
  state: text('state').primaryKey(),
  nonce: text('nonce').notNull(),
  codeVerifier: text('code_verifier').notNull(),
  ip: text('ip'),
  nextPath: text('next_path'),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
});

// ---------- D：计费（M3） ----------

/** 会员套餐：开通后把用户加入目标分组（可见性随分组走），到期自动降级 */
export const membershipPlans = sqliteTable('membership_plans', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull().unique(),
  /** 开通后加入的分组 id（该组可见的应用集合即会员权益） */
  groupId: integer('group_id')
    .notNull()
    .references(() => userGroups.id, { onDelete: 'cascade' }),
  durationDays: integer('duration_days').notNull(),
  /** 价格（分） */
  priceFen: integer('price_fen').notNull().default(0),
  /** 开通赠送的 LLM 额度（token） */
  tokenGrant: integer('token_grant').notNull().default(0),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  createdAt: integer('created_at').notNull(),
});

/** 充值/开通订单（支付渠道 adapter 对接；manual = 人工确认到账） */
export const topupOrders = sqliteTable(
  'topup_orders',
  {
    id: text('id').primaryKey(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** 'tokens' 额度充值 | 'membership' 会员开通 */
    kind: text('kind').notNull(),
    planId: integer('plan_id'), // kind=membership 时指向套餐
    tokens: integer('tokens'), // kind=tokens 时到账额度
    priceFen: integer('price_fen').notNull(),
    channel: text('channel').notNull().default('manual'),
    /** 'pending' 待收款 | 'paid' 已到账 | 'cancelled' 已取消 */
    status: text('status').notNull().default('pending'),
    note: text('note'),
    createdAt: integer('created_at').notNull(),
    paidAt: integer('paid_at'),
  },
  (t) => [index('topup_orders_user_idx').on(t.userId, t.createdAt)],
);

/** 充值/会员卡券码（管理员批量生成，用户兑换；一次性） */
export const redeemCodes = sqliteTable('redeem_codes', {
  code: text('code').primaryKey(),
  batchId: text('batch_id').notNull(),
  /** 'tokens' 额度码 | 'membership' 会员码 */
  kind: text('kind').notNull(),
  tokens: integer('tokens'),
  planId: integer('plan_id'),
  /** 'unused' | 'used' | 'disabled' */
  status: text('status').notNull().default('unused'),
  note: text('note'),
  expiresAt: integer('expires_at'),
  createdBy: integer('created_by'),
  createdAt: integer('created_at').notNull(),
  usedBy: integer('used_by'),
  usedAt: integer('used_at'),
});

/** 应用运行记录（G5：谁/哪个包/耗时/状态；LLM 用量在 llm_ledger 另行归因） */
export const appRuns = sqliteTable(
  'app_runs',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    appId: text('app_id').notNull(),
    userId: integer('user_id'),
    ts: integer('ts').notNull(),
    durationMs: integer('duration_ms').notNull(),
    /** 'ok' | 'error' | 'timeout' */
    status: text('status').notNull(),
    error: text('error'),
    logs: text('logs'),
  },
  (t) => [index('app_runs_app_idx').on(t.appId, t.ts)],
);

// ---------- 无感渐进式自动信任（browser_trusts） ----------

/** 浏览器渐进式自动信任：仅存恢复凭据 SHA-256，支持 15s 并发轮换宽限期防多标签互踢 */
export const browserTrusts = sqliteTable(
  'browser_trusts',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    tokenHash: text('token_hash').notNull().unique(),
    prevTokenHash: text('prev_token_hash'),
    rotatedAt: integer('rotated_at'),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** JSON number[]：最近 14 天内的交互登录时间戳链，内部推算信任档位 */
    verifyHistoryJson: text('verify_history_json').notNull().default('[]'),
    /** 当前信任档位（1 / 2 / 3） */
    tier: integer('tier').notNull().default(1),
    createdAt: integer('created_at').notNull(),
    lastUsedAt: integer('last_used_at').notNull(),
    idleExpiresAt: integer('idle_expires_at').notNull(),
    maxExpiresAt: integer('max_expires_at').notNull(),
    userAgent: text('user_agent'),
    ip: text('ip'),
  },
  (t) => [
    index('browser_trusts_user_idx').on(t.userId),
    index('browser_trusts_prev_token_idx').on(t.prevTokenHash),
  ],
);

// ---------- 应用多版本快照（app_releases） ----------

/** .neon-aap / 托管应用版本快照表：配合 data/appdata 与 data/appsites/<id>/releases 物理隔离 */
export const appReleases = sqliteTable(
  'app_releases',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    appId: text('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    /** 目录名（如 1.0.0 或兜底 1.0.0-20261222183000-a1b2 / unversioned-...） */
    releaseId: text('release_id').notNull(),
    declaredVersion: text('declared_version').notNull().default('0.0.0'),
    manifestJson: text('manifest_json').notNull(),
    signatureStatus: text('signature_status'),
    signatureKeyId: text('signature_key_id'),
    createdBy: integer('created_by'),
    isCurrent: integer('is_current', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('app_releases_app_rel_uq').on(t.appId, t.releaseId),
    index('app_releases_app_idx').on(t.appId, t.createdAt),
  ],
);

// ---------- Agent 一键直推个人访问令牌（user_pats） ----------

/** 个人访问令牌（PAT）：仅存 SHA-256，固定最小作用域 mcp:publish，步升后签发 */
export const userPats = sqliteTable(
  'user_pats',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** 前缀（如 aap_pat_a1b2）供列表辨识 */
    tokenPrefix: text('token_prefix').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    scopes: text('scopes').notNull().default('mcp:publish'),
    lastUsedAt: integer('last_used_at'),
    lastIp: text('last_ip'),
    expiresAt: integer('expires_at').notNull(),
    revokedAt: integer('revoked_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('user_pats_user_idx').on(t.userId)],
);

// ---------- 首页用户置顶与最近使用（登录态生效） ----------

export const userPinnedApps = sqliteTable(
  'user_pinned_apps',
  {
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    appId: text('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    sort: integer('sort').notNull().default(0),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.appId] }),
    index('user_pinned_apps_user_idx').on(t.userId, t.sort, t.createdAt),
  ],
);

export const userRecentApps = sqliteTable(
  'user_recent_apps',
  {
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    appId: text('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    lastUsedAt: integer('last_used_at').notNull(),
    useCount: integer('use_count').notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.appId] }),
    index('user_recent_apps_user_idx').on(t.userId, t.lastUsedAt),
  ],
);


