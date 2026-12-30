/**
 * .neon-aap Python 沙箱运行管理器（M4，G2）：
 *  - invoked：每次执行拉起子进程（python3 runner.py），stdin JSON / stdout JSON，超时强杀
 *  - persistent：首次访问拉起长驻进程（注入 PORT），空闲回收、崩溃重启上限 3 次
 *
 * 隔离与门禁架构（v0.3.4 安全加固）：
 *  1. 强隔离（level='strong'）：Linux 下通过 bubblewrap（支持 FPK/原生自包含 bin/bwrap）
 *     建立独立 mount / PID / IPC / UTS（及非 root userns）命名空间 + --cap-drop ALL +
 *     --new-session + prlimit 内存/进程限额；仅只读挂载系统/Python 运行时/SDK/当前版本代码，
 *     仅可读写挂载当前应用自己的 data/appdata/<appId>，门户主库 app.db、master.key 与其他
 *     应用数据在沙箱内物理不可见；启动前执行端到端 Python 真实探针验证。
 *  2. Fail-Closed 门禁：强隔离探针未通过前，硬禁止普通用户上传（网页/MCP）或运行任何
 *     Python 包；即便强隔离生效，也受管理后台开关 ALLOW_USER_PYTHON_UPLOAD（默认关闭）控制。
 *  3. 单应用直连网络双锁授权：runner.py 拦截 connect/connect_ex/sendto/sendmsg；仅管理员
 *     配置的 sandboxDirectNet 白名单且（默认）通过磁盘实时 Ed25519 验签 + 公钥具备
 *     allowDirectNet 资格时，平台才注入保留环境变量 AAP_DIRECT_NET_ALLOW 精确放行。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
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
import { getSetting, getSettingBool, getSettingInt } from './settings.js';
import { HttpError } from './httpError.js';
import { envValues as appEnvValues } from './appEnv.js';
import { pyDepsDir } from './pydeps.js';
import { verifyDirectorySignature } from './signing.js';

function pythonBin(): string {
  return process.env.PYTHON_BIN?.trim() || 'python3';
}

// src/lib → 根目录需上溯 4 级；Docker 内可用 AAP_RUNNER 覆盖为 /out/aap-sdk/...
const REPO_ROOT = path.resolve(path.dirname(decodeURIComponent(new URL(import.meta.url).pathname)), '../../../../');
const RUNNER = process.env.AAP_RUNNER || path.join(REPO_ROOT, 'packages', 'aap-sdk', 'aap_runtime', 'runner.py');
const SDK_ROOT = path.resolve(path.dirname(RUNNER), '..');

/**
 * 沙箱子进程环境白名单：只传 Python 运行所需的最小集合，绝不整体继承
 * process.env（否则 DATABASE_URL、密钥路径、宿主 HOME 等配置会泄露给包代码）。
 * 代理变量放行：部署侧若配置了 egress 代理可继续生效。
 */
const SANDBOX_ENV_KEYS = [
  'PATH',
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

const STANDARD_RO_PREFIXES = ['/usr', '/lib', '/lib64', '/bin', '/sbin'];
const FORBIDDEN_EXTRA_RO_ROOTS = new Set(['/', '/var', '/var/apps', '/etc', '/home', '/root', '/tmp', '/proc', '/dev', '/sys', '/data']);

function isPathWithin(base: string, target: string): boolean {
  const rel = path.relative(path.resolve(base), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isSensitiveDataAncestor(candidate: string): boolean {
  const norm = path.resolve(candidate);
  if (FORBIDDEN_EXTRA_RO_ROOTS.has(norm)) return true;
  // 禁止挂载 /vol1 这类整个存储卷根目录
  if (/^\/vol[^/]*$/.test(norm)) return true;
  if (isPathWithin(norm, config.dataDir)) return true;
  if (config.databaseFile && isPathWithin(norm, config.databaseFile)) return true;
  return false;
}

function isUnderStandardRo(p: string): boolean {
  const norm = path.resolve(p);
  return STANDARD_RO_PREFIXES.some((prefix) => isPathWithin(prefix, norm));
}

/** 查找命令在 PATH 中的绝对路径（若已是绝对路径则直接返回） */
function resolveExecutablePath(bin: string): string | null {
  if (!bin) return null;
  if (bin.includes('/')) {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return path.resolve(bin);
    } catch {
      return null;
    }
  }
  const pathEnv = process.env.PATH || '/usr/local/bin:/usr/bin:/bin';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, bin);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return path.resolve(candidate);
    } catch {
      /* continue */
    }
  }
  return null;
}

