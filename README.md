# AI应用门户 · ai-app-portal

**解决 agent 写完代码之后的「下一站」问题。** 现在 agent 能快速产出可用的 HTML 页面、JavaScript 小工具或 Python 脚本，但分享和使用一直很别扭——微信打不开 HTML 文件，跑 Python 要开终端、装依赖，折腾一圈别人还是用不上。本项目是自托管的 **AI 应用网关 + 门户**：agent 携带 `.neon-aap` 打包规范（skill），按统一接口把成果直接发布上架——静态页面、前端工具、Python 应用（长驻服务）立刻获得访问地址、登录鉴权、统一主题与运行沙箱，他人点开即用、无需装任何环境；同时把散落在各端口的自部署应用（尤其 AI 应用）收敛到一个域名下——统一入口、自动 HTTPS、主题品牌、会员与 token 计费。**人从门户进来，应用经平台调用大模型。**

```
用户 ──HTTPS──▶ ai-app-portal（自动证书，监听端口）
                  ├─ 门户 UI ──▶ 应用卡片墙 / 主题 / 品牌 / 备案
                  ├─ 用户中心 ──▶ 个人信息 / 财务 / 安全 / 注销
                  ├─ 应用网关 ──▶ 路径反代 ──▶ 127.0.0.1:8001 (app A)
                  │             ──▶ 127.0.0.1:8002 (app B)   [HTTP + WS/SSE]
                  ├─ LLM 网关 ──▶ OpenAI 兼容中转 ──▶ 阿里云/智谱/火山/vLLM…
                  └─ 计费 ──▶ 会员×应用可见性 + token 额度池
```

## 仓库结构

| 目录 | 说明 |
|---|---|
| `apps/server` | 服务端：Express 4 + TypeScript + Drizzle ORM（SQLite 起步） |
| `apps/web` | 前端：React 18 + Vite + TS + Ant Design 5（门户 / 用户中心 / 管理后台三合一 SPA） |
| `packages/shared` | 前后端共享类型与 API 契约 |
| `packages/aap-sdk` | Python：`aap` 运行时存根 + `aap-dev` 本地调试沙箱（M4 实装） |
| `examples/hk-toast-recipe` | .neon-aap HTML 包示例（纯前端：manifest.json + index.html，可直接上传门户安装） |
| `examples/ip-analyzer` | .neon-aap Python 包示例（persistent 沙箱 + manifest.env 机密注入 + egress 白名单出站，移植自 neon9809/ip-analyzer） |
| `examples/llm-proofread` | .neon-aap Python 包示例（文语校对：规则引擎 + 逐段 LLM + 全文一致性，每用户提示词/词库落 aap.db，LLM 走统一网关按账号归因计费） |
| `deploy/` | Docker / FPK 分发形态 |
| `AGENTS.md` | AI 开发代理常驻约定（硬纪律 / 按需加载 / 交互约定） |
| `docs/DEVELOPMENT.md` | 开发者文档（架构 / 配置 / LLM 网关接入 / 通知通道 / 订阅计费） |
| `ai-app-portal-docs/` | 产品需求与规范（PRD / app-develop 技能） |

## 开发

```bash
pnpm install
pnpm dev          # server: http://localhost:8080 · web: http://localhost:5173
pnpm test          # 单元/集成测试（服务端 22 个文件 217 用例）
pnpm test:e2e      # Playwright 端到端（8 条用例，覆盖 M1 主链路与 v0.3 MCP/回滚/热备/首页分组与可见性，支持连续重入）
pnpm typecheck     # 全部类型检查
```

要求 Node ≥ 22（已在 Node 22 / 24 验证；CI 与原生/Docker 发行包固定 Node 22）。

## 发布（CI）

- push 到 `beta` 时，GitHub Actions 自动跑 `test` 门禁（`typecheck` + 全量单测），不触发重型构建；如需构建 `:beta` 镜像与双架构 FPK 预览包，可通过 `workflow_dispatch` 手动触发（不会覆盖 `:latest`）。
- push 到 `main` 或打 `v*` tag 时，GitHub Actions 自动：
  1. 构建多架构镜像（amd64/arm64）并发布到 **ghcr.io/neon9809/ai-app-portal**（main → `latest`，tag → 版本号）
  2. 真实容器冒烟（`/api/health`）；原生 **FPK**（x86/arm 双包，载荷为自包含包、统一网关入口，不依赖镜像拉取）按架构矩阵并行构建 → 附着到 GitHub Release

发布只走 ghcr.io（Docker Hub 不使用）。tag 版本必须与根 `package.json.version`（当前 `0.3.4`）一致。安全漏洞披露见 [SECURITY.md](SECURITY.md)。

## 核心能力（当前实现）

