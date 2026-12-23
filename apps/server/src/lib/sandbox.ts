/**
 * .neon-aap Python 沙箱运行管理器（M4，G2）：
 *  - invoked：每次执行拉起子进程（python3 runner.py），stdin JSON / stdout JSON，超时强杀
 *  - persistent：首次访问拉起长驻进程（注入 PORT），空闲回收、崩溃重启一次
 * 隔离现状：SDK 出网的受控通道 = 平台 egress 代理（白名单/IP 黑名单逐跳校验，
 * 见 routes/aap.ts）。注意：**进程级隔离（禁直连网络、CPU/内存限额、ns/cgroups）
 * 尚未实装**——包代码仍可自行出网、读取同用户可访问的文件系统，因此第三方包
 * 必须先经审核流（G3）再放开可见性；完整隔离按 PRD G2 在容器形态补齐。
 * 子进程环境变量走白名单（见 SANDBOX_ENV_KEYS），宿主敏感配置不进沙箱。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { config } from '../config/index.js';
import { getDb } from '../db/index.js';
import { apps, users } from '../db/schema.js';
import { appCurrentCodeDir } from '../gateway/staticApp.js';
import { appDataDir, appDbPath, appStorageDir, ensureAppDataDir } from './appReleases.js';
import { signIdentity } from '../gateway/identity.js';
import type { SessionUser } from '../types.js';
import { getAppLlmProvision } from './llm.js';
import { getSetting, getSettingInt } from './settings.js';
import { HttpError } from './httpError.js';
import { envValues as appEnvValues } from './appEnv.js';
import { pyDepsDir } from './pydeps.js';

const PYTHON_BIN = process.env.PYTHON_BIN || 'python3';
// src/lib → 根目录需上溯 4 级；Docker 内可用 AAP_RUNNER 覆盖为 /out/aap-sdk/...
const REPO_ROOT = path.resolve(path.dirname(decodeURIComponent(new URL(import.meta.url).pathname)), '../../../../');
const RUNNER = process.env.AAP_RUNNER || path.join(REPO_ROOT, 'packages', 'aap-sdk', 'aap_runtime', 'runner.py');
const SDK_ROOT = path.resolve(path.dirname(RUNNER), '..');

/**
 * 沙箱子进程环境白名单：只传 Python 运行所需的最小集合，绝不整体继承
 * process.env（否则 DATABASE_URL、密钥路径等宿主配置会泄露给包代码）。
 * 代理变量放行：部署侧若配置了 egress 代理可继续生效。
 */
const SANDBOX_ENV_KEYS = [
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'PYTHONUNBUFFERED',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
];

// ---------- bubblewrap + prlimit 沙箱文件系统与资源硬隔离（#22） ----------

let probedIsolation: { bwrap: boolean; prlimit: boolean } | null = null;

function probeIsolation(): { bwrap: boolean; prlimit: boolean } {
  if (probedIsolation) return probedIsolation;
  let bwrap = false;
  let prlimit = false;
  if (process.platform === 'linux') {
    try {
      const r = spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-pid', '--die-with-parent', '--', '/bin/true'], {
        timeout: 2000,
        stdio: 'ignore',
      });
      bwrap = r.status === 0;
    } catch {
      bwrap = false;
    }
    try {
      const p = spawnSync('prlimit', ['--version'], { timeout: 1000, stdio: 'ignore' });
      prlimit = p.status === 0;
    } catch {
      prlimit = false;
    }
  }
  probedIsolation = { bwrap, prlimit };
  return probedIsolation;
}

export function sandboxIsolationStatus(): { mode: string; bwrap: boolean; prlimit: boolean; active: boolean } {
  const mode = (process.env.SANDBOX_BWRAP || 'auto').trim().toLowerCase();
  const p = probeIsolation();
  const active = mode === 'off' ? false : mode === 'on' ? p.bwrap : p.bwrap;
  return { mode, bwrap: p.bwrap, prlimit: p.prlimit, active };
}

