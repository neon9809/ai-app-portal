import http from 'node:http';
import net from 'node:net';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { generate as totpGenerate } from 'otplib';

/**
 * E2E 全局装配：
 *  - mock 上游应用（9912：HTML 标记页 + JSON 回显）
 *  - 门户服务（9910：tsx 起真实 server，临时数据目录，生产 web 构建产物）
 *  - 预置：初始管理员（已知密码）→ 登录 → 创建 demo 应用 → 开放注册 → 预置普通/v0.3 测试账号
 *    （P1-6 强制流程门禁后，管理端点须先走完 改密+绑 MFA 的强制流程；
 *     配置完成后直写 DB 把 admin 还原为初始态，F3 仍验收首启向导 UI）
 */

export const PORTAL_PORT = 9910;
export const PORTAL = `http://127.0.0.1:${PORTAL_PORT}`;
export const UPSTREAM = 'http://127.0.0.1:9912'; // 避开本地体验用的 9911
export const INIT_ADMIN_PASSWORD = 'e2e-init-password';
export const ADMIN_NEW_PASSWORD = 'e2e-new-password-123';
/** 预置普通用户（mustChangePassword=1）：验收「普通用户不强制绑 MFA」回归。
 *  密码用常量显式传入（worker 进程读不到 setup 进程的模块状态） */
export const NORMAL_USERNAME = 'e2e-normal';
export const NORMAL_INIT_PASSWORD = 'e2e-normal-init-password';
/** 预置 v0.3 专用账号（与 M1 用例隔离，避免 TOTP 窗口互等且支持单文件直跑） */
export const V03_USER_USERNAME = 'e2e-v03-user';
export const V03_USER_PASSWORD = 'e2e-v03-user-password-123';
export const V03_ADMIN_USERNAME = 'e2e-v03-admin';
export const V03_ADMIN_PASSWORD = 'e2e-v03-admin-password-123';

const RUN_DIR = path.join(__dirname, '.run');
const SERVER_LOG = path.join(RUN_DIR, 'server.log');
const PID_FILE = path.join(RUN_DIR, 'server.pid');
const V03_ADMIN_STATE_FILE = path.join(RUN_DIR, 'v03-admin.json');

let portal: ChildProcess | null = null;
let upstream: http.Server | null = null;

function isPortInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    sock.setTimeout(500);
    sock.once('connect', () => {
      sock.destroy();
      resolve(true);
    });
    sock.once('timeout', () => {
      sock.destroy();
      resolve(false);
    });
    sock.once('error', () => {
      sock.destroy();
      resolve(false);
    });
  });
}

async function waitPortClosed(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isPortInUse(port))) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return !(await isPortInUse(port));
}

function killProcessOrGroup(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(-pid, signal);
    return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return;
    if (code !== 'EPERM') {
      console.warn(`[e2e] kill(-${pid}, ${signal}) 失败，尝试单进程信号:`, err);
    }
  }
  try {
    process.kill(pid, signal);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') {
      console.warn(`[e2e] kill(${pid}, ${signal}) 失败:`, err);
    }
  }
}

