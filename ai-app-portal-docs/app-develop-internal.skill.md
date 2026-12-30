---
name: app-develop-internal
description: "涉及网关 / LLM 网关 / 沙箱 / 计费 / 账号安全的架构设计或 ADR 复核，或 .neon-aap 接口面（manifest / aap.*）契约变更时用。常规 bug 修复、UI/文案/测试改动不需要。"
version: 2.4.1
---

# ai-app-portal（AI应用门户）开发指南

> v2.4.1 变更：应用商店安全复审加固——HTTP/HTTPS 默认纯 IPv4 监听（`HOST=0.0.0.0`），FPK 安装/配置向导新增默认关闭的 `wizard_enable_ipv6` 开关与公网暴露风险提示（ADR-8 更新）；原生/FPK 自包含 `bin/bwrap` + 端到端 Python 强隔离探针 + 普通用户 Python 包 Fail-Closed 门禁（`ALLOW_USER_PYTHON_UPLOAD` 默认关闭）；`runner.py` 堵死 `connect_ex`/`sendto`/`sendmsg` 并落地「Ed25519 可信签名公钥直连资格 × 单应用直连白名单 + 磁盘实时验签」双锁授权（`.neon-aap` manifest/`aap.*` 契约无变更）。
>
> v2.4.0 变更：对齐平台 v0.3 与 `app-develop.skill-v0.3.md`——补齐安全基线（`master.key` 防覆盖、审核解耦、空 `restricted` fail-closed、POST 登出、报价锁价）、无感渐进式自动信任与会话全生命周期联动、应用数据物理隔离/多版本快照回滚、`bubblewrap + prlimit` 沙箱隔离、SQLite 在线热备、内置 MCP Server（`/api/mcp` + `user_pats` + `/agent-publish`），以及飞牛 FPK 统一网关 + 独立端口双入口（ADR-8 更新）。
>
> v2.3.2 变更：触发描述收窄并更名 app-develop-internal（避免与包作者规范同名）；PRD 指针修正为仓库真实路径；§9.5 压缩为实现要点（细节归 docs/DEVELOPMENT.md §9 单一来源）；§十 状态快照校正（ed25519 免审、persistent WS 透传均已实装；易过期的测试计数移除）。
>
> v2.3.1 变更：§二 补两条实测经验——persistent 沙箱反代剥 /app/<id> 前缀（下发 x-forwarded-prefix、Location 镜像回写）；HTTPS_REDIRECT 按 loopback Host 豁免（沙箱内部 POST 曾被 302→GET 打断全部出站）。
> v2.3.0 变更：新增 §9.5「应用环境变量 / 机密（G6）」——manifest.env 声明 + 加密存储 + 沙箱启动注入；与 app-develop 规范 v0.2.2 §1.1 配套。
> v2.2.0 变更：新增 §十「实现状态快照（M1–M3 交付）」；§三 身份头更名 X-AAP-* 并写明密钥来源。
> v2.1.0 变更：新增 §九「沙箱日志收口与调试沙箱」，与 app-develop 规范 v0.2（§3.5 日志 / §3.6 统一元素 / §八 aap-dev）配套。

Neon 的 OSS 项目：自托管 AI 应用网关 + 门户，中文名「AI应用门户」，仓库名 `ai-app-portal`。
- **PRD**：`ai-app-portal-docs/ai-app-portal-PRD-v0.3.1.md`（v0.3+，功能按 A–G 功能域组织：A 门户与身份 / B 应用网关 / C LLM 网关 / D 计费 / E 管理后台 / F 分发与运行 / G 生态；里程碑 M1–M4 只在第 7 节，与功能域编号解耦）
- **参考实现** = 他的私有项目 office-tool（Node/Express，CUGB 办公门户）。**私有代码可借鉴思路与代码，但任何单位指纹（校名/校色/校徽/内置业务工具）不得进入 OSS 版。**

## 一、硬决策（ADR，勿再反复讨论）