/**
 * 定位 bubblewrap 二进制：
 *  1. 显式环境变量 BWRAP_BIN；
 *  2. 原生/FPK 自包含包内与 node 同级的 bin/bwrap；
 *  3. 系统 PATH 中的 bwrap。
 */
export function resolveBwrapBin(): string | null {
  const envBin = process.env.BWRAP_BIN?.trim();
  if (envBin) {
    const resolved = resolveExecutablePath(envBin);
    if (resolved) return resolved;
  }
  const bundled = path.join(path.dirname(process.execPath), 'bwrap');
  if (fs.existsSync(bundled)) {
    const resolved = resolveExecutablePath(bundled);
    if (resolved) return resolved;
  }
  return resolveExecutablePath('bwrap');
}

interface ResolvedPythonRuntime {
  /** 传给 bwrap 内部执行的解释器路径（绕过 pyenv/wrapper shim，直接指向真实二进制） */
  exe: string;
  /** 需只读挂载的非标准运行时前缀目录 [src, dest] */
  roBinds: Array<[string, string]>;
}

const resolvedPythonCache = new Map<string, ResolvedPythonRuntime>();

function resolvePythonRuntime(bin = pythonBin()): ResolvedPythonRuntime {
  const cached = resolvedPythonCache.get(bin);
  if (cached) return cached;

  const absBin = resolveExecutablePath(bin);
  const binds: Array<[string, string]> = [];
  const seen = new Set<string>();
  const addBind = (src: string, dest: string) => {
    const normSrc = path.resolve(src);
    const normDest = path.resolve(dest);
    if (isUnderStandardRo(normSrc) && normSrc === normDest) return;
    const key = `${normSrc}=>${normDest}`;
    if (seen.has(key)) return;
    if (!fs.existsSync(normSrc)) return;
    if (isSensitiveDataAncestor(normSrc) || isSensitiveDataAncestor(normDest)) return;
    seen.add(key);
    binds.push([normSrc, normDest]);
  };

  const prefixOf = (exePath: string): string => {
    const parent = path.dirname(exePath);
    if (path.basename(parent) === 'bin') return path.dirname(parent);
    return parent;
  };

  let finalExe = absBin || bin;

  // 1. 静态路径与软链解析（兼容飞牛 /var/apps/python312/target/bin/python3 等布局，也用于无真实 Python 的单测桩）
  if (absBin) {
    let realBin = absBin;
    try {
      realBin = fs.realpathSync(absBin);
    } catch {
      /* ignore */
    }
    const origPrefix = prefixOf(absBin);
    const realPrefix = prefixOf(realBin);
    if (!isUnderStandardRo(realPrefix)) addBind(realPrefix, realPrefix);
    if (!isUnderStandardRo(origPrefix) && origPrefix !== realPrefix) {
      const src = fs.existsSync(realPrefix) ? realPrefix : origPrefix;
      addBind(src, origPrefix);
    }

    // 2. 动态探测真实解释器（穿透 pyenv/asdf/conda 等 shell shim，定位真实 sys.executable / sys.prefix）
    try {
      const r = spawnSync(
        absBin,
        [
          '-c',
          'import json, os, sys; print(json.dumps({"exe": os.path.realpath(sys.executable), "prefix": os.path.realpath(sys.prefix), "base_prefix": os.path.realpath(sys.base_prefix)}))',
        ],
        { timeout: 3000, encoding: 'utf8' },
      );
      if (r.status === 0 && r.stdout) {
        const parsed = JSON.parse(r.stdout.trim()) as { exe?: string; prefix?: string; base_prefix?: string };
        if (parsed.exe && fs.existsSync(parsed.exe)) {
          finalExe = parsed.exe;
          const exePrefix = prefixOf(parsed.exe);
          if (!isUnderStandardRo(exePrefix)) addBind(exePrefix, exePrefix);
        }
        for (const pref of [parsed.prefix, parsed.base_prefix]) {
          if (pref && fs.existsSync(pref) && !isUnderStandardRo(pref)) {
            addBind(pref, pref);
          }
        }
      }
    } catch {
      /* 非真实 python 桩或探测异常：沿用静态解析结果 */
    }
  }

  const out: ResolvedPythonRuntime = { exe: finalExe, roBinds: binds };
  resolvedPythonCache.set(bin, out);
  return out;
}

