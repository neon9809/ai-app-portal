# 开发者文档（DEVELOPMENT）

> 面向本仓库的开发者。产品需求见 `ai-app-portal-docs/ai-app-portal-PRD-v0.3.1.md`，
> 应用（.neon-aap）开发规范见 `ai-app-portal-docs/app-develop.skill-v0.3.md`。

## 1. 架构总览

```
用户 ──HTTPS──▶ ai-app-portal（Express 4 + TS，端口 8080/8443）
                  ├─ 门户 SPA（React 18 + Vite，生产由 server 托管 / 开发走 Vite 5173 代理）
                  ├─ 应用网关 /app/<id>/  ──▶ 反代上游（Dify/Streamlit…）或 托管应用（releases/current + appdata/）
                  │        └─ WS upgrade（会话联动断连）/ SSE 零缓冲 / passUser 身份注入（X-AAP-Identity）
                  ├─ LLM 网关 /v1/* ──▶ 多上游 failover ──▶ OpenAI 兼容上游（智谱/阿里/vLLM…）
                  ├─ 内置 MCP Server /api/mcp ──▶ Streamable HTTP（PAT 鉴权，Agent 拉规范与直推发布）
                  ├─ 账号/无感渐进信任/订阅/计费/卡券码/在线热备（SQLite + Drizzle）
                  └─ 通知通道（SMTP / Resend / 日志兜底）
```

- 单进程单机语义：WS 会话、LLM 挑战、限流桶均在进程内；数据（SQLite/证书/密钥/持久化 `appdata/`/版本代码 `appsites/`/热备 `backups/`）在 `DATA_DIR`（默认 `apps/server/data`，Docker 为 `/data`）。
- 前后端契约单一来源：`packages/shared`（类型 + 常量 + `sanitizeNextPath` / `parseUserAgent`）。

## 2. 开发命令

```bash
pnpm install
pnpm dev                        # server:8080（tsx watch）+ web:5173（Vite，代理 /api 与 /app）
pnpm build                      # shared → server → web（生产产物 apps/web/dist）
pnpm test                       # 服务端测试（vitest，22 个文件 217 用例）
pnpm test:e2e                   # Playwright 端到端（8 条用例：M1 主链路 + v0.3 MCP/回滚/热备/首页分组与可见性，支持连续重入）
pnpm typecheck                  # 全仓类型检查
pnpm db:generate                # drizzle-kit 生成迁移（schema 变更后必跑）
pnpm --filter @aap/server backup # SQLite VACUUM INTO 在线一致性热备（可配 cron）
```

要求 Node ≥ 22（已在 Node 22 / 24 验证；CI 与原生/Docker 发行包固定 Node 22）。测试相互隔离：`setupTestDb()` 建临时目录与独立 `dataDir`/`master.key` 跑迁移，vitest forks 池隔离模块图。

## 3. 配置体系（两层）

1. **env（`apps/server/src/config`）**：端口、路径、一次性初值（如 `ADMIN_INITIAL_PASSWORD`、`TRUST_PROXY`）。启动读一次。
2. **settings 表（`lib/settings.ts` 的 `SETTING_DEFS`）**：运行时可调策略。首启用 `initial()`（通常取 env）做种子；管理后台改值即时生效。每项有 `group`（管理面板分组）/ `secret`（只写不读，回显 `********`）/ `advanced`（高级项折叠）/ `defaultsWork`（「默认值即可跑」标注）。

密钥查看：secret 型默认不可读；`GET /api/admin/secrets/:key` 可查看（记审计），管理界面同路径有「查看」按钮——自研应用接入验签（`AAP_SIGN_SECRET`）从这里取。passUser 应用免手动取值：勾选「注入用户身份」的 .aap 包沙箱自动注入 `AAP_SIGN_SECRET`（baseEnv）；上游应用在管理后台应用表单勾选 passUser 时直接显示复制。后台轮换密钥（stopAllPersistent）或切换 passUser 开关（stopPersistentFor）自动停起 persistent 进程，下次访问以新配置拉起。

主要分组：站点与品牌 / 首页展示与可见性 / 注册与账号 / 人机验证 / 通知通道（验证码发信：SMTP 或 Resend）/ 证书与 HTTPS / 安全与限流 / 应用网关 / 计费。

