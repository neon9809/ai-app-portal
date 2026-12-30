/**
 * FPK 统一网关接入（deploy/fpk）：
 *  - GATEWAY_PREFIX 前缀剥离（lib/gatewayPrefix.ts）的单元与集成行为；
 *  - TCP + Unix Socket 双 http.Server 监听（server.ts 同构装配）；
 *  - 应用 ID 与网关前缀冲突守卫（registry.idConflictsWithGatewayPrefix）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../app.js';
import { loadConfig } from '../config/index.js';
import { closeDb, initDb } from '../db/index.js';
import { seedSettings } from '../lib/settings.js';
import { matchGatewayPrefix, rewriteSpaIndexHtml, stripGatewayPrefix } from '../lib/gatewayPrefix.js';
import { idConflictsWithGatewayPrefix } from '../gateway/registry.js';
import { cookiePath, isRequestSecure } from '../lib/session.js';
import { getClientIp } from '../lib/security.js';

const PREFIX = '/app/ai-app-portal';

describe('stripGatewayPrefix / matchGatewayPrefix / rewriteSpaIndexHtml 单元', () => {
  it('无前缀配置时恒等', () => {
    expect(stripGatewayPrefix('/api/health', null)).toBe('/api/health');
    expect(stripGatewayPrefix(undefined, PREFIX)).toBeUndefined();
  });

  it('精确段匹配并保留 query，裸入口标记 needsTrailingSlash', () => {
    expect(stripGatewayPrefix(PREFIX, PREFIX)).toBe('/');
    expect(stripGatewayPrefix(`${PREFIX}/`, PREFIX)).toBe('/');
    expect(stripGatewayPrefix(`${PREFIX}/api/health`, PREFIX)).toBe('/api/health');
    expect(stripGatewayPrefix(`${PREFIX}?x=1`, PREFIX)).toBe('/?x=1');
    expect(stripGatewayPrefix(`${PREFIX}/?x=1`, PREFIX)).toBe('/?x=1');

    expect(matchGatewayPrefix(PREFIX, PREFIX)).toEqual({
      stripped: '/',
      matched: true,
      needsTrailingSlash: true,
      redirectLocation: `${PREFIX}/`,
    });
    expect(matchGatewayPrefix(`${PREFIX}?tab=1`, PREFIX)).toEqual({
      stripped: '/?tab=1',
      matched: true,
      needsTrailingSlash: true,
      redirectLocation: `${PREFIX}/?tab=1`,
    });
    expect(matchGatewayPrefix(`${PREFIX}/account`, PREFIX)).toEqual({
      stripped: '/account',
      matched: true,
      needsTrailingSlash: false,
    });
  });

  it('同前缀异段不吞（/prefix-evil）', () => {
    expect(stripGatewayPrefix(`${PREFIX}-evil/x`, PREFIX)).toBe(`${PREFIX}-evil/x`);
    expect(stripGatewayPrefix(`${PREFIX}abc`, PREFIX)).toBe(`${PREFIX}abc`);
    expect(stripGatewayPrefix('/other/path', PREFIX)).toBe('/other/path');
  });

  it('rewriteSpaIndexHtml 注入运行时 __AAP_BASE__ 并改写根绝对静态资源路径（不动 // 协议相对路径）', () => {
    const raw =
      '<!doctype html><html><head><script type="module" src="/assets/index.js"></script><link rel="stylesheet" href="/assets/app.css"><script src="//cdn.example/x.js"></script></head><body></body></html>';
    const out = rewriteSpaIndexHtml(raw, PREFIX);
    expect(out).toContain('<script>window.__AAP_BASE__="/app/ai-app-portal";</script>');
    expect(out).toContain('src="/app/ai-app-portal/assets/index.js"');
    expect(out).toContain('href="/app/ai-app-portal/assets/app.css"');
    expect(out).toContain('src="//cdn.example/x.js"');
    expect(rewriteSpaIndexHtml(raw, '')).toBe(raw);
  });

  it('经统一网关 Unix Socket 时按请求隔离 Cookie Path、解析 X-Forwarded-Proto 与客户端真实 IP', () => {
    const sockReq = {
      gatewayBase: PREFIX,
      viaGatewaySocket: true,
      secure: false,
      protocol: 'http',
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-for': '10.0.0.5, 192.168.1.88' },
      socket: { remoteAddress: undefined },
    } as never;
    const tcpReq = {
      gatewayBase: '',
      viaGatewaySocket: false,
      secure: false,
      protocol: 'http',
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-for': '1.2.3.4' },
      ip: '192.168.1.10',
      socket: { remoteAddress: '192.168.1.10' },
    } as never;

    expect(cookiePath(sockReq)).toBe(PREFIX);
    expect(cookiePath(tcpReq)).toBe('/');
    expect(isRequestSecure(sockReq)).toBe(true);
    expect(isRequestSecure(tcpReq)).toBe(false);
    expect(getClientIp(sockReq)).toBe('192.168.1.88');
    expect(getClientIp(tcpReq)).toBe('192.168.1.10');
  });
});

describe('loadConfig 网关形态字段', () => {
  it('GATEWAY_PREFIX/SOCKET_PATH/HOST 解析与尾斜杠归一', () => {
    const cfg = loadConfig({
      GATEWAY_PREFIX: '/app/ai-app-portal/',
      SOCKET_PATH: '/run/aap/app.sock',
      HOST: '127.0.0.1',
      DATA_DIR: './data-x',
    } as unknown as NodeJS.ProcessEnv);
    expect(cfg.gatewayPrefix).toBe('/app/ai-app-portal');
    expect(cfg.socketPath).toBe('/run/aap/app.sock');
    expect(cfg.host).toBe('127.0.0.1');
    const plain = loadConfig({ DATA_DIR: './data-y' } as unknown as NodeJS.ProcessEnv);
    expect(plain.gatewayPrefix).toBeNull();
    expect(plain.socketPath).toBeNull();
    expect(plain.host).toBe('0.0.0.0');
    const ipv6 = loadConfig({ HOST: '::', DATA_DIR: './data-z' } as unknown as NodeJS.ProcessEnv);
    expect(ipv6.host).toBe('::');
  });
});

describe('idConflictsWithGatewayPrefix', () => {
  it('与网关前缀末段同名即冲突（大小写不敏感），否则放行', () => {
    expect(idConflictsWithGatewayPrefix('ai-app-portal', PREFIX)).toBe(true);
    expect(idConflictsWithGatewayPrefix('AI-App-Portal', PREFIX)).toBe(true);
    expect(idConflictsWithGatewayPrefix('ai-app-portalx', PREFIX)).toBe(false);
    expect(idConflictsWithGatewayPrefix('ip-analyzer', PREFIX)).toBe(false);
    expect(idConflictsWithGatewayPrefix('anything', null)).toBe(false);
  });
});

describe('统一网关集成（双入口并存：Unix Socket 统一网关 + TCP 端口直连）', () => {
  let tcp: Server;
  let sock: Server;
  let socketPath: string;
  let tcpUrl: string;
  let tmpDir: string;
  let fakeWebDist: string;

  /** 与 server.ts 同构：入口层匹配前缀、裸入口 302 补斜杠、标记 gatewayBase/viaGatewaySocket */
  function makeServers(): void {
    fakeWebDist = path.join(tmpDir, 'webdist');
    fs.mkdirSync(fakeWebDist, { recursive: true });
    fs.writeFileSync(
      path.join(fakeWebDist, 'index.html'),
      '<!doctype html><html><head><script type="module" src="/assets/main.js"></script></head><body><div id="root"></div></body></html>',
      'utf8',
    );
    const cfg = { ...loadConfig({ DATA_DIR: tmpDir } as unknown as NodeJS.ProcessEnv), webDist: fakeWebDist };
    const app = createApp(cfg);
    const makeHandler =
      (viaSocket: boolean): http.RequestListener =>
      (req, res) => {
        const m = matchGatewayPrefix(req.url, PREFIX);
        if (m.needsTrailingSlash && m.redirectLocation && (req.method === 'GET' || req.method === 'HEAD')) {
          res.statusCode = 302;
          res.setHeader('Location', m.redirectLocation);
          res.end();
          return;
        }
        const ext = req as http.IncomingMessage & { gatewayBase?: string; viaGatewaySocket?: boolean };
        ext.viaGatewaySocket = viaSocket;
        ext.gatewayBase = m.matched || viaSocket ? PREFIX : '';
        req.url = m.stripped;
        app(req, res);
      };
    tcp = http.createServer(makeHandler(false));
    sock = http.createServer(makeHandler(true));
    socketPath = path.join(tmpDir, 'app.sock');
    fs.rmSync(socketPath, { force: true });
  }

  function get(opts: http.RequestOptions): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.get(opts, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on('error', reject);
    });
  }

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aap-gw-'));
    const { config } = await import('../config/index.js');
    const { _resetMasterKeyForTest, initMasterKey } = await import('../lib/cryptoSecrets.js');
    (config as { dataDir: string }).dataDir = tmpDir;
    _resetMasterKeyForTest();
    initMasterKey(tmpDir);
    initDb({
      file: path.join(tmpDir, 't.db'),
      migrationsDir: path.resolve(path.dirname(decodeURIComponent(new URL(import.meta.url).pathname)), '../../drizzle'),
    });
    seedSettings();
    makeServers();
    await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => sock.listen(socketPath, r));
    fs.chmodSync(socketPath, 0o666);
    tcpUrl = `http://127.0.0.1:${(tcp.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    tcp.closeAllConnections();
    sock.closeAllConnections();
    await Promise.all([
      new Promise<void>((r) => tcp.close(() => r())),
      new Promise<void>((r) => sock.close(() => r())),
    ]);
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('带网关前缀的 /api 请求经剥离后命中路由（socket 通道）', async () => {
    const res = await get({ socketPath, path: `${PREFIX}/api/health` });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ ok: true });
  });

  it('裸网关入口 /app/ai-app-portal 自动 302 补尾斜杠（socket 通道）', async () => {
    const res = await get({ socketPath, path: PREFIX });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${PREFIX}/`);
  });

  it('双入口 SPA 同一构建产物自适应：socket 注入 __AAP_BASE__ 与前缀资源，TCP 直连保持根路径', async () => {
    const sockRes = await get({ socketPath, path: `${PREFIX}/` });
    expect(sockRes.status).toBe(200);
    expect(sockRes.body).toContain('window.__AAP_BASE__="/app/ai-app-portal"');
    expect(sockRes.body).toContain('src="/app/ai-app-portal/assets/main.js"');

    const tcpRes = await get({ hostname: '127.0.0.1', port: new URL(tcpUrl).port, path: '/' });
    expect(tcpRes.status).toBe(200);
    expect(tcpRes.body).not.toContain('__AAP_BASE__');
    expect(tcpRes.body).toContain('src="/assets/main.js"');
  });

  it('TCP 通道根路径语义不变（无前缀直连仍可用）', async () => {
    const res = await get({ hostname: '127.0.0.1', port: new URL(tcpUrl).port, path: '/api/health' });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ ok: true });
  });

  it('同前缀异段路径不被剥离（不命中 /api）', async () => {
    const res = await get({ socketPath, path: `${PREFIX}-evil/api/health` });
    expect(res.status).toBe(404);
    expect(res.body).not.toContain('"ok":true');
  });

  it('双入口反代上游 HTML 均正确注入悬浮条脚本且 /portal-chrome.js 可达', async () => {
    const { getDb } = await import('../db/index.js');
    const { apps } = await import('../db/schema.js');
    const mockUp = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>Up</title></head><body><main>hi</main></body></html>');
    });
    await new Promise<void>((r) => mockUp.listen(0, '127.0.0.1', r));
    try {
      const upPort = (mockUp.address() as AddressInfo).port;
      const now = Date.now();
      getDb()
        .insert(apps)
        .values({
          id: 'up-gw',
          name: 'UpstreamGW',
          visibility: 'public',
          kind: 'upstream',
          upstream: `http://127.0.0.1:${upPort}`,
          enabled: true,
          reviewStatus: 'none',
          createdAt: now,
          updatedAt: now,
        })
        .run();

      // 统一网关 Unix Socket 通道：注入带前缀的 portal-chrome.js 与 data-aap-base
      const sockHtml = await get({ socketPath, path: `${PREFIX}/app/up-gw/` });
      expect(sockHtml.status).toBe(200);
      expect(sockHtml.body).toContain(
        `<script src="${PREFIX}/portal-chrome.js" data-aap-app="up-gw" data-aap-base="${PREFIX}" defer></script>`,
      );
      const sockJs = await get({ socketPath, path: `${PREFIX}/portal-chrome.js` });
      expect(sockJs.status).toBe(200);
      expect(sockJs.body).toContain('#aap-chrome');

      // 直连 TCP 通道：注入根路径 portal-chrome.js 与空 data-aap-base
      const tcpHtml = await get({ hostname: '127.0.0.1', port: new URL(tcpUrl).port, path: '/app/up-gw/' });
      expect(tcpHtml.status).toBe(200);
      expect(tcpHtml.body).toContain(
        '<script src="/portal-chrome.js" data-aap-app="up-gw" data-aap-base="" defer></script>',
      );
      const tcpJs = await get({ hostname: '127.0.0.1', port: new URL(tcpUrl).port, path: '/portal-chrome.js' });
      expect(tcpJs.status).toBe(200);
      expect(tcpJs.body).toContain('#aap-chrome');
    } finally {
      mockUp.closeAllConnections();
      await new Promise<void>((r) => mockUp.close(() => r()));
    }
  });
});
