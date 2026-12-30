/**
 * 内置 MCP Server（/api/mcp，Batch 4，#35）：
 *  - 符合 MCP Streamable HTTP（JSON-RPC 2.0）规范，无重型第三方 SDK 依赖，
 *    兼容 Claude Code / ZCode / Cursor / Trae 等主流编码 Agent。
 *  - 认证：仅接受 Authorization: Bearer aap_pat_<...>（不读 Cookie，天然豁免 CSRF）。
 *  - 暴露 2 个资源 + 4 个工具：
 *      Resources:
 *        - aap://docs/app-develop-skill  最新版应用开发规范（app-develop.skill-v0.3.md）
 *        - aap://portal/capabilities     当前门户实时能力与可用 LLM 模型目录快照
 *      Tools:
 *        - get_portal_spec               一次获取规范全文 + 实时可用模型与限额快照
 *        - validate_app_package          干跑预检 manifest / 依赖 / 环境变量 / 签名 / 名称冲突
 *        - publish_app                   源码文件数组或 .neon-aap base64 一键直推发布（新建强制 private）
 *        - list_my_apps                  列出当前用户本人名下应用状态与缺失必填环境变量名（不含值）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import express, { Router, type Request, type Response, type NextFunction } from 'express';
import { eq, desc } from 'drizzle-orm';
import { AAP_VERSION } from '@aap/shared';
import { config } from '../config/index.js';
import { requestBase } from '../lib/gatewayPrefix.js';
import { getDb } from '../db/index.js';
import { appReleases, apps } from '../db/schema.js';
import { resolveUserPat, type ResolvedPat } from '../lib/pat.js';
import { readPortalSkillMd } from './guide.js';
import { resolveDefaultModel, modelCatalog } from '../lib/llm.js';
import { getSetting } from '../lib/settings.js';
import { storePackageFilesToDir, validateManifest } from '../gateway/staticApp.js';
import { checkPackageSignature, type SignatureObj } from '../lib/signing.js';
import { findApp } from '../gateway/registry.js';
import { deployPackageRelease } from '../lib/appReleases.js';
import { missingRequiredEnv } from '../lib/appEnv.js';
import { audit } from '../lib/audit.js';
import { HttpError } from '../lib/httpError.js';
import { canOrdinaryUserUploadPython, sandboxIsolationStatus } from '../lib/sandbox.js';

const require = createRequire(import.meta.url);
type AdmZipCtor = new () => {
  addFile: (entryName: string, content: Buffer) => void;
  toBuffer: () => Buffer;
};

const MCP_PROTOCOL_VERSION = '2025-03-26';
const MAX_PACKAGE_BYTES = 15 * 1024 * 1024;
const MAX_FILES_COUNT = 2000;
const MCP_RATE_PER_MIN = 60;

const mcpRateBuckets = new Map<string, { start: number; count: number }>();

declare global {
  namespace Express {
    interface Request {
      mcpAuth?: ResolvedPat;
    }
  }
}

export const mcpRouter = Router();

function checkMcpRate(key: string): boolean {
  const now = Date.now();
  const hit = mcpRateBuckets.get(key);
  if (!hit || now - hit.start >= 60_000) {
    mcpRateBuckets.set(key, { start: now, count: 1 });
    return true;
  }
  hit.count++;
  return hit.count <= MCP_RATE_PER_MIN;
}

/** 仅接受 Authorization: Bearer aap_pat_*，绝不消费浏览器 Cookie */
function requirePatAuth(req: Request, res: Response, next: NextFunction): void {
  const authHeader = String(req.headers.authorization ?? '');
  const m = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  const rawToken = m ? m[1]! : '';
  const resolved = resolveUserPat(rawToken, req.clientIp ?? null);
  if (!resolved) {
    res.status(401).json({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32001,
        message: 'Unauthorized: missing, invalid, expired, or revoked Personal Access Token (aap_pat_*)',
      },
    });
    return;
  }
  const rateKey = `pat:${resolved.pat.id}:${req.clientIp ?? 'unknown'}`;
  if (!checkMcpRate(rateKey)) {
    res.status(429).json({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32002, message: 'Rate limit exceeded for MCP endpoint (60 req/min)' },
    });
    return;
  }
  req.mcpAuth = resolved;
  next();
}