| # | 决策 |
|---|---|
| 1 | **仅路径模式路由，子域名路由不做**（硬决策） |
| 2 | **WebSocket 透传在 P0**（AI 聊天应用依赖；`upgrade` 事件 → 路径匹配 → 鉴权 → TCP 双向管道，且按会话实时断连） |
| 3 | **语言 Node.js/TypeScript**（复用参考实现已验证逻辑；ACME 用 acme-client） |
| 4 | **单组织**，不做多租户/白标 |
| 5 | **计费双线**：会员订阅（×应用可见性）+ token 充值（LLM 用量，池式扣减）；不做任意 SQL 级按量账单 |
| 6 | **品牌全数据化**：logo/站名/主题/页脚/ICP+公安备案号组件；内置 ≥6 套主题（复用 fnos-dashboard 主题方法论） |
| 7 | **分发两手抓**：飞牛 FPK = **原生形态**（载荷 `deploy/native` 自包含包，含 Node 22 + 目标架构 `bin/bwrap` + `install_dep_apps=python312`，SQLite 内置，不用飞牛 database）+ Docker（非飞牛用户，DATABASE_URL/SQLite 均可） |
| 8 | **飞牛 FPK 统一网关 + 默认纯 IPv4 端口双入口（v0.3.4 加固）**：桌面图标走飞牛统一网关同源 `iframe`（`gatewayPrefix=/app/ai-app-portal` + `gatewaySocket=app.sock` 0666，与飞牛桌面同源，天然兼容 `frame-ancestors 'self'`，服务端运行时注入 `window.__AAP_BASE__` 并按请求隔离 Cookie 路径）；独立 TCP 端口（`wizard_port` 默认 8080）与 HTTPS（8443）均默认仅绑纯 IPv4（`HOST=0.0.0.0`），不隐式暴露公网 IPv6 `[::]`，FPK `wizard/install` 与 `wizard/config` 提供默认关闭的 `wizard_enable_ipv6` 开关并明确提示公网暴露风险；全部业务鉴权仍走门户自有账号体系（**绝不消费 `X-Trim-*` 身份头**） |
| 9 | **公用设施集中配置**：数据库（平台 DAL 统一访问，应用不直连）/ LLM 网关 / 反向代理，应用零配置受益 |
| 10 | **管理面板体验是 P0 验收硬指标**（详见下文 E 要求） |
| 11 | **首次初始化**：FPK 与 Docker 同流程 = 首启随机初始密码落数据目录 `app.log`（Docker 为容器日志 + data/ 一次性凭据文件）→ 登录强制改密。收敛到同一份 checklist；admin 强制 MFA 不可关 |

## 二、路径模式反代的坑与解法（核心经验，office-tool 实战验证）

路径模式（`/app/<id>/` 代理上游）比子域名难：上游应用假设自己在根路径。已验证解法组合：

1. **HTML 改写**：`href/src/poster/action/srcset` 的根绝对路径 `/xxx` → `/app/<id>/xxx`；`srcset` 逐段处理。
2. **`<base>` 注入**：修正相对链接基准；base 指向上游真实挂载点（query 凭据型上游 → 根；path 凭据型上游 → 凭据路径）。
3. **运行时猴补丁（关键）**：注入脚本猴补 `XMLHttpRequest.open` / `window.fetch` / `script.src` setter，把同源根绝对路径请求改写到代理前缀——SPA 的后端 API、Next.js chunk 才能继续走代理；`history.replaceState` 剥掉前缀让前端路由正常匹配。
4. **响应头改写**：`Link` 预加载头绝对路径也要改写；`Location` 仅同源重定向改写。
5. **路径穿越防御**：逐段拒绝 `.`/`..`（含 URL 编码变体）——URL 构造器归一化会吃掉 `..` 导致逃出 base path。
6. **保留上游 base path 与 query**：只取 origin 会打挂子路径部署的上游、丢 url 凭据。
7. **SSE/流式**：禁缓冲，`Readable.fromWeb(upstream.body).pipe(res)`；客户端断开销毁上游流；带体请求走 undici 必须显式 `duplex: 'half'`（否则 POST/PUT 全 502 而 GET 正常——经典坑）。
8. **凭据注入**：上游凭据存服务端注册表（urlSecret），转发时才拼入，绝不写配置下发浏览器；支持 path 型凭据（Dify `/chat/<id>`，路径即凭据）。
9. **限流**：双维度令牌桶——每登录用户为主（NAT 场景同事不互相挤爆）+ 每 IP 兜底。
10. **明示限制**：不做 JS/HTML 深度改写；依赖 Cookie 会话的上游不工作（set-cookie 剥离）。
11. **persistent 沙箱反代**（实装于 G2）：转发前剥 `/app/<id>` 前缀（包路由挂根，规范模板 `@app.route("/")` 才能命中；此前全路径转发使 ip-analyzer 直接 Werkzeug 404），前缀经 `x-forwarded-prefix` 下发、站内相对 `Location` 镜像回写前缀。**HTTPS_REDIRECT 必须豁免 loopback Host**：沙箱 runner 走 `http://127.0.0.1:<port>` 调平台 egress/LLM，302 到公网域名会被 urllib 跟随且 POST 降级 GET，全部沙箱出站断连（ip-analyzer 实测「出站请求被平台拒绝」）。