/**
 * 为非标准路径的 Python 运行时（例如飞牛 FPK 的 /var/apps/python312/target/bin/python3
 * 及其指向 /vol1/@appcenter/python312 的软链，或 pyenv/conda）计算最小只读挂载对 [src, dest]。
 * 严格拒绝挂载 /var/apps、/vol* 根目录或任何包含 DATA_DIR 的祖先目录。
 */
export function collectPythonRoBinds(bin = pythonBin()): Array<[string, string]> {
  return resolvePythonRuntime(bin).roBinds;
}

// ---------- bubblewrap + prlimit 沙箱文件系统与资源硬隔离（#22 + v0.3.4 加固） ----------

export type SandboxIsolationLevel = 'strong' | 'uid_only' | 'none';

export interface SandboxIsolationStatus {
  mode: string;
  level: SandboxIsolationLevel;
  bwrap: boolean;
  bwrapPath: string | null;
  bwrapUnshareUser: boolean;
  prlimit: boolean;
  uidIsolated: boolean;
  /** bwrap 端到端强隔离探针是否通过（主库/主密钥/他应用数据物理不可见 + PID 隔离） */
  active: boolean;
  /** 管理后台开关 ALLOW_USER_PYTHON_UPLOAD 的当前值（默认 false） */
  userPythonUploadSetting: boolean;
  /** 普通用户当前是否被允许上传/试运行 Python 包（强隔离生效 && 开关开启） */
  userPythonAllowed: boolean;
  /** 面向日志与管理后台的清晰中文说明 */
  reason: string;
}

interface IsolationProbeResult {
  bwrap: boolean;
  bwrapPath: string | null;
  bwrapUnshareUser: boolean;
  prlimit: boolean;
  uidIsolated: boolean;
  reason: string;
}

let probedIsolation: IsolationProbeResult | null = null;
let testProbeOverride: Partial<IsolationProbeResult> | null = null;

/** 测试用：清除缓存的沙箱隔离探测结果 */
export function _resetIsolationProbeForTest(): void {
  probedIsolation = null;
  testProbeOverride = null;
  resolvedPythonCache.clear();
}

/** 测试用：注入模拟探针结果（仅单元测试模块内调用，不经任何外部输入暴露） */
export function _setIsolationProbeOverrideForTest(override: Partial<IsolationProbeResult> | null): void {
  probedIsolation = null;
  testProbeOverride = override;
}

function isUidIsolationActive(): boolean {
  const uid = Number(process.env.SANDBOX_UID);
  if (!Number.isInteger(uid) || uid <= 0) return false;
  if (typeof process.getuid !== 'function') return false;
  // 只有以 root 运行主进程且将子进程降权到非 0 独立 UID 时，spawn({ uid }) 才能实际生效
  return process.getuid() === 0 && process.getuid() !== uid;
}

function buildBwrapBaseRoArgs(unshareUser: boolean, pyRuntime: ResolvedPythonRuntime): string[] {
  const args: string[] = [
    ...(unshareUser ? ['--unshare-user'] : []),
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--die-with-parent',
    '--new-session',
    '--cap-drop',
    'ALL',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
  ];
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
    '/etc/ld.so.cache',
    '/etc/ld.so.conf',
    '/etc/ld.so.conf.d',
  ];
  for (const p of roCandidates) {
    if (fs.existsSync(p)) {
      args.push('--ro-bind', p, p);
    }
  }
  for (const [src, dest] of pyRuntime.roBinds) {
    args.push('--ro-bind', src, dest);
  }
  return args;
}

