/**
 * 服务端 secrets 落盘加密：data/master.key（32B，0600，首次使用时生成）
 * + AES-256-GCM。用于 TOTP 密钥、应用 upstream urlSecret（W5）等
 * 不宜明文进 SQLite 的敏感值。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { config } from '../config/index.js';

let masterKey: Buffer | null = null;

/** 测试用：清除内存缓存（不删磁盘文件） */
export function _resetMasterKeyForTest(): void {
  masterKey = null;
}

/**
 * 装载或首次原子创建主密钥（data/master.key，32B hex，0600）。
 * 严禁在文件已存在但读取异常/损坏/截断时静默覆盖，fail-closed 立即抛错。
 */
export function initMasterKey(dataDir = config.dataDir): Buffer {
  if (masterKey) return masterKey;
  const file = path.join(dataDir, 'master.key');
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== 'ENOENT') {
      throw new Error(
        `[crypto] 主密钥读取失败 (${code ?? 'UNKNOWN'}): ${file}，已拒绝启动以防止覆盖原密钥`,
      );
    }
    const generated = randomBytes(32);
    fs.mkdirSync(dataDir, { recursive: true });
    const tmpFile = path.join(dataDir, `.master.key.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
    fs.writeFileSync(tmpFile, generated.toString('hex') + '\n', { mode: 0o600 });
    try {
      fs.chmodSync(tmpFile, 0o600);
    } catch {
      /* 忽略不支持 chmod 的文件系统 */
    }
    fs.renameSync(tmpFile, file);
    masterKey = generated;
    console.log(`[crypto] 生成主密钥: ${file}`);
    return masterKey;
  }

  // 文件存在：收紧权限至 0600（若宽于 0600）
  try {
    const mode = fs.statSync(file).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      fs.chmodSync(file, 0o600);
    }
  } catch {
    /* 尽力收紧 */
  }

  const hex = raw.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(
      `[crypto] 主密钥已损坏或长度非法（需 64 位十六进制 / 32 字节）: ${file}，已拒绝启动以防止覆盖原密钥`,
    );
  }
  const buf = Buffer.from(hex, 'hex');
  if (buf.length !== 32) {
    throw new Error(`[crypto] 主密钥解码长度非法: ${file}`);
  }
  masterKey = buf;
  return masterKey;
}

function key(): Buffer {
  return initMasterKey();
}

/** 加密字符串 → 'v1:<iv hex>:<tag hex>:<cipher hex>' */
export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

/** 解密；格式不符或校验失败抛错 */
export function decryptSecret(stored: string): string {
  const parts = stored.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('未知密文格式');
  const iv = Buffer.from(parts[1]!, 'hex');
  const tag = Buffer.from(parts[2]!, 'hex');
  const data = Buffer.from(parts[3]!, 'hex');
  const decipher = createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}
