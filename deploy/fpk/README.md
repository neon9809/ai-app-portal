# FPK 打包（飞牛 fnOS 原生形态 · 支持统一网关 + 端口双入口）

> **形态定稿（v0.3，对照 fnnas-docs 与 fnos-dashboard / cf-dns-select 实战校准）**：原生 FPK，
> **飞牛统一网关（`app.sock` + `/app/ai-app-portal`）与独立 TCP 端口双入口并存**；Docker 形态继续服务非飞牛用户。

## 形态（app-develop-internal.skill §8）

- **原生 FPK**：载荷 = `deploy/native` 自包含包（自带 glibc Node 22 + 按目标 C 库
  编译的 better-sqlite3），运行时依赖声明 `install_dep_apps=python312`；
  `cmd/main` 优先用 `/var/apps/python312/target/bin/python3`，缺失回落系统 python3。
- **双入口并存（零额外构建，同一份前端 dist 运行时自适应）**：
  1. **飞牛统一网关入口（桌面图标默认）**：`app/ui/config` 声明 `type=iframe`、`protocol=""`、
     `gatewayPrefix="/app/ai-app-portal"`、`gatewaySocket="app.sock"`、`url="/app/ai-app-portal"`；
     `cmd/main` 传入 `GATEWAY_PREFIX=/app/ai-app-portal` 与 `SOCKET_PATH=${TRIM_APPDEST}/app.sock`（权限 `0666`）。
     因经统一网关转发与飞牛桌面**同源**，门户自身的 `X-Frame-Options: SAMEORIGIN` +
     `CSP: frame-ancestors 'self'` 天然放行无需降级；服务端在 SPA `index.html` 运行时注入
     `window.__AAP_BASE__="/app/ai-app-portal"` 并将 Cookie 作用域收窄到 `/app/ai-app-portal`
     （与其他飞牛应用彻底隔离），同时从网关头解析真实客户端 IP 与 HTTPS 协议。
  2. **独立 TCP 端口入口（向导 `wizard_port`，默认 8080，绑 0.0.0.0）**：
     内网直连 `http://NAS:端口` 访问根路径 `/`，服务端自动识别无前缀访问（不注入
     `__AAP_BASE__`，Cookie 路径为 `/`），方便局域网同事、MCP 编码 Agent（`/api/mcp`）
     或自带 ACME HTTPS 证书直接接入。
- **鉴权边界**：全部业务鉴权走门户自有账号体系（注册/登录/MFA/无感渐进自动信任），
  **不消费 `X-Trim-*` 网关身份头**，本机 socket 连接无法冒充登录态。
  管理员初始化与 Docker 形态相同：首启随机密码写数据目录 `app.log`
  （`TRIM_PKGVAR`），登录后强制改密 + 绑 MFA。

## 包结构（fnpack 必检项全过）

```
ai-app-portal/
├── app/
│   ├── server/          ← deploy/native 自包含包（bin/node, dist, public, aap-sdk, assets=开发指南三件…）
│   └── ui/
│       ├── config       ← 桌面入口（type=iframe + gatewayPrefix=/app/ai-app-portal + gatewaySocket=app.sock）
│       └── images/icon_{64,256}.png
├── cmd/                 ← main（start/stop/status，清理 app.sock）+ 8 个生命周期脚本
├── config/
│   ├── privilege        ← run-as=package 专用用户 ai-app-portal
│   └── resource         ← {}（数据只落 TRIM_PKGVAR，不开放文件管理器共享）
├── wizard/
│   ├── install          ← 服务端口 wizard_port（默认 8080）+ 可选初始管理员密码 wizard_admin_password
│   └── config           ← 端口字段，装完后在应用设置里可改，提交自动重启生效
├── manifest             ← INI；platform=x86|arm，os_min_version=1.2.1200
├── ICON.PNG             ← 64×64
└── ICON_256.PNG         ← 256×256
```

## 用法

```bash
# 前置：目标架构原生包已构建
./deploy/native/build-native.sh linux/arm64    # 例

# 打包：版本 + 平台（x86|arm|all）
# 带开发者证书签名（需已安装官方 fnpack）：
FPK_KEY=./developer.key FPK_CERT=./developer.crt ./deploy/fpk/build-fpk.sh 0.3.2 all

# 或无证书本地调试（未签名）：
./deploy/fpk/build-fpk.sh 0.3.2 all
# → dist/ai-app-portal_0.3.2_x86.fpk / _arm.fpk
```

**CI 自动签名**：在 GitHub 仓库的 **Settings → Secrets and variables → Actions** 配置 `FPK_SIGNING_KEY`（开发者私钥 PEM 原文）与 `FPK_SIGNING_CERT`（开发者证书 PEM 原文）后，`.github/workflows/docker-publish.yml` 会自动下载官方 `fnpack`（V1.3.4，含 SHA-256 校验）完成签名，并对 `META-INF/developer.crt`、`signature.json` 与全量文件 `checksums.json` 执行完整性校验；`main` 与 `v*` tag 正式发版强制要求已签名。

**.fpk 真实格式**：官方 `fnpack` 构建产出带 `META-INF/` 签名结构的 tar.gz；无 `fnpack` 时脚本自动回退兼容未签名 tar.gz（`app.tgz` 置首 + `manifest` 追加 `checksum = md5(app.tgz)`）。

## 对照官方文档与实战项目的取舍记录

| 官方能力 | 本包取舍 | 理由 |
| --- | --- | --- |
| 统一网关（`gatewayPrefix` + `gatewaySocket=app.sock`） | ✅ 采用 | 桌面图标以同源 `iframe` 内嵌打开，免开放额外端口、无需放宽 `frame-ancestors`，Cookie 隔离在 `/app/ai-app-portal` |
| 自主端口服务（`0.0.0.0:${wizard_port}`） | ✅ 同步保留 | 双入口并存：局域网同事、MCP 编码 Agent（`/api/mcp`）与自带 ACME HTTPS 证书可直连端口，运行时按请求自动适配前缀 |
| `service_port` 静态声明 | ❌ 省略 + `checkport=false` | 端口由向导动态决定且统一网关不依赖端口检查；运行状态交给 `cmd/main status` |
| `os_min_version=1.2.1200` | ✅ 声明 | 与 `fnos-dashboard` / `cf-dns-select` 统一网关包基线对齐 |
| `install_dep_apps=python312` | ✅ 采用 | 沙箱运行时确定化；`cmd/main` 保留系统 python3 回落 |
| `install_dep_apps=nodejs_v22` | ❌ 不用 | better-sqlite3 按自带 Node 22 ABI 编译，绑定系统运行时版本有失配风险 |
| `data-share` 共享目录 | ❌ 不用 | 数据目录含 SQLite/主密钥/上传件，不应暴露给文件管理器 |
| `X-Trim-*` 免密身份头 | ❌ 不消费 | 门户自有完整账号/MFA/权限体系，绝不信任未鉴权头 |

## 真机验证清单

1. x86 / ARM 安装（向导端口 + 可选初始密码）→ 确认 `${TRIM_APPDEST}/app.sock` 已创建（权限 `0666`）。
2. 飞牛桌面点击「AI应用门户」图标：经 `/app/ai-app-portal` 同源 iframe 正常打开（自动 302 到 `/app/ai-app-portal/`），登录、子应用代理、个人中心、Agent 直推均正常。
3. 局域网直连 `http://NAS:${wizard_port}/`：正常打开根路径门户，且与统一网关登录态互不干扰。
4. 停止应用后确认 `app.sock` 与沙箱子进程均干净回收。