function portalOrigin(req: Request): string {
  const xfProto = req.viaGatewaySocket
    ? String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim().toLowerCase()
    : '';
  const proto =
    req.secure || xfProto === 'https' || (config.trustProxy && req.protocol === 'https') ? 'https' : 'http';
  const host = req.headers.host || `127.0.0.1:${config.port}`;
  return `${proto}://${host}${requestBase(req)}`;
}

function buildPortalCapabilities() {
  const models = modelCatalog();
  const defModel = resolveDefaultModel();
  const iso = sandboxIsolationStatus();
  return {
    siteName: getSetting('SITE_NAME') || 'AI应用门户',
    aapVersion: AAP_VERSION,
    availableModels: models,
    defaultModel: defModel,
    sandboxIsolation: {
      level: iso.level,
      active: iso.active,
      userPythonAllowed: iso.userPythonAllowed,
      reason: iso.reason,
    },
    limits: {
      maxPackageBytes: MAX_PACKAGE_BYTES,
      maxZipEntries: MAX_FILES_COUNT,
      maxRequirements: 32,
      maxEnvVars: 16,
      invokedTimeoutSec: 30,
      storageQuotaBytes: 10 * 1024 * 1024,
    },
    egressPolicy: '仅允许通过 aap.http.fetch 发起 GET 请求，且域名必须在 manifest.network 中显式声明；禁止直连 socket 与访问内网地址。',
    persistentStorageRule:
      '应用代码目录在多版本架构与 Linux 沙箱中只读且随版本替换；一切持久化业务数据必须通过 aap.db 与 aap.storage 读写，严禁写入当前工作目录 ./。',
    requirementsInstallPolicy:
      'manifest.requirements 声明的第三方库在管理后台、用户提交与 MCP 直推通道均自动安装预编译 wheel 到当前版本独立的 .deps/ 目录。',
  };
}

interface SourceFileInput {
  path?: unknown;
  content?: unknown;
  encoding?: unknown;
}

