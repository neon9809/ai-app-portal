/**
 * .neon-aap 包签名验证（G4，Ed25519 信任链）——设计参照 fnos-dashboard 的
 * ndash 方案：签名放包内 signature.json，摘要与 zip 时间戳/压缩参数/条目顺序
 * 无关；四态判定 verified / untrusted / unsigned / invalid（invalid 硬拒上传）。
 * 算法用 Node 内置 crypto（RFC 8032 Ed25519）；签名工具见
 * packages/aap-sdk/sign-aap.mjs（keygen/sign/verify）。
 * 信任语义：key_id 命中 trusted_signing_keys → verified（官方签名免审）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { getDb } from '../db/index.js';
import { trustedSigningKeys } from '../db/schema.js';

export type PackageSignatureStatus = 'verified' | 'untrusted' | 'unsigned' | 'invalid';

export interface ZipEntryLike {
  name: string;
  content: Buffer;
}

export interface SignatureObj {
  alg?: unknown;
  payload_sha256?: unknown;
  signature?: unknown;
  signer?: { id?: unknown; key_id?: unknown; public_key?: unknown };
}

export interface SignatureCheck {
  status: PackageSignatureStatus;
  keyId?: string;
  signerId?: string;
  /** 仅当 status==='verified' 时有效：命中的信任公钥是否具备「直连网络白名单」授权资格 */
  allowDirectNet?: boolean;
  reason?: string;
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** 'SHA256:' + sha256(public_key) 前 16 字节 hex（与签名工具约定一致） */
export function keyIdOf(publicRaw: Buffer): string {
  return 'SHA256:' + crypto.createHash('sha256').update(publicRaw).digest('hex').slice(0, 16);
}

/**
 * 规范化摘要：按「条目文件名 UTF-8 字节序」排序，
 * sha256( name_utf8 + 0x00 + sha256(content) ) 逐项拼接后再 sha256 → hex。
 */
export function payloadDigest(entries: ZipEntryLike[]): string {
  const hash = crypto.createHash('sha256');
  const sorted = [...entries].sort((a, b) =>
    Buffer.compare(Buffer.from(a.name, 'utf8'), Buffer.from(b.name, 'utf8')),
  );
  for (const e of sorted) {
    hash.update(Buffer.from(e.name, 'utf8'));
    hash.update(Buffer.from([0]));
    hash.update(crypto.createHash('sha256').update(e.content).digest());
  }
  return hash.digest('hex');
}

function publicKeyFromRaw(raw: Buffer): crypto.KeyObject {
  return crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

/** 包内自带公钥验完整性；信任与否由 checkPackageSignature 按信任列表判定 */
function verifyWithEmbeddedKey(
  entries: ZipEntryLike[],
  sig: SignatureObj,
): { ok: true; keyId: string } | { ok: false; reason: string } {
  if (sig.alg !== 'ed25519') return { ok: false, reason: '签名算法不是 ed25519' };
  if (typeof sig.signature !== 'string' || typeof sig.signer?.public_key !== 'string') {
    return { ok: false, reason: 'signature.json 缺少 signature/signer.public_key' };
  }
  let pub: Buffer;
  let sigBytes: Buffer;
  try {
    pub = Buffer.from(sig.signer.public_key, 'base64');
    sigBytes = Buffer.from(sig.signature, 'base64');
  } catch {
    return { ok: false, reason: '签名/公钥不是合法 base64' };
  }
  if (pub.length !== 32 || sigBytes.length !== 64) return { ok: false, reason: '公钥/签名长度不符' };
  const digest = payloadDigest(entries);
  if (digest !== sig.payload_sha256) return { ok: false, reason: '包内容与摘要不符（文件被增删改）' };
  const ok = crypto.verify(null, Buffer.from(digest, 'hex'), publicKeyFromRaw(pub), sigBytes);
  if (!ok) return { ok: false, reason: '签名验证失败' };
  const keyId = typeof sig.signer.key_id === 'string' ? sig.signer.key_id : keyIdOf(pub);
  if (keyId !== keyIdOf(pub)) return { ok: false, reason: 'key_id 与公钥不符' };
  return { ok: true, keyId };
}

/** 四态判定：invalid 必须拒绝上传；verified 由信任列表决定 */
export function checkPackageSignature(entries: ZipEntryLike[], sig: SignatureObj | null): SignatureCheck {
  if (!sig || typeof sig !== 'object') return { status: 'unsigned' };
  const r = verifyWithEmbeddedKey(entries, sig);
  if (!r.ok) return { status: 'invalid', reason: r.reason };
  const trusted = getDb()
    .select({
      id: trustedSigningKeys.id,
      name: trustedSigningKeys.name,
      allowDirectNet: trustedSigningKeys.allowDirectNet,
    })
    .from(trustedSigningKeys)
    .where(eq(trustedSigningKeys.keyId, r.keyId))
    .get();
  return {
    status: trusted ? 'verified' : 'untrusted',
    keyId: r.keyId,
    signerId: typeof sig.signer?.id === 'string' ? sig.signer.id : trusted?.name ?? '',
    allowDirectNet: Boolean(trusted?.allowDirectNet),
  };
}

/** 平台在发布目录内额外写入的运行产物（不在原始包签名摘要内，验签时排除） */
const RUNTIME_GENERATED_TOP_ENTRIES = new Set(['.deps', '.deps-requirements.txt', '__pycache__']);

/**
 * 对已落盘的应用当前版本目录执行实时 Ed25519 完整性与信任公钥复验：
 * 用于授予「直连网络白名单」等高敏感运行时特权前的二次鉴权，
 * 防止代码目录被篡改、上传未签名新版或信任公钥被吊销后继续保有特权。
 */
export function verifyDirectorySignature(codeDir: string): SignatureCheck {
  if (!fs.existsSync(codeDir)) return { status: 'invalid', reason: '应用代码目录不存在' };
  const sigFile = path.join(codeDir, 'signature.json');
  if (!fs.existsSync(sigFile)) return { status: 'unsigned' };

  let sig: SignatureObj;
  try {
    sig = JSON.parse(fs.readFileSync(sigFile, 'utf8')) as SignatureObj;
  } catch {
    return { status: 'invalid', reason: 'signature.json 解析失败' };
  }

  const entries: ZipEntryLike[] = [];
  const walk = (dir: string, relPrefix: string): void => {
    for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = dirent.name;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (!relPrefix && (name === 'signature.json' || RUNTIME_GENERATED_TOP_ENTRIES.has(name))) continue;
      if (name === '__pycache__' || name.endsWith('.pyc')) continue;
      const full = path.join(dir, name);
      if (dirent.isSymbolicLink()) {
        throw new Error(`包目录内存在非法符号链接: ${rel}`);
      }
      if (dirent.isDirectory()) {
        walk(full, rel);
      } else if (dirent.isFile()) {
        entries.push({ name: rel, content: fs.readFileSync(full) });
      }
    }
  };

  try {
    walk(codeDir, '');
  } catch (err) {
    return { status: 'invalid', reason: err instanceof Error ? err.message : '读取代码目录失败' };
  }
  return checkPackageSignature(entries, sig);
}