管理端渲染约定（`apps/web/src/pages/Admin.tsx`）：
- 每项按元数据选控件：`choiceLabels` → 下拉（中文选项）、bool → 开关、`secret` → 密码框 + 「查看」（`GET /api/admin/secrets/:key`，记审计）、int → 数字框
- `exclusiveOf` 互斥渲染：如 `MAIL_PROVIDER=resend` 时只显示 Resend 两项、隐藏 SMTP 五项
- 展示降噪：短标签 + 悬浮详情（完整描述与配置键）；仅 `defaultsWork=false` 的项显示「需配置」橙标
- 「通知通道」「计费」「证书(HTTPS 跳转)」等有专用面板，经 `excludeKeys` 排除由专用表单写入的键

## 4. 应用网关（/app/\<id\>/）

- 应用注册在 `apps` 表（管理后台 → 应用管理），三种形态 `kind`：
  - `upstream`：反代到内网上游（HTML 改写 + `<base>` + fetch/XHR/script 猴补丁 + 路径穿越双查 + `duplex:'half'` + SSE 零缓冲）
  - `html`：门户托管静态页（`DATA_DIR/appsites/<id>/`），支持简单 HTML 粘贴接入与 .neon-aap html 包
  - `package`：.neon-aap Python 包。`invoked` 经「统一执行入口」`POST /api/apps/:id/run` 拉起一次性进程运行；`persistent` 首次访问 `/app/<id>/` 时由平台拉起长驻进程并反代（HTTP 与 WebSocket 同通道，同一套门禁/限流；空闲回收 `SANDBOX_IDLE_RECYCLE_SECONDS` 默认 300s 可调、崩溃自动重启上限 3 次、并发执行上限 `SANDBOX_MAX_CONCURRENT_RUNS`、全局进程数上限 `SANDBOX_MAX_PERSISTENT`（默认 12，超限回收最久未用进程腾位））。反代转发前剥 `/app/<id>` 前缀（包路由挂根），前缀经 `x-forwarded-prefix` 下发、站内相对 `Location` 镜像回写；门户卡片直跳 `/app/<id>/`（`/open/<id>` 保留为兼容重定向页）
- **用户包 iframe 沙箱（PRD G1 落地）**：归属者非管理员的 html/package 应用，入口渲染为门户外壳页 + `<iframe sandbox="allow-scripts …">`（**无 allow-same-origin**）加载 `/app/<id>/raw/…`；包内容运行在 opaque origin——读 `/api` 受 CORS 拦、写 `/api` 受 CSRF（Origin: null）拦，无同源 cookie 面；统一页面元素挂在外壳层（包代码不可触碰）；管理员自建应用保持既往直出行为。**raw 通道响应强制覆盖 `Content-Security-Policy: sandbox allow-scripts …; object-src 'none'; base-uri 'none'`（RAW_SANDBOX_CSP，HTTP 托管与 persistent 反代两路同一份）**——顶层导航直达 raw URL 同样被关进 opaque origin，iframe 不再是唯一隔离点（2026-09-19 审计 P0）；raw 判定锚定段边界 `^raw(?:/|$)`，`rawfoo` 类路径不再误判直出。
- **审核门禁（G3 + v0.3 无停服待审）**：`canAccess` 对 `reviewStatus` 为 pending/rejected 的应用仅放行归属者与管理员；已上线（非私有）应用推送未审新版时，新版本落入 `app_releases` 待审快照，**线上 `current` 仍指向已审核旧版继续服务不停服**，管理员审批通过时显式选择可见性/ACL 并切换 `current` 至新版。
- WebSocket：HTTP、HTTPS 与 Unix Socket 均挂 `upgrade` → 路径匹配 → 会话鉴权 → 三态门禁 → TCP 管道；`persistent` 沙箱应用的 WS 经同一门禁透传到沙箱端口（**转发前剥 `/app/<id>` 前缀并下发 `x-forwarded-prefix`**，raw 通道剥除 raw 段）；`wsproxy.ts` 按 `sessionId` 登记活跃双工管道，用户登出/被踢/凭据或角色变更时实时断连。
- **安全加固（2026-09-14 + v0.3）**：网关错误页全参数 HTML 转义 + `/app/:id` isSlug 校验；托管应用越界判断改 `path.relative`；`display_name` 剥 HTML 敏感字符 + 限长；persistent 沙箱响应头套用 `RESP_STRIP` 并逐请求注入签名身份头；persistent 崩溃重启计数随条目继承；invoked stdout/stderr 捕获 512KB 上限 + 执行排队上限 64；`master.key` 仅 `ENOENT` 时原子创建（0600），损坏/截断立即 fail-closed 拒启绝不覆盖。
- 限流：真令牌桶双维度（每用户 + 每 IP 兜底），`RATE_USER_PER_MIN` / `RATE_IP_PER_MIN`；IP 维度按 `TRUST_PROXY` 解析（经 fnOS 统一网关 Unix Socket 时同样解析网关头），HTTP 与 WS upgrade 同语义。
- **应用分组与首页顶部置顶/最近区（`lib/appGroups.ts`）**：取消旧的「网页工具 / 未分类 / 用户提交 / Agent 创建」自动分类，统一引入「应用分组」（`app_groups` 表 + `apps.group_id`，默认 `NULL` 即内置「默认分组」）；管理后台「应用管理 → 应用分组管理」支持分组增删改、排序权重与批量分配应用（删组自动回退默认分组），首页按自定义分组排序展示、未分组应用归入「默认分组」，各分组内应用按字母序排列。已登录用户在首页顶部拥有「置顶应用」区（`/api/user/pinned-apps`，点击卡片右上角图钉即置顶/取消置顶）；未设置任何置顶时自动回退展示「最近使用」区（`user_recent_apps`，访问 `/app/<id>/` 或运行工具时按用户去抖记录）。
- 可见性 `visibility` 与首页展示配置：
  - `public` 全员（含匿名）
  - `login` 全部登录用户
  - `restricted` 登录 + 命中 `app_acl`（分组或账号）任一；**ACL 为空一律拒绝（fail-closed）**，保存或审核通过选 `restricted` 且受众为空时返回 `400 ACL_EMPTY`；归属者与管理员恒可见；**PUT 更新应用与审核通过均在同一事务落 ACL**
  - `private` 仅归属者（用户自建与 MCP 直推应用默认；门户对非归属者与访客始终隐藏卡片）
  - 首页访客可见范围（`GUEST_APP_VISIBILITY`：`all` 显示全部非私有应用 / `public_only` 仅显示公开应用，**私有应用永不向访客展示**）与卡片可见性标记开关（`SHOW_APP_VISIBILITY_BADGE`：是否显示「公开 / 需登录 / 指定可见 / 仅自己」Tag）均可在管理后台「应用管理 → 首页展示与可见性」即时配置。
