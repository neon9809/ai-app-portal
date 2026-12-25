/**
 * SQLite 在线一致性热备服务（Batch 3，#25）：
 *  - 使用 SQLite 原生 VACUUM INTO 在 WAL 模式下在线热备主库 app.db 与全部子应用 appdata/<id>/app.sqlite
 *  - 不锁读流量、产出单文件无 -wal/-shm 碎片、100% 事务一致
 *  - 连同各应用 storage/ 与 backup-manifest.json 打包为 data/backups/aap-backup-<timestamp>.zip
 *  - 默认不包含 master.key（提醒离线独立保管），支持管理员显式勾选 includeMasterKey 用于整机灾难恢复
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import Database from 'better-sqlite3';
import { AAP_VERSION } from '@aap/shared';
import { config } from '../config/index.js';
import { getDb, getSqlite } from '../db/index.js';
import { appReleases, apps } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { HttpError } from './httpError.js';
import { getSettingInt } from './settings.js';

const BACKUP_NAME_RE = /^aap-backup-[A-Za-z0-9._-]+\.zip$/;

export function backupsDir(): string {
  return path.join(config.dataDir, 'backups');
}

function sqlStringLiteral(p: string): string {
  return `'${p.replace(/'/g, "''")}'`;
}

function formatBackupStamp(now: number): string {
  const d = new Date(now);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  );
}

export interface BackupSummary {
  filename: string;
  sizeBytes: number;
  createdAt: number;
}

export interface CreateBackupResult extends BackupSummary {
  filePath: string;
  includeMasterKey: boolean;
  appsBackedUp: string[];
}

export function resolveBackupPath(filename: string): string {
  if (!BACKUP_NAME_RE.test(filename)) {
    throw new HttpError(400, 'INVALID_BACKUP_NAME', '备份文件名非法');
  }
  const dir = backupsDir();
  const abs = path.resolve(dir, filename);
  const rel = path.relative(dir, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new HttpError(400, 'INVALID_BACKUP_NAME', '备份路径非法');
  }
  return abs;
}

export function listBackups(): BackupSummary[] {
  const dir = backupsDir();
  if (!fs.existsSync(dir)) return [];
  const items: BackupSummary[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!BACKUP_NAME_RE.test(name)) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      items.push({ filename: name, sizeBytes: st.size, createdAt: Math.round(st.mtimeMs) });
    } catch {
      /* ignore */
    }
  }
  items.sort((a, b) => b.createdAt - a.createdAt || b.filename.localeCompare(a.filename));
  return items;
}

export function deleteBackup(filename: string): void {
  const abs = resolveBackupPath(filename);
  if (!fs.existsSync(abs)) {
    throw new HttpError(404, 'BACKUP_NOT_FOUND', '备份文件不存在');
  }
  fs.rmSync(abs, { force: true });
}

export function pruneOldBackups(): number {
  const keep = Math.max(1, getSettingInt('BACKUP_KEEP_COUNT', 7));
  const list = listBackups();
  if (list.length <= keep) return 0;
  let removed = 0;
  for (const item of list.slice(keep)) {
    try {
      fs.rmSync(resolveBackupPath(item.filename), { force: true });
      removed++;
    } catch {
      /* ignore */
    }
  }
  return removed;
}

function addDirToZip(
  zip: { addLocalFile: (localPath: string, zipPath?: string) => void },
  baseDir: string,
  zipPrefix: string,
): void {
  if (!fs.existsSync(baseDir)) return;
  for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
    const full = path.join(baseDir, entry.name);
    if (entry.isDirectory()) {
      addDirToZip(zip, full, zipPrefix ? `${zipPrefix}/${entry.name}` : entry.name);
    } else if (entry.isFile()) {
      zip.addLocalFile(full, zipPrefix);
    }
  }
}