function probeIsolation(): IsolationProbeResult {
  if (testProbeOverride) {
    return {
      bwrap: false,
      bwrapPath: null,
      bwrapUnshareUser: false,
      prlimit: false,
      uidIsolated: isUidIsolationActive(),
      reason: '测试注入隔离状态',
      ...testProbeOverride,
    };
  }
  if (probedIsolation) return probedIsolation;

  const uidIsolated = isUidIsolationActive();
  const mode = (process.env.SANDBOX_BWRAP || 'auto').trim().toLowerCase();
  let prlimit = false;

  if (process.platform !== 'linux') {
    probedIsolation = {
      bwrap: false,
      bwrapPath: null,
      bwrapUnshareUser: false,
      prlimit: false,
      uidIsolated,
      reason: `当前平台（${process.platform}）不支持 Linux bubblewrap 沙箱隔离`,
    };
    return probedIsolation;
  }

  try {
    const p = spawnSync('prlimit', ['--version'], { timeout: 1000, stdio: 'ignore' });
    prlimit = p.status === 0;
  } catch {
    prlimit = false;
  }

  if (mode === 'off') {
    probedIsolation = {
      bwrap: false,
      bwrapPath: resolveBwrapBin(),
      bwrapUnshareUser: false,
      prlimit,
      uidIsolated,
      reason: 'SANDBOX_BWRAP=off，已手动关闭 bubblewrap 文件/进程隔离',
    };
    return probedIsolation;
  }

  const bwrapPath = resolveBwrapBin();
  if (!bwrapPath) {
    probedIsolation = {
      bwrap: false,
      bwrapPath: null,
      bwrapUnshareUser: false,
      prlimit,
      uidIsolated,
      reason: '未找到 bubblewrap（bwrap）可执行文件，无法启用文件/进程沙箱隔离',
    };
    return probedIsolation;
  }

  const pyRuntime = resolvePythonRuntime(pythonBin());
  const dbCheckPath = config.databaseFile || path.join(config.dataDir, 'app.db');
  const mkCheckPath = path.join(config.dataDir, 'master.key');
  const probePy = [
    'import os, sys, json, sqlite3, socket',
    'db, mk = sys.argv[1], sys.argv[2]',
    'assert not os.path.exists(db), "db_visible"',
    'assert not os.path.exists(mk), "master_key_visible"',
    'assert os.getpid() <= 2, f"pid_not_isolated:{os.getpid()}"',
    'print("AAP_ISOLATION_OK")',
  ].join('; ');

  // 非 root 先尝试 --unshare-user，失败再尝试 setuid/root 路径；root 反之
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  const attempts: boolean[] = isRoot ? [false, true] : [true, false];
  let lastErr = '';

  for (const unshareUser of attempts) {
    try {
      const bwrapArgs = [
        ...buildBwrapBaseRoArgs(unshareUser, pyRuntime),
        '--',
        pyRuntime.exe,
        '-c',
        probePy,
        dbCheckPath,
        mkCheckPath,
      ];
      const r = spawnSync(bwrapPath, bwrapArgs, {
        timeout: 4000,
        encoding: 'utf8',
        env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp', TMPDIR: '/tmp' },
      });
      if (r.status === 0 && String(r.stdout || '').includes('AAP_ISOLATION_OK')) {
        probedIsolation = {
          bwrap: true,
          bwrapPath,
          bwrapUnshareUser: unshareUser,
          prlimit,
          uidIsolated,
          reason: `bubblewrap 强隔离已生效（${unshareUser ? 'userns+' : ''}mount/pid/ipc/uts${prlimit ? '+prlimit' : ''}，主库与主密钥物理不可见）`,
        };
        return probedIsolation;
      }
      const stderrLine = String(r.stderr || r.error?.message || `exit ${r.status}`).trim().split('\n')[0] ?? '';
      if (stderrLine) lastErr = stderrLine.slice(0, 200);
    } catch (err) {
      lastErr = err instanceof Error ? err.message.slice(0, 200) : String(err);
    }
  }

  probedIsolation = {
    bwrap: false,
    bwrapPath,
    bwrapUnshareUser: false,
    prlimit,
    uidIsolated,
    reason: `bubblewrap 探针未通过（内核可能禁用了非特权 userns 或权限受限${lastErr ? `：${lastErr}` : ''}）`,
  };
  return probedIsolation;
}