- passUser 身份注入：`X-AAP-Identity`（base64url JSON：uid/kind/subject/aud/jti/iat/exp）+ `X-AAP-Identity-Sig`（HMAC-SHA256，密钥 `AAP_SIGN_SECRET`）。应用侧验签参考 `gateway/identity.ts` 的 `verifyIdentity`（aud 与 (kind,uid) 契约必查）。验签密钥自动下发：passUser 的 .aap 包沙箱 env 注入 `AAP_SIGN_SECRET`，上游应用在应用表单勾选时显示复制（详见 §3 密钥查看）。客户端自带的身份头在代理入口一律剥除（HTTP/WS/沙箱反代同一张剥离表），仅网关签名注入的可信。
- 统一页面元素：HTML 响应自动注入 `/portal-chrome.js`（纯原生 DOM `<4KB`，默认收起为右上角悬浮球，点击展开胶囊条：应用门户 / 切换应用 / 个人中心 / 用户名 / POST 退出登录，不展示额度（额度在个人中心查看）；反代猴补丁显式豁免门户路径与 `data-aap-base` 前缀）；已彻底移除 `GET /api/auth/logout` 防 Logout CSRF。覆盖三条通道：HTML 托管直出、persistent 反代直连（2MB 上限）、沙箱外壳层。包作者须预留右上角空间（建议 56×56px，悬浮球常驻于此；展开后的胶囊条临时浮于页面之上）且不得自建登录。

## 5. LLM 网关（/v1/*，M2）

接入零成本（OpenAI SDK）：

```python
from openai import OpenAI
client = OpenAI(base_url="http://<host>:8080/v1", api_key="aapk_…")
```