/** 构造沙箱启动命令：Linux 且 bwrap 可用时隔离挂载命名空间（仅挂载只读系统/代码与本应用 appdata） */
export function buildSandboxedCommand(
  appId: string,
  codeDir: string,
  dataDir: string,
  pyArgs: string[],
): { command: string; args: string[]; isolated: boolean } {
  const mode = (process.env.SANDBOX_BWRAP || 'auto').trim().toLowerCase();
  const iso = probeIsolation();
  if (mode === 'on' && !iso.bwrap) {
    throw new Error('SANDBOX_BWRAP=on 但当前环境无法使用 bubblewrap（请检查是否安装 bwrap 及容器 userns 权限）');
  }
  const useBwrap = mode !== 'off' && iso.bwrap;
  if (!useBwrap) {
    return { command: PYTHON_BIN, args: pyArgs, isolated: false };
  }

  const bwrapArgs: string[] = ['--die-with-parent', '--unshare-pid', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'];
  const roCandidates = [
    '/usr',
    '/lib',
    '/lib64',
    '/bin',
    '/sbin',
    '/etc/ssl',
    '/etc/ca-certificates',
    '/etc/resolv.conf',
    '/etc/hosts',
    '/etc/passwd',
    '/etc/group',
    '/etc/alternatives',
  ];
  for (const p of roCandidates) {
    if (fs.existsSync(p)) {
      bwrapArgs.push('--ro-bind', p, p);
    }
  }
  // 只读挂载 aap-sdk 与可选预置 Python 框架目录
  const realSdk = fs.existsSync(SDK_ROOT) ? fs.realpathSync(SDK_ROOT) : SDK_ROOT;
  bwrapArgs.push('--ro-bind', realSdk, realSdk);
  if (realSdk !== SDK_ROOT) bwrapArgs.push('--ro-bind', realSdk, SDK_ROOT);
  const preinstalled = process.env.AAP_PREINSTALLED_PYTHONPATH;
  if (preinstalled && fs.existsSync(preinstalled)) {
    bwrapArgs.push('--ro-bind', preinstalled, preinstalled);
  }
  // 只读挂载本应用当前版本代码目录；可读写挂载仅本应用的 appdata/<appId>
  const realCode = fs.existsSync(codeDir) ? fs.realpathSync(codeDir) : codeDir;
  bwrapArgs.push('--ro-bind', realCode, realCode);
  if (realCode !== codeDir) bwrapArgs.push('--ro-bind', realCode, codeDir);
  const realData = fs.existsSync(dataDir) ? fs.realpathSync(dataDir) : dataDir;
  bwrapArgs.push('--bind', realData, realData);
  if (realData !== dataDir) bwrapArgs.push('--bind', realData, dataDir);
  bwrapArgs.push('--chdir', codeDir, '--');

  const innerCmd: string[] = [];
  if (iso.prlimit) {
    const maxMemMb = Math.max(256, Number(process.env.SANDBOX_MAX_MEM_MB || 1024) || 1024);
    const maxBytes = maxMemMb * 1024 * 1024;
    innerCmd.push('prlimit', `--as=${maxBytes}`, '--nproc=64', '--');
  }
  innerCmd.push(PYTHON_BIN, ...pyArgs);
  return { command: 'bwrap', args: [...bwrapArgs, ...innerCmd], isolated: true };
}

export function packageEntryPath(appId: string, entry: string): string {
  const root = appCurrentCodeDir(appId);
  const abs = path.resolve(root, entry || 'mod.py');
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    // 上传时 validateManifest 已拒越界 entry；此处为纵深兜底（防历史包/绕过路径）
    throw new Error(`manifest.entry 越出包目录: ${entry}`);
  }
  return abs;
}

/**
 * 沙箱回连平台的端口（明文 HTTP 环回）。请求经 HTTP 监听到达时 localPort 即
 * 真实口（测试用 0 号随机端口也不失准）；经 TLS 监听（httpsPort）到达时
 * localPort 是 TLS 口，明文打过去必断（第二轮渗透 NEW-2，invoked 沙箱
 * aap.llm.chat/egress 全挂）——此时回落 config.port（生产 HTTP 监听口）。
 */