export function sandboxIsolationStatus(): SandboxIsolationStatus {
  const mode = (process.env.SANDBOX_BWRAP || 'auto').trim().toLowerCase();
  const p = probeIsolation();
  const active = mode !== 'off' && p.bwrap;
  const level: SandboxIsolationLevel = active ? 'strong' : p.uidIsolated ? 'uid_only' : 'none';
  let userPythonUploadSetting = false;
  try {
    userPythonUploadSetting = getSettingBool('ALLOW_USER_PYTHON_UPLOAD', false);
  } catch {
    // DB 未初始化时默认关闭（fail-closed）
    userPythonUploadSetting = false;
  }
  const userPythonAllowed = active && userPythonUploadSetting;
  return {
    mode,
    level,
    bwrap: p.bwrap,
    bwrapPath: p.bwrapPath,
    bwrapUnshareUser: p.bwrapUnshareUser,
    prlimit: p.prlimit,
    uidIsolated: p.uidIsolated,
    active,
    userPythonUploadSetting,
    userPythonAllowed,
    reason: p.reason,
  };
}

/**
 * 普通用户上传/推送 Python .neon-aap 包统一门禁（Fail-Closed）：
 *  1. 强隔离（bwrap 端到端探针）未生效前一律禁止；
 *  2. 强隔离生效后仍默认关闭，需管理员显式开启 ALLOW_USER_PYTHON_UPLOAD。
 */
export function canOrdinaryUserUploadPython(): { ok: true } | { ok: false; code: string; message: string } {
  const iso = sandboxIsolationStatus();
  if (!iso.active) {
    return {
      ok: false,
      code: 'PYTHON_SANDBOX_UNAVAILABLE',
      message: `当前运行环境未启用有效的进程/文件系统沙箱隔离，已禁止普通用户上传 Python 应用（${iso.reason}）`,
    };
  }
  if (!iso.userPythonUploadSetting) {
    return {
      ok: false,
      code: 'USER_PYTHON_UPLOAD_DISABLED',
      message: '管理员尚未开启「允许普通用户自传 Python 应用」，当前仅管理员可上传 Python 应用（纯 HTML 应用不受限）',
    };
  }
  return { ok: true };
}

/**
 * Python 应用运行前统一门禁（invoked 执行 + persistent HTTP/WS 拉起共用）：
 *  - 管理员归属（或无归属者的历史内置）应用允许运行（有 bwrap 时照常走硬隔离）；
 *  - 普通用户归属的 Python 应用：
 *      * 强隔离未生效 → 一律硬拒（防环境降级或存量包裸奔）；
 *      * 强隔离生效但未通过管理员审核，且后台已关闭 ALLOW_USER_PYTHON_UPLOAD → 硬拒。
 */
export function canRunPythonApp(app: {
  id: string;
  ownerUserId: number | null;
  reviewStatus: string;
}): { ok: true } | { ok: false; code: string; message: string } {
  if (app.ownerUserId == null) return { ok: true };
  const owner = getDb().select({ role: users.role }).from(users).where(eq(users.id, app.ownerUserId)).get();
  if (owner?.role === 'admin') return { ok: true };

  const iso = sandboxIsolationStatus();
  if (!iso.active) {
    return {
      ok: false,
      code: 'PYTHON_SANDBOX_UNAVAILABLE',
      message: `当前运行环境未启用有效的进程/文件系统沙箱隔离，已禁止运行普通用户上传的 Python 应用（${iso.reason}）`,
    };
  }
  if (app.reviewStatus !== 'approved' && !iso.userPythonUploadSetting) {
    return {
      ok: false,
      code: 'USER_PYTHON_UPLOAD_DISABLED',
      message: '管理员已关闭普通用户自传 Python 应用权限，该未审核应用暂不允许运行',
    };
  }
  return { ok: true };
}