- **凭据（C2）**：管理后台 → LLM 网关 → 签发；SHA-256 存储、可吊销、可按凭据限流（`perMinuteLimit`，默认 `RATE_LLM_PER_MIN`=60/分）；`last_used_at` 写库做 60s 内存节流避免高频流式写锁竞争。
- **模型路由（C3/C4）**：`llm_routes` 把公开模型名映射到上游真实模型；同模型多条 = failover 候选（`priority` 升序、同级 `weight` 加权随机）；切换条件：连接失败/超时/5xx/429/408。`multiplier`（千分比收入倍率）与 `costPer1k`（千 token 上游成本，分）用于毛利统计。
- **流式（C1）**：SSE 零缓冲透传，自动注入 `stream_options.include_usage` 捕获末帧 usage；不中途掐断。
- **超时（可配）**：`LLM_TTFB_TIMEOUT_SECONDS`（流式首字节，默认 15s，超时切候选；推理型模型首字节慢可调大）与 `LLM_TOTAL_TIMEOUT_SECONDS`（非流式整体，默认 120s）；流式闲置断开 `LLM_STREAM_IDLE_TIMEOUT`（默认 60s）。
- **计量（C5）**：`llm_ledger` append-only（usage 负 delta / grant 正 / adjust 正），用户归因来自应用转发的身份头（验签 `AAP_SIGN_SECRET`，aud=appId）；无头时仅应用级计量。计费倍率取**实际服务的候选**上游（同模型各路由 multiplier 可不同）。
- **预检（C6）**：请求前按 `max_tokens×倍率` 原子递减 `llm_balance_cache`，不足 → `402 INSUFFICIENT_BALANCE`；响应后按实际用量校正；**全候选失败/上游 4xx/流式中断等无用量路径即时全额退回预估扣减**；结算循环每分钟对账（重算近期活跃用户，吸收崩溃漂移），**对账重算补减进程内在途预估**（防预检扣减被周期性抹除）。流式转发有闲置超时（`LLM_STREAM_IDLE_TIMEOUT`，默认 60s 无新字节即断开并按已收 usage 结算），防上游挂起占满连接。**例外（2026-09-19 审计 P1-7 修复）：内容已流出但无 usage 帧（客户端断连/上游不回 include_usage）不再全额退回**——prompt 按请求体估算（字符数/4）、completion 按已转发字节数/4 估算入账；流末无换行符的 usage 残行也会补解析，真实值优先于估算。
- **无归因调用默认拒绝**：`/v1/chat/completions` 未携带可验签身份头时默认 `403 ATTRIBUTION_REQUIRED`（否则任何持 app token 者可绕过全部余额闸门免费调用，线上实锤项）；可信内网应用可由管理员将计费设置 `LLM_UNATTRIBUTED_POLICY` 切为 `allow`（仅计量不计费）。
- **用户归因**：应用把门户注入的身份头原样转发给网关即可。客户端自带的 `x-aap-identity*` 请求头在网关侧一律剥除（HTTP 与 WS 同语义），只认可信注入的签名头。
- **沙箱默认模型与生成上限**：`aap.llm.chat` 不指定 model 时按规范 §3.1 取 `LLM_DEFAULT_MODEL` 设置（计费组），未设置取模型目录排序第一个；目录为空返回可读 400。生成上限 `LLM_SANDBOX_MAX_TOKENS`（计费组）：包未显式指定 max_tokens 时注入，**0 = 不限制**（默认，模型自然收尾；推理型模型思考消耗大，包内硬编码上限会把 JSON 截半截——llm-proofread 实测）。
- **上游连通性测试**：`POST /api/admin/llm/upstreams/:id/test` 用该上游第一条启用路由的真实模型发 1-token chat ping（比 /models 列表更能暴露 key 失效、http/https 边缘拦截、模型名映射错误）；管理后台「LLM 网关 → 上游」每行有「测试」按钮。实测教训：DeepSeek 填 `http://api.deepseek.com` 会被边缘 401（Authentication Fails governor），必须 https。

## 6. 账号、无感渐进信任与通知通道