## 三、身份传递（passUser）

代理转发时注入：`X-AAP-Identity: base64url(JSON payload)` + `X-AAP-Identity-Sig: hex(HMAC-SHA256(secret, payload))`。
签名密钥 = 平台设置 `AAP_SIGN_SECRET`（管理后台 → 安全 → 高级项可查看/轮换；首启自动随机生成，或用环境变量 AAP_SIGN_SECRET 设初值）。

- payload 必含：`aud`（目标工具 id，防身份头转发到其他上游重放）、`jti`（一次性随机串）、`iat/exp`（10 分钟 TTL）、`kind`+`uid`（**本地账号与 OIDC 分表自增，仅按 uid 隔离会同号串号——必须 (kind, uid) 联合或用 subject**）
- 消费端校验：签名（timingSafeEqual）、exp、aud 与自身 id 一致
- **验签密钥自动下发（2026-09-22）**：勾选 passUser 的 .aap 包，沙箱 env 自动注入 `AAP_SIGN_SECRET`（全局身份签名密钥；`AAP_` 保留名上传即拒声明，包不可覆盖）。轮换密钥（stopAllPersistent）或切换 passUser 开关（stopPersistentFor）自动停起 persistent 进程，下次访问以新 env 拉起。上游（external）应用无沙箱：管理后台应用表单勾选 passUser 时展示密钥供复制配置
- passUser 同时是 **LLM 网关用户级计量的归因通道**（身份头随请求链进网关，用户级 token 归因零成本）

## 四、LLM 网关 + 计费（C/D 域核心设计）

**定位**：平台自带 OpenAI 兼容中转网关，应用调大模型一律走网关不直连云厂商；对调用形态（Agent/单次任务）无感。（早期「对外提供 MCP/manifest」的理解已被 Neon 否掉。）

- 接入零成本：OpenAI SDK 改 `base_url` + `api_key`（网关 app-token）即可
- 凭据分层：真实上游 key 只存网关侧，管理员统一维护/轮换；应用凭据可吊销可限额
- 模型目录：聚合多上游出统一 `/v1/models`；应用 `model` 字段选模型，网关按模型路由
- 路由：同模型多上游 failover（超时/5xx/限流切换）+ 健康检查 + 轮询/加权；SSE 零缓冲
- **C/D 边界：账本只有一份**——C 的用量流水（append-only，只记不判）；**余额只有一处**——D 读流水结算。C 在请求路径上（记录者+预检者），D 在请求路径外（结算者）
- **额度拦截两道闸**：① C 预检缓存（按模型倍率原子递减预估成本，无余额直接 402，请求不出网关）；② D 结算引擎异步消费流水校正余额，打穿 → 欠费态 + **主动失效 C 缓存**。漏账上限 = 并发在途请求预估成本（可控，非账目错误）
- **缓存同步三触发**：扣款（欠费）、充值到账、管理员手动调额，都必须失效 C 预检缓存（否则「充了值还被拒」灵异事件）；单机用进程内事件总线
- **流式计量**：SSE token 数结束时才确定；预检按 max_tokens/历史均值估，**不在流中途掐断**，让流完 + 事后校正 + 欠费态兜底
- 计费闭环：充值进 token 额度池 → 按模型单价扣减（不同模型不同倍率，管理员定价）→ 余额不足拒付；会员订阅与 token 池两条独立计费线可叠加；运营面板看余额排行/应用热度/上游成本 vs 毛利

## 五、安全栈（P0 直接移植 office-tool）