export function loopbackPlatformPort(
  localPort: number | undefined,
  cfg: { port: number; httpsPort: number },
): number {
  if (localPort != null && localPort !== cfg.httpsPort) return localPort;
  return cfg.port;
}

/**
 * 可选降权：容器形态可设 SANDBOX_UID / SANDBOX_GID，让沙箱 Python 进程以
 * 预建的非特权用户运行（需保证 DATA_DIR/appdata 对该 uid 可写）。
 * 未设置时不传 uid/gid（跟随宿主进程），开发机默认行为不变。
 */
function sandboxSpawnUser(): { uid?: number; gid?: number } {
  const out: { uid?: number; gid?: number } = {};
  const uid = Number(process.env.SANDBOX_UID);
  const gid = Number(process.env.SANDBOX_GID);
  if (Number.isInteger(uid) && uid > 0) out.uid = uid;
  if (Number.isInteger(gid) && gid > 0) out.gid = gid;
  return out;
}

export function baseEnv(appId: string, extra: Record<string, string> = {}): Record<string, string> {
  ensureAppDataDir(appId);
  const provision = getAppLlmProvision(appId);
  const env: Record<string, string> = {};
  for (const k of SANDBOX_ENV_KEYS) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  // passUser 应用本地验签密钥（app-develop.skill §三：应用可自行校验代理注入的
  // x-aap-identity 头按用户隔离数据）。AAP_ 前缀保留名上传时已拒声明，包覆盖不了；
  // 轮换/开关 passUser 后由管理端 stopPersistentFor/stopAllPersistent 触发重启生效。
  const passUser = getDb()
    .select({ passUser: apps.passUser })
    .from(apps)
    .where(eq(apps.id, appId))
    .get()?.passUser;
  const signSecret = passUser ? getSetting('AAP_SIGN_SECRET') : null;
  // 包第三方依赖（声明制 v0.2.6，上传时装入当前版本 .deps）+ native/FPK 启动自检补装的
  // 预置框架目录（AAP_PREINSTALLED_PYTHONPATH，start.sh 导出）：包进程 sys.path 前置
  const preinstalled = process.env.AAP_PREINSTALLED_PYTHONPATH;
  const pythonPath = [preinstalled, pyDepsDir(appId)].filter(Boolean).join(path.delimiter);
  return {
    ...env,
    AAP_APP_ID: appId,
    AAP_PLATFORM: `http://127.0.0.1:${config.port}`,
    ...(provision ? { AAP_TOKEN: provision.token } : {}),
    ...(signSecret ? { AAP_SIGN_SECRET: signSecret } : {}),
    PYTHONPATH: pythonPath,
    AAP_PACKAGE_DIR: appCurrentCodeDir(appId),
    AAP_DB_PATH: appDbPath(appId),
    AAP_STORAGE_DIR: appStorageDir(appId),
    // 包声明的环境变量/机密（manifest.env，app_env_vars 解密；保留名已在上传时拒声明，
    // 覆盖不了上面的平台键。放 extra 之前：平台键优先级恒高于包声明）
    ...appEnvValues(appId),
    ...extra,
  };
}

/**
 * 运行用户签名身份（M4 出口标准：沙箱内 LLM 调用计入调用者）。
 * runner 经 AAP_IDENTITY_PAYLOAD/SIG 回传 x-aap-identity*，/api/aap/llm/chat
 * 验签归因 → 网关预检按用户余额拦截与扣费。invoked：归因到发起执行的用户
 * （10 分钟 TTL 覆盖 30s 执行窗口绰绰有余）；persistent 为多用户长驻，
 * 归因走代理逐请求注入的身份头（见 proxyToSandbox），不放进程环境。
 */
