# 安全政策（Security Policy）

## 支持的版本

| 版本 | 安全维护状态 |
|---|---|
| `0.3.x`（`beta` / 即将合并 `main`） | 活跃维护（推荐） |
| `< 0.3.0` | 仅建议升级至最新 `0.3.x` |

## 漏洞披露方式

如果您在 **ai-app-portal** 中发现安全漏洞（例如鉴权绕过、沙箱逃逸、SSRF/出站白名单绕过、XSS/CSRF、密钥泄露、计费绕过等），**请勿直接在公开 Issue 中披露利用细节**。

请通过以下私密渠道提交报告：

1. **首选**：在 GitHub 仓库的 **Security → Advisories → Report a vulnerability** 页面提交私密安全通告（Private Vulnerability Reporting）。
2. 如无法访问上述入口，请先开一条不含利用细节的 Issue 请求建立私密联络渠道。

提交报告时建议附带：

- 受影响版本（`package.json` / 镜像 tag / commit hash）与部署形态（Docker / FPK / 原生）；
- 最小可复现步骤或 PoC；
- 预期安全边界与实际影响评估。

维护者通常会在 **72 小时内**确认收到报告，并与您协商修复节奏与公开披露时间。

## 部署安全基线提醒

- **妥善离线保管 `data/master.key`**：v0.3+ 已启用 fail-closed 保护（文件损坏或权限异常拒绝启动，绝不静默覆写）；在线热备默认不包含 `master.key`，归档文件权限收紧为 `0600`。
- **升级前核查 `restricted` 空受众应用**：v0.3+ 对 `visibility = 'restricted'` 且未配置任何授权分组/账号的应用改为默认拒绝（fail-closed），启动日志与管理后台「应用管理」均会给出明确预警。
- **按需开启无感自动信任**：`AUTO_TRUST_ENABLED` 默认关闭；启用后普通用户与管理员分别受限于配置的上限，高危操作（改密、MFA 变更、签发 Agent 发布令牌）仍强制步升验证，退出登录立即连根吊销。
- **托管应用隔离**：用户提交及 MCP 直推的应用默认私有（`visibility = 'private'`），前端运行于无 `allow-same-origin` 的受限 `iframe` 与 `RAW_SANDBOX_CSP` 之下，Linux 容器环境默认启用 `bubblewrap + prlimit` 隔离应用文件系统与进程空间。