PoW 登录 proof-of-work、登录失败计数、IP 封禁（累犯时长倍增）、CSRF Origin 校验、scrypt 口令哈希、审计日志、`TRUST_PROXY` 语义（无前置代理置 0，防伪造 XFF 绕过封禁）。

**MFA 要点**：TOTP（RFC 6238；±1 窗口、重放拒绝、恢复码 10 枚 scrypt 哈希存储用一枚废一枚）+ Passkey（`@simplewebauthn`；二次因子与无密码主登录双角色；signCount 回退=克隆检测）；登录状态机 `password_ok → mfa_pending（低权，限绑定/恢复页）→ 完全会话`；敏感操作步升认证（重验一次因子，5 分钟 TTL 复用）；策略：admin 强制不可关、会员默认强制、普通可选；OIDC 账号 MFA 委托 IdP。

**注册要点**：注册/找回密码/绑定邮箱三入口全挂 PoW + 可选 Turnstile（后台填 key 即启用，默认 PoW 兜底，内网可离线）；验证码通道抽象（SMTP / 阿里云或腾讯云 SMS 选一首发）；验证码 6 位 5 分钟有效、同通道 60s 限 1 条 + 24h 上限（**短信轰炸 = 刷穿短信费，限发硬要求**）、哈希存储单次有效；注册开关三档默认关闭；同 IP 24h ≤ 5 号；首账号自动 admin；全事件审计。

## 六、生态：.neon-aap 用户扩展体系（G 域）

用户上传 **`.neon-aap`**（ai-app-portal 缩写命名）（ZIP：manifest.json + 静态 HTML 或 Python `mod.py`），遵循本技能出入参规范。**可见性三态：私有（自用）/ 审核中 / 公开（管理员审核后全员可用）**；管理员面板内看码/试运行/通过或驳回。

- manifest 能力声明：`capabilities`（llm/db/storage）+ `network`（**出站域名白名单**）+ `runtime`（**invoked 按调用 | persistent 持久服务**）+ `env`（环境变量/机密声明，§9.5）。审核页照单审批；改白名单 = 重新审核
- HTML 包：iframe sandbox + CSP，禁同源 cookie；门户 shell 嵌入
- Python 包：**强隔离沙箱子进程**（Linux 通过 `bubblewrap + prlimit` 隔离 mount/PID/IPC/UTS/userns、`--cap-drop ALL`、`--new-session`，代码只读、仅可写自身 `appdata/<id>`，`app.db`/`master.key`/其他应用数据物理不可见；进程自身无任意网络）。**Fail-Closed 门禁**：端到端 `bwrap` 探针未通过前硬禁止普通用户上传（Web/MCP）或运行 Python 包；即便探针通过，`ALLOW_USER_PYTHON_UPLOAD` 亦默认关闭由管理员按需开启。invoked = 每请求新进程跑完即毁；persistent = 长驻进程声明路由前缀提供网页/HTTP API，**被 B 域反代纳管**（限流/审计/健康检查/崩溃重启/空闲回收照常），常驻内存上限更严
- **网络出口 = 平台出站代理 + 可控双锁直连例外**：默认 `runner.py` 拦截全部 `connect`/`connect_ex`/`sendto`/`sendmsg`（无条件拒 Unix socket），常规出站走 `/api/aap/egress` 逐请求核对 manifest 域名白名单（防 DNS rebinding/直连 IP 绕过）；确需直连内网 TCP/WS 上游的桥接包仅管理员可配单应用 `sandboxDirectNet` 白名单，默认开启双锁（`sandboxDirectNetRequireSig=true`），须通过宿主机侧磁盘实时 Ed25519 验签且签名公钥具备 `trusted_signing_keys.allowDirectNet=true` 资格方由平台注入保留环境 `AAP_DIRECT_NET_ALLOW`，且文件系统全程保持 `bwrap` 隔离
- **SDK 存根三件套**：`llm.chat()`（走 LLM 网关，计入调用者 token 池）；`db.*`（**每包独立 SQLite，支持包内完整 SQL**——execute/query + ? 占位参数；平台业务表与其他包物理隔离不可访问，容量限额）；`storage.*`（每包独立配额空间）
- 生命周期：上传→校验→私有可用；公开须审核；版本更新=重新审核；ed25519 签名已实装（信任公钥命中免审 + 可选 `allowDirectNet` 直连资格，G4，工具 `packages/aap-sdk/sign-aap.mjs`）；举报/下架/全事件审计
- 第一版刻意收窄：不做跨包调用、任意 SQL；**pip 依赖 2026-09-22 起走声明制**（manifest.requirements，上传时 `pip install --only-binary=:all: --target .deps` 装入应用数据目录、沙箱 PYTHONPATH 前置、失败=上传被拒；PIP_INDEX_URL 设置支持镜像；native/FPK start.sh 启动自检补装预置 flask，docker 镜像本就预装 py3-flask）