export function identityEnv(appId: string, userId: number | null): Record<string, string> {
  if (userId === null) return {};
  const u = getDb().select().from(users).where(eq(users.id, userId)).get();
  if (!u) return {};
  const su: SessionUser = {
    id: u.id,
    kind: u.kind === 'oidc' ? 'oidc' : 'local',
    subject: u.kind === 'oidc' ? `oidc:${u.email ?? u.id}` : `local:${u.username ?? u.id}`,
    username: u.username,
    email: u.email,
    phone: u.phone,
    name: u.name || u.username || `用户${u.id}`,
    role: u.role === 'admin' ? 'admin' : 'user',
    status: u.status,
    sessionId: 'aap-sandbox',
    authState: 'full',
    stepUpUntil: null,
    plan: u.plan === 'member' ? 'member' : 'free',
    mfaEnabled: Boolean(u.mfaEnabled),
    mustChangePassword: Boolean(u.mustChangePassword),
  };
  const idn = signIdentity(su, appId);
  if (!idn) return {};
  return { AAP_IDENTITY_PAYLOAD: idn.payload, AAP_IDENTITY_SIG: idn.sig };
}

// ---------- invoked ----------

export interface InvokedResult {
  status: 'ok' | 'error' | 'timeout';
  result?: unknown;
  error?: string;
  logs: string;
  durationMs: number;
}

function runInvokedOnce(
  appId: string,
  entry: string,
  input: unknown,
  opts: { userId: number | null; timeoutMs?: number; platformBase?: string },
): Promise<InvokedResult> {
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? 30_000;
  return new Promise((resolve) => {
    const codeDir = appCurrentCodeDir(appId);
    const dataDir = ensureAppDataDir(appId);
    const cmd = buildSandboxedCommand(appId, codeDir, dataDir, [RUNNER, 'run']);
    const child = spawn(cmd.command, cmd.args, {
      cwd: codeDir,
      env: baseEnv(appId, {
        AAP_MODE: 'run',
        AAP_MOD_PATH: packageEntryPath(appId, entry),
        AAP_RUN_ID: randomId(),
        AAP_USER_ID: opts.userId !== null ? String(opts.userId) : '',
        AAP_DEBUG: '0',
        ...(opts.platformBase ? { AAP_PLATFORM: opts.platformBase } : {}),
        ...identityEnv(appId, opts.userId),
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
      ...sandboxSpawnUser(),
    });

    // 输出捕获上限：包内死循环 print 不再无限吃内存（超出部分丢弃）
    const MAX_CAPTURE = 512 * 1024;
    let stdout = '';
    let logs = '';
    let done = false;
    child.stdout.on('data', (c: Buffer) => {
      if (stdout.length < MAX_CAPTURE) stdout += c.toString('utf8').slice(0, MAX_CAPTURE - stdout.length);
    });
    child.stderr.on('data', (c: Buffer) => {
      if (logs.length < MAX_CAPTURE) logs += c.toString('utf8').slice(0, MAX_CAPTURE - logs.length);
    });
    const finish = (r: InvokedResult) => {
      if (done) return;
      done = true;
      r.logs = logs.slice(-8_000);
      r.durationMs = Date.now() - started;
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已退出 */
      }
      resolve(r);
    };
    const killer = setTimeout(() => finish({ status: 'timeout', logs, durationMs: Date.now() - started }), timeoutMs);

    child.on('error', (err) => {
      clearTimeout(killer);
      // 全量进服务端日志；对外只给状态（err.message 含容器内路径，防泄露）
      console.error(`[sandbox] invoked 进程启动失败 (${appId}):`, err.message);
      finish({ status: 'error', error: '沙箱进程启动失败（运行时不可用）', logs, durationMs: Date.now() - started });
    });
    child.on('close', (code) => {
      clearTimeout(killer);
      if (code === 0) {
        try {
          // stdout 可能多行（包内 print），取最后一行合法 JSON
          const lines = stdout.trim().split('\n');
          finish({ status: 'ok', result: JSON.parse(lines[lines.length - 1] ?? 'null'), logs, durationMs: Date.now() - started });
        } catch {
          finish({ status: 'error', error: '输出不是合法 JSON（包内请不要 print 非 JSON 内容）', logs, durationMs: Date.now() - started });
        }
      } else {
        const errLine = logs.trim().split('\n').filter((l) => !l.startsWith('{')).pop();
        finish({
          status: 'error',
          error: errLine?.slice(0, 500) || `进程退出码 ${code}`,
          logs,
          durationMs: Date.now() - started,
        });
      }
    });

    child.stdin.write(JSON.stringify({ input: input ?? {} }));
    child.stdin.end();
  });
}

function randomId(): string {
  return Math.random().toString(36).slice(2, 10);
}

// ---------- 全局并发闸（防进程炸弹：每次执行一个 Python 进程，必须限流） ----------

let activeRuns = 0;
const runQueue: Array<() => void> = [];
const MAX_QUEUE = 64;

function sandboxMaxConcurrent(): number {
  return Math.max(1, getSettingInt('SANDBOX_MAX_CONCURRENT_RUNS', 8));
}

/** 取一个执行槽位；超出上限时 FIFO 排队。返回释放函数。 */
function acquireRunSlot(): Promise<() => void> {
  return new Promise((resolve) => {
    const grant = (): void => {
      activeRuns++;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        activeRuns--;
        const next = runQueue.shift();
        if (next) next();
      });
    };
    if (activeRuns < sandboxMaxConcurrent()) grant();
    else runQueue.push(grant);
  });
}