/** 创建在线一致性热备快照 zip */
export function createHotBackup(opts?: { includeMasterKey?: boolean; now?: number }): CreateBackupResult {
  const now = opts?.now ?? Date.now();
  const includeMasterKey = opts?.includeMasterKey === true;
  const dir = backupsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* ignore on non-POSIX filesystems */
  }

  const stageDir = path.join(dir, `.stage-${now}-${randomBytes(4).toString('hex')}`);
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });

  try {
    // 1. 主数据库 VACUUM INTO 在线一致性快照
    const mainSnap = path.join(stageDir, 'app.db');
    getSqlite().exec(`VACUUM INTO ${sqlStringLiteral(mainSnap)}`);

    // 2. 遍历 data/appdata/<appId>/，逐个热备 app.sqlite 与复制 storage/
    const appdataRoot = path.join(config.dataDir, 'appdata');
    const appsBackedUp: string[] = [];
    if (fs.existsSync(appdataRoot)) {
      for (const appId of fs.readdirSync(appdataRoot)) {
        const srcAppDir = path.join(appdataRoot, appId);
        if (!fs.statSync(srcAppDir).isDirectory()) continue;
        const dstAppDir = path.join(stageDir, 'appdata', appId);
        let touched = false;

        const srcDb = path.join(srcAppDir, 'app.sqlite');
        if (fs.existsSync(srcDb) && fs.statSync(srcDb).isFile()) {
          fs.mkdirSync(dstAppDir, { recursive: true });
          const dstDb = path.join(dstAppDir, 'app.sqlite');
          const subDb = new Database(srcDb);
          try {
            subDb.exec(`VACUUM INTO ${sqlStringLiteral(dstDb)}`);
          } finally {
            subDb.close();
          }
          touched = true;
        }

        const srcStorage = path.join(srcAppDir, 'storage');
        if (fs.existsSync(srcStorage) && fs.statSync(srcStorage).isDirectory()) {
          fs.mkdirSync(dstAppDir, { recursive: true });
          fs.cpSync(srcStorage, path.join(dstAppDir, 'storage'), { recursive: true });
          touched = true;
        }

        if (touched) appsBackedUp.push(appId);
      }
    }

    // 3. 写入元数据清单 backup-manifest.json
    const allApps = getDb().select().from(apps).all();
    const currentReleases = getDb().select().from(appReleases).where(eq(appReleases.isCurrent, true)).all();
    const relMap = new Map(currentReleases.map((r) => [r.appId, r.releaseId]));
    const manifest = {
      schemaVersion: 1,
      aapVersion: AAP_VERSION,
      createdAt: now,
      createdAtIso: new Date(now).toISOString(),
      includeMasterKey,
      masterKeyNote: includeMasterKey
        ? '本归档包含加密主密钥 master.key，请务必加密传输并离线妥善保管！'
        : '出于安全原因，本归档不包含 data/master.key；请将 master.key 独立离线保管以便整机恢复。',
      apps: allApps.map((a) => ({
        id: a.id,
        name: a.name,
        kind: a.kind,
        visibility: a.visibility,
        currentReleaseId: relMap.get(a.id) ?? null,
      })),
      appsBackedUp,
    };
    fs.writeFileSync(path.join(stageDir, 'backup-manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    // 4. 可选包含 master.key
    let masterKeyIncluded = false;
    if (includeMasterKey) {
      const mk = path.join(config.dataDir, 'master.key');
      if (fs.existsSync(mk)) {
        fs.copyFileSync(mk, path.join(stageDir, 'master.key'));
        masterKeyIncluded = true;
      }
    }

    // 5. 打包为 zip（显式收紧为 0600，防止同机异用户读取全量库快照）
    const req = createRequire(import.meta.url);
    const AdmZip = req('adm-zip') as new () => {
      addLocalFile: (localPath: string, zipPath?: string) => void;
      writeZip: (targetFileName: string) => void;
    };
    const zip = new AdmZip();
    addDirToZip(zip, stageDir, '');

    let filename = `aap-backup-${formatBackupStamp(now)}.zip`;
    if (fs.existsSync(path.join(dir, filename))) {
      filename = `aap-backup-${formatBackupStamp(now)}-${randomBytes(2).toString('hex')}.zip`;
    }
    const finalPath = path.join(dir, filename);
    const tmpZip = path.join(dir, `.tmp-${filename}`);
    zip.writeZip(tmpZip);
    try {
      fs.chmodSync(tmpZip, 0o600);
    } catch {
      /* ignore */
    }
    fs.renameSync(tmpZip, finalPath);
    try {
      fs.chmodSync(finalPath, 0o600);
    } catch {
      /* ignore */
    }

    const st = fs.statSync(finalPath);
    pruneOldBackups();

    return {
      filename,
      filePath: finalPath,
      sizeBytes: st.size,
      createdAt: Math.round(st.mtimeMs),
      includeMasterKey: masterKeyIncluded,
      appsBackedUp,
    };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}
