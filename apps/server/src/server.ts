/**
 * 服务入口：装配 DB → 种子配置 → Express 应用 → HTTP server →
 * WebSocket upgrade 挂载 → 监听。
 * HTTPS（W6）在证书启用后于同一 upgrade 通道上复用 handleUpgrade。
 */
import http from 'node:http';
import fs from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { config } from './config/index.js';
import { closeDb, initDb } from './db/index.js';
import { startPurgeLoop, stopPurgeLoop } from './lib/audit.js';
import { startHealthLoop, stopHealthLoop } from './gateway/health.js';
import { startBillingLoop, stopBillingLoop } from './lib/billing.js';
import { handleUpgrade } from './gateway/wsproxy.js';
import * as tls from './gateway/tls.js';
import { sandboxIsolationStatus, stopAllPersistent } from './lib/sandbox.js';
import { matchGatewayPrefix } from './lib/gatewayPrefix.js';
import { ensureInitialAdmin, seedOfficialSigningKey } from './lib/bootstrap.js';
import { initMasterKey } from './lib/cryptoSecrets.js';
import { migrateLegacyAppSites } from './lib/appReleases.js';
import { findEmptyRestrictedApps } from './gateway/registry.js';
import { seedSettings } from './lib/settings.js';
import { createApp } from './app.js';