export function runInvoked(
  appId: string,
  entry: string,
  input: unknown,
  opts: { userId: number | null; timeoutMs?: number; platformBase?: string },
): Promise<InvokedResult> {
  // 排队上限：执行槽满且队列也满时直接 429（无界排队会积压请求内存）
  if (activeRuns >= sandboxMaxConcurrent() && runQueue.length >= MAX_QUEUE) {
    return Promise.reject(new HttpError(429, 'SANDBOX_BUSY', '沙箱执行排队已满，请稍后重试'));
  }
  // entry 越界（历史包/未来绕过路径）：上传口已拒，此处兜底转为可读错误
  try {
    packageEntryPath(appId, entry);
  } catch (err) {
    return Promise.resolve({
      status: 'error',
      error: err instanceof Error ? err.message : 'manifest.entry 非法',
      logs: '',
      durationMs: 0,
    });
  }
  return acquireRunSlot().then((release) =>
    runInvokedOnce(appId, entry, input, opts).finally(release),
  );
}

// ---------- persistent ----------

interface PersistentProc {
  proc: ChildProcess;
  port: number;
  lastUsed: number;
  restarts: number;
}

const persistent = new Map<string, PersistentProc>();
/** 空闲回收阈值：SANDBOX_IDLE_RECYCLE_SECONDS 设置（最小 30s，默认 300s）。
 *  进程被回收后下次访问重新拉起（任务型应用状态应落 aap.db 不受影响）。 */
function idleRecycleMs(): number {
  return Math.max(30, getSettingInt('SANDBOX_IDLE_RECYCLE_SECONDS', 300)) * 1000;
}
const MAX_RESTARTS = 3;

/** persistent 全局进程数上限（审计 F3）：invoked 有全局并发闸，长驻侧此前无界——
 *  每个被拜访的 distinct 应用各拉一个数十至数百 MB 的 Python 进程，足够多即可
 *  耗尽内存。超限时回收最久未用进程腾位（LRU：任务状态应落 aap.db，重拉无损）；
 *  对抗性轮流拜访会造成拉起抖动但内存有界（与 invoked 排队满 429 同一取舍）。
 *  与 ensurePersistent 复查点同步执行、其间无 await，无超限竞态。 */
function persistentMax(): number {
  return Math.max(1, getSettingInt('SANDBOX_MAX_PERSISTENT', 12));
}