/** 从 publish_app / validate_app_package 入参构造 .neon-aap zip Buffer */
function buildZipBufferFromArgs(args: Record<string, unknown>): Buffer {
  const hasBase64 = typeof args.packageBase64 === 'string' && args.packageBase64.trim().length > 0;
  const hasFiles = Array.isArray(args.files) && args.files.length > 0;
  if (!hasBase64 && !hasFiles) {
    throw new HttpError(400, 'INVALID_PARAMS', '请提供 files（源码文件数组）或 packageBase64（.neon-aap Base64）');
  }

  if (hasBase64) {
    const buf = Buffer.from(String(args.packageBase64).trim(), 'base64');
    if (buf.length === 0 || buf.length > MAX_PACKAGE_BYTES) {
      throw new HttpError(400, 'PACKAGE_TOO_LARGE', `包体大小非法或超过 ${Math.round(MAX_PACKAGE_BYTES / 1024 / 1024)}MB 上限`);
    }
    return buf;
  }

  const files = args.files as SourceFileInput[];
  if (files.length > MAX_FILES_COUNT) {
    throw new HttpError(400, 'TOO_MANY_FILES', `文件数量超过上限（最多 ${MAX_FILES_COUNT} 个）`);
  }

  const AdmZip = require('adm-zip') as AdmZipCtor;
  const zip = new AdmZip();
  const seen = new Set<string>();
  let totalBytes = 0;

  for (const item of files) {
    if (!item || typeof item !== 'object') {
      throw new HttpError(400, 'INVALID_FILE_ENTRY', 'files 数组中存在非对象条目');
    }
    const rawPath = typeof item.path === 'string' ? item.path.trim() : '';
    const norm = rawPath.replace(/^\.\//, '');
    if (
      !norm ||
      norm.startsWith('/') ||
      norm.includes('\\') ||
      norm.includes('\0') ||
      norm.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
    ) {
      throw new HttpError(400, 'INVALID_FILE_PATH', `非法文件路径: ${rawPath}`);
    }
    if (seen.has(norm)) {
      throw new HttpError(400, 'DUPLICATE_FILE_PATH', `存在重复文件路径: ${norm}`);
    }
    seen.add(norm);

    if (typeof item.content !== 'string') {
      throw new HttpError(400, 'INVALID_FILE_CONTENT', `文件 ${norm} 的 content 必须为字符串`);
    }
    const enc = item.encoding === 'base64' ? 'base64' : 'utf8';
    const contentBuf = Buffer.from(item.content, enc);
    totalBytes += contentBuf.length;
    if (totalBytes > MAX_PACKAGE_BYTES) {
      throw new HttpError(400, 'PACKAGE_TOO_LARGE', `源码总大小超过 ${Math.round(MAX_PACKAGE_BYTES / 1024 / 1024)}MB 上限`);
    }
    zip.addFile(norm, contentBuf);
  }

  if (!seen.has('manifest.json')) {
    throw new HttpError(400, 'MANIFEST_MISSING', 'files 中缺少根级 manifest.json');
  }

  const out = zip.toBuffer();
  if (out.length > MAX_PACKAGE_BYTES) {
    throw new HttpError(400, 'PACKAGE_TOO_LARGE', `打包后超过 ${Math.round(MAX_PACKAGE_BYTES / 1024 / 1024)}MB 上限`);
  }
  return out;
}

const RESOURCES = [
  {
    uri: 'aap://docs/app-develop-skill',
    name: 'app-develop.skill.md',
    description: 'AI应用门户最新版应用开发规范（manifest 契约、aap.* SDK、持久化隔离铁律、MCP 直推工作流）',
    mimeType: 'text/markdown',
  },
  {
    uri: 'aap://portal/capabilities',
    name: 'portal-capabilities.json',
    description: '当前门户实时能力快照（可用 LLM 模型目录、默认模型、包体与依赖限额、网络与存储策略）',
    mimeType: 'application/json',
  },
];

const TOOLS = [
  {
    name: 'get_portal_spec',
    description:
      '获取当前门户最新应用开发规范（app-develop.skill.md 全文）以及实时可用 LLM 模型列表、默认模型与平台限制。开发新应用前必须先调用此工具。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'validate_app_package',
    description:
      '对即将发布的应用源码文件列表（files）或 .neon-aap 包（packageBase64）执行干跑预检，返回 manifest 校验、签名状态、依赖与名称冲突检查结果，不修改服务器数据。',
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          description: '应用源码文件列表（必须包含根级 manifest.json）',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '包内相对路径，如 manifest.json、mod.py、web/index.html' },
              content: { type: 'string', description: '文件内容（utf8 文本或 base64 编码）' },
              encoding: { type: 'string', enum: ['utf8', 'base64'], default: 'utf8' },
            },
            required: ['path', 'content'],
          },
        },
        packageBase64: {
          type: 'string',
          description: '已打包好的 .neon-aap ZIP 文件的 Base64 字符串（与 files 二选一）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'publish_app',
    description:
      '将应用直接发布到当前门户。新建应用默认归属当前用户且严格私有（visibility=private，仅本人可见）；更新同名应用仅允许归属者推送新版本快照（若原应用已公开则新版本进入待审快照，不中断线上旧版）。返回预览链接 previewUrl 与管理链接 manageUrl。',
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          description: '应用源码文件列表（推荐，由服务端自动规范化打包为 .neon-aap）',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '包内相对路径，如 manifest.json、mod.py、index.html' },
              content: { type: 'string', description: '文件内容（utf8 文本或 base64 编码）' },
              encoding: { type: 'string', enum: ['utf8', 'base64'], default: 'utf8' },
            },
            required: ['path', 'content'],
          },
        },
        packageBase64: {
          type: 'string',
          description: '已打包好的 .neon-aap ZIP 文件的 Base64 字符串（与 files 二选一）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_my_apps',
    description:
      '列出当前个人访问令牌所属用户自己名下的全部应用（含 appId、当前版本、可见性、审核状态及缺失的必填环境变量名，绝不返回环境变量值）。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];

async function handleToolCall(
  req: Request,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ content: Array<{ type: 'text'; text: string }>; structuredContent?: unknown; isError?: boolean }> {
  const { user, pat } = req.mcpAuth!;
  const ip = req.clientIp ?? null;
  const actor = `user:${user.id}`;

  if (toolName === 'get_portal_spec') {
    const skill = readPortalSkillMd();
    const capabilities = buildPortalCapabilities();
    const payload = {
      specFile: skill?.file ?? 'app-develop.skill-v0.3.md',
      capabilities,
      specMarkdown: skill?.content ?? '（开发规范文档未随部署包提供）',
    };
    audit(actor, ip, 'mcp.tool.get_portal_spec', { patId: pat.id });
    return {
      content: [
        {
          type: 'text',
          text: `# 门户实时能力快照\n\`\`\`json\n${JSON.stringify(capabilities, null, 2)}\n\`\`\`\n\n---\n\n${payload.specMarkdown}`,
        },
      ],
      structuredContent: payload,
    };
  }

  if (toolName === 'validate_app_package') {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `aap-mcp-val-${randomBytes(4).toString('hex')}-`));
    try {
      const zipBuf = buildZipBufferFromArgs(args);
      const r = storePackageFilesToDir(tmpDir, zipBuf);
      const manifest = validateManifest(r.manifest);
      const sig = checkPackageSignature(r.entries, r.signature as SignatureObj | null);
      const existing = findApp(manifest.name);
      const warnings: string[] = [];
      const errors: string[] = [];

      if (sig.status === 'invalid') {
        errors.push(`包签名校验失败：${sig.reason ?? '签名无效'}`);
      }
      if (manifest.type === 'python' && user.role !== 'admin') {
        const gate = canOrdinaryUserUploadPython();
        if (!gate.ok) {
          errors.push(`${gate.code}: ${gate.message}`);
        }
      }
      let mode: 'create' | 'update' | 'conflict' = 'create';
      if (existing) {
        if (existing.ownerUserId !== user.id) {
          mode = 'conflict';
          errors.push(`应用标识 "${manifest.name}" 已被其他用户占用，请更换 manifest.name`);
        } else {
          mode = 'update';
          if (existing.visibility !== 'private' && sig.status !== 'verified') {
            warnings.push('该应用当前为非私有可见，推送未签名新版将落入待审快照，不会立即替换线上旧版。');
          }
        }
      }
      if (!r.manifest.version || String(r.manifest.version).trim() === '0.0.0') {
        warnings.push('未显式声明语义化版本号（如 1.0.0），发布时将自动生成 unversioned-<时间戳> 快照标识。');
      }
      const catalog = modelCatalog();
      if (manifest.capabilities.includes('llm') && catalog.length === 0) {
        warnings.push('当前门户尚未配置任何可用 LLM 上游模型，调用 aap.llm.chat 前需管理员先配置模型。');
      }

      const result = {
        valid: errors.length === 0,
        mode,
        errors,
        warnings,
        signatureStatus: sig.status,
        manifest: {
          name: manifest.name,
          displayName: manifest.displayName,
          version: manifest.version,
          type: manifest.type,
          runtime: manifest.runtime,
          entry: manifest.entry,
          capabilities: manifest.capabilities,
          network: manifest.network,
          requirements: manifest.requirements,
          envKeys: Object.keys(manifest.env),
        },
      };
      audit(actor, ip, 'mcp.tool.validate_app_package', {
        patId: pat.id,
        name: manifest.name,
        valid: result.valid,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
        isError: !result.valid,
      };
    } catch (err) {
      const msg = err instanceof HttpError ? `${err.code}: ${err.message}` : err instanceof Error ? err.message : String(err);
      const result = { valid: false, errors: [msg], warnings: [] };
      audit(actor, ip, 'mcp.tool.validate_app_package', { patId: pat.id, valid: false, error: msg });
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
        isError: true,
      };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  if (toolName === 'publish_app') {
    try {
      const zipBuf = buildZipBufferFromArgs(args);
      const deployed = await deployPackageRelease({
        zipBuf,
        actorUserId: user.id,
        actorRole: user.role === 'admin' ? 'admin' : 'user',
        actorLabel: actor,
        ip,
        channel: 'mcp',
        visibility: 'private',
      });

      const base = portalOrigin(req);
      const previewUrl =
        deployed.manifest.type === 'python' && deployed.manifest.runtime === 'invoked'
          ? `${base}/run/${encodeURIComponent(deployed.appId)}`
          : `${base}/app/${encodeURIComponent(deployed.appId)}/`;
      const manageUrl = `${base}/account?tab=myapps`;
      const missingEnvVars = missingRequiredEnv(deployed.appId);

      const result = {
        ok: true,
        appId: deployed.appId,
        releaseId: deployed.releaseId,
        declaredVersion: deployed.declaredVersion,
        isNew: deployed.isNew,
        activated: deployed.activated,
        visibility: deployed.visibility,
        reviewStatus: deployed.reviewStatus,
        signatureStatus: deployed.signatureStatus,
        previewUrl,
        manageUrl,
        missingEnvVars,
        note: deployed.activated
          ? deployed.visibility === 'private'
            ? '应用已发布并生效，当前为严格私有（仅您本人可见）。验收满意后可在「个人中心 → 我的应用」提交审核开放给同事。'
            : '新版本快照已生效。'
          : '新版本快照已上传并进入待审队列，线上旧版本继续正常服务，管理员审核通过后将自动切换至此版本。',
      };

      audit(actor, ip, 'mcp.tool.publish_app', {
        patId: pat.id,
        appId: deployed.appId,
        releaseId: deployed.releaseId,
        isNew: deployed.isNew,
        activated: deployed.activated,
      });

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
      };
    } catch (err) {
      const code = err instanceof HttpError ? err.code : 'PUBLISH_FAILED';
      const msg = err instanceof Error ? err.message : String(err);
      audit(actor, ip, 'mcp.tool.publish_app', { patId: pat.id, ok: false, code, error: msg });
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: false, code, message: msg }, null, 2) }],
        structuredContent: { ok: false, code, message: msg },
        isError: true,
      };
    }
  }

  if (toolName === 'list_my_apps') {
    const db = getDb();
    const myApps = db
      .select()
      .from(apps)
      .where(eq(apps.ownerUserId, user.id))
      .orderBy(desc(apps.updatedAt))
      .all();

    const base = portalOrigin(req);
    const items = myApps.map((a) => {
      const curRel = db
        .select()
        .from(appReleases)
        .where(eq(appReleases.appId, a.id))
        .orderBy(desc(appReleases.isCurrent), desc(appReleases.createdAt))
        .all()
        .find((r) => r.isCurrent);
      let version = curRel?.declaredVersion ?? null;
      if (!version && a.manifestJson) {
        try {
          const m = JSON.parse(a.manifestJson) as { version?: string };
          version = m.version ?? null;
        } catch {
          /* ignore */
        }
      }
      const previewUrl =
        a.kind === 'package' && a.runtimeMode === 'invoked'
          ? `${base}/run/${encodeURIComponent(a.id)}`
          : `${base}/app/${encodeURIComponent(a.id)}/`;
      return {
        id: a.id,
        name: a.name,
        kind: a.kind,
        runtimeMode: a.runtimeMode,
        currentVersion: version,
        currentReleaseId: curRel?.releaseId ?? null,
        visibility: a.visibility,
        reviewStatus: a.reviewStatus,
        enabled: a.enabled,
        missingEnvVars: missingRequiredEnv(a.id),
        previewUrl,
        updatedAt: a.updatedAt,
      };
    });

    const payload = { apps: items };
    audit(actor, ip, 'mcp.tool.list_my_apps', { patId: pat.id, count: items.length });
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    };
  }

  return {
    content: [{ type: 'text', text: `Unknown tool: ${toolName}` }],
    isError: true,
  };
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

