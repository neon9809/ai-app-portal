/**
 * 安全加固回归（渗透测试 2026-09-14 + 代码终审 批一）：
 *  - 网关错误页 XSS：htmlError 全参数转义 + /app/:id isSlug 校验 + display_name 净化
 *  - 托管应用路径越界（../ 兄弟目录读文件）
 *  - storePackageFiles 压缩包路径逃逸
 *  - egress：IP 字面量拒绝 + 私网段判定 + DNS 失败不泄露 fetch 错误
 *  - 审核门禁：pending/rejected 对非归属者拒绝；公开应用推未审新版先下线
 *  - LLM 无归因调用默认拒绝（ATTRIBUTION_REQUIRED）
 *  - 沙箱 invoked 身份环境变量可验签（M4 归因链）
 *  - admin 包上传：同名 409 不触碰既有站点目录
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import AdmZip from 'adm-zip';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { sessionCookieFor, setupTestDb, teardownTestDb } from './testkit.js';
import { closeDb, getDb, getSqlite } from '../db/index.js';
import { getSetting, seedSettings, setSetting } from '../lib/settings.js';
import { createApp } from '../app.js';
import { loadConfig } from '../config/index.js';
import { appSiteDir, storePackageFiles, validateManifest, writeHtmlApp } from '../gateway/staticApp.js';
import { egressHostGate, ipInAllowCidr, isPrivateIp, parseIntranetAllowlist } from '../routes/aap.js';
import { baseEnv, identityEnv, loopbackPlatformPort, packageEntryPath } from '../lib/sandbox.js';
import { installPyDeps } from '../lib/pydeps.js';
import { handleUpgrade } from '../gateway/wsproxy.js';
import { issueCode, verifyCode } from '../lib/verification.js';
import { signIdentity, verifyIdentity } from '../gateway/identity.js';
import { hasLeadingZeroBits } from '../lib/pow.js';
import { appendLedger, cachedBalance, createAppToken, grantTokens, precheck, recomputeBalance, settleEstimate } from '../lib/llm.js';
import { HttpError } from '../lib/httpError.js';
import { apps, inviteCodes, users, verificationCodes } from '../db/schema.js';
import { writeLocalCredentials } from '../lib/bootstrap.js';

let server: Server;
let base = '';
let dir: string;
let adminCookie = '';
let ownerCookie = '';
let otherCookie = '';
let ownerId = 0;

function zipPkg(files: Record<string, string>): Buffer {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) zip.addFile(name, Buffer.from(content));
  return zip.toBuffer();
}

function cookieOf(res: Response): string {
  const cookies = res.headers.getSetCookie();
  const sid = cookies.find((c) => c.startsWith('aap_sid='));
  if (!sid) throw new Error('no session cookie');
  return sid.split(';')[0]!;
}

async function login(username: string, password: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ username, password }),
  });
  if (res.status !== 200) throw new Error(`login ${username} failed: ${res.status}`);
  return cookieOf(res);
}

beforeAll(async () => {
  ({ dir } = setupTestDb());
  seedSettings();

  const cfg = { ...loadConfig({}), webDist: null };
  server = http.createServer(createApp(cfg));
  server.keepAliveTimeout = 0;
  server.on('upgrade', handleUpgrade);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;

  // admin / owner / other 三用户
  // mfaEnabled: true——本文件用例与强制绑 MFA 门禁（forceFlowGate）无关，置位避免误拦；
  // 相应 HTTP 登录只会得到半登录态，故 admin 会话直建 full 态（见 testkit.sessionCookieFor）
  const a = getDb().insert(users).values({ kind: 'local', username: 'admin', role: 'admin', mfaEnabled: true, createdAt: Date.now() }).run();
  const o = getDb().insert(users).values({ kind: 'local', username: 'pkgowner', role: 'user', createdAt: Date.now() }).run();
  ownerId = Number(o.lastInsertRowid);
  await writeLocalCredentials(ownerId, 'owner-password');
  const t = getDb().insert(users).values({ kind: 'local', username: 'other', role: 'user', createdAt: Date.now() }).run();
  await writeLocalCredentials(Number(t.lastInsertRowid), 'other-password');

  adminCookie = sessionCookieFor(Number(a.lastInsertRowid));
  ownerCookie = await login('pkgowner', 'owner-password');
  otherCookie = await login('other', 'other-password');
}, 30_000);

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  closeDb();
  teardownTestDb(dir);
});

describe('错误页 XSS（P0-1/P0-2）', () => {
  it('非法应用 id 不回显（isSlug 校验，反射注入被拒）', async () => {
    const res = await fetch(`${base}/app/%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E/x`);
    expect(res.status).toBe(404);
    const body = await res.text();
    expect(body).not.toContain('<img');
    expect(body).not.toContain('onerror');
  });

  it('错误页插值内容 HTML 转义（应用名含 HTML 时）', async () => {
    // 管理端建的 login 应用（匿名 → 403 分支插值 app.name）
    getDb().insert(apps).values({
      id: 'esc-app', name: '<b>bold</b>&"q', visibility: 'login', kind: 'html', upstream: '',
      ownerUserId: ownerId, createdAt: Date.now(), updatedAt: Date.now(),
    }).run();
    const res = await fetch(`${base}/app/esc-app/`);
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).toContain('&lt;b&gt;bold&lt;/b&gt;');
    expect(body).not.toContain('<b>bold</b>');
    // NEW-3：模板自身的链接不被转义（对插值的转义只作用于插值本身）
    expect(body).toContain('<a href="/login">');
  });

  it('404 页插值路径正常（%% 锚点重构后）', async () => {
    const res = await fetch(`${base}/app/no-such-app-zzz/`);
    expect(res.status).toBe(404);
    const body = await res.text();
    expect(body).toContain('未找到应用 no-such-app-zzz');
    expect(body).not.toContain('%%');
  });
});

describe('manifest.entry 越界（第二轮渗透 NEW-1）', () => {
  it('上传口：entry 含 ../ 或绝对路径直接拒绝', () => {
    for (const bad of ['../vic/mod.py', '..\\vic\\mod.py', '/etc/passwd', 'a/../../b.py']) {
      expect(() => validateManifest({ name: 'e1', type: 'python', entry: bad, runtime: 'invoked' })).toThrow(/entry/);
    }
    expect(() => validateManifest({ name: 'e1', type: 'python', entry: 'mod.py', runtime: 'invoked' })).not.toThrow();
    expect(() => validateManifest({ name: 'e1', type: 'python', entry: 'sub/mod.py', runtime: 'invoked' })).not.toThrow();
  });

  it('运行时兜底：packageEntryPath 拒绝越界解析', () => {
    expect(() => packageEntryPath('e-app', '../other/mod.py')).toThrow(/越出包目录/);
    expect(() => packageEntryPath('e-app', '..\\other\\mod.py')).toThrow(/越出包目录/);
    const ok = packageEntryPath('e-app', 'sub/mod.py');
    expect(ok.startsWith(appSiteDir('e-app'))).toBe(true);
  });
});

describe('沙箱回环平台端口（第二轮渗透 NEW-2）', () => {
  it('HTTP 口到达 → localPort；TLS 口到达 → 回落 config.port；未到达（undefined）→ config.port', () => {
    const cfg = { port: 8080, httpsPort: 8443 };
    expect(loopbackPlatformPort(8080, cfg)).toBe(8080);
    expect(loopbackPlatformPort(9910, cfg)).toBe(9910); // 测试随机端口
    expect(loopbackPlatformPort(8443, cfg)).toBe(8080); // HTTPS 到达：明文口回落
    expect(loopbackPlatformPort(undefined, cfg)).toBe(8080);
  });
});

describe('display_name 净化（回归）', () => {
  it('剥 HTML 敏感字符 + 限长', () => {
    const m = validateManifest({ name: 'dn-app', type: 'html', display_name: `<img src=x onerror=alert(1)>${'长'.repeat(60)}` });
    expect(m.displayName).not.toMatch(/[<>"'`]/);
    expect(m.displayName.length).toBeLessThanOrEqual(64);
  });
});

describe('托管应用路径越界（P1-4）', () => {
  it('raw 通道 ../ 兄弟目录读文件被 400 拒绝', async () => {
    writeHtmlApp('trav-a', '<h1>trav-a</h1>');
    fs.mkdirSync(appSiteDir('trav-b'), { recursive: true });
    fs.writeFileSync(path.join(appSiteDir('trav-b'), 'secret.html'), 'TOPSECRET');
    getDb().insert(apps).values({
      id: 'trav-a', name: 'TravA', visibility: 'public', kind: 'html', upstream: '',
      ownerUserId: ownerId, createdAt: Date.now(), updatedAt: Date.now(),
    }).run();
    const res = await fetch(`${base}/app/trav-a/raw/..%2Ftrav-b%2Fsecret.html`);
    expect(res.status).toBe(400);
  });

  it('非 raw 通道只返回沙箱外壳（不把越界路径交给静态层）', async () => {
    const res = await fetch(`${base}/app/trav-a/..%2Ftrav-b%2Fsecret.html`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain('TOPSECRET');
    expect(body).toContain('sandbox=');
  });
});

describe('用户包 iframe 沙箱（PRD G1 / 批二）', () => {
  it('用户上传 html：入口是外壳页（iframe sandbox + raw 指针）；raw 通道无 chrome、无同源 cookie 面', async () => {
    writeHtmlApp('sbx-app', '<h1 id="m">SBX-MARKER</h1><a href="/page2">inner</a>');
    getDb().insert(apps).values({
      id: 'sbx-app', name: 'Sbx', visibility: 'public', kind: 'html', upstream: '',
      ownerUserId: ownerId, createdAt: Date.now(), updatedAt: Date.now(),
    }).run();

    const entry = await fetch(`${base}/app/sbx-app/`);
    expect(entry.status).toBe(200);
    const shell = await entry.text();
    expect(shell).toContain('sandbox="allow-scripts');
    expect(shell).not.toContain('allow-same-origin');
    expect(shell).toContain('/app/sbx-app/raw/');
    expect(shell).toContain('/portal-chrome.js');

    const raw = await fetch(`${base}/app/sbx-app/raw/`);
    expect(raw.status).toBe(200);
    const rawHtml = await raw.text();
    expect(rawHtml).toContain('SBX-MARKER');
    expect(rawHtml).not.toContain('/portal-chrome.js');
  });

  it('压缩包条目路径逃逸被拒（不写出 appsites 根）', () => {
    // 旧实现的 dest = path.join(dir, '../x') 会落到 data/ 下；新实现必须跳过该条目
    const escapedFile = path.join(path.dirname(path.dirname(appSiteDir('x'))), 'hardening-escape-marker.txt');
    fs.rmSync(escapedFile, { force: true });
    const buf = zipPkg({ '../hardening-escape-marker.txt': 'x' });
    // 无 manifest.json 会抛错，但逃逸条目必须先被过滤
    expect(() => storePackageFiles('escape-probe', buf)).toThrow();
    expect(fs.existsSync(escapedFile)).toBe(false);
  });
});

describe('egress 出站代理（P0-3）', () => {
  it('IP 字面量直连一律拒绝', async () => {
    const token = createAppToken('eg-app1', 'egress-test', null);
    const res = await fetch(`${base}/api/aap/egress`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-aap-token': token },
      body: JSON.stringify({ url: 'http://127.0.0.1:8080/api/health' }),
    });
    expect(res.status).toBe(403);
  });

  it('私网/保留段判定（含 v4 映射、ULA、链路本地、CGNAT）', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254']) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
    for (const ip of ['8.8.8.8', '114.114.114.114', '2606:4700::1111']) {
      expect(isPrivateIp(ip), ip).toBe(false);
    }
  });

  it('白名单外域名拒绝；白名单内但 DNS 失败 → 拦截且不泄露 fetch 错误', async () => {
    const token = createAppToken('eg-app2', 'egress-test', null);
    getDb().insert(apps).values({
      id: 'eg-app2', name: 'EG2', visibility: 'private', kind: 'package', upstream: '',
      manifestJson: JSON.stringify({ capabilities: [], network: ['definitely-not-a-real-host.test'] }),
      ownerUserId: ownerId, createdAt: Date.now(), updatedAt: Date.now(),
    }).run();

    const outside = await fetch(`${base}/api/aap/egress`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-aap-token': token },
      body: JSON.stringify({ url: 'http://example.com/' }),
    });
    expect(outside.status).toBe(403);

    const dnsFail = await fetch(`${base}/api/aap/egress`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-aap-token': token },
      body: JSON.stringify({ url: 'http://definitely-not-a-real-host.test/' }),
    });
    const body = (await dnsFail.json()) as { error?: { code?: string; message?: string } };
    expect(dnsFail.status).toBe(403);
    expect(body.error?.code).toBe('EGRESS_DENIED');
    expect(body.error?.message ?? '').not.toContain('fetch failed');
  });
});

describe('审核门禁（P1-6）', () => {
  it('pending/rejected：非归属者与匿名拒绝；归属者可用；approve 恢复', async () => {
    writeHtmlApp('rev-app', '<h1>REV</h1>');
    getDb().insert(apps).values({
      id: 'rev-app', name: 'Rev', visibility: 'public', kind: 'html', upstream: '',
      reviewStatus: 'approved', ownerUserId: ownerId, createdAt: Date.now(), updatedAt: Date.now(),
    }).run();
    expect((await fetch(`${base}/app/rev-app/`, { headers: { cookie: otherCookie } })).status).toBe(200);

    getDb().update(apps).set({ reviewStatus: 'pending' }).where(eq(apps.id, 'rev-app')).run();
    expect((await fetch(`${base}/app/rev-app/`, { headers: { cookie: otherCookie } })).status).toBe(403);
    expect((await fetch(`${base}/app/rev-app/`)).status).toBe(403);
    expect((await fetch(`${base}/app/rev-app/`, { headers: { cookie: ownerCookie } })).status).toBe(200);

    // 执行元数据端点同门禁
    expect((await fetch(`${base}/api/apps/rev-app/meta`, { headers: { cookie: otherCookie } })).status).toBe(404);

    getDb().update(apps).set({ reviewStatus: 'approved' }).where(eq(apps.id, 'rev-app')).run();
    expect((await fetch(`${base}/app/rev-app/`, { headers: { cookie: otherCookie } })).status).toBe(200);
  });

  it('已公开应用推未审新版：新版本入待审快照不替换线上旧版，approve 后正式切换新版', async () => {
    const res = await fetch(`${base}/api/apps/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: ownerCookie },
      body: JSON.stringify({
        filename: 'pkg.neon-aap',
        dataBase64: zipPkg({ 'manifest.json': JSON.stringify({ name: 'rev-app', display_name: 'Rev', type: 'html', version: '2.0.0' }), 'index.html': '<h1>v2</h1>' }).toString('base64'),
      }),
    });
    expect(res.status).toBe(200);
    const row = getDb().select().from(apps).where(eq(apps.id, 'rev-app')).get();
    expect(row?.reviewStatus).toBe('pending');
    expect(row?.enabled).toBe(true);
    // 线上仍安全服务已审旧版（绝不提前暴露未审 v2！）
    const rawPending = await fetch(`${base}/app/rev-app/raw/index.html`);
    expect(rawPending.status).toBe(200);
    expect(await rawPending.text()).toContain('<h1>REV</h1>');

    // 管理员批准 → 正式切换至 v2
    const ok = await fetch(`${base}/api/admin/review/rev-app/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ visibility: 'public' }),
    });
    expect(ok.status).toBe(200);
    const after = getDb().select().from(apps).where(eq(apps.id, 'rev-app')).get();
    expect(after?.enabled).toBe(true);
    expect(after?.reviewStatus).toBe('approved');
    const rawApproved = await fetch(`${base}/app/rev-app/raw/index.html`);
    expect(rawApproved.status).toBe(200);
    expect(await rawApproved.text()).toContain('<h1>v2</h1>');
  });
});

describe('LLM 归因强制（P1-5）', () => {
  it('无归因调用默认拒绝（ATTRIBUTION_REQUIRED）；allow 档放行', () => {
    try {
      precheck(null, 100);
      expect.unreachable('precheck 应拒绝');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(403);
      expect((err as HttpError).code).toBe('ATTRIBUTION_REQUIRED');
    }
    setSetting('LLM_UNATTRIBUTED_POLICY', 'allow');
    expect(() => precheck(null, 100)).not.toThrow();
    setSetting('LLM_UNATTRIBUTED_POLICY', 'reject');
  });

  it('invoked 身份环境变量：平台签名可验签且 uid 正确（M4 归因链）', () => {
    const env = identityEnv('some-app', ownerId);
    expect(env.AAP_IDENTITY_PAYLOAD).toBeTruthy();
    const secret = getSetting('AAP_SIGN_SECRET')!;
    const v = verifyIdentity(env.AAP_IDENTITY_PAYLOAD!, env.AAP_IDENTITY_SIG!, secret, 'some-app');
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.payload.uid).toBe(String(ownerId));
    expect(identityEnv('some-app', null).AAP_IDENTITY_PAYLOAD).toBeUndefined();
  });
});

describe('passUser 沙箱 env 注入 AAP_SIGN_SECRET', () => {
  function insertApp(id: string, passUser: boolean): void {
    getDb().insert(apps).values({
      id, name: id, visibility: 'private', kind: 'package', upstream: '',
      ownerUserId: ownerId, passUser, createdAt: Date.now(), updatedAt: Date.now(),
    }).run();
  }

  it('passUser 开启 → env 携带 AAP_SIGN_SECRET 且与平台设置一致；关闭 → 不注入', () => {
    insertApp('env-pu-on', true);
    insertApp('env-pu-off', false);
    expect(baseEnv('env-pu-on').AAP_SIGN_SECRET).toBe(getSetting('AAP_SIGN_SECRET'));
    expect(baseEnv('env-pu-off').AAP_SIGN_SECRET).toBeUndefined();
  });

  it('管理端应用列表返回 signSecret 供上游应用复制（仅 admin 路由可达）', async () => {
    const res = await fetch(`${base}/api/admin/apps`, { headers: { cookie: adminCookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { signSecret?: string };
    expect(body.signSecret).toBe(getSetting('AAP_SIGN_SECRET'));
  });

  it('PUT 切换 passUser 即时生效且不报错（persistent 停起路径）', async () => {
    const res = await fetch(`${base}/api/admin/apps/env-pu-on`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ passUser: false }),
    });
    expect(res.status).toBe(200);
    expect(baseEnv('env-pu-on').AAP_SIGN_SECRET).toBeUndefined();
    getDb().delete(apps).where(eq(apps.id, 'env-pu-on')).run();
    getDb().delete(apps).where(eq(apps.id, 'env-pu-off')).run();
  });
});

describe('python 包声明制依赖（skill v0.2.6）', () => {
  const savedBin = process.env.PYTHON_BIN;
  let stubOut = '';

  function writeStub(extra = ''): string {
    const stubBin = path.join(dir, `stub-py-${Math.random().toString(36).slice(2)}.sh`);
    fs.writeFileSync(stubBin, `#!/bin/sh\necho "$@" > '${stubOut}'\n${extra}`);
    fs.chmodSync(stubBin, 0o755);
    return stubBin;
  }

  afterAll(() => {
    if (savedBin === undefined) delete process.env.PYTHON_BIN;
    else process.env.PYTHON_BIN = savedBin;
  });

  it('manifest.requirements 解析：合法条目通过并去重；URL/本地路径/超限拒绝；仅 python 包支持', () => {
    const m = (requirements: unknown, type = 'python') => validateManifest({ name: 'rq-x', type, entry: 'mod.py', requirements });
    expect(m(['flask>=3.0', 'requests==2.32.3', 'PyYAML', 'flask>=3.0']).requirements).toEqual([
      'flask>=3.0',
      'requests==2.32.3',
      'PyYAML',
    ]);
    expect(() => m(['git+https://github.com/x/y'])).toThrow(/非法/);
    expect(() => m(['-r other.txt'])).toThrow(/非法/);
    expect(() => m(['/tmp/evil'])).toThrow(/非法/);
    expect(() => m(Array.from({ length: 33 }, (_, i) => `pkg${i}`))).toThrow(/最多/);
    expect(() => m(['flask'], 'html')).toThrow(/仅 python/);
  });

  it('installPyDeps：按声明调 pip（--target .deps / -r）；失败抛 400 带尾部 stderr；空声明清 .deps 不再调 pip', async () => {
    stubOut = path.join(dir, 'stub-cmds.txt');
    process.env.PYTHON_BIN = writeStub();
    await installPyDeps('deps-app', ['flask>=3.0']);
    const args = fs.readFileSync(stubOut, 'utf8');
    expect(args).toContain('--only-binary=:all:');
    expect(args).toContain(path.join(appSiteDir('deps-app'), '.deps'));
    expect(args).toContain('.deps-requirements.txt');

    process.env.PYTHON_BIN = writeStub('echo pip boom >&2\nexit 1\n');
    await expect(installPyDeps('deps-app', ['flask'])).rejects.toMatchObject({ status: 400, code: 'PIP_INSTALL_FAILED' });

    fs.mkdirSync(path.join(appSiteDir('deps-app'), '.deps'), { recursive: true });
    const callsBefore = fs.existsSync(stubOut) ? fs.readFileSync(stubOut, 'utf8') : '';
    await installPyDeps('deps-app', []);
    expect(fs.existsSync(path.join(appSiteDir('deps-app'), '.deps'))).toBe(false);
    expect(fs.readFileSync(stubOut, 'utf8')).toBe(callsBefore);
  });

  it('baseEnv：PYTHONPATH 前置 AAP_PREINSTALLED_PYTHONPATH 且含 .deps', () => {
    process.env.PYTHON_BIN = savedBin;
    process.env.AAP_PREINSTALLED_PYTHONPATH = '/opt/py-libs';
    try {
      const p = baseEnv('env-pu-on').PYTHONPATH ?? '';
      expect(p.startsWith('/opt/py-libs:')).toBe(true);
      expect(p.endsWith(path.join(appSiteDir('env-pu-on'), '.deps'))).toBe(true);
    } finally {
      delete process.env.AAP_PREINSTALLED_PYTHONPATH;
    }
  });

  it('上传带 requirements 的包：接入时自动安装到应用 .deps', async () => {
    stubOut = path.join(dir, 'stub-cmds-upload.txt');
    process.env.PYTHON_BIN = writeStub();
    const res = await fetch(`${base}/api/admin/apps/package`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({
        filename: 'deps.neon-aap',
        dataBase64: zipPkg({
          'manifest.json': JSON.stringify({
            name: 'deps-app-up', display_name: 'Deps', type: 'python', entry: 'mod.py', runtime: 'invoked',
            requirements: ['flask>=3.0'],
          }),
          'mod.py': 'def handle(input, aap):\n    return {"ok": True}\n',
        }).toString('base64'),
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { releaseId: string };
    const args = fs.readFileSync(stubOut, 'utf8');
    expect(args).toContain(path.join(appSiteDir('deps-app-up'), 'releases', body.releaseId, '.deps'));
    getDb().delete(apps).where(eq(apps.id, 'deps-app-up')).run();
    fs.rmSync(appSiteDir('deps-app-up'), { recursive: true, force: true });
  });
});

describe('admin 包上传顺序（P3-14 + v0.3 多版本快照）', () => {
  it('管理通道同名更新：平滑保留原版快照（可回滚），切换新版，临时目录清理', async () => {
    writeHtmlApp('exist-up', '<h1>ORIGINAL-MARKER</h1>');
    getDb().insert(apps).values({
      id: 'exist-up', name: 'ExistUp', visibility: 'private', kind: 'html', upstream: '',
      ownerUserId: ownerId, createdAt: Date.now(), updatedAt: Date.now(),
    }).run();
    const res = await fetch(`${base}/api/admin/apps/package`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({
        filename: 'pkg.neon-aap',
        dataBase64: zipPkg({ 'manifest.json': JSON.stringify({ name: 'exist-up', display_name: 'Dup', type: 'html' }), 'index.html': '<h1>NEW</h1>' }).toString('base64'),
      }),
    });
    expect(res.status).toBe(200);
    // 旧版内容在 legacy-initial 快照中完好保留，可供一键回滚
    const legacy = fs.readFileSync(path.join(appSiteDir('exist-up'), 'releases', 'legacy-initial', 'index.html'), 'utf8');
    expect(legacy).toContain('ORIGINAL-MARKER');
    // 临时目录已被清理
    const dataRoot = path.dirname(appSiteDir('x'));
    const leftovers = fs.readdirSync(dataRoot).filter((n) => n.startsWith('upload_tmp_') || n.startsWith('_stage_tmp_'));
    expect(leftovers).toHaveLength(0);
  });
});

// ---------- 批二：纵深 ----------

async function solvePow(): Promise<string> {
  const chRes = await fetch(`${base}/api/auth/pow`, { method: 'POST' });
  const { challenge } = (await chRes.json()) as { challenge: { challengeId: string; seed: string; difficulty: number } };
  let nonce = 0;
  for (;; nonce++) {
    const h = createHash('sha256').update(`${challenge.seed}:${nonce}`).digest('hex');
    if (hasLeadingZeroBits(h, challenge.difficulty)) break;
  }
  const vRes = await fetch(`${base}/api/auth/pow/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ challengeId: challenge.challengeId, nonce: String(nonce) }),
  });
  return ((await vRes.json()) as { token: string }).token;
}

function rawSessionCookie(userId: number, stepUp: number | null): string {
  const token = `rawtok-${createHash('sha256').update(String(userId)).digest('hex').slice(0, 24)}`;
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const now = Date.now();
  getSqlite()
    .prepare(
      `INSERT OR REPLACE INTO sessions(token_hash, user_id, auth_state, step_up_until, created_at, last_seen_at, expires_at, ip, user_agent)
       VALUES (?, ?, 'full', ?, ?, ?, ?, NULL, 'test')`,
    )
    .run(tokenHash, userId, stepUp, now, now, now + 3600_000);
  return `aap_sid=${token}`;
}

describe('MFA 绑定步升（P2-9）', () => {
  it('登录即授予步升窗口：enroll 立即可用（强制绑 MFA 流程不卡）', async () => {
    const cookie = await login('other', 'other-password');
    const res = await fetch(`${base}/api/auth/mfa/totp/enroll`, { method: 'POST', headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { secret?: string };
    expect(body.secret).toBeTruthy();
  });

  it('无步升窗口的陈旧会话：enroll/confirm 403 STEP_UP_REQUIRED（防劫持会话绑新因子）', async () => {
    const otherRow = getDb().select().from(users).where(eq(users.username, 'other')).get();
    const cookie = rawSessionCookie(otherRow!.id, null);
    const res = await fetch(`${base}/api/auth/mfa/totp/enroll`, { method: 'POST', headers: { cookie } });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error?: { code?: string } }).error?.code).toBe('STEP_UP_REQUIRED');
  });
});

describe('admin redeem 显式守卫（P2-10）', () => {
  it('非管理员 403（不再依赖挂载顺序偶然保护）；管理员可建批次', async () => {
    const denied = await fetch(`${base}/api/admin/redeem/batches`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: otherCookie },
      body: JSON.stringify({ kind: 'tokens', count: 1, tokens: 100 }),
    });
    expect(denied.status).toBe(403);

    const ok = await fetch(`${base}/api/admin/redeem/batches`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ kind: 'tokens', count: 1, tokens: 100 }),
    });
    expect(ok.status).toBe(200);
  });
});

describe('HTTPS 跳转 Host 白名单（P2-11）', () => {
  function get(host: string): Promise<string | number | null> {
    return new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: new URL(base).port, path: '/', headers: { host } }, (res) => {
        void res.resume();
        resolve(res.statusCode === 302 ? (res.headers.location ?? null) : (res.statusCode ?? 0));
      });
      req.on('error', () => resolve(null));
      req.end();
    });
  }

  it('非配置域名不反射：跳到 ACME_DOMAIN；命中域名正常跳转', async () => {
    setSetting('HTTPS_REDIRECT', 'true');
    setSetting('ACME_DOMAIN', 'regtest.example.com');
    try {
      expect(await get('evil.example.com')).toBe('https://regtest.example.com/');
      expect(await get('regtest.example.com')).toBe('https://regtest.example.com/');
    } finally {
      setSetting('HTTPS_REDIRECT', 'false');
      setSetting('ACME_DOMAIN', '');
    }
  });

  it('loopback Host 豁免：平台内部调用（沙箱 egress/LLM、健康检查）不被 302——否则 302 会让 urllib 把 POST 降级为 GET 打挂沙箱出站（ip-analyzer 实测）', async () => {
    setSetting('HTTPS_REDIRECT', 'true');
    setSetting('ACME_DOMAIN', 'regtest.example.com');
    try {
      for (const host of ['127.0.0.1', 'localhost']) {
        const r = await get(host);
        expect(`${host}:${String(r)}`).not.toContain(':302');
        expect(String(r)).not.toContain('https://');
      }
    } finally {
      setSetting('HTTPS_REDIRECT', 'false');
      setSetting('ACME_DOMAIN', '');
    }
  });
});

describe('身份头验签（P3-16：exp 强制 + jti 一次性）', () => {
  it('重放拒绝；allowReplay 豁免（平台内部归因）；exp 过期拒绝；缺 exp 拒绝', () => {
    const secret = getSetting('AAP_SIGN_SECRET')!;
    const su = {
      id: ownerId, kind: 'local' as const, subject: 'local:pkgowner', username: 'pkgowner', email: null,
      phone: null, name: 'pkgowner', role: 'user' as const, status: 'active', sessionId: 't',
      authState: 'full' as const, stepUpUntil: null, plan: 'free' as const, mfaEnabled: false,
      mustChangePassword: false,
    };
    const idn = signIdentity(su, 'aud-app')!;
    expect(verifyIdentity(idn.payload, idn.sig, secret, 'aud-app').ok).toBe(true);
    // 同一身份头二次使用 → 重放拒绝
    const replay = verifyIdentity(idn.payload, idn.sig, secret, 'aud-app');
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.error).toBe('JTI_REPLAYED');
    // 平台内部归因（沙箱一次运行多次调用同一身份）→ 豁免
    expect(verifyIdentity(idn.payload, idn.sig, secret, 'aud-app', { allowReplay: true }).ok).toBe(true);

    // exp 必须存在且未过期：篡改过期 payload（重新签名）→ EXPIRED
    const parsed = JSON.parse(Buffer.from(idn.payload, 'base64url').toString('utf8')) as Record<string, unknown>;
    parsed.exp = Date.now() - 1000;
    delete parsed.jti;
    const payloadB64 = Buffer.from(JSON.stringify(parsed)).toString('base64url');
    const sig = createHmac('sha256', secret).update(payloadB64).digest('hex');
    const expired = verifyIdentity(payloadB64, sig, secret, 'aud-app');
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.error).toBe('EXPIRED');
  });
});

describe('邀请码并发双花（批二⑧）', () => {
  it('verify 消费带 usedBy IS NULL 条件：码已被占用 → 409 且不建号', async () => {
    getDb().insert(inviteCodes).values({ code: 'HARD-CODE-01', createdBy: 1, createdAt: Date.now() }).run();
    setSetting('REGISTRATION_MODE', 'invite');
    try {
      const powToken = await solvePow();
      const start = await fetch(`${base}/api/auth/register/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'harden1', password: 'harden-pass-123', email: 'harden1@example.com', inviteCode: 'HARD-CODE-01', powToken }),
      });
      expect(start.status).toBe(200);
      const { registrationId } = (await start.json()) as { registrationId: string };

      // 直插一个未消费验证码（已知 code=654321、salt=hardensalt）
      const now = Date.now();
      getDb().insert(verificationCodes).values({
        channel: 'email', target: 'harden1@example.com', purpose: 'register',
        codeHash: `hardensalt:${createHash('sha256').update('hardensalt:654321').digest('hex')}`,
        ip: null, createdAt: now, expiresAt: now + 5 * 60_000,
      }).run();
      // 邀请码被「另一个注册」抢先消费
      getDb().update(inviteCodes).set({ usedBy: 9999, usedAt: now }).where(eq(inviteCodes.code, 'HARD-CODE-01')).run();

      const verify = await fetch(`${base}/api/auth/register/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ registrationId, code: '654321' }),
      });
      expect(verify.status).toBe(409);
      expect(((await verify.json()) as { error?: { code?: string } }).error?.code).toBe('INVITE_CODE_USED');
      // 回滚：用户未创建
      expect(getDb().select().from(users).where(eq(users.username, 'harden1')).get()).toBeUndefined();
    } finally {
      setSetting('REGISTRATION_MODE', 'closed');
    }
  });
});

describe('用户角色管理（指定/取消管理员）', () => {
  it('可设为/取消管理员；不能改自己的角色；最后一名管理员不可降级', async () => {
    const a = getDb().insert(users).values({ kind: 'local', username: 'roleu1', role: 'user', createdAt: Date.now() }).run();
    const uid = Number(a.lastInsertRowid);
    const put = (id: number, json: Record<string, unknown>): Promise<{ status: number; body: { error?: { code?: string } } }> =>
      fetch(`${base}/api/admin/users/${id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
        body: JSON.stringify(json),
      }).then(async (r) => ({ status: r.status, body: (await r.json()) as { error?: { code?: string } } }));

    // 设为管理员
    expect((await put(uid, { role: 'admin' })).status).toBe(200);
    expect(getDb().select().from(users).where(eq(users.id, uid)).get()?.role).toBe('admin');

    // 改自己的角色 → 400（防自锁；adminCookie 对应 admin 账号）。
    // 注：LAST_ADMIN（至少保留一名管理员）为并发竞态纵深防御——API 路径上
    // 操作者必是管理员，单人管理员的降级必然是改自己而先被防自锁拦截。
    const adminId = getDb().select().from(users).where(eq(users.username, 'admin')).get()!.id;
    const self = await put(adminId, { role: 'user' });
    expect(self.status).toBe(400);
    expect(self.body.error?.code).toBe('CANNOT_MODIFY_SELF_ROLE');

    // 正常取消（此时有两名管理员）
    expect((await put(uid, { role: 'user' })).status).toBe(200);
    expect(getDb().select().from(users).where(eq(users.id, uid)).get()?.role).toBe('user');

    // 非法角色值 → 400
    expect((await put(uid, { role: 'root' })).status).toBe(400);
  });
});

describe('HTML 页面内容编辑（编辑弹窗数据面）', () => {
  it('GET 读取当前页面；PUT 更新落盘保存即生效；空内容 400；非 html 应用 400', async () => {
    writeHtmlApp('edit-html', '<h1>V1</h1>');
    getDb().insert(apps).values({
      id: 'edit-html', name: 'EditHtml', visibility: 'public', kind: 'html', upstream: '',
      ownerUserId: ownerId, enabled: true, createdAt: Date.now(), updatedAt: Date.now(),
    }).run();

    const read = await fetch(`${base}/api/admin/apps/edit-html/html`, { headers: { cookie: adminCookie } });
    expect(read.status).toBe(200);
    expect(((await read.json()) as { html: string }).html).toContain('V1');

    const put = await fetch(`${base}/api/admin/apps/edit-html`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ html: '<h1>V2-EDITED</h1>' }),
    });
    expect(put.status).toBe(200);
    const file = await fetch(`${base}/app/edit-html/raw/`, { headers: { cookie: ownerCookie } });
    // owner 是普通用户 → 走 iframe 沙箱外壳；raw 通道才直出内容
    expect(await file.text()).toContain('V2-EDITED');

    const empty = await fetch(`${base}/api/admin/apps/edit-html`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ html: '   ' }),
    });
    expect(empty.status).toBe(400);
  });
});

describe('.neon-aap 包预解析（上传前预览）', () => {
  function preview(dataBase64: string): Promise<{ status: number; body: Record<string, unknown> }> {
    return fetch(`${base}/api/admin/apps/package/preview`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
      body: JSON.stringify({ filename: 'pkg.neon-aap', dataBase64 }),
    }).then(async (r) => ({ status: r.status, body: (await r.json()) as Record<string, unknown> }));
  }

  it('返回 manifest 解析结果与签名状态，不创建应用、不落正式目录', async () => {
    const res = await preview(
      zipPkg({
        'manifest.json': JSON.stringify({ name: 'preview-pkg', display_name: '预览包', type: 'html', version: '1.0.0', capabilities: ['llm'], network: ['example.com'] }),
        'index.html': '<h1>hi</h1>',
      }).toString('base64'),
    );
    expect(res.status).toBe(200);
    expect(res.body.id).toBe('preview-pkg');
    expect(res.body.displayName).toBe('预览包');
    expect(res.body.signature).toBe('unsigned');
    expect(res.body.exists).toBe(false);
    expect(getDb().select().from(apps).where(eq(apps.id, 'preview-pkg')).get()).toBeUndefined();
    const dataRoot = path.dirname(appSiteDir('x'));
    expect(fs.readdirSync(dataRoot).filter((n) => n.startsWith('preview_tmp_'))).toHaveLength(0);
  });

  it('坏包 → 400', async () => {
    const res = await preview(Buffer.from('not a zip').toString('base64'));
    expect(res.status).toBe(400);
  });
});

describe('内网出站白名单（EGRESS_INTRANET_ALLOWLIST）', () => {
  it('解析：域名/IP/CIDR 混合条目', () => {
    const a = parseIntranetAllowlist('nas.local\n192.168.1.50, 10.0.0.0/8; HTTP://svc.internal/');
    expect(a.hosts.has('nas.local')).toBe(true);
    expect(a.hosts.has('192.168.1.50')).toBe(true);
    expect(a.hosts.has('svc.internal')).toBe(true);
    expect(ipInAllowCidr('10.1.2.3', a.cidrs)).toBe(true);
    expect(ipInAllowCidr('192.168.1.3', a.cidrs)).toBe(false);
    expect(parseIntranetAllowlist('').hosts.size).toBe(0);
  });

  it('闸门：默认拒绝内网目标；白名单命中即完全放行（管理员权威高于包声明）', () => {
    const allow = parseIntranetAllowlist('nas.local, 192.168.1.0/24');
    const manifest = ['nas.local', '192.168.1.50'];
    // 无白名单：IP 字面量/内网主机名拒绝
    expect(egressHostGate('192.168.1.50', manifest, parseIntranetAllowlist('')).ok).toBe(false);
    expect(egressHostGate('nas.local', manifest, parseIntranetAllowlist('')).ok).toBe(false);
    // 白名单命中 → 放行（IP 精确/CIDR 覆盖/主机名三种形态），无需 manifest 声明
    expect(egressHostGate('192.168.1.50', manifest, allow).ok).toBe(true);
    expect(egressHostGate('192.168.1.99', [], allow).ok).toBe(true);
    expect(egressHostGate('nas.local', [], allow).ok).toBe(true);
    // 未命中：公网域名不在 manifest → 照旧拒绝
    expect(egressHostGate('example.com', ['other.com'], allow).ok).toBe(false);
    // CIDR 覆盖范围外仍按内网拒绝
    expect(egressHostGate('192.168.2.1', ['192.168.2.1'], allow).ok).toBe(false);
  });
});

describe('托管应用健康探测（批：html/package 无 upstream 不再恒「异常」）', () => {
  it('html 应用探测记 ok；persistent 未拉起记 unknown；测试按钮对托管应用返回 ok', async () => {
    getDb().insert(apps).values({
      id: 'health-html', name: 'HtmlApp', visibility: 'public', kind: 'html', upstream: '',
      ownerUserId: ownerId, enabled: true, createdAt: Date.now(), updatedAt: Date.now(),
    }).run();
    getDb().insert(apps).values({
      id: 'health-sbx', name: 'SbxApp', visibility: 'private', kind: 'package', upstream: '',
      runtimeMode: 'persistent', ownerUserId: ownerId, enabled: true, createdAt: Date.now(), updatedAt: Date.now(),
    }).run();

    const { probeAll } = await import('../gateway/health.js');
    await probeAll();

    const rows = getDb().select().from(apps).all();
    expect(rows.find((r) => r.id === 'health-html')?.healthState).toBe('ok');
    expect(rows.find((r) => r.id === 'health-sbx')?.healthState).toBe('unknown');

    const test = await fetch(`${base}/api/admin/apps/health-html/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie: adminCookie },
    });
    expect(test.status).toBe(200);
    expect(((await test.json()) as { ok?: boolean }).ok).toBe(true);
  });
});

describe('登录 401 信息泄露收敛（P2-12）', () => {
  it('登录失败响应不含 failures/banned', async () => {
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'other', password: 'definitely-wrong' }),
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error?: Record<string, unknown> };
    expect(body.error && 'failures' in body.error).toBe(false);
    expect(body.error && 'banned' in body.error).toBe(false);
  });

  it('/api/health 匿名仅回 ok（version/uptime 移入 admin overview）', async () => {
    const anon = await fetch(`${base}/api/health`);
    const body = (await anon.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.version).toBeUndefined();
    expect(body.uptimeSec).toBeUndefined();

    const ov = await fetch(`${base}/api/admin/overview`, { headers: { cookie: adminCookie } });
    const ovBody = (await ov.json()) as { releaseVersion?: string; uptimeSec?: number };
    expect(ovBody.releaseVersion).toBeTruthy();
    expect(typeof ovBody.uptimeSec).toBe('number');
  });

  it('/api/dev/guide 匿名 401、登录可见', async () => {
    const anon = await fetch(`${base}/api/dev/guide`);
    expect(anon.status).toBe(401);
    const authed = await fetch(`${base}/api/dev/guide`, { headers: { cookie: otherCookie } });
    expect(authed.status).toBe(200);
  });
});

// ---------- 批三：正确性/并发/健壮性 ----------

describe('对账在途保护（批三①）', () => {
  it('预检占用期间重算/对账保留在途扣减；结算后与账本一致', () => {
    const uid = 7001;
    grantTokens(uid, 1000, 'seed', 1);
    precheck(uid, 100);
    expect(cachedBalance(uid)).toBe(900);
    // 结算循环重算：在途 100 不被抹掉
    expect(recomputeBalance(uid)).toBe(900);
    // 请求进行中管理员发放 → 重算仍保留在途扣减
    grantTokens(uid, 500, 'mid-flight', 1);
    expect(cachedBalance(uid)).toBe(1400);
    // 请求结束：实际 40，释放预估 100（补回差值 60），账本补记实际用量
    settleEstimate(uid, 100, 40);
    expect(cachedBalance(uid)).toBe(1460);
    appendLedger({ kind: 'usage', delta: -40, userId: uid, appId: 't', model: 'm' });
    expect(recomputeBalance(uid)).toBe(1460);
    expect(cachedBalance(uid)).toBe(1460);
  });
});

describe('settings secret 加密落盘（批三③）', () => {
  it('secret 配置密文入库、读取透明解密；非 secret 项仍明文', () => {
    setSetting('SMTP_PASS', 'supersecret-pass');
    const raw = getSqlite().prepare("SELECT value FROM settings WHERE key = 'SMTP_PASS'").get() as { value: string };
    expect(raw.value.startsWith('enc:')).toBe(true);
    expect(raw.value).not.toContain('supersecret-pass');
    expect(getSetting('SMTP_PASS')).toBe('supersecret-pass');

    setSetting('SITE_NAME', '明文名称站点');
    const raw2 = getSqlite().prepare("SELECT value FROM settings WHERE key = 'SITE_NAME'").get() as { value: string };
    expect(raw2.value).toBe('明文名称站点');
  });
});

describe('账号维度登录节流（批三⑤）', () => {
  it('同账号失败超阈值后：即使换正确密码也要求 PoW', async () => {
    // 清空失败计数：让阈值在本用例内从零累计（否则全局 IP 计数会提前触发 PoW，
    // 吞掉失败记录，账号维度计数不满 5）
    getSqlite().prepare('DELETE FROM login_attempts').run();
    const a = getDb().insert(users).values({ kind: 'local', username: 'acct1', role: 'user', createdAt: Date.now() }).run();
    await writeLocalCredentials(Number(a.lastInsertRowid), 'acct1-correct-pass');
    // 跨 IP 语义在单进程测试里退化为同 IP 连续失败：账号维度独立计数被验证
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.9.${i}.1` },
        body: JSON.stringify({ username: 'acct1', password: 'wrong-pass' }),
      });
      void r;
    }
    // 账号失败已达 5 次：正确密码也被 PoW 闸门拦截（TRUST_PROXY=false 时 XFF 无效，
    // 全部落在同一 IP；此处账号维度阈值与 IP 维度同达，无法单证账号维度——
    // 直接断言 needsPow 语义）
    const { needsPow, accountFailuresInWindow } = await import('../lib/security.js');
    expect(accountFailuresInWindow('local:acct1')).toBeGreaterThanOrEqual(5);
    expect(needsPow('203.0.113.77', 'local:acct1')).toBe(true); // 全新 IP 也要求 PoW
    expect(needsPow('203.0.113.77', 'local:nobody-else')).toBe(false);
    // 正确密码从全新 IP 登录 → 403 POW_REQUIRED（无 token）
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.77' },
      body: JSON.stringify({ username: 'acct1', password: 'acct1-correct-pass' }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error?: { code?: string } }).error?.code).toBe('POW_REQUIRED');
  });
});

describe('WS 握手 Origin 校验（生产评审 6.1① CSWSH）', () => {
  function upgrade(origin?: string): Promise<{ status?: number; upgraded: boolean }> {
    return new Promise((resolve, reject) => {
      const u = new URL(base);
      const req = http.request({
        host: u.hostname,
        port: u.port,
        path: '/app/wsapp-origin/ws',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          'Sec-WebSocket-Version': '13',
          ...(origin ? { Origin: origin } : {}),
        },
      });
      req.on('upgrade', (res, socket) => {
        socket.destroy();
        resolve({ status: res.statusCode, upgraded: true });
      });
      req.on('response', (res) => {
        res.resume();
        resolve({ status: res.statusCode, upgraded: false });
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('跨站 Origin 403；同源/无 Origin（非浏览器）放行到后续门禁', async () => {
    writeHtmlApp('wsapp-origin', '<h1>ws</h1>');
    getDb().insert(apps).values({
      id: 'wsapp-origin', name: 'WsApp', visibility: 'public', kind: 'html', upstream: '',
      ownerUserId: ownerId, createdAt: Date.now(), updatedAt: Date.now(),
    }).run();
    const evil = await upgrade('https://evil.example.com');
    expect(evil.upgraded).toBe(false);
    expect(evil.status).toBe(403);
    // 通过 Origin 关后走到应用形态判断：html 应用不支持 WS → 404
    const sameOrigin = await upgrade(new URL(base).origin);
    expect(sameOrigin.status).toBe(404);
    const noOrigin = await upgrade();
    expect(noOrigin.status).toBe(404);
  });
});

describe('zip 解压上限（生产评审 6.1② zip 炸弹）', () => {
  it('条目数超 2000 整包拒绝且目录清理', () => {
    const zip = new AdmZip();
    for (let i = 0; i < 2001; i++) zip.addFile(`d/${i}.txt`, Buffer.from('x'));
    expect(() => storePackageFiles('ziplim-entries', zip.toBuffer())).toThrow(/条目数超过上限/);
    expect(fs.existsSync(appSiteDir('ziplim-entries'))).toBe(false);
  });

  it('单条目声明解压体积超 100MB：不解压直接拒绝', () => {
    const zip = new AdmZip();
    zip.addFile('blob.bin', Buffer.alloc(101 * 1024 * 1024, 0x61));
    expect(() => storePackageFiles('ziplim-declared', zip.toBuffer())).toThrow(/解压后总大小/);
    expect(fs.existsSync(appSiteDir('ziplim-declared'))).toBe(false);
  });

  it('逐条声明合规但累计解压超限：按实际字节数兜底拒绝', () => {
    const zip = new AdmZip();
    for (let i = 0; i < 30; i++) zip.addFile(`p/${i}.bin`, Buffer.alloc(4 * 1024 * 1024, 0x61));
    expect(() => storePackageFiles('ziplim-cumulative', zip.toBuffer())).toThrow(/解压后总大小/);
  }, 60_000);

  it('正常小包不受影响', () => {
    const zip = new AdmZip();
    zip.addFile('manifest.json', Buffer.from(JSON.stringify({ name: 'ziplim-ok', type: 'html' })));
    zip.addFile('index.html', Buffer.from('<h1>ok</h1>'));
    const r = storePackageFiles('ziplim-ok', zip.toBuffer());
    expect(r.files).toBe(2);
  });
});

describe('上传限频与磁盘水位（生产评审 6.2①）', () => {
  it('数据卷水位超限时上传 503 DISK_ALMOST_FULL；恢复后正常', async () => {
    setSetting('UPLOAD_MIN_FREE_MB', String(10 ** 9)); // 必然高于真实剩余空间
    const res = await fetch(`${base}/api/apps/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: ownerCookie, origin: base },
      body: JSON.stringify({
        filename: 'w.zip',
        dataBase64: Buffer.from(zipPkg({ 'manifest.json': JSON.stringify({ name: 'wm-app', type: 'html' }), 'index.html': '<h1>w</h1>' })).toString('base64'),
      }),
    });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error?: { code?: string } }).error?.code).toBe('DISK_ALMOST_FULL');
    setSetting('UPLOAD_MIN_FREE_MB', '512');
  });

  it('同用户每日第 21 次上传 429 UPLOAD_RATE_LIMITED（默认 20/天）', async () => {
    const b64 = Buffer.from(zipPkg({ 'manifest.json': JSON.stringify({ name: 'rate-app', type: 'html' }), 'index.html': '<h1>r</h1>' })).toString('base64');
    let lastStatus = 0;
    let lastCode = '';
    for (let i = 0; i < 21; i++) {
      const res = await fetch(`${base}/api/apps/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: otherCookie, origin: base },
        body: JSON.stringify({ filename: 'r.zip', dataBase64: b64 }),
      });
      lastStatus = res.status;
      if (res.status !== 200) lastCode = ((await res.json()) as { error?: { code?: string } }).error?.code ?? '';
    }
    expect(lastStatus).toBe(429);
    expect(lastCode).toBe('UPLOAD_RATE_LIMITED');
  });
});

describe('验证码条件消费（生产评审 6.3.1 纵深）', () => {
  it('成功消费后同码复验被拒（条件 UPDATE）', async () => {
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => {
      logs.push(a.map(String).join(' '));
    };
    try {
      await issueCode('email', 'once-a@test.local', 'register', '127.0.0.1');
    } finally {
      console.log = orig;
    }
    const line = logs.find((l) => l.includes('once-a@test.local') && l.includes('code='));
    const code = /code=(\d{6})/.exec(line ?? '')?.[1];
    expect(code).toBeTruthy();
    expect(verifyCode('email', 'once-a@test.local', 'register', code!).ok).toBe(true);
    const second = verifyCode('email', 'once-a@test.local', 'register', code!);
    expect(second.ok).toBe(false);
  });
});