## 七、管理面板体验（P0 验收硬指标）

office-tool 后台丑且交互差是已知痛点；新面板七条要求：① 视觉与门户同源（共用主题 CSS variables）；② 首次配置 checklist 向导（域名证书→管理员密码→注册策略→接第一个应用）；③ 配置项一句话说明 +「默认值即可跑」标注 + 高级项折叠；④ 危险操作防呆（告知后果+输入确认）；⑤ 状态仪表卡（证书/上游健康/代理连通 绿黄红）；⑥ 移动端可看状态做紧急操作；⑦ 保存即生效 + 测试按钮直接给结果。
**验收**：找 1–2 个没用过 office-tool 的真实用户，无文档走通「装好→配好→发布」，卡壳处整改。

## 八、FPK 要点（文档镜像：github.com/ckcoding/fnnas-docs，每晚同步官方）

统一网关（gatewayPrefix `/app/ai-app-portal` + gatewaySocket `app.sock` 0666，fnOS 桌面同源 `iframe` 内嵌打开，天然兼容 `frame-ancestors 'self'`，Cookie 隔离在 `/app/ai-app-portal`，裸入口自动 302 补尾斜杠，服务端运行时向 SPA `index.html` 注入 `window.__AAP_BASE__` 并从网关头解析客户端 IP/HTTPS）；同时保留独立 TCP 端口（`wizard_port` 默认 8080，默认纯 IPv4 `HOST=0.0.0.0` 不暴露公网 IPv6）双入口并存（局域网/MCP/ACME 直连），安装与配置向导提供默认关闭的 `wizard_enable_ipv6` 开关并明确提示公网暴露风险；全部业务鉴权走门户自有账号体系（不消费 `X-Trim-*` 身份头）。载荷 = `deploy/native` 自包含包（内置 Node 22 与目标架构 `bin/bwrap`，`install_dep_apps=python312`，`os_min_version=1.2.1200`）；细节见 `deploy/fpk/README.md`。

## 九、沙箱日志收口与调试沙箱（平台侧约定，v2.1 新增；与 app-develop 规范 v0.2 §3.5/§3.6/§七 配套）

### 9.1 日志管线（G2/G5 配套，开发日志与运行日志统一收口 portal）

- **沙箱进程唯一日志出口 = stderr 上的结构化 JSON lines**（`{ts, level, pkg, run_id, msg, ...}`）。SDK 注入的 logging handler 负责：级别格式化、**脱敏过滤**（key/token 打码）、**条数/字节限额**（超限截断并在记录里标 `truncated: true`）。
- **supervisor（沙箱父进程）捕获 stderr → 汇入平台运行记录表**（谁/哪个包/运行 ID/耗时/LLM token/日志）。invoked 与 persistent 同一条管线；persistent 的运行粒度 = 每次请求上下文。
- **级别保留策略**：`DEBUG` 仅本地调试与试运行保留；线上保留 `INFO+`，按保留期定时清理（复用 audit.js 的分批清理模式）。
- 个人端「工具运行记录」页、管理端审核页试运行日志、生态日志查询，**都读这一份记录**，不另设日志通道。
- **禁止 `print()`** 的原因要写进规范（已写）：stdout 在 invoked 模式是结构化出参协议载体。

### 9.2 调试沙箱一致性铁律