- 注册两步（资料 → 邮箱验证码），验证码通道 `MAIL_PROVIDER`：`smtp`（五项配置）或 `resend`（仅需 API Key，`RESEND_FROM` 留空用沙箱发件人）；都未配置时为日志兜底（验证码打到服务端日志，内网可离线）。
- 防滥用：注册/找回/绑定全程 PoW + 可选 Turnstile；同通道 60s 限 1 条 + 24h 上限；同 IP 24h 注册 ≤5（含已完成注册）。**找回验证码错猜 ≥5 次（10 分钟窗）作废该邮箱全部待用码**；发码限流命中对外静默 200 防枚举；客户端 PoW 非安全上下文（HTTP 部署）自动回退纯 JS SHA-256。
- **MFA、待验证短会话与步升隔离**：TOTP（±1 窗 + 计数器条件更新防并发重放）+ Passkey（WebAuthn，可选 `PASSKEY_LOGIN_ENABLED` 首屏开关，默认关闭且非安全上下文自动隐藏）+ 恢复码（10 枚一次性）+ 步升认证（5 分钟 TTL）。待验证会话（`password_ok`）显式 5 分钟短 TTL 与 Cookie `maxAge` 对齐；MFA 升格强制轮换 32B 会话 Token 防 Session Fixation；7 处凭据/角色变更（改密、找回重置、管理重置密码、解绑 TOTP、删 Passkey、禁用/变更角色、发起注销）统一走 `revokeAllUserSessionsAndTrust()` 联动清理会话、信任记录、PAT（敏感项）并实时断开 WebSocket。
- **无感渐进式自动信任（v0.3，`lib/browserTrust.ts`）**：后台 `AUTO_TRUST_ENABLED` 开关控制（默认关闭，登录页无勾选框、不公示规则）；独立 `aap_trust` Cookie（HttpOnly、SameSite=Lax、Path 锁死 `${base}/api/auth`、Secure 协议自适应保障局域网 HTTP 可用）；1d → 7d → 30d 阶梯信任（管理员上限封顶 `AUTO_TRUST_ADMIN_MAX_DAYS`），支持 7 天闲置失效、15 秒并发恢复宽限（`prev_token_hash` 防多标签互踢，超时重放整链吊销）与 `X-AAP-Background: 1` 不续闲置期；自动恢复会话 `stepUpUntil` 恒为 `null`；点击「退出登录」直接连根销毁信任。
- **回跳、容错与会话管理**：前后端共用 `sanitizeNextPath`（`@aap/shared`）打通网关直达、登录、改密、绑 MFA 与 OIDC `next_path` 安全回跳；前端 `useSession` 区分四态（`authenticated` / `unauthenticated` / `mfa_pending` / `network_error`）并经 `BroadcastChannel('aap-auth')` 多标签同步登出/切号；个人中心与管理后台支持 UA 可读设备名（`parseUserAgent`）、退出其他设备与管理员强踢。
- 防爆破双维度：IP 维度之外增加**账号维度**失败计数（`login_attempts.user_key`）；邀请码消费在注册事务内带 `usedBy IS NULL` 条件防双花。
- OIDC SSO：配置 Issuer/ClientId/Secret 即启用（重启生效）；`OIDC_ADMIN_SUBJECTS` 首登提升管理员；`oidc_states.next_path` 支持回调后跳回原目标页。

## 7. 订阅、计费与在线热备

- **功能订阅**：`membership_plans`（名称/对应分组/时长/价格分/赠额度）→ 用户下单（manual 渠道，管理员运营面板确认到账）→ 自动入分组 + 赠额度到账；到期结算循环自动降级（移出分组、数据保留）。**订单确认/会员开通/兑换入账均为单事务**。
- **额度充值**：`GET /api/user/billing` 下发实时 `topupQuote: { tokensPerFen, minFen }`，`POST /api/user/topup` 支持 `expectedTokensPerFen` 校验（单价变更返回 `409 QUOTE_CHANGED`），下单锁死 `topup_orders.tokens`；`SHOW_TOPUP_PANEL` 可对用户隐藏充值面板。
- **卡券码**：批量生成额度码/订阅码（`AAP-XXXX-XXXX-XXXX`），原子兑换防双花，可作废/设有效期；兑换走 `grantTokens`（三触发失效缓存）。
- **运营面板**：30 天收入/成本/毛利、余额与消耗排行、应用热度、订单确认与调额。
- **SQLite 在线一致性热备（v0.3，`lib/backup.ts`）**：利用 SQLite 原生 `VACUUM INTO` 对主库 `app.db` 及全部子应用持久化库 `data/appdata/<appId>/app.sqlite` 在线一致性快照，连同 `storage/` 与 `backup-manifest.json`（默认不含 `master.key`，可显式勾选）打包为 `data/backups/aap-backup-<ts>.zip`（目录收紧 `0700`、归档文件收紧 `0600`、下载写入 `admin.backup.downloaded` 审计日志；自动保留份数由 `BACKUP_KEEP_COUNT` 控制，默认 7，可在管理后台「应用管理 → 应用网关设置 → 热备保留份数」调整）。提供管理后台「数据备份」面板与 `pnpm --filter @aap/server backup` CLI 双入口。