function findListeningPids(port: number): number[] {
  const pids = new Set<number>();
  try {
    const out = execFileSync('lsof', [`-tiTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    for (const line of out.split(/\s+/)) {
      const n = Number(line.trim());
      if (Number.isInteger(n) && n > 1 && n !== process.pid) pids.add(n);
    }
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { status?: number };
    // status === 1 表示无匹配进程；ENOENT 表示系统未装 lsof
    if (e.code !== 'ENOENT' && e.status !== 1) {
      console.warn(`[e2e] lsof 查询端口 ${port} 失败:`, e.message);
    }
  }
  if (pids.size > 0) return [...pids];

  // 无 lsof 时按实际 tsx/node 命令行兜底（仅在端口确认仍被占用时调用）
  try {
    const out = execFileSync('pgrep', ['-f', 'src/server\\.ts'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    for (const line of out.split(/\s+/)) {
      const n = Number(line.trim());
      if (Number.isInteger(n) && n > 1 && n !== process.pid) pids.add(n);
    }
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { status?: number };
    if (e.code !== 'ENOENT' && e.status !== 1) {
      console.warn('[e2e] pgrep 查找残留 server.ts 失败:', e.message);
    }
  }
  return [...pids];
}

async function stopPortalProcesses(knownPid?: number | null): Promise<void> {
  const pidsToStop = new Set<number>();
  if (knownPid && knownPid > 1) pidsToStop.add(knownPid);
  if (fs.existsSync(PID_FILE)) {
    try {
      const saved = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
      if (Number.isInteger(saved) && saved > 1) pidsToStop.add(saved);
    } catch (err) {
      console.warn('[e2e] 读取 server.pid 失败:', err);
    }
    fs.rmSync(PID_FILE, { force: true });
  }

  for (const pid of pidsToStop) killProcessOrGroup(pid, 'SIGTERM');
  if (await waitPortClosed(PORTAL_PORT, 2500)) return;

  // 端口仍被占用：按端口监听 PID 补发 SIGTERM，再升级 SIGKILL
  const lingering = findListeningPids(PORTAL_PORT);
  for (const pid of [...pidsToStop, ...lingering]) killProcessOrGroup(pid, 'SIGTERM');
  if (await waitPortClosed(PORTAL_PORT, 2000)) return;

  for (const pid of [...pidsToStop, ...findListeningPids(PORTAL_PORT)]) killProcessOrGroup(pid, 'SIGKILL');
  if (!(await waitPortClosed(PORTAL_PORT, 3000))) {
    throw new Error(`[e2e] 端口 ${PORTAL_PORT} 仍被占用，清理残留进程失败`);
  }
}

export async function setup(): Promise<void> {
  fs.mkdirSync(RUN_DIR, { recursive: true });
  // 先确认清掉残留的旧服务进程并等待 9910 端口释放，再重建数据目录（确保套件可连续重入）
  await stopPortalProcesses();
  const dataDir = path.join(RUN_DIR, 'data');
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(SERVER_LOG, '');

  // mock 上游应用
  upstream = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (url.startsWith('/api/echo')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ url, headers: req.headers }));
      return;
    }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(
      `<!doctype html><html><head><title>demo</title></head>` +
        `<body><h1 id="upstream-marker">DEMO-UPSTREAM-OK</h1>` +
        `<p>url=${url}</p></body></html>`,
    );
  });
  await new Promise<void>((r) => upstream!.listen(9912, '127.0.0.1', r));

  // 门户服务（tsx 直跑，独立进程组 detached:true 便于 teardown 整组回收）
  const serverDir = path.join(__dirname, '../apps/server');
  portal = spawn('npx', ['tsx', 'src/server.ts'], {
    cwd: serverDir,
    env: {
      ...process.env,
      PORT: String(PORTAL_PORT),
      DATA_DIR: dataDir,
      WEB_DIST: path.join(__dirname, '../apps/web/dist'),
      ADMIN_INITIAL_PASSWORD: INIT_ADMIN_PASSWORD,
      ADMIN_USERNAME: 'admin',
    },
    stdio: ['ignore', fs.openSync(SERVER_LOG, 'a'), fs.openSync(SERVER_LOG, 'a')],
    detached: true,
  });
  if (portal.pid) {
    fs.writeFileSync(PID_FILE, String(portal.pid), 'utf8');
  }
  await waitHealthy(`${PORTAL}/api/health`, 30_000);

  // 预置数据：登录初始管理员 → 开放注册 → 接入 demo 应用
  const login = await fetch(`${PORTAL}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: PORTAL },
    body: JSON.stringify({ username: 'admin', password: INIT_ADMIN_PASSWORD }),
  });
  if (!login.ok) throw new Error(`初始管理员登录失败: ${login.status}`);
  const cookie = (login.headers.getSetCookie().find((c) => c.startsWith('aap_sid=')) ?? '').split(';')[0];

  // 记录初始 admin 行（用于配置后还原初始态，F3 继续验收首启向导）。
  // better-sqlite3 须从 server 的 node_modules 解析（pnpm 严格布局），故 cwd 指向 apps/server。
  const dbPath = path.join(dataDir, 'app.db');
  const runDb = (script: string, ...args: string[]): string =>
    execFileSync('node', ['-e', script, dbPath, ...args], { cwd: path.join(__dirname, '../apps/server') }).toString();
  const pristine = JSON.parse(
    runDb(
      "const D=require('better-sqlite3');const db=new D(process.argv[1],{readonly:true});" +
        "const u=db.prepare('SELECT * FROM users WHERE username=?').get('admin');" +
        "const c=db.prepare('SELECT password_hash FROM local_credentials WHERE user_id=?').get(u.id);" +
        "console.log(JSON.stringify({...u,__password_hash:c.password_hash}))",
    ),
  ) as Record<string, unknown> & { __password_hash: string };

  // 强制流程门禁（P1-6）：改密 → 步升 → 绑 TOTP，之后管理端点才放行
  const cp = await api('POST', '/api/auth/change-password', { currentPassword: INIT_ADMIN_PASSWORD, newPassword: ADMIN_NEW_PASSWORD }, cookie);
  if (cp.status !== 200) throw new Error(`改密失败: ${JSON.stringify(cp.body)}`);
  const su = await api('POST', '/api/auth/step-up/password', { password: ADMIN_NEW_PASSWORD }, cookie);
  if (su.status !== 200) throw new Error(`步升失败: ${JSON.stringify(su.body)}`);
  const enroll = await api('POST', '/api/auth/mfa/totp/enroll', undefined, cookie);
  const secret = (enroll.body as { secret?: string }).secret;
  if (!secret) throw new Error(`MFA enroll 失败: ${JSON.stringify(enroll.body)}`);
  const confirm = await api('POST', '/api/auth/mfa/totp/confirm', { token: await totpGenerate({ secret }) }, cookie);
  if (confirm.status !== 200) throw new Error(`MFA confirm 失败: ${JSON.stringify(confirm.body)}`);

  const settings = await api('PUT', '/api/admin/settings', { REGISTRATION_MODE: 'open' }, cookie);
  if (settings.status >= 300) throw new Error(`开放注册失败: ${JSON.stringify(settings.body)}`);
  const app = await api(
    'POST',
    '/api/admin/apps',
    {
      id: 'demo',
      name: '演示应用',
      description: 'E2E 样例：验证网关与卡片墙',
      category: '演示',
      upstream: UPSTREAM,
      visibility: 'public',
      passUser: true,
    },
    cookie,
  );
  if (app.status >= 300) throw new Error(`demo 应用创建失败: ${JSON.stringify(app.body)}`);

  // 预置普通用户（mustChangePassword=1）
  const user = await api(
    'POST',
    '/api/admin/users',
    { username: NORMAL_USERNAME, name: 'E2E 普通用户', password: NORMAL_INIT_PASSWORD },
    cookie,
  );
  if (user.status >= 300) throw new Error(`普通用户创建失败: ${JSON.stringify(user.body)}`);

  // 预置 v0.3 专用普通用户（免首次改密，供 v03.spec.ts 验证 MCP 直推与一键回滚）
  const v03User = await api(
    'POST',
    '/api/admin/users',
    { username: V03_USER_USERNAME, name: 'E2E V03 用户', password: V03_USER_PASSWORD },
    cookie,
  );
  if (v03User.status >= 300) throw new Error(`v03 用户创建失败: ${JSON.stringify(v03User.body)}`);
  runDb(
    "const D=require('better-sqlite3');const db=new D(process.argv[1]);" +
      "db.prepare('UPDATE users SET must_change_password=0 WHERE username=?').run(process.argv[2]);",
    V03_USER_USERNAME,
  );

  // 预置 v0.3 专用管理员（已完成改密+TOTP，供 v03.spec.ts 验证热备面板且不与 m1 admin 争抢 TOTP 窗口）
  const v03AdminInit = 'e2e-v03-admin-init';
  const v03Admin = await api(
    'POST',
    '/api/admin/users',
    { username: V03_ADMIN_USERNAME, name: 'E2E V03 管理员', password: v03AdminInit, role: 'admin' },
    cookie,
  );
  if (v03Admin.status >= 300) throw new Error(`v03 管理员创建失败: ${JSON.stringify(v03Admin.body)}`);
  const v03Login = await fetch(`${PORTAL}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: PORTAL },
    body: JSON.stringify({ username: V03_ADMIN_USERNAME, password: v03AdminInit }),
  });
  if (!v03Login.ok) throw new Error(`v03 管理员登录失败: ${v03Login.status}`);
  const v03Cookie = (v03Login.headers.getSetCookie().find((c) => c.startsWith('aap_sid=')) ?? '').split(';')[0];
  const v03Cp = await api('POST', '/api/auth/change-password', { currentPassword: v03AdminInit, newPassword: V03_ADMIN_PASSWORD }, v03Cookie);
  if (v03Cp.status !== 200) throw new Error(`v03 管理员改密失败: ${JSON.stringify(v03Cp.body)}`);
  const v03Su = await api('POST', '/api/auth/step-up/password', { password: V03_ADMIN_PASSWORD }, v03Cookie);
  if (v03Su.status !== 200) throw new Error(`v03 管理员步升失败: ${JSON.stringify(v03Su.body)}`);
  const v03Enroll = await api('POST', '/api/auth/mfa/totp/enroll', undefined, v03Cookie);
  const v03Secret = (v03Enroll.body as { secret?: string }).secret;
  if (!v03Secret) throw new Error(`v03 管理员 MFA enroll 失败: ${JSON.stringify(v03Enroll.body)}`);
  const confirmWin = Math.floor(Date.now() / 1000 / 30);
  const v03Confirm = await api(
    'POST',
    '/api/auth/mfa/totp/confirm',
    { token: await totpGenerate({ secret: v03Secret, epoch: confirmWin * 30 }) },
    v03Cookie,
  );
  if (v03Confirm.status !== 200) throw new Error(`v03 管理员 MFA confirm 失败: ${JSON.stringify(v03Confirm.body)}`);
  fs.writeFileSync(V03_ADMIN_STATE_FILE, JSON.stringify({ secret: v03Secret, lastUsedWindow: confirmWin }), 'utf8');

  // 还原 admin 初始态：原 users 行 + 原密码哈希，清除 setup 期间产生的 TOTP/恢复码
  {
    const { __password_hash, ...userRow } = pristine;
    const cols = Object.keys(userRow);
    runDb(
      "const D=require('better-sqlite3');const db=new D(process.argv[1]);" +
        `db.prepare('UPDATE users SET ${cols.map((c) => `${c}=@${c}`).join(', ')} WHERE username=@un').run(JSON.parse(process.argv[2]));` +
        "db.prepare('DELETE FROM totp_secrets WHERE user_id=(SELECT id FROM users WHERE username=?)').run('admin');" +
        "db.prepare('DELETE FROM recovery_codes WHERE user_id=(SELECT id FROM users WHERE username=?)').run('admin');" +
        "db.prepare('UPDATE local_credentials SET password_hash=? WHERE user_id=(SELECT id FROM users WHERE username=?)').run(process.argv[3],'admin');",
      JSON.stringify({ ...userRow, un: 'admin' }),
      __password_hash as string,
    );
  }
}

export async function teardown(): Promise<void> {
  await stopPortalProcesses(portal?.pid ?? null);
  portal = null;
  if (upstream) {
    await new Promise<void>((resolve) => upstream!.close(() => resolve()));
    upstream = null;
  }
}

export function readV03AdminTotp(): { secret: string; lastUsedWindow: number } {
  return JSON.parse(fs.readFileSync(V03_ADMIN_STATE_FILE, 'utf8')) as { secret: string; lastUsedWindow: number };
}

async function api(
  method: string,
  p: string,
  json: unknown,
  cookie?: string,
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${PORTAL}${p}`, {
    method,
    headers: { 'content-type': 'application/json', origin: PORTAL, ...(cookie ? { cookie } : {}) },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function waitHealthy(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      /* not yet */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`服务未就绪: ${url}（日志: ${SERVER_LOG}）`);
}

/** 从服务端日志提取最新验证码（未配置 SMTP 的日志兜底通道） */
export function latestCodeFromLog(): string {
  const text = fs.readFileSync(SERVER_LOG, 'utf8');
  const matches = [...text.matchAll(/code=(\d{6})/g)];
  const last = matches[matches.length - 1];
  if (!last) throw new Error('日志中无验证码');
  return last[1]!;
}