- `packages/aap-sdk` 与平台沙箱运行时**共享同一实现代码路径**（同一镜像、同一执行器；invoked/persistent 双模式同路径）。**本地调试 = 同一执行器 + `AAP_DEBUG=1` 开详细日志 + 本地资源映射**（SQLite 文件 / 目录存储 / mock LLM）。
- **禁止另写并行模拟器**——行为漂移比没有调试工具更糟。mock 实现与生产实现必须对照**同一测试集**验证行为一致（白名单拒绝、未声明能力报错、超时、JSON 校验、进程即毁）。
- 调试模式下全量详细日志：每次 `aap.*` 调用（入参脱敏后/出参摘要/耗时）、SQL 与参数、storage 操作与配额水位、HTTP 代理逐请求（URL/**白名单判定**/状态/耗时）、LLM usage、进程生命周期（启动/超时/退出码）。
- `aap-dev` CLI（**当前实装**：`run` + `--reset` + mock LLM；`serve` / `--llm real` / `--submit` 随 M4 完整版提供，勿在文档中当作已可用）。
- **与线上一致的边界刻意保留**：白名单在本地照常强制、未声明能力照常报错、超时/JSON 校验/进程即毁语义相同。

### 9.3 统一 chrome 注入（「返回个人中心 / 退出登录」）

- **persistent 应用**：平台对其 HTML 响应**自动注入**统一悬浮按钮（复用 B1 反代 HTML 注入机制；注入失败静默、不阻断业务）。约定注入点为响应末尾 `</body>` 前的 `<script src="/portal-chrome.js">` + 浮层容器，按钮指向门户 `/account` 与登出端点（登出后回跳当前应用）。
- **HTML 工具**：嵌在门户 shell iframe 内，顶部 chrome 由门户天然提供，无需注入。
- 包作者侧约定（不得遮挡/右上留白/禁止自建登出）在 app-develop 规范 §3.6，审核抽查项。
- 注入实现放 B 域反代（**已实装**：`proxyToSandbox` 对 persistent 通道 text/html GET 缓冲注入 + 2MB 上限，raw 通道归外壳层不重复注入——此前裸管道转发致 persistent 页面无悬浮条），**不要**在沙箱 SDK 里做注入（保持 SDK 纯粹、失败语义一致）。

### 9.4 `aap` 接口冻结

- `aap` 对象接口面（`llm` / `db` / `storage` / `http` / `log`）以 app-develop 规范 §三 为准，**开发期即冻结**；新增能力必须走规范升版 + manifest 能力字段同步 + 审核页展示同步，不允许运行时动态扩面。
- 实装顺序：W0（本节）定契约 → M4 实装 `packages/aap-sdk`；接口冻结后 M2/M3 的 LLM 网关计量、配额预检对 SDK 透明（SDK 只见 `aap.llm.chat` 语义）。

### 9.5 应用环境变量 / 机密（G6，v2.3 新增；与 app-develop 规范 v0.2.2 §1.1 配套）

包需要外部配置（第三方 API key 等）时的平台侧机制，**密钥零落地进包**。设计要点：

- **声明**：manifest `env`（`parseEnvSpec`），变量名 → `{required(默认 true), secret, pattern, default, description}`，支持「"名": "描述"」速记；保留名黑名单（`AAP_*`、`PORT`、`PATH`、`HTTP_PROXY` 族、`PYTHON*`、`SSL_CERT_*`、`SANDBOX_*`、`NODE_OPTIONS`）防劫持平台注入面；上限 16 个，非法声明上传失败。
- **存储与保密**：值一律 AES-256-GCM 加密落盘（`app_env_vars` 表），secret 只写不读（仅回尾 4 位 hint）；审计只记变量名不记值。
- **注入与拦截**：`baseEnv()` 在 invoked/persistent 沙箱启动时统一注入（persistent 须在 mod.py 执行前挂 `builtins.aap`——顶层阻塞在 `app.run()` 后注入永不生效）；必填缺配 invoked 执行 400 ENV_MISSING / persistent 拉起 503。
- **配套 egress**：`aap.http.fetch(url, timeout, headers)` 支持自定义请求头（逐跳与托管头剥除、上游状态码透传），与规范 §3.4 接口面同步。

表结构 / 配置 API / 管理入口 / egress 实现细节见 `docs/DEVELOPMENT.md` §9（单一来源，勿在此重复维护）。


## 十、实现状态快照（v2.4，2026-12）

M1–M4 核心已交付；测试数与实装明细以 `docs/DEVELOPMENT.md` 为准（本节只记里程碑快照，不放易过期的用例计数）。