- **内置 MCP Server & Agent 一键直推**：原生提供 `/api/mcp`（Streamable HTTP JSON-RPC 2.0 + 步升签发 `aap_pat_*` 个人访问令牌，固定最小作用域 `mcp:publish`），暴露 `get_portal_spec` / `validate_app_package` / `publish_app` / `list_my_apps` 4 个工具与 2 个资源；前端提供 `/agent-publish` 专门页一键复制 MCP 服务器配置与开箱提示词，Agent 发布的包默认严格私有，验收后可一键提审开放给同事
- **应用网关与默认纯 IPv4 监听**：默认仅监听 IPv4（`HOST=0.0.0.0`，不隐式暴露公网 IPv6 `::`；FPK 安装/设置向导提供默认关闭的 IPv6 开关并明确提示公网暴露风险）；`/app/<id>/` 路径反代（HTML 改写 / `<base>` / fetch+XHR+script 猴补丁 / 路径穿越防御 / SSE 零缓冲），**WebSocket 透传与会话联动实时断连**（HTTP+HTTPS 双通道），passUser 签名身份注入（X-AAP-Identity）
- **门户托管、强隔离沙箱与双锁直连授权**：持久化数据区（`data/appdata/<id>/{app.sqlite,storage}`）与只读版本代码区（`data/appsites/<id>/{current,releases/<relId>}`）物理分离，支持存量应用自动无损迁移、无版本号/重名兜底、全通道（管理/用户/MCP）独立 `.deps/` 依赖安装、已公开应用推新版待审不停服与一键版本回滚；Linux（Docker 与自包含 `bin/bwrap` 的原生/FPK 包）强制走端到端探针验证的 `bubblewrap + prlimit` 强隔离（门户 `app.db`/`master.key`/其他应用数据物理不可见），并实行 **Fail-Closed 门禁**（强隔离未生效前硬禁普通用户上传/运行 Python 包，强隔离生效后 `ALLOW_USER_PYTHON_UPLOAD` 亦默认关闭由管理员按需开启）；支持**「Ed25519 可信签名公钥直连资格 × 单应用直连白名单 + 运行时实时验签」双锁授权**，在不破坏文件隔离的前提下可控放行内网桥接类可信包；SQLite `VACUUM INTO` 在线一致性热备（后台面板与 `pnpm --filter @aap/server backup` CLI）
- **LLM 网关**：OpenAI 兼容 `/v1/chat/completions`（流式）+ `/v1/models`；多上游按优先级+权重 failover；网关凭据（SHA-256 存储/可吊销/限流），**能力声明闸**对 `/v1` 直连与沙箱代理双侧强制；用户级+应用级计量（append-only 账本）、余额预检 402、预估事后校正；沙箱调用支持平台默认模型与生成上限；**无归因调用默认拒绝**
- **账号与安全**：`master.key` 原子创建与 fail-closed 防覆盖；本地账号+注册、MFA（TOTP+Passkey+恢复码+步升认证+升格轮换 Token）、OIDC 单点登录（PKCE + `?next=` 回跳）、后台可选**无感渐进式浏览器自动信任**（1d→7d→30d 阶梯与 15s 多标签并发宽限、退出即连根清除、7 处凭据/角色变更联动全吊销）、可选 Passkey 一键登录、Cookie `Secure` 协议自适应（局域网纯 HTTP 无阻）、移除 `GET /logout` 防 CSRF、前端四态容错与多标签 `BroadcastChannel` 同步
- **订阅与计费**：功能订阅套餐（开通即入分组、到期自动降级）、额度充值前后端报价统一与 `409 QUOTE_CHANGED` 锁价、**卡券码兑换**、运营面板（订单确认/排行/成本毛利）
- **首页分组、置顶区与可见性治理**：所有应用默认归属「默认分组」并按字母序展示，可在后台「应用管理 → 应用分组管理」自定义分组与批量分配；登录用户支持首页顶部**置顶应用**区（未置顶时自动展示**最近使用**）；可见性四档（公开 / 需登录 / 指定分组与账号空 ACL fail-closed / 仅自己），支持后台配置未登录访客仅看公开或全部非私有应用（私有应用永不展示）及卡片权限标记显隐；审核通过显式选择可见性与 ACL，不再默认公开发布
- **统一页面元素**：所有托管/代理应用右上角自动注入门户悬浮球（默认收起为小球，点击展开胶囊条：应用门户 / 切换应用 / 个人中心 / 用户名 / POST 退出登录；不展示额度，`<4KB` 零依赖）

## 里程碑

- **M1 门户可用** ✅：路径反代（HTTP+WS/SSE）、自动 HTTPS、本地账号+注册、MFA、用户中心、管理后台、Docker/FPK 分发
- **M2 LLM 网关** ✅：OpenAI 兼容端点（含流式）、多上游路由与 failover、网关凭据、用户级+应用级计量与预检、OIDC SSO
- **M3 计费闭环** ✅：功能订阅×分组可见性、额度充值与卡券码、结算对账+到期降级、运营面板
- **M4 生态 & v0.3 闭环** ✅：Python 沙箱运行时（invoked + persistent HTTP/WS 反代 + `bubblewrap/prlimit` 隔离）、持久化数据与多版本快照回滚、在线热备、无感渐进自动信任、Ed25519 签名免审、用户包 iframe 沙箱、原生 MCP Server（`/api/mcp`）与 `/agent-publish` Agent 一键直推工作流（配套 `app-develop.skill-v0.3.md`）

详见 `ai-app-portal-docs/ai-app-portal-PRD-v0.3.1.md`；开发者文档见 `docs/DEVELOPMENT.md`。

## 许可证

[GPL-3.0](LICENSE) —— 本项目按 **GNU General Public License v3.0** 开源：你可以自由使用、修改和分发，衍生作品在分发时必须同样以 GPL-3.0 开源。版权所有 © 2026 neon9809。