## 8. 分发（deploy/）

- Docker：`deploy/docker/Dockerfile`（两阶段，运行阶段含 `bubblewrap util-linux`、web 构建与 v0.3 文档资产），`docker-compose.yml`；`DATA_DIR=/data` 卷。HTTP/HTTPS 默认绑纯 IPv4 `HOST=0.0.0.0`（不隐式监听公网 IPv6 `[::]`）；显式设 `HOST=::` 才开启双栈监听。
- FPK（**原生形态 · 统一网关 + 端口双入口**，v0.3 升级）：`deploy/fpk/build-fpk.sh <版本> <x86|arm|all>`——载荷 = `deploy/native` 自包含包（内置 `bin/bwrap`），`manifest`（`os_min_version=1.2.1200`）/`config`/`cmd`/`wizard`/双尺寸图标按官方 fnpack 必检清单组装；桌面图标采用飞牛**统一网关同源 `iframe`**（`gatewayPrefix=/app/ai-app-portal` + `gatewaySocket=app.sock`，权限 `0666`，与飞牛桌面同源，天然兼容 `X-Frame-Options: SAMEORIGIN` / `frame-ancestors 'self'`，Cookie 隔离在 `/app/ai-app-portal`，服务端在 SPA `index.html` 运行时注入 `window.__AAP_BASE__` 并自动 302 补齐裸入口尾斜杠）；同时保留向导可配的独立 TCP 端口（`wizard_port` 默认 8080，默认纯 IPv4 `0.0.0.0`）供局域网同事、MCP 编码 Agent 与 ACME HTTPS 直连，并在安装与设置向导中提供默认关闭的 IPv6 开关（`wizard_enable_ipv6`，明确提示「开启IPv6端口后，网页暴露在公网，互联网上的任何访问者都有权查看。」），同一份前端 dist 运行时按请求自动适配双入口。全部业务鉴权走门户自有账号体系，不消费 `X-Trim-*` 身份头。详见 `deploy/fpk/README.md`。
- 原生（无 Docker）：`deploy/native/build-native.sh linux/arm64|linux/amd64` —— 在 node:22-bookworm（glibc）容器内构建，产出自包含包（自带 Node 22 二进制、按目标 C 库编译的 better-sqlite3 与自包含 `bin/bwrap` 沙箱二进制，勿与 alpine/musl 产物混用），唯一外部依赖是系统 `python3`；`start.sh` 默认 `HOST=0.0.0.0` 并自动导出 `BWRAP_BIN`；运行方式与安全红线见包内 `README-NATIVE.md`。
- CI：`.github/workflows/docker-publish.yml` —— push `beta` 自动跑 `test` 门禁（不触发重型构建）；push `main` / tag `v*` / 手动 `workflow_dispatch` 触发多架构镜像 → ghcr.io（tag 冒烟 `/api/health`）与双架构原生 FPK 构建（tag 附着 Release）；tag 必须与根 `package.json.version`（`0.3.4`）一致。
- 测试机快速部署：`./deploy/fast-deploy.sh`（本地构建产物 + rsync + **docker cp** 灌入容器重启，零服务器下载）；仅依赖变更（lockfile）才需服务器 `compose build`。

## 9. 约束、沙箱与内置 MCP Server

