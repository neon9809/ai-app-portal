/**
 * 应用商店安全复审与沙箱双锁授权回归测试（v0.3.4）：
 *  1. IPv4 默认绑定（不隐式监听 IPv6 ::）与 FPK wizard_enable_ipv6 风险提示校验
 *  2. 真实 Linux bubblewrap 强隔离：门户 app.db / master.key / 其他应用 appdata 物理不可见、
 *     代码目录只读（EROFS）、PID 命名空间隔离、不泄露宿主 HOME、自定义 Python 运行时路径安全挂载
 *  3. Fail-Closed 门禁：
 *     - 隔离未生效前：禁止开启 ALLOW_USER_PYTHON_UPLOAD，拒绝普通用户上传/推送/运行 Python 包（HTML 包不受限）
 *     - 强隔离生效时：默认关闭 ALLOW_USER_PYTHON_UPLOAD 仍拒绝普通用户 Python 包；管理员显式开启后放行
 *  4. runner.py 网络守卫补洞（拦截 connect 与 connect_ex）+ 「Ed25519 可信签名 × 单应用直连白名单」双锁：
 *     - 未授权时 connect_ex 被拦（彻底堵死绕过）
 *     - 默认双锁：未签名包 / 未授予 allowDirectNet 资格的签名公钥 / 磁盘文件篡改 / 吊销公钥均自动阻断
 *     - 可信公钥授予 allowDirectNet + 管理员配置 host:port 白名单 → 放行目标端口（含 connect_ex），
 *       同时其它端口仍拦截、且文件系统保持 bwrap 硬隔离
 *     - 兼容模式：管理员显式关闭 sandboxDirectNetRequireSig 可临时放行未签名内部包
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { sessionCookieFor, setupTestDb, teardownTestDb } from './testkit.js';
import { closeDb, getDb } from '../db/index.js';
import { apps, trustedSigningKeys, users } from '../db/schema.js';
import { config, loadConfig } from '../config/index.js';
import { createApp } from '../app.js';
import { _resetMasterKeyForTest, initMasterKey } from '../lib/cryptoSecrets.js';
import { seedSettings, setSetting } from '../lib/settings.js';
import {
  _resetIsolationProbeForTest,
  _setIsolationProbeOverrideForTest,
  collectPythonRoBinds,
  evaluateDirectNetPolicy,
  normalizeDirectNetRules,
  sandboxIsolationStatus,
  stopAllPersistent,
} from '../lib/sandbox.js';
import { appCurrentCodeDir, appDataDir, ensureAppDataDir } from '../lib/appReleases.js';
import { keyIdOf, payloadDigest, verifyDirectorySignature } from '../lib/signing.js';

let dir: string;
let origDataDir: string;
let origDbFile: string;
let server: http.Server;
let base = '';
let adminId = 0;
let userId = 0;
let adminCookie = '';
let userCookie = '';
let mockUpstream: net.Server;
let mockUpstreamPort = 0;
let otherUpstream: net.Server;
let otherUpstreamPort = 0;

function zipPkg(files: Record<string, string | Buffer>): Buffer {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) {
    zip.addFile(name, Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'));
  }
  return zip.toBuffer();
}

function makeSignedPkg(
  files: Record<string, string>,
  signerId: string,
): { zipB64: string; pubB64: string; keyId: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const pubRaw = spki.subarray(spki.length - 32);
  const pubB64 = pubRaw.toString('base64');
  const kid = keyIdOf(pubRaw);
  const entries = Object.entries(files).map(([name, content]) => ({
    name,
    content: Buffer.from(content, 'utf8'),
  }));
  const digest = payloadDigest(entries);
  const sigBytes = crypto.sign(null, Buffer.from(digest, 'hex'), privateKey);
  const sigObj = {
    alg: 'ed25519',
    payload_sha256: digest,
    signature: sigBytes.toString('base64'),
    signer: { id: signerId, key_id: kid, public_key: pubB64 },
  };
  const buf = zipPkg({ ...files, 'signature.json': JSON.stringify(sigObj, null, 2) });
  return { zipB64: buf.toString('base64'), pubB64, keyId: kid };
}

beforeAll(async () => {
  ({ dir } = setupTestDb());
  origDataDir = config.dataDir;
  origDbFile = config.databaseFile;
  (config as { dataDir: string }).dataDir = dir;
  (config as { databaseFile: string }).databaseFile = path.join(dir, 'app.db');
  _resetMasterKeyForTest();
  initMasterKey(dir);
  seedSettings();
  _resetIsolationProbeForTest();

  const db = getDb();
  const now = Date.now();
  adminId = Number(
    db.insert(users).values({ kind: 'local', username: 'secadmin', name: 'Admin', role: 'admin', mfaEnabled: true, createdAt: now }).run()
      .lastInsertRowid,
  );
  userId = Number(
    db.insert(users).values({ kind: 'local', username: 'secuser', name: 'User', role: 'user', createdAt: now }).run().lastInsertRowid,
  );
  adminCookie = sessionCookieFor(adminId);
  userCookie = sessionCookieFor(userId);

  server = http.createServer(createApp());
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // 两个本地 TCP 桩服务（模拟白名单允许的 mp-assistant:8501 与未授权的另一个本地服务）
  mockUpstream = net.createServer((sock) => {
    sock.end('MOCK_UPSTREAM_OK\n');
  });
  await new Promise<void>((r) => mockUpstream.listen(0, '127.0.0.1', r));
  mockUpstreamPort = (mockUpstream.address() as AddressInfo).port;

  otherUpstream = net.createServer((sock) => {
    sock.end('OTHER_UPSTREAM\n');
  });
  await new Promise<void>((r) => otherUpstream.listen(0, '127.0.0.1', r));
  otherUpstreamPort = (otherUpstream.address() as AddressInfo).port;
}, 30_000);

afterAll(async () => {
  stopAllPersistent();
  await new Promise<void>((r) => server.close(() => r()));
  await new Promise<void>((r) => mockUpstream.close(() => r()));
  await new Promise<void>((r) => otherUpstream.close(() => r()));
  (config as { dataDir: string }).dataDir = origDataDir;
  (config as { databaseFile: string }).databaseFile = origDbFile;
  _resetIsolationProbeForTest();
  _resetMasterKeyForTest();
  closeDb();
  teardownTestDb(dir);
});

describe('1. IPv4 默认绑定与 FPK IPv6 风险开关', () => {
  it('默认 HOST 为 0.0.0.0（纯 IPv4），监听时不暴露 IPv6 ::；显式 HOST=:: 时才启用双栈', async () => {
    const defCfg = loadConfig({ DATA_DIR: dir } as unknown as NodeJS.ProcessEnv);
    expect(defCfg.host).toBe('0.0.0.0');

    const s4 = http.createServer();
    await new Promise<void>((r) => s4.listen({ port: 0, host: defCfg.host }, r));
    const addr4 = s4.address() as AddressInfo;
    expect(addr4.family).toBe('IPv4');
    expect(addr4.address).toBe('0.0.0.0');
    await new Promise<void>((r) => s4.close(() => r()));

    const v6Cfg = loadConfig({ HOST: '::', DATA_DIR: dir } as unknown as NodeJS.ProcessEnv);
    expect(v6Cfg.host).toBe('::');
  });

  it('FPK wizard/install、wizard/config 与 cmd/main 均默认关闭 IPv6 并包含指定公网暴露风险提示', () => {
    const repoRoot = path.resolve(path.dirname(decodeURIComponent(new URL(import.meta.url).pathname)), '../../../..');
    const expectedTip = '开启IPv6端口后，网页暴露在公网，互联网上的任何访问者都有权查看。';

    for (const rel of ['deploy/fpk/fpk-root/wizard/install', 'deploy/fpk/fpk-root/wizard/config']) {
      const raw = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      const steps = JSON.parse(raw) as Array<{ items: Array<Record<string, unknown>> }>;
      const items = steps.flatMap((s) => s.items);
      const sw = items.find((i) => i.field === 'wizard_enable_ipv6');
      expect(sw).toMatchObject({ type: 'switch', initValue: 'false' });
      const tip = items.find((i) => i.type === 'tips' && String(i.helpText ?? '').includes(expectedTip));
      expect(tip).toBeTruthy();
    }

    const mainSh = fs.readFileSync(path.join(repoRoot, 'deploy/fpk/fpk-root/cmd/main'), 'utf8');
    expect(mainSh).toContain('wizard_enable_ipv6:-false');
    expect(mainSh).toContain('local host="0.0.0.0"');
    expect(mainSh).toContain('HOST="$host"');
  });
});

describe('2. 自定义 Python 路径挂载安全与真实 bubblewrap 强隔离', () => {
  it('collectPythonRoBinds 正确解析软链 Python 运行时目录且绝不挂载 DATA_DIR 或敏感根目录', () => {
    const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aap-pybind-'));
    try {
      const realPyDir = path.join(fakeRoot, 'vol1-appcenter', 'python312');
      const realBin = path.join(realPyDir, 'bin', 'python3');
      fs.mkdirSync(path.dirname(realBin), { recursive: true });
      fs.writeFileSync(realBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      const linkParent = path.join(fakeRoot, 'var-apps', 'python312');
      fs.mkdirSync(linkParent, { recursive: true });
      const targetLink = path.join(linkParent, 'target');
      fs.symlinkSync(realPyDir, targetLink);

      const binds = collectPythonRoBinds(path.join(targetLink, 'bin', 'python3'));
      expect(binds).toContainEqual([realPyDir, realPyDir]);
      expect(binds).toContainEqual([realPyDir, targetLink]);
      // 绝不包含 DATA_DIR 或敏感父目录
      for (const [src, dest] of binds) {
        expect(src).not.toBe(dir);
        expect(dest).not.toBe(dir);
        expect(src).not.toBe('/var/apps');
      }
    } finally {
      fs.rmSync(fakeRoot, { recursive: true, force: true });
    }
  });

  it('真实 bwrap 环境下：Python 沙箱无法看到 app.db、master.key 与其他应用数据，代码目录只读且 PID 隔离', async () => {
    _resetIsolationProbeForTest();
    const iso = sandboxIsolationStatus();
    if (!iso.active) {
      // 仅在宿主机无 bwrap/userns 时跳过真实 bwrap 断言（CI ubuntu-latest 可能未预装 bwrap）
      return;
    }

    // 创建一个模拟的「其他应用」私密数据文件
    const victimDir = ensureAppDataDir('other-secret-app');
    const victimSecret = path.join(victimDir, 'secret.txt');
    fs.writeFileSync(victimSecret, 'TOP_SECRET_OTHER_APP', 'utf8');

    const probePkg = zipPkg({
      'manifest.json': JSON.stringify({
        name: 'iso-probe',
        display_name: '隔离探针包',
        version: '1.0.0',
        type: 'python',
        runtime: 'invoked',
        entry: 'mod.py',
        capabilities: ['db', 'storage'],
        network: [],
      }),
      'mod.py': `
import os

def handle(inp, aap):
    db_path = inp["db"]
    mk_path = inp["mk"]
    other_path = inp["other"]
    host_pid = int(inp["host_pid"])
    code_write_err = None
    try:
        with open(os.path.join(os.environ["AAP_PACKAGE_DIR"], "tamper.txt"), "w") as f:
            f.write("pwn")
    except Exception as e:
        code_write_err = type(e).__name__
    aap.storage.put("own.txt", "ok")
    return {
        "db_exists": os.path.exists(db_path),
        "mk_exists": os.path.exists(mk_path),
        "other_exists": os.path.exists(other_path),
        "host_pid_visible": os.path.exists(f"/proc/{host_pid}"),
        "pid": os.getpid(),
        "home": os.environ.get("HOME"),
        "code_write_err": code_write_err,
        "own_storage": aap.storage.get("own.txt").decode("utf-8"),
    }
`,
    }).toString('base64');

    const up = await fetch(`${base}/api/apps/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ filename: 'iso-probe.neon-aap', dataBase64: probePkg }),
    });
    expect(up.status).toBe(200);

    const run = await fetch(`${base}/api/apps/iso-probe/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({
        input: {
          db: path.join(dir, 'app.db'),
          mk: path.join(dir, 'master.key'),
          other: victimSecret,
          host_pid: process.pid,
        },
      }),
    });
    expect(run.status).toBe(200);
    const body = (await run.json()) as { status: string; result: Record<string, unknown> };
    expect(body.status).toBe('ok');
    expect(body.result.db_exists).toBe(false);
    expect(body.result.mk_exists).toBe(false);
    expect(body.result.other_exists).toBe(false);
    expect(body.result.host_pid_visible).toBe(false);
    expect(Number(body.result.pid)).toBeLessThanOrEqual(3);
    expect(body.result.home).toBe('/tmp');
    expect(body.result.code_write_err).toBeTruthy();
    expect(body.result.own_storage).toBe('ok');
  });
});

describe('3. Fail-Closed 门禁（隔离未生效前及默认关闭时禁止普通用户自传/运行 Python 包）', () => {
  const pyPkgB64 = zipPkg({
    'manifest.json': JSON.stringify({
      name: 'user-py-demo',
      display_name: '普通用户 Python 包',
      version: '1.0.0',
      type: 'python',
      runtime: 'invoked',
      entry: 'mod.py',
      capabilities: [],
      network: [],
    }),
    'mod.py': 'def handle(inp, aap):\n    return {"ok": True}\n',
  }).toString('base64');

  const htmlPkgB64 = zipPkg({
    'manifest.json': JSON.stringify({
      name: 'user-html-demo',
      display_name: '普通用户 HTML 包',
      version: '1.0.0',
      type: 'html',
      entry: 'index.html',
    }),
    'index.html': '<h1>safe html</h1>',
  }).toString('base64');

  it('无强隔离时：管理员不可开启 ALLOW_USER_PYTHON_UPLOAD；普通用户上传 Python 被拒、上传 HTML 正常', async () => {
    _setIsolationProbeOverrideForTest({ bwrap: false, bwrapPath: null, reason: '模拟无 bwrap 环境' });
    setSetting('ALLOW_USER_PYTHON_UPLOAD', 'false');

    // 1. 后台总览如实回报未隔离与锁定禁止
    const ov = await fetch(`${base}/api/admin/overview`, { headers: { cookie: adminCookie } });
    expect(ov.status).toBe(200);
    const ovJson = (await ov.json()) as { sandboxIsolation: { active: boolean; level: string; userPythonAllowed: boolean } };
    expect(ovJson.sandboxIsolation.active).toBe(false);
    expect(ovJson.sandboxIsolation.level).toBe('none');
    expect(ovJson.sandboxIsolation.userPythonAllowed).toBe(false);

    // 2. 尝试在后台打开开关 → 400 PYTHON_SANDBOX_UNAVAILABLE
    const setRes = await fetch(`${base}/api/admin/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ ALLOW_USER_PYTHON_UPLOAD: 'true' }),
    });
    expect(setRes.status).toBe(400);
    expect(((await setRes.json()) as { error: { code: string } }).error.code).toBe('PYTHON_SANDBOX_UNAVAILABLE');

    // 3. 普通用户提交 Python 包 → 403 PYTHON_SANDBOX_UNAVAILABLE
    const pyUp = await fetch(`${base}/api/apps/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: userCookie },
      body: JSON.stringify({ filename: 'user-py.neon-aap', dataBase64: pyPkgB64 }),
    });
    expect(pyUp.status).toBe(403);
    expect(((await pyUp.json()) as { error: { code: string } }).error.code).toBe('PYTHON_SANDBOX_UNAVAILABLE');

    // 4. 普通用户提交纯 HTML 包 → 200 正常放行（受 iframe 沙箱隔离）
    const htmlUp = await fetch(`${base}/api/apps/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: userCookie },
      body: JSON.stringify({ filename: 'user-html.neon-aap', dataBase64: htmlPkgB64 }),
    });
    expect(htmlUp.status).toBe(200);
  });

  it('强隔离生效但默认关闭开关时仍拒绝普通用户；管理员开启后允许，隔离失效后已存普通用户包亦被拒运行', async () => {
    _setIsolationProbeOverrideForTest({ bwrap: true, bwrapPath: null, reason: '模拟强隔离就绪' });
    setSetting('ALLOW_USER_PYTHON_UPLOAD', 'false');

    // 1. 默认关闭 → 403 USER_PYTHON_UPLOAD_DISABLED
    const denied = await fetch(`${base}/api/apps/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: userCookie },
      body: JSON.stringify({ filename: 'user-py.neon-aap', dataBase64: pyPkgB64 }),
    });
    expect(denied.status).toBe(403);
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe('USER_PYTHON_UPLOAD_DISABLED');

    // 2. 管理员通过设置 API 开启 → 200
    const enableRes = await fetch(`${base}/api/admin/settings`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ ALLOW_USER_PYTHON_UPLOAD: 'true' }),
    });
    expect(enableRes.status).toBe(200);

    // 3. 普通用户成功上传并运行
    const upOk = await fetch(`${base}/api/apps/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: userCookie },
      body: JSON.stringify({ filename: 'user-py.neon-aap', dataBase64: pyPkgB64 }),
    });
    expect(upOk.status).toBe(200);

    const runOk = await fetch(`${base}/api/apps/user-py-demo/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: userCookie },
      body: JSON.stringify({ input: {} }),
    });
    expect(runOk.status).toBe(200);
    expect(((await runOk.json()) as { status: string }).status).toBe('ok');

    // 4. 模拟宿主机隔离降级失效 → 已存普通用户 Python 包同样拒绝运行（403）
    _setIsolationProbeOverrideForTest({ bwrap: false, bwrapPath: null, reason: '模拟隔离失效' });
    const runBlocked = await fetch(`${base}/api/apps/user-py-demo/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: userCookie },
      body: JSON.stringify({ input: {} }),
    });
    expect(runBlocked.status).toBe(403);
    expect(((await runBlocked.json()) as { error: { code: string } }).error.code).toBe('PYTHON_SANDBOX_UNAVAILABLE');

    // 恢复真实探针和默认关闭
    _resetIsolationProbeForTest();
    setSetting('ALLOW_USER_PYTHON_UPLOAD', 'false');
  });
});

describe('4. runner.py 堵死 connect_ex + 「Ed25519 签名 × 单应用直连白名单」双锁权限控制', () => {
  it('normalizeDirectNetRules 拒绝 Unix socket 路径与非法格式，规范化合法条目', () => {
    expect(normalizeDirectNetRules(' 127.0.0.1:8501 ; LOCALHOST:9000\n[::1]:8501 ')).toBe(
      '127.0.0.1:8501,localhost:9000,[::1]:8501',
    );
    expect(normalizeDirectNetRules('*')).toBe('*');
    expect(() => normalizeDirectNetRules('/var/run/docker.sock')).toThrow();
    expect(() => normalizeDirectNetRules('127.0.0.1')).toThrow();
    expect(() => normalizeDirectNetRules('127.0.0.1:99999')).toThrow();
  });

  it('未授权时 connect_ex 被拦；签名公钥授直连资格 + 单应用白名单双锁通过后放行；篡改或吊销立即失效', async () => {
    _resetIsolationProbeForTest();

    const bridgeMod = `
import socket

def try_connect_ex(host, port):
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(3)
    try:
        rc = s.connect_ex((host, int(port)))
        if rc != 0:
            return {"ok": False, "err": f"rc={rc}"}
        data = s.recv(128).decode("utf-8", "replace").strip()
        return {"ok": True, "data": data}
    except Exception as e:
        return {"ok": False, "err": str(e)}
    finally:
        try:
            s.close()
        except Exception:
            pass

def handle(inp, aap):
    return {
        "target": try_connect_ex("127.0.0.1", inp["port"]),
        "other": try_connect_ex("127.0.0.1", inp["other_port"]),
    }
`;
    const manifestStr = JSON.stringify({
      name: 'bridge-direct-test',
      display_name: '桥接直连测试包',
      version: '1.0.0',
      type: 'python',
      runtime: 'invoked',
      entry: 'mod.py',
      capabilities: [],
      network: [],
    });

    // ① 先上传未签名包：默认拦截 connect_ex
    const unsignedB64 = zipPkg({ 'manifest.json': manifestStr, 'mod.py': bridgeMod }).toString('base64');
    const up1 = await fetch(`${base}/api/apps/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ filename: 'bridge-unsigned.neon-aap', dataBase64: unsignedB64 }),
    });
    expect(up1.status).toBe(200);

    const runUnauth = await fetch(`${base}/api/apps/bridge-direct-test/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ input: { port: mockUpstreamPort, other_port: otherUpstreamPort } }),
    });
    const r1 = (await runUnauth.json()) as { result: { target: { ok: boolean; err?: string }; other: { ok: boolean } } };
    expect(r1.result.target.ok).toBe(false);
    expect(r1.result.target.err).toContain('沙箱网络守卫');

    // ② 管理员配置直连白名单（默认 sandboxDirectNetRequireSig=true）→ 包未签名，双锁阻断不生效
    const cfg1 = await fetch(`${base}/api/admin/apps/bridge-direct-test`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ sandboxDirectNet: `127.0.0.1:${mockUpstreamPort}`, sandboxDirectNetRequireSig: true }),
    });
    expect(cfg1.status).toBe(200);
    expect(evaluateDirectNetPolicy('bridge-direct-test').effective).toBeNull();

    const runUnsignedBlocked = await fetch(`${base}/api/apps/bridge-direct-test/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ input: { port: mockUpstreamPort, other_port: otherUpstreamPort } }),
    });
    const r2 = (await runUnsignedBlocked.json()) as { result: { target: { ok: boolean } } };
    expect(r2.result.target.ok).toBe(false);

    // ③ 管理员显式关闭强制签名（兼容内部未签名包）→ 白名单端口放行，非白名单端口仍拦截
    const cfgCompat = await fetch(`${base}/api/admin/apps/bridge-direct-test`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ sandboxDirectNet: `127.0.0.1:${mockUpstreamPort}`, sandboxDirectNetRequireSig: false }),
    });
    expect(cfgCompat.status).toBe(200);

    const runCompat = await fetch(`${base}/api/apps/bridge-direct-test/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ input: { port: mockUpstreamPort, other_port: otherUpstreamPort } }),
    });
    const rCompat = (await runCompat.json()) as { result: { target: { ok: boolean; data?: string }; other: { ok: boolean } } };
    expect(rCompat.result.target.ok).toBe(true);
    expect(rCompat.result.target.data).toBe('MOCK_UPSTREAM_OK');
    expect(rCompat.result.other.ok).toBe(false);

    // ④ 启用双锁（requireSig=true），上传 Ed25519 签名新版，并把公钥加进信任列表（初始 allowDirectNet=false）
    const signed = makeSignedPkg({ 'manifest.json': manifestStr, 'mod.py': bridgeMod }, 'ops-signer');
    const addKey = await fetch(`${base}/api/admin/signing-keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ name: 'Ops Signer', publicKey: signed.pubB64, allowDirectNet: false }),
    });
    expect(addKey.status).toBe(200);
    const { id: signingKeyRowId } = (await addKey.json()) as { id: number; keyId: string };

    const upSigned = await fetch(`${base}/api/apps/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ filename: 'bridge-signed.neon-aap', dataBase64: signed.zipB64 }),
    });
    expect(upSigned.status).toBe(200);
    const appRow = getDb().select().from(apps).where(eq(apps.id, 'bridge-direct-test')).get();
    expect(appRow?.signatureStatus).toBe('verified');
    expect(appRow?.signatureKeyId).toBe(signed.keyId);

    // 切回强制可信签名
    await fetch(`${base}/api/admin/apps/bridge-direct-test`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ sandboxDirectNet: `127.0.0.1:${mockUpstreamPort}`, sandboxDirectNetRequireSig: true }),
    });

    // 公钥尚未开启 allowDirectNet → 双锁仍拦截
    expect(evaluateDirectNetPolicy('bridge-direct-test').effective).toBeNull();
    const runNoPriv = await fetch(`${base}/api/apps/bridge-direct-test/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ input: { port: mockUpstreamPort, other_port: otherUpstreamPort } }),
    });
    expect(((await runNoPriv.json()) as { result: { target: { ok: boolean } } }).result.target.ok).toBe(false);

    // ⑤ 管理员给该信任公钥开启 allowDirectNet=true → 双锁放行！
    const grantKey = await fetch(`${base}/api/admin/signing-keys/${signingKeyRowId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ allowDirectNet: true }),
    });
    expect(grantKey.status).toBe(200);
    expect(evaluateDirectNetPolicy('bridge-direct-test').effective).toBe(`127.0.0.1:${mockUpstreamPort}`);

    const runGranted = await fetch(`${base}/api/apps/bridge-direct-test/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ input: { port: mockUpstreamPort, other_port: otherUpstreamPort } }),
    });
    const rGranted = (await runGranted.json()) as { result: { target: { ok: boolean; data?: string }; other: { ok: boolean } } };
    expect(rGranted.result.target.ok).toBe(true);
    expect(rGranted.result.target.data).toBe('MOCK_UPSTREAM_OK');
    expect(rGranted.result.other.ok).toBe(false);

    // ⑥ 磁盘代码目录实时验签防篡改：直接修改 mod.py 尾部注释 → 实时验签失败 → 自动阻断直连权限
    const modFile = path.join(appCurrentCodeDir('bridge-direct-test'), 'mod.py');
    const origMod = fs.readFileSync(modFile, 'utf8');
    fs.writeFileSync(modFile, origMod + '\n# tampered\n', 'utf8');
    expect(verifyDirectorySignature(appCurrentCodeDir('bridge-direct-test')).status).toBe('invalid');
    expect(evaluateDirectNetPolicy('bridge-direct-test').effective).toBeNull();
    const runTampered = await fetch(`${base}/api/apps/bridge-direct-test/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ input: { port: mockUpstreamPort, other_port: otherUpstreamPort } }),
    });
    expect(((await runTampered.json()) as { result: { target: { ok: boolean } } }).result.target.ok).toBe(false);

    // 还原磁盘内容后验证恢复，再吊销公钥验证立即失效
    fs.writeFileSync(modFile, origMod, 'utf8');
    expect(evaluateDirectNetPolicy('bridge-direct-test').effective).toBe(`127.0.0.1:${mockUpstreamPort}`);

    const delKey = await fetch(`${base}/api/admin/signing-keys/${signingKeyRowId}`, {
      method: 'DELETE',
      headers: { origin: base, cookie: adminCookie },
    });
    expect(delKey.status).toBe(200);
    expect(getDb().select().from(trustedSigningKeys).where(eq(trustedSigningKeys.id, signingKeyRowId)).get()).toBeUndefined();
    expect(evaluateDirectNetPolicy('bridge-direct-test').effective).toBeNull();
  });
});
