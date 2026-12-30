# AI应用门户 — 原生运行包（无 Docker）

自包含部署包：自带 glibc 版 Node 22 二进制、目标架构 `bin/bwrap`（bubblewrap 沙箱隔离）与全部依赖（含按目标平台编译的
better-sqlite3），解压即跑，**不需要 Docker、不需要安装 Node**。
唯一外部依赖是 `python3`（沙箱运行时；飞牛 fnOS / Debian 系系统自带）。

> 平台预置 Python 框架（flask）由 `start.sh` 启动时自检补装到数据目录
> `python-libs/`（需要宿主 python3 带 pip——缺 pip 时脚本会先尝试 ensurepip，
> 仍不行请 `apt install python3-pip`；需要宿主可访问 pip 源，可用环境变量
> `PIP_INDEX_URL` 指定国内镜像；补装失败不阻断启动，flask 类 persistent 包会
> 503 并在日志留线索）。
> .neon-aap 包自身的第三方依赖走 manifest `requirements` 声明制，上传时自动
> 安装（同样经宿主 pip，装到应用数据目录，平台升级不丢）。

## 快速开始

```bash
tar -xzf ai-app-portal-native_<版本>_linux_<arch>.tar.gz
cd ai-app-portal-native_<版本>_linux_<arch>
ADMIN_INITIAL_PASSWORD='你的初始密码' ./start.sh     # 前台启动，Ctrl-C 停止
```

- 服务地址 `http://<主机>:8080`（默认绑定纯 IPv4 `HOST=0.0.0.0`，不隐式监听公网 IPv6 `::`；如需双栈请显式传 `HOST=::`；`PORT` 可改，HTTPS 口 8443）
- 数据目录默认在包内 `data/`（`DATA_DIR` 可改到独立数据盘）
- 首次启动用 `ADMIN_INITIAL_PASSWORD` 设定管理员密码；不设则容器日志语义改为
  stdout 打印一次性凭据（首次登录后自动失效）

## 生产部署（systemd，推荐）

```bash
sudo useradd -r -u 10001 -s /usr/sbin/nologin aap || true
sudo mkdir -p /opt/ai-app-portal /var/lib/ai-app-portal
sudo tar -xzf ai-app-portal-native_<版本>_linux_<arch>.tar.gz -C /opt/ai-app-portal --strip-components=1
sudo chown -R aap:aap /opt/ai-app-portal /var/lib/ai-app-portal
```

`/etc/systemd/system/ai-app-portal.service`：

```ini
[Unit]
Description=AI应用门户（ai-app-portal）
After=network.target

[Service]
User=aap
Group=aap
WorkingDirectory=/opt/ai-app-portal
Environment=DATA_DIR=/var/lib/ai-app-portal
Environment=ADMIN_INITIAL_PASSWORD=CHANGE_ME_FIRST_BOOT
ExecStart=/opt/ai-app-portal/start.sh
Restart=on-failure
RestartSec=3

# 可选加固（沙箱包代码在宿主进程外运行，按需启用）
NoNewPrivileges=true
ProtectSystem=full
ReadWritePaths=/var/lib/ai-app-portal

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now ai-app-portal
journalctl -u ai-app-portal -f        # 首次启动日志里有管理员凭据
```

## 安全基线（与 Docker 形态同一条红线）

**推荐以非特权用户运行**（上面的 `User=aap`），并确认内核允许非特权 userns（原生包已自带 `bin/bwrap`，`start.sh` 自动注入 `BWRAP_BIN`）：
- `bin/bwrap`（或宿主 `bwrap`）与 `prlimit` 通过端到端 Python 强隔离探针后，沙箱默认启用独立 mount / PID / IPC / UTS / userns 命名空间、`--cap-drop ALL`、`--new-session` 与内存/进程限额（代码目录只读，仅可写本应用的 `data/appdata/<appId>`，主库 `app.db`、`master.key` 与其他应用数据物理不可见）；
- **Fail-Closed 门禁**：若内核禁用 userns 或强隔离探针未通过，平台硬禁止普通用户上传（网页/MCP）或运行任何 Python 包，且管理后台禁止开启 `ALLOW_USER_PYTHON_UPLOAD`；即便强隔离探针通过，该开关仍默认关闭，需管理员按需手动开启。

## 运维与已知差异（相对 Docker 形态）

- 第三方 Python 依赖走 manifest `requirements` 声明制，在管理后台、用户自主提交与 MCP 直推全通道均自动安装到当前版本快照的 `.deps/` 目录；预置 `flask` 由 `start.sh` 启动时自动补装
- **在线热备**：支持管理后台「数据备份」面板或命令行 `DATA_DIR=/var/lib/ai-app-portal ./bin/node dist/cli/backup.js`（SQLite `VACUUM INTO` 一致性热备，可配 cron）
- 升级 = 解压新版本包替换程序文件（`DATA_DIR` 下 `app.db`、`master.key`、`appdata/`、`appsites/` 勿动）
- 飞牛 fnOS 场景请直接使用 `deploy/fpk/build-fpk.sh` 打出的 `.fpk` 包（以本原生包为载荷，已原生支持**飞牛统一网关 `/app/ai-app-portal` + `app.sock` 同源内嵌**与独立端口双入口）