- 迁移：schema 改动后 `pnpm db:generate`，禁手改已发布迁移。
- 单位指纹零进入：`X-Office-*`、校名/校色不进本仓库。
- 契约变更：`packages/shared` 为单一来源；`.neon-aap` 接口面变更必须升版 `app-develop.skill` 并同步 internal skill。
- 审计：账号/应用/网关/计费/MCP 工具调用的关键动作全部落 `audit_logs`（保留期可配，真正异步分批让出事件循环清理）。
- **应用数据物理隔离与多版本快照（v0.3，`lib/appReleases.ts`）**：持久化数据（`data/appdata/<appId>/{app.sqlite,storage/}`）与只读版本代码（`data/appsites/<appId>/{current,releases/<relId>/}`）彻底分离；启动时自动无损迁移存量扁平应用；管理后台上传、用户提交与 MCP 直推共用 `deployPackageRelease()`（管理通道不再报同名 409），支持无版本号/重名版本号自动追加时间戳快照兜底、默认保留最近 5 版（`APP_KEEP_RELEASES`）与一键回滚（`GET /api/apps/:id/releases`、`POST /api/apps/:id/rollback`）。
- **沙箱强隔离与 Fail-Closed 门禁（v0.3.4 安全加固，`lib/sandbox.ts`）**：
  - **真实端到端 `bwrap` 探针与硬化隔离**：Linux（Docker 内置 `bubblewrap`；原生/FPK 自带 `bin/bwrap` + `BWRAP_BIN`）在 `SANDBOX_BWRAP=auto|on` 下，启动前通过真实 Python 子进程探针验证 `app.db`/`master.key` 物理不可见且 PID 隔离生效；隔离命令启用独立 mount / PID / IPC / UTS（及非 root userns）命名空间、`--cap-drop ALL`、`--new-session`、`--die-with-parent`、独立 `/tmp` tmpfs（`HOME=/tmp`）、`prlimit` 内存/进程限额，并动态解析真实 Python 运行时前缀（兼容飞牛 `/var/apps/python312/target` 软链及 `pyenv`/`conda` shim，严格拒绝挂载 `DATA_DIR` 或敏感根目录），代码目录只读、仅当前应用自己的 `data/appdata/<appId>` 可读写。管理后台「总览」实时展示隔离状态（`sandboxIsolation`）。
  - **普通用户 Python 包 Fail-Closed 门禁**：强隔离探针未通过前，硬禁止普通用户通过 Web（`/api/apps/submit`）或 MCP（`publish_app`）上传 Python 包，亦硬禁止运行任何普通用户归属的 Python 包（`POST /api/apps/:id/run`、persistent HTTP/WS 代理），且管理后台禁止开启 `ALLOW_USER_PYTHON_UPLOAD`（返回 `400 PYTHON_SANDBOX_UNAVAILABLE`）；**即便强隔离探针通过，`ALLOW_USER_PYTHON_UPLOAD` 亦默认关闭（`false`）**，由管理员按需手动开启。纯 HTML 包继续受前端 `<iframe sandbox>` + `RAW_SANDBOX_CSP` 隔离，不受影响。
  - **网络守卫补洞与「Ed25519 可信签名 × 单应用直连白名单」双锁授权**：`packages/aap-sdk/aap_runtime/runner.py` 的 `_install_net_guard()` 完整拦截 `connect`、`connect_ex`、`sendto`、`sendmsg` 并无条件拒绝 Unix socket，彻底封堵绕过路径；对确需直连本机/内网 TCP/WebSocket 上游的可信桥接应用（如内网反代桥接包），仅管理员可在应用编辑页配置 `apps.sandbox_direct_net`（`host:port` / `host:*` / `[ipv6]:port` / `*`），默认强制双锁 `apps.sandbox_direct_net_require_sig = true`——每次拉起沙箱前由平台在宿主机侧对 `current` 目录调用 `verifyDirectorySignature()` 实时重新验签，并核验签名公钥仍在 `trusted_signing_keys` 且已授予 `allow_direct_net = true` 资格，双锁全部通过才注入保留环境变量 `AAP_DIRECT_NET_ALLOW`（支持 DNS 解析 IP 匹配与 `::ffff:` 归一化）；文件被篡改、吊销公钥或关闭资格均立即阻断并自动停起 persistent 进程，且整个过程不削弱 `bwrap` 文件系统硬隔离。