// ---------- 单应用直连网络白名单（仅管理员可配 + 默认强制可信签名双锁） ----------

const MAX_DIRECT_NET_RULES = 32;
const HOST_TOKEN_RE = /^[a-zA-Z0-9._-]+$/;
const IPV6_TOKEN_RE = /^[0-9a-fA-F:]+$/;

/**
 * 校验并规范化单应用直连网络白名单（逗号/换行/分号分隔）。
 * 允许形态：
 *  - `*`（全放行 TCP/UDP，仍拦截 Unix socket）
 *  - `host:port`（如 `127.0.0.1:8501`、`192.168.1.10:8501`、`host.docker.internal:8501`）
 *  - `host:*`（该主机任意端口）
 *  - `[ipv6]:port` / `[ipv6]:*`（如 `[::1]:8501`）
 * 严禁路径、控制字符、空白或裸域名（防误配与注入）。
 */
export function normalizeDirectNetRules(raw: string | null | undefined): string {
  const input = String(raw ?? '').trim();
  if (!input) return '';
  const items = input
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length > MAX_DIRECT_NET_RULES) {
    throw new HttpError(400, 'INVALID_DIRECT_NET', `直连网络白名单最多配置 ${MAX_DIRECT_NET_RULES} 条规则`);
  }
  const normalized: string[] = [];
  for (const item of items) {
    if (item === '*') {
      if (!normalized.includes('*')) normalized.push('*');
      continue;
    }
    let host = '';
    let portPart = '';
    if (item.startsWith('[')) {
      const end = item.indexOf(']');
      if (end < 0 || item[end + 1] !== ':') {
        throw new HttpError(400, 'INVALID_DIRECT_NET', `直连目标格式非法（IPv6 须为 [addr]:port）：${item}`);
      }
      host = item.slice(1, end).toLowerCase();
      portPart = item.slice(end + 2);
      if (!host || !IPV6_TOKEN_RE.test(host) || !net.isIPv6(host)) {
        throw new HttpError(400, 'INVALID_DIRECT_NET', `直连目标 IPv6 地址非法：${item}`);
      }
    } else {
      const idx = item.lastIndexOf(':');
      if (idx <= 0) {
        throw new HttpError(400, 'INVALID_DIRECT_NET', `直连目标必须为 host:port、host:* 或 *：${item}`);
      }
      host = item.slice(0, idx).toLowerCase();
      portPart = item.slice(idx + 1);
      if (!host || !HOST_TOKEN_RE.test(host) || host.startsWith('.') || host.endsWith('.')) {
        throw new HttpError(400, 'INVALID_DIRECT_NET', `直连目标主机名/IP 非法：${item}`);
      }
    }

    if (portPart !== '*') {
      if (!/^\d{1,5}$/.test(portPart)) {
        throw new HttpError(400, 'INVALID_DIRECT_NET', `直连目标端口非法：${item}`);
      }
      const p = Number(portPart);
      if (!Number.isInteger(p) || p <= 0 || p > 65535) {
        throw new HttpError(400, 'INVALID_DIRECT_NET', `直连目标端口超出 1-65535：${item}`);
      }
    }

    const formatted = net.isIPv6(host) ? `[${host}]:${portPart}` : `${host}:${portPart}`;
    if (!normalized.includes(formatted)) normalized.push(formatted);
  }
  return normalized.join(',');
}

export interface DirectNetEval {
  configured: string;
  requireSig: boolean;
  effective: string | null;
  blockedReason: string | null;
  verifiedKeyId: string | null;
}

/**
 * 实时评估单应用直连网络授权（启动沙箱前调用，兼作管理端状态展示）：
 *  - 若未配置 sandboxDirectNet：effective = null；
 *  - 若 sandboxDirectNetRequireSig === true（默认双锁）：
 *      实时对 codeDir 执行 Ed25519 完整性验签，且命中的信任公钥必须存在于
 *      trusted_signing_keys（未吊销）并已授予 allowDirectNet=true；任一不满足即拒绝放行。
 */