async function dispatchJsonRpc(req: Request, rpc: JsonRpcRequest): Promise<Record<string, unknown> | null> {
  if (!rpc || typeof rpc !== 'object' || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
    return {
      jsonrpc: '2.0',
      id: rpc && typeof rpc === 'object' && 'id' in rpc ? (rpc.id ?? null) : null,
      error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
    };
  }

  const isNotification = rpc.id === undefined;
  const id = rpc.id ?? null;
  const method = rpc.method;
  const params = (rpc.params && typeof rpc.params === 'object' ? rpc.params : {}) as Record<string, unknown>;

  if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
    return null;
  }

  if (method === 'initialize') {
    const clientVer = typeof params.protocolVersion === 'string' && params.protocolVersion ? params.protocolVersion : MCP_PROTOCOL_VERSION;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: clientVer,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
        },
        serverInfo: {
          name: 'ai-app-portal',
          version: AAP_VERSION,
        },
        instructions:
          '开发或更新 AI应用门户应用前，请先调用 get_portal_spec 获取最新开发规范与实时可用 LLM 模型列表；发布前可调用 validate_app_package 预检；再调用 publish_app 直推发布（新建默认私有）。',
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'resources/list') {
    return { jsonrpc: '2.0', id, result: { resources: RESOURCES } };
  }

  if (method === 'resources/read') {
    const uri = typeof params.uri === 'string' ? params.uri : '';
    if (uri === 'aap://docs/app-develop-skill') {
      const skill = readPortalSkillMd();
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri,
              mimeType: 'text/markdown',
              text: skill?.content ?? '（开发规范文档未随部署包提供）',
            },
          ],
        },
      };
    }
    if (uri === 'aap://portal/capabilities') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri,
              mimeType: 'application/json',
              text: JSON.stringify(buildPortalCapabilities(), null, 2),
            },
          ],
        },
      };
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32602, message: `Unknown resource URI: ${uri}` },
    };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  }

  if (method === 'tools/call') {
    const name = typeof params.name === 'string' ? params.name : '';
    const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<
      string,
      unknown
    >;
    if (!TOOLS.some((t) => t.name === name)) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: `Unknown tool: ${name}` },
      };
    }
    const toolRes = await handleToolCall(req, name, args);
    return { jsonrpc: '2.0', id, result: toolRes };
  }

  if (isNotification) return null;
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