- **内置 MCP Server（v0.3，`routes/mcp.ts` + `lib/pat.ts` + `/agent-publish`）**：门户原生挂载符合 MCP Streamable HTTP（JSON-RPC 2.0）规范的 `/api/mcp` 端点，仅接受 `Authorization: Bearer aap_pat_*`（经步升验证签发、SHA-256 存 `user_pats`、最小作用域 `mcp:publish`、豁免浏览器 CSRF、独立限流与审计），暴露 4 个工具（`get_portal_spec`、`validate_app_package`、`publish_app`、`list_my_apps`）与 2 个资源（`aap://docs/app-develop-skill`、`aap://portal/capabilities`）；新建应用强制 `visibility='private'`，前端提供 `/agent-publish` 专门页一键复制 MCP 配置与 Agent Prompt。
- **应用环境变量 / 机密（G6）**：包在 manifest `env` 声明变量（required/secret/pattern/default，保留名黑名单防劫持平台注入面，`parseEnvSpec`），归属者/管理员经 `GET/PUT /api/apps/:id/env` 填值（`app_env_vars` 表 AES-256-GCM 加密落盘，secret 只写不读仅回尾 4 位 hint，审计只记名不记值）；`baseEnv()` 在 invoked/persistent 沙箱启动时注入；必填缺配拦截（invoked 400 / persistent 503）；persistent 配置变更后自动重启进程。规范见 `ai-app-portal-docs/app-develop.skill-v0.3.md` §1.1。
- 包上传安全语义：用户提交（`POST /api/apps/submit`）、MCP 直推与执行（`/api/apps/:id/run`）均要求鉴权；先归属校验再落正式版本目录，失败自动清理新版本目录不破坏线上旧版；15MB 包体 JSON 在鉴权之后解析。
- **python 包第三方依赖（v0.3 全通道统一安装）**：manifest `requirements` 声明（`parseRequirements` 仅收「名称[extras]+版本约束」，拒 URL/本地路径/-r，上限 32 条），**管理后台上传、用户自主提交与 MCP 直推全通道均自动执行 `pip install --only-binary=:all: --target <appsites>/<id>/releases/<relId>/.deps`**（`lib/pydeps.ts`，超时 300s；失败仅清理该新版本目录，线上旧版不受影响）；沙箱 `baseEnv` 注入当前版本的 `.deps` 到 `PYTHONPATH`。安装源走「应用网关 → pip 索引源」设置（`PIP_INDEX_URL`）。
- **egress 出站代理（P0-3 修复）**：白名单域名经 `dns.lookup` 解析后对全部 A/AAAA 复核私网/保留段黑名单；IP 字面量与 localhost/.local/.internal 一律拒绝；出站失败详情只进服务端日志。支持管理员配置 `EGRESS_INTRANET_ALLOWLIST`（域名/IP/IPv4 CIDR，169.254 链路本地无条件拒绝）与 `aap.http.fetch(url, timeout, headers)` 自定义请求头。
- **敏感配置加密**：settings 的 secret 型配置落盘前 AES-256-GCM 加密（`enc:` 前缀自描述）。
- **传输与跳转**：HTTPS 实际启用时全站挂 HSTS（2 年，主域）；HTTP→HTTPS 跳转目标只认 `ACME_DOMAIN`（不反射请求 Host，防直达源 IP 场景的钓鱼/缓存投毒组件）；**loopback Host（127.0.0.1/localhost/::1）豁免跳转**——沙箱 runner 与 FPK 统一网关的平台内部 POST 调用若被 302 到公网域名，跟随重定向会降级为 GET 打断全部沙箱出站（llm-proofread 实测）。
- **信息泄露收敛**：匿名 `/api/health` 仅回 ok（version/uptime 移入管理员总览）；登录 401 不再回 failures/banned；`/api/dev/guide` 需登录。
- **身份头（X-AAP-Identity）**：验签强制 exp 存在且未过期；jti 一次性（TTL 窗口内防重放；平台内部归因 `allowReplay` 豁免）。`/api/admin/redeem/*` 显式挂 `requireAdmin`（不再依赖挂载顺序偶然保护）。`AAP_PLATFORM`/沙箱平台地址一律取明文 HTTP 环回口（`loopbackPlatformPort`：HTTP 到达取 `req.socket.localPort`，**TLS 口到达回落 `config.port`**——第二轮渗透 NEW-2，8443 是 TLS 监听、明文调用必断），绝不信客户端 Host。
- 包签名信任链（G4，Ed25519）：包内可选 `signature.json`；上传时四态判定（`verified`/`untrusted`/`unsigned`/`invalid`，invalid 硬拒），状态落 `apps.signature_status`（命中信任公钥时同步记录 `apps.signature_key_id` 与 `app_releases.signature_key_id`）。**信任公钥命中 → 免审**（上传即 approved、submit-review 自动通过）。信任列表管理：`/api/admin/signing-keys` CRUD（含 `PUT /:id` 切换 `allowDirectNet` 资格及管理后台「安全 → 可信包签名公钥」UI）+ 内置官方公钥（环境变量 `AAP_OFFICIAL_SIGN_PUBKEY`，默认 `allowDirectNet=true`）。签名工具 `packages/aap-sdk/sign-aap.mjs`（keygen/sign/verify），机制详见 `packages/aap-sdk/SIGNING.md`。
- OIDC 管理面板：「安全」页展示 OIDC 配置组，并在顶部按当前访问地址自动生成**回调地址（一键复制）**——在 IdP 登记的重定向 URI 即该地址；Issuer/ClientId/Secret 修改后需重启生效。