- **已实装**：路径反代全套（§二）、WS 双通道、passUser 自动签发/注入、自动 HTTPS（PEM 热替换 + ACME HTTP-01 + 续期）、本地账号+注册（验证码 SMTP/Resend/日志兜底 + 邀请码 + Turnstile 接口）、MFA（TOTP/Passkey/恢复码/步升/状态机）、用户中心四区、管理后台（总览/站点设置/应用管理/用户与注册/安全/通知通道/证书/LLM 网关/运营 九个功能域选项卡 + 左侧竖向首配向导）、Docker/FPK/CI(ghcr 多架构+FPK Release)、OIDC SSO（PKCE）
- **M2 LLM 网关**：`/v1/chat/completions`（流式透传+末帧 usage 捕获）、`/v1/models` 聚合；凭据 `aapk_*`（SHA-256 存储、可吊销、按凭据限流）；路由 priority+加权 failover；`llm_ledger` append-only 账本 + `llm_balance_cache` 预检（402）+ 事后校正；结算循环每分钟对账；凭据对全部包上传即自动签发（AAP_TOKEN 同时是 egress 出站凭据；tokenEnc 加密保管，`getAppLlmProvision` 供 M4 运行时注入），LLM 花费面由 `appLlmAllowed` 按 manifest.capabilities 在 `/v1` 直连与 `/api/aap/llm/chat` 双侧闸（审计 F1：签发广度与能力闸解耦，勿改回「未声明不签发」——会断非 llm 包出站）；应用删除连带吊销全部网关凭据
- **M3 计费**：功能订阅套餐（开通入分组/续费顺延/到期自动降级出组）；额度充值与**卡券码**（AAP-XXXX-XXXX-XXXX，原子兑换防双花，可作废/设有效期）；运营面板（套餐 CRUD/订单确认/余额消耗排行/应用热度/成本毛利）；manual 支付渠道首发（adapter 接口可扩）
- **可见性模型（P + v0.3）**：public / login / restricted（ACL：分组或账号任一命中，空 ACL 一律 fail-closed 拒绝并返回 400 `ACL_EMPTY`）/ private（仅归属者，用户自建与 MCP 直推默认，门户对他人隐藏）；用户分组 = 订阅等级载体
- **通知通道**：MAIL_PROVIDER = smtp | resend（Resend 仅需 API Key，from 留空用沙箱发件人）；日志兜底（内网离线）；`SHOW_TOPUP_PANEL` 可隐藏用户充值面板
- **统一页面元素（已实装）**：`portal-chrome.js` 注入所有代理/托管 HTML（默认收起为右上角悬浮球，点击展开：应用门户 / 切换应用 / 个人中心 / 用户名 / POST `/api/auth/logout` 退出登录；不展示额度，已删 `GET /api/auth/logout` 防 CSRF）；幂等失败静默
- **管理后台体验（P）**：九个功能域选项卡（总览/站点设置/应用管理/用户与注册/安全/通知通道/证书/LLM 网关/运营）+ 左侧竖向首配向导（可收起，完成自动隐藏）；设置项控件化（choiceLabels 下拉/bool 开关/int 数字框/取色器/密码+审计查看）与 `exclusiveOf` 互斥渲染（SMTP vs Resend）；展示降噪（短标签+tooltip 收纳描述与配置键，仅 defaultsWork=false 显示「需配置」）；密钥查看端点 `GET /api/admin/secrets/:key`（记审计）
- **LLM 凭据签发已收敛为自动**：包上传即自动签发运行时凭据（tokenEnc 加密保管，运行时按 appId 注入；未声明 llm 的包凭据仅服务 egress，LLM 调用被网关能力闸 403），管理端手动签发表单已移除，仅保留凭据列表与吊销；用户调额入口在运营面板
- **更名记录**：X-Office-*→X-AAP-*；WEBUI_SIGN_SECRET→AAP_SIGN_SECRET（settings 表，首启随机/env 初值，管理端高级项可查看需审计）；邮件通道→通知通道；会员→功能订阅
- **关键新增配置**：RATE_LLM_PER_MIN / TOPUP_TOKENS_PER_FEN / SHOW_TOPUP_PANEL / MFA_STEPUP_TTL / CODE_SEND_DAILY_LIMIT / DELETION_COOLDOWN_DAYS / APP_ALLOW_PUBLIC_UPSTREAM / ACME_* / HTTPS_REDIRECT / MAIL_PROVIDER / RESEND_* / ALLOW_USER_PYTHON_UPLOAD
- **M4 已交付（G2–G5 核心）**：Python 沙箱运行时（runner + aap 对象 llm/db/storage/http/log；invoked stdin/stdout JSON + 30s 强杀；persistent 拉起+空闲 5 分钟回收+崩溃重启≤3 次+反代纳管）；出站唯一通道 = `/api/aap/egress`（manifest 白名单逐请求核验，IP/内网直连拒绝）；`/api/aap/llm/chat` 平台代理（签名归因到运行用户 + 能力声明校验）；审核流（用户上传默认私有→提交审核→管理员显式选择可见性通过/驳回带理由）；运行记录 `app_runs` + 审计
- **v0.3 新版加固与生态闭环（2026-12，配套 `app-develop.skill-v0.3.md`）**：
  - **安全基线**：`master.key` 仅 `ENOENT` 原子创建、损坏/读取异常 fail-closed 拒启；`restricted` 空 ACL fail-closed（400 `ACL_EMPTY`）；审核通过与公开发布解耦；充值报价前后端统一与 `409 QUOTE_CHANGED` 锁价；移除 `GET /api/auth/logout` 防 Logout CSRF；Cookie `Secure` 协议自适应（局域网纯 HTTP 无 `Secure`）+ `gatewayPrefix` Path 隔离；LLM token 写库 60s 节流 + 审计真正异步让出事件循环。
  - **无感渐进式自动信任与会话生命周期**：`browser_trusts` + `aap_trust`（Path 锁 `/api/auth`，默认关闭 `AUTO_TRUST_ENABLED`）1d→7d→30d 阶梯信任与 15s 并发宽限期；MFA 待验证短会话（5min）+ 升格轮换 Token；步升隔离（自动恢复 `stepUpUntil = null`）；退出登录连根销毁信任 + 7 处凭据/角色变更全吊销 + WebSocket 实时断连；`?next=` 全链路安全回跳（`sanitizeNextPath`）；前端四态容错 + `BroadcastChannel` 同步；会话列表 UA 可读化 + 管理员强踢；可选 Passkey 首屏登录开关。
  - **应用数据物理隔离与运维**：`data/appdata/<appId>/{app.sqlite,storage}` 与 `data/appsites/<appId>/{current,releases/<relId>}` 物理分离 + 存量平滑迁移 + 无版本号/重名兜底 + 全通道（管理/用户/MCP）独立 `.deps/` 依赖安装 + 已公开应用新版待审不停服 + 一键回滚；SQLite `VACUUM INTO` 在线一致性热备（后台面板 + `pnpm --filter @aap/server backup` CLI）。
  - **应用商店安全复审加固（v0.3.4）**：HTTP/HTTPS 默认纯 IPv4 监听（`HOST=0.0.0.0`）+ FPK 向导默认关闭的 `wizard_enable_ipv6` 开关与公网暴露风险提示；原生/FPK 自包含 `bin/bwrap` + 端到端 Python 强隔离探针 + 普通用户 Python 包 Fail-Closed 门禁（`ALLOW_USER_PYTHON_UPLOAD` 默认关闭，强隔离未生效时禁止开启）；`runner.py` 堵死 `connect_ex`/`sendto`/`sendmsg` + 「Ed25519 可信签名公钥 `allowDirectNet` × 单应用 `sandboxDirectNet` 白名单 + 磁盘实时验签」双锁授权（管理后台总览沙箱状态卡 + 安全页可信公钥管理 + 应用编辑页直连白名单面板）。
  - **内置 MCP Server（`/api/mcp`）**：Streamable HTTP JSON-RPC 2.0 + 步升签发 `user_pats`（`aap_pat_*`，最小作用域 `mcp:publish`），暴露 `get_portal_spec` / `validate_app_package` / `publish_app` / `list_my_apps` 4 工具与 `aap://docs/app-develop-skill` / `aap://portal/capabilities` 2 资源，配套 `/agent-publish` 前端专门页一键复制 MCP 配置与 Agent Prompt。
- **ACME 已真实环境验证 ✅**：真实域名生产签发 → 8443 热启动 → HTTPS 受信；续期循环运行中。**待办（环境）**：OIDC 真实 IdP 联调；FPK 真机；E2 真人走查