export function evaluateDirectNetPolicy(appId: string, codeDir = appCurrentCodeDir(appId)): DirectNetEval {
  const row = getDb()
    .select({
      sandboxDirectNet: apps.sandboxDirectNet,
      sandboxDirectNetRequireSig: apps.sandboxDirectNetRequireSig,
    })
    .from(apps)
    .where(eq(apps.id, appId))
    .get();

  const configured = (row?.sandboxDirectNet ?? '').trim();
  const requireSig = row?.sandboxDirectNetRequireSig !== false;
  if (!configured) {
    return { configured: '', requireSig, effective: null, blockedReason: null, verifiedKeyId: null };
  }

  let normalized = '';
  try {
    normalized = normalizeDirectNetRules(configured);
  } catch (err) {
    return {
      configured,
      requireSig,
      effective: null,
      blockedReason: err instanceof Error ? err.message : '直连网络白名单格式无效',
      verifiedKeyId: null,
    };
  }
  if (!normalized) {
    return { configured: '', requireSig, effective: null, blockedReason: null, verifiedKeyId: null };
  }

  if (requireSig) {
    const sig = verifyDirectorySignature(codeDir);
    if (sig.status === 'unsigned') {
      return {
        configured: normalized,
        requireSig,
        effective: null,
        blockedReason: '该应用包未签名（已开启「强制可信签名校验」，请使用可信私钥签名后重新上传，或由管理员显式取消强制签名）',
        verifiedKeyId: null,
      };
    }
    if (sig.status === 'invalid') {
      return {
        configured: normalized,
        requireSig,
        effective: null,
        blockedReason: `包目录实时签名校验失败（${sig.reason ?? '内容已被篡改'}），已阻断直连网络权限`,
        verifiedKeyId: null,
      };
    }
    if (sig.status !== 'verified') {
      return {
        configured: normalized,
        requireSig,
        effective: null,
        blockedReason: `签名公钥（${sig.keyId ?? '未知'}）不在受信任列表或已被吊销，已阻断直连网络权限`,
        verifiedKeyId: sig.keyId ?? null,
      };
    }
    if (!sig.allowDirectNet) {
      return {
        configured: normalized,
        requireSig,
        effective: null,
        blockedReason: `签名公钥（${sig.keyId ?? ''}）尚未开启「允许授予直连网络权限」资格，请在「安全 → 信任签名公钥」中授权`,
        verifiedKeyId: sig.keyId ?? null,
      };
    }
    return {
      configured: normalized,
      requireSig,
      effective: normalized,
      blockedReason: null,
      verifiedKeyId: sig.keyId ?? null,
    };
  }

  return {
    configured: normalized,
    requireSig: false,
    effective: normalized,
    blockedReason: null,
    verifiedKeyId: null,
  };
}