async function main(): Promise<void> {
  if (config.databaseTarget.kind === 'mysql') {
    console.error('[aap] MySQL 数据库方言将在 FPK 集成版本中启用，当前版本请使用 SQLite（默认）。');
    process.exit(1);
  }
  initDb({ file: config.databaseTarget.file, migrationsDir: config.migrationsDir });
  initMasterKey();
  seedSettings();
  migrateLegacyAppSites();
  const emptyRestricted = findEmptyRestrictedApps();
  if (emptyRestricted.length > 0) {
    console.warn(
      `[aap] WARN: 检测到 ${emptyRestricted.length} 个「指定可见(restricted)」应用未配置任何分组/账号（普通用户将被拦截）：` +
        `${emptyRestricted.map((a) => a.id).join(', ')}。请在管理后台补充授权受众或改为「需登录(login)」。`,
    );
  }
  seedOfficialSigningKey(); // G4：AAP_OFFICIAL_SIGN_PUBKEY 提供时内置信任官方签名公钥
  await ensureInitialAdmin(); // F3：users 为空时创建初始管理员（Docker 首启打印密码 + 一次性凭据文件）
  const iso = sandboxIsolationStatus();
  console.log(
    `[aap] sandbox isolation: level=${iso.level} bwrap=${iso.bwrap} prlimit=${iso.prlimit} userPythonAllowed=${iso.userPythonAllowed} (${iso.reason})`,
  );
  startPurgeLoop();
  startHealthLoop();
  startBillingLoop();

  const app = createApp();
  // FPK 统一网关（GATEWAY_PREFIX + SOCKET_PATH，见 deploy/fpk）：
  //  - Unix Socket（app.sock）与 TCP 端口共享同一套 Express app，实现双入口同时可用；
  //  - 命中 GATEWAY_PREFIX 时剥离前缀并标记 req.gatewayBase = GATEWAY_PREFIX，
  //    裸入口（/app/ai-app-portal）302 补齐尾斜杠（对齐 fnOS 统一网关注册要求）；
  //  - 直连 TCP 端口根路径访问时 req.gatewayBase = ''，不影响原有行为。
  const makeRequestHandler =
    (viaSocket: boolean) =>
    (req: IncomingMessage, res: http.ServerResponse): void => {
      const m = matchGatewayPrefix(req.url, config.gatewayPrefix);
      if (m.needsTrailingSlash && m.redirectLocation && (req.method === 'GET' || req.method === 'HEAD')) {
        res.statusCode = 302;
        res.setHeader('Location', m.redirectLocation);
        res.setHeader('Content-Length', '0');
        res.end();
        return;
      }
      const extReq = req as IncomingMessage & { gatewayBase?: string; viaGatewaySocket?: boolean };
      extReq.viaGatewaySocket = viaSocket;
      extReq.gatewayBase = m.matched ? (config.gatewayPrefix ?? '') : viaSocket ? (config.gatewayPrefix ?? '') : '';
      req.url = m.stripped;
      app(req, res);
    };
  const makeUpgradeHandler =
    (viaSocket: boolean) =>
    (req: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void => {
      const m = matchGatewayPrefix(req.url, config.gatewayPrefix);
      const extReq = req as IncomingMessage & { gatewayBase?: string; viaGatewaySocket?: boolean };
      extReq.viaGatewaySocket = viaSocket;
      extReq.gatewayBase = m.matched ? (config.gatewayPrefix ?? '') : viaSocket ? (config.gatewayPrefix ?? '') : '';
      req.url = m.stripped;
      handleUpgrade(req, socket, head);
    };

  const server = http.createServer(makeRequestHandler(false));
  // WebSocket（B2）：HTTP 侧升级通道；HTTPS server 复用同一 handler
  server.on('upgrade', makeUpgradeHandler(false));
  // HTTPS（B3）：注入 app 与 upgrade 处理器，恢复已存证书 / 启动续期循环
  tls.init(app, handleUpgrade);
  tls.restore();
  tls.startRenewalLoop();
  let socketServer: http.Server | null = null;
  const tcpListenOpts: { port: number; host: string; ipv6Only?: boolean } = {
    port: config.port,
    host: config.host,
    ...(config.host === '::' ? { ipv6Only: false } : {}),
  };

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(
        `[aap] FATAL: 端口 ${config.port} 已被其他进程占用（EADDRINUSE），请在配置中更换服务端口`,
      );
    } else {
      console.error(`[aap] FATAL: HTTP 服务监听失败（端口 ${config.port}）:`, err.message);
    }
    if (config.socketPath) fs.rmSync(config.socketPath, { force: true });
    closeDb();
    process.exit(1);
  });

  server.listen(tcpListenOpts, () => {
    const displayHost = config.host.includes(':') ? `[${config.host}]` : config.host;
    console.log(`[aap] AI应用门户 listening on http://${displayHost}:${config.port}`);
    console.log(`[aap] data dir: ${config.dataDir}`);

    // 仅在 TCP 端口绑定成功后才创建 app.sock：这样端口冲突时不会留下半启动状态的 socket，
    // FPK cmd/main 也能通过 socket 就绪 + 进程存活准确判断启动结果。
    if (config.socketPath) {
      fs.rmSync(config.socketPath, { force: true }); // 残留 socket 清理（cmd/main stop 已删，双保险）
      socketServer = http.createServer(makeRequestHandler(true));
      socketServer.on('upgrade', makeUpgradeHandler(true));
      socketServer.on('error', (err: NodeJS.ErrnoException) => {
        console.error(`[aap] FATAL: 统一网关 Socket 监听失败（${config.socketPath}）:`, err.message);
        fs.rmSync(config.socketPath!, { force: true });
        server.close(() => {
          closeDb();
          process.exit(1);
        });
      });
      socketServer.listen(config.socketPath, () => {
        // 放开至 0666 供宿主机异用户运行的 fnOS 统一网关进程连接（与官方文档及 cf-dns-select 一致）；
        // 本服务完全不消费 X-Trim-* 身份头，所有业务鉴权均走门户自有登录/MFA 体系，本机连接无法冒充。
        try {
          fs.chmodSync(config.socketPath!, 0o666);
        } catch {
          /* ignore */
        }
        console.log(
          `[aap] gateway socket listening on ${config.socketPath} (prefix ${config.gatewayPrefix ?? '/'})`,
        );
      });
    }
  });

  const shutdown = (signal: string) => {
    console.log(`[aap] received ${signal}, shutting down...`);
    stopPurgeLoop();
    stopHealthLoop();
    stopBillingLoop();
    // persistent 沙箱是本进程子进程：容器形态随容器消亡，原生/FPK 形态必须显式回收
    stopAllPersistent();
    tls.stop();
    const finish = () => {
      if (config.socketPath) fs.rmSync(config.socketPath, { force: true });
      closeDb();
      process.exit(0);
    };
    const listeners = new Set<http.Server>([server, ...(socketServer ? [socketServer] : [])]);
    for (const s of listeners) {
      s.close(() => {
        listeners.delete(s);
        if (listeners.size === 0) finish();
      });
    }
    // 兜底：10s 后强退（不再等长连接）
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

void main();