function makeRoomForPersistent(): boolean {
  if (persistent.size < persistentMax()) return true;
  let lruAppId: string | null = null;
  let lruUsed = Infinity;
  for (const [appId, p] of persistent) {
    if (p.lastUsed < lruUsed) {
      lruUsed = p.lastUsed;
      lruAppId = appId;
    }
  }
  if (lruAppId === null) return false;
  console.log(`[sandbox] persistent 达上限（${persistentMax()}），回收最久未用: ${lruAppId}`);
  stopPersistentFor(lruAppId);
  return persistent.size < persistentMax();
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

import type { AddressInfo } from 'node:net';

export async function ensurePersistent(
  appId: string,
  entry: string,
  onCrash?: (appId: string, restarts: number) => void,
  startRestarts = 0,
): Promise<number | null> {
  const existing = persistent.get(appId);
  if (existing) {
    existing.lastUsed = Date.now();
    return existing.port;
  }
  const port = await freePort();
  // await 之后复查：并发首访时第二个请求直接复用第一个请求拉起的进程
  const raced = persistent.get(appId);
  if (raced) {
    raced.lastUsed = Date.now();
    return raced.port;
  }
  // 全局上限（与复查点同步执行、其间无 await，无超限竞态）：腾不出位 → 503
  if (!makeRoomForPersistent()) return null;
  const codeDir = appCurrentCodeDir(appId);
  const dataDir = ensureAppDataDir(appId);
  const cmd = buildSandboxedCommand(appId, codeDir, dataDir, [RUNNER, 'serve']);
  const proc = spawn(cmd.command, cmd.args, {
    cwd: codeDir,
    env: baseEnv(appId, {
      AAP_MODE: 'serve',
      AAP_MOD_PATH: packageEntryPath(appId, entry),
      AAP_RUN_ID: randomId(),
      PORT: String(port),
    }),
    stdio: 'ignore',
    ...sandboxSpawnUser(),
  });
  const entry_: PersistentProc = { proc, port, lastUsed: Date.now(), restarts: startRestarts };
  persistent.set(appId, entry_);

  // spawn 失败（如运行时缺失）必须有监听，否则 error 事件成为 uncaught exception 拖垮主进程
  proc.on('error', (err) => {
    console.error(`[sandbox] persistent 进程启动失败 (${appId}):`, err.message);
  });

  proc.on('exit', () => {
    // 只清理自己登记的条目：避免被回收/替换后误删后继进程的登记
    if (persistent.get(appId) !== entry_) return;
    persistent.delete(appId);
    // 崩溃自动重启（非人为 kill）；计数随条目继承传递，上限防 CrashLoop
    // （此前每次 respawn 新建条目从 0 计数，上限永不生效，已修）
    if (entry_.restarts < MAX_RESTARTS) {
      entry_.restarts++;
      onCrash?.(appId, entry_.restarts);
      void ensurePersistent(appId, entry, onCrash, entry_.restarts);
    }
  });

  // 等端口就绪（最多 10s）
  for (let i = 0; i < 50; i++) {
    const ok = await new Promise<boolean>((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => {
        s.destroy();
        resolve(true);
      });
      s.once('error', () => resolve(false));
    });
    if (ok) return port;
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

export function touchPersistent(appId: string): void {
  const p = persistent.get(appId);
  if (p) p.lastUsed = Date.now();
}

export function touchByPort(port: number): void {
  for (const [, p] of persistent) {
    if (p.port === port) p.lastUsed = Date.now();
  }
}

export function persistentPort(appId: string): number | null {
  return persistent.get(appId)?.port ?? null;
}

export function stopAllPersistent(): void {
  for (const [, p] of persistent) p.proc.kill('SIGTERM');
  persistent.clear();
}

/** 停掉指定应用的 persistent 进程（环境变量/机密变更后，下次访问以新环境重新拉起） */
export function stopPersistentFor(appId: string): void {
  const p = persistent.get(appId);
  if (!p) return;
  persistent.delete(appId);
  try {
    p.proc.kill('SIGTERM');
  } catch {
    /* 已退出 */
  }
}

// 空闲回收（每分钟巡检；阈值即时读设置，管理端改完即生效）
setInterval(() => {
  const now = Date.now();
  const limit = idleRecycleMs();
  for (const [appId, p] of persistent) {
    if (now - p.lastUsed > limit) {
      p.proc.kill('SIGTERM');
      persistent.delete(appId);
      console.log(`[sandbox] persistent 空闲回收: ${appId}`);
    }
  }
}, 60_000).unref();