/** 构造沙箱启动命令：Linux 且 bwrap 探针通过时隔离挂载/PID/IPC/UTS 命名空间 */
export function buildSandboxedCommand(
  appId: string,
  codeDir: string,
  dataDir: string,
  pyArgs: string[],
): { command: string; args: string[]; isolated: boolean } {
  const mode = (process.env.SANDBOX_BWRAP || 'auto').trim().toLowerCase();
  const pyBin = pythonBin();
  const iso = probeIsolation();
  if (mode === 'on' && !iso.bwrap) {
    throw new Error(`SANDBOX_BWRAP=on 但当前环境无法使用 bubblewrap（${iso.reason}）`);
  }
  const useBwrap = mode !== 'off' && iso.bwrap && Boolean(iso.bwrapPath);
  if (!useBwrap) {
    return { command: pyBin, args: pyArgs, isolated: false };
  }

  const pyRuntime = resolvePythonRuntime(pyBin);
  const bwrapArgs: string[] = buildBwrapBaseRoArgs(iso.bwrapUnshareUser, pyRuntime);

  // 只读挂载 aap-sdk 与可选预置 Python 框架目录（严禁挂载 DATA_DIR 根或其祖先）
  const realSdk = fs.existsSync(SDK_ROOT) ? fs.realpathSync(SDK_ROOT) : SDK_ROOT;
  if (!isSensitiveDataAncestor(realSdk)) {
    bwrapArgs.push('--ro-bind', realSdk, realSdk);
    if (realSdk !== SDK_ROOT && !isSensitiveDataAncestor(SDK_ROOT)) {
      bwrapArgs.push('--ro-bind', realSdk, SDK_ROOT);
    }
  }
  const preinstalled = process.env.AAP_PREINSTALLED_PYTHONPATH?.trim();
  if (preinstalled && fs.existsSync(preinstalled)) {
    const realPre = fs.realpathSync(preinstalled);
    if (!isSensitiveDataAncestor(realPre) && !isSensitiveDataAncestor(preinstalled)) {
      bwrapArgs.push('--ro-bind', realPre, realPre);
      if (realPre !== preinstalled) bwrapArgs.push('--ro-bind', realPre, preinstalled);
    }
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
  innerCmd.push(pyRuntime.exe, ...pyArgs);
  return { command: iso.bwrapPath!, args: [...bwrapArgs, ...innerCmd], isolated: true };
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
  const codeDir = appCurrentCodeDir(appId);
  const provision = getAppLlmProvision(appId);
  const env: Record<string, string> = {};
  for (const k of SANDBOX_ENV_KEYS) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  // 绝不透传宿主 HOME，避免泄露宿主路径或误读宿主 ~/.ssh / ~/.config
  const iso = probeIsolation();
  env.HOME = iso.bwrap ? '/tmp' : appDataDir(appId);
  env.TMPDIR = iso.bwrap ? '/tmp' : os.tmpdir();

  // passUser 应用本地验签密钥（app-develop.skill §三：应用可自行校验代理注入的
  // x-aap-identity 头按用户隔离数据）。AAP_ 前缀保留名上传时已拒声明，包覆盖不了；
  // 轮换/开关 passUser 后由管理端 stopPersistentFor/stopAllPersistent 触发重启生效。
  const passUser = getDb()
    .select({ passUser: apps.passUser })
    .from(apps)
    .where(eq(apps.id, appId))
    .get()?.passUser;
  const signSecret = passUser ? getSetting('AAP_SIGN_SECRET') : null;

  // 单应用直连网络白名单双锁实时核验（仅管理员配置 + 默认强制实时 Ed25519 签名与信任公钥资格）
  const directNet = evaluateDirectNetPolicy(appId, codeDir);
  if (directNet.blockedReason) {
    console.warn(`[sandbox] 应用 ${appId} 的直连网络白名单未生效：${directNet.blockedReason}`);
  }

  // 包第三方依赖（声明制 v0.2.6，上传时装入当前版本 .deps）+ native/FPK 启动自检补装的
  // 预置框架目录（AAP_PREINSTALLED_PYTHONPATH，start.sh 导出）：包进程 sys.path 前置
  const preinstalled = process.env.AAP_PREINSTALLED_PYTHONPATH;
  const pythonPath = [preinstalled, pyDepsDir(appId)].filter(Boolean).join(path.delimiter);
  return {
    ...env,
    // 包声明的环境变量/机密放前面，确保平台保留键优先级恒高于包声明
    ...appEnvValues(appId),
    AAP_APP_ID: appId,
    AAP_PLATFORM: `http://127.0.0.1:${config.port}`,
    ...(provision ? { AAP_TOKEN: provision.token } : {}),
    ...(signSecret ? { AAP_SIGN_SECRET: signSecret } : {}),
    ...(directNet.effective ? { AAP_DIRECT_NET_ALLOW: directNet.effective } : {}),
    PYTHONPATH: pythonPath,
    AAP_PACKAGE_DIR: codeDir,
    AAP_DB_PATH: appDbPath(appId),
    AAP_STORAGE_DIR: appStorageDir(appId),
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

/** 停掉指定应用的 persistent 进程（环境变量/机密/沙箱策略变更后，下次访问以新环境重新拉起） */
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