// Streamable HTTP 端点：先校验 PAT，再解析大包体（防匿名 15MB DoS）
mcpRouter.post('/mcp', requirePatAuth, express.json({ limit: '15mb' }), async (req, res) => {
  try {
    const body = req.body;
    if (Array.isArray(body)) {
      if (body.length === 0) {
        res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Empty batch' } });
        return;
      }
      const results: Array<Record<string, unknown>> = [];
      for (const item of body) {
        const out = await dispatchJsonRpc(req, item as JsonRpcRequest);
        if (out) results.push(out);
      }
      if (results.length === 0) {
        res.status(202).end();
        return;
      }
      res.json(results);
      return;
    }

    const out = await dispatchJsonRpc(req, body as JsonRpcRequest);
    if (!out) {
      res.status(202).end();
      return;
    }
    res.json(out);
  } catch (err) {
    res.status(500).json({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32603, message: err instanceof Error ? err.message : 'Internal server error' },
    });
  }
});

// Streamable HTTP 无状态服务器：不支持主动 GET SSE 流，按规范返回 405
mcpRouter.get('/mcp', requirePatAuth, (_req, res) => {
  res.setHeader('Allow', 'POST, DELETE');
  res.status(405).json({
    jsonrpc: '2.0',
    id: null,
    error: { code: -32000, message: 'Method Not Allowed: use POST for MCP JSON-RPC requests' },
  });
});

mcpRouter.delete('/mcp', requirePatAuth, (_req, res) => {
  res.status(204).end();
});
