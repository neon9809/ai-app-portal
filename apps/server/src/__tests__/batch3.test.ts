import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import AdmZip from 'adm-zip';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { setupTestDb, teardownTestDb, sessionCookieFor } from './testkit.js';
import { getDb } from '../db/index.js';
import { appReleases, apps, auditLogs, users } from '../db/schema.js';
import { createApp } from '../app.js';
import { config } from '../config/index.js';
import { initMasterKey, _resetMasterKeyForTest } from '../lib/cryptoSecrets.js';
import { appCurrentCodeDir, appSiteDir } from '../gateway/staticApp.js';
import { appDataDir, appDbPath, appStorageDir, migrateLegacyAppSites } from '../lib/appReleases.js';
import { resolveBackupPath } from '../lib/backup.js';
import { sandboxIsolationStatus } from '../lib/sandbox.js';

let dir: string;
let origDataDir: string;
let server: http.Server;
let baseUrl: string;
let adminId: number;
let userId: number;
let adminCookie: string;
let userCookie: string;

function makeZipBase64(files: Record<string, string>): string {
  const zip = new AdmZip();
  for (const [k, v] of Object.entries(files)) {
    zip.addFile(k, Buffer.from(v, 'utf8'));
  }
  return zip.toBuffer().toString('base64');
}

beforeAll(async () => {
  ({ dir } = setupTestDb());
  origDataDir = config.dataDir;
  (config as { dataDir: string }).dataDir = dir;
  _resetMasterKeyForTest();
  initMasterKey(dir);

  const now = Date.now();
  const db = getDb();
  adminId = Number(
    db.insert(users).values({ kind: 'local', username: 'b3admin', name: 'B3Admin', role: 'admin', mfaEnabled: true, createdAt: now }).run().lastInsertRowid,
  );
  userId = Number(
    db.insert(users).values({ kind: 'local', username: 'b3user', name: 'B3User', role: 'user', createdAt: now }).run().lastInsertRowid,
  );
  adminCookie = sessionCookieFor(adminId);
  userCookie = sessionCookieFor(userId);

  const app = createApp();
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  (config as { dataDir: string }).dataDir = origDataDir;
  teardownTestDb(dir);
});

describe('Batch 3: 应用数据物理隔离 + 多版本更新免 409 + 无版本号兜底 + 一键回滚', () => {
  it('v1 写 app.sqlite 与 storage → 上传无版本号 v2（管理通道不报 409）→ 数据完好 → 回滚 v1 代码切回且数据完好', async () => {
    const pyCode = (ver: string) => `
def handle(inp, aap):
    aap.db.execute("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)")
    if inp.get("write"):
        aap.db.execute("INSERT OR REPLACE INTO kv(k, v) VALUES (?, ?)", ("msg", inp["write"]))
        aap.storage.put("note.txt", inp["write"].encode("utf-8"))
    rows = aap.db.query("SELECT v FROM kv WHERE k = ?", ("msg",))
    files = aap.storage.list()
    txt = aap.storage.get("note.txt").decode("utf-8") if "note.txt" in files else None
    return {"ver": "${ver}", "db": rows[0]["v"] if rows else None, "storage": txt}
`;

    // v1 经管理通道上传（声明 version: 1.0.0）
    const v1Zip = makeZipBase64({
      'manifest.json': JSON.stringify({
        name: 'isoapp',
        display_name: '隔离演示',
        version: '1.0.0',
        type: 'python',
        runtime: 'invoked',
        entry: 'mod.py',
        capabilities: ['db', 'storage'],
      }),
      'mod.py': pyCode('v1'),
    });
    const up1 = await fetch(`${baseUrl}/api/admin/apps/package`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: adminCookie },
      body: JSON.stringify({ filename: 'isoapp.neon-aap', dataBase64: v1Zip, visibility: 'login' }),
    });
    expect(up1.status).toBe(200);
    const up1Data = (await up1.json()) as { releaseId: string; updated: boolean };
    expect(up1Data.releaseId).toBe('1.0.0');
    expect(up1Data.updated).toBe(false);

    // 运行 v1 写入持久化数据
    const run1 = await fetch(`${baseUrl}/api/apps/isoapp/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: adminCookie },
      body: JSON.stringify({ input: { write: 'hello-from-v1' } }),
    });
    expect(run1.status).toBe(200);
    const r1 = (await run1.json()) as { status: string; result: { ver: string; db: string; storage: string } };
    expect(r1.status).toBe('ok');
    expect(r1.result).toEqual({ ver: 'v1', db: 'hello-from-v1', storage: 'hello-from-v1' });
    // 验证物理路径在 data/appdata/isoapp/ 下
    expect(fs.existsSync(appDbPath('isoapp'))).toBe(true);
    expect(fs.existsSync(path.join(appStorageDir('isoapp'), 'note.txt'))).toBe(true);

    // v2 经管理通道上传且故意不写 version（无版本号兜底 unversioned-...），绝不报 409 APP_EXISTS
    const v2Zip = makeZipBase64({
      'manifest.json': JSON.stringify({
        name: 'isoapp',
        display_name: '隔离演示',
        type: 'python',
        runtime: 'invoked',
        entry: 'mod.py',
        capabilities: ['db', 'storage'],
      }),
      'mod.py': pyCode('v2'),
    });
    const up2 = await fetch(`${baseUrl}/api/admin/apps/package`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: adminCookie },
      body: JSON.stringify({ filename: 'isoapp.neon-aap', dataBase64: v2Zip }),
    });
    expect(up2.status).toBe(200);
    const up2Data = (await up2.json()) as { releaseId: string; updated: boolean };
    expect(up2Data.updated).toBe(true);
    expect(up2Data.releaseId).toMatch(/^unversioned-/);

    // 运行 v2：读到 v1 写入的数据，同时追加新数据
    const run2 = await fetch(`${baseUrl}/api/apps/isoapp/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: adminCookie },
      body: JSON.stringify({ input: {} }),
    });
    const r2 = (await run2.json()) as { status: string; result: { ver: string; db: string; storage: string } };
    expect(r2.status).toBe('ok');
    expect(r2.result).toEqual({ ver: 'v2', db: 'hello-from-v1', storage: 'hello-from-v1' });

    // 查看版本历史并一键回滚到 1.0.0
    const relsRes = await fetch(`${baseUrl}/api/apps/isoapp/releases`, { headers: { cookie: adminCookie } });
    expect(relsRes.status).toBe(200);
    const rels = ((await relsRes.json()) as { releases: Array<{ releaseId: string; isCurrent: boolean }> }).releases;
    expect(rels.length).toBe(2);
    expect(rels.find((r) => r.releaseId === up2Data.releaseId)?.isCurrent).toBe(true);

    const rbRes = await fetch(`${baseUrl}/api/apps/isoapp/rollback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: adminCookie },
      body: JSON.stringify({ releaseId: '1.0.0' }),
    });
    expect(rbRes.status).toBe(200);

    // 回滚后运行：代码已切回 v1 且持久化数据完整无损
    const run3 = await fetch(`${baseUrl}/api/apps/isoapp/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: adminCookie },
      body: JSON.stringify({ input: {} }),
    });
    const r3 = (await run3.json()) as { status: string; result: { ver: string; db: string; storage: string } };
    expect(r3.status).toBe('ok');
    expect(r3.result).toEqual({ ver: 'v1', db: 'hello-from-v1', storage: 'hello-from-v1' });
  });

  it('已公开应用由普通归属者推未签名新版：不替换线上 current、不停服；管理员审批通过后正式切换新版', async () => {
    const mk = (ver: string, body: string) =>
      makeZipBase64({
        'manifest.json': JSON.stringify({ name: 'pubstage', display_name: '公开测试', version: ver, type: 'html', entry: 'index.html' }),
        'index.html': `<html><body>${body}</body></html>`,
      });

    // 普通用户提交 v1（私有可用）
    const sub1 = await fetch(`${baseUrl}/api/apps/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: userCookie },
      body: JSON.stringify({ filename: 'pubstage.neon-aap', dataBase64: mk('1.0.0', 'LIVE-V1') }),
    });
    expect(sub1.status).toBe(200);

    // 管理员设为公开并批准
    const app1 = await fetch(`${baseUrl}/api/admin/review/pubstage/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: adminCookie },
      body: JSON.stringify({ visibility: 'public' }),
    });
    expect(app1.status).toBe(200);

    // 普通用户推送未签名 v2（与 v1 重名版本 1.0.0，验证重名版本兜底后缀）
    const sub2 = await fetch(`${baseUrl}/api/apps/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: userCookie },
      body: JSON.stringify({ filename: 'pubstage.neon-aap', dataBase64: mk('1.0.0', 'STAGED-V2') }),
    });
    expect(sub2.status).toBe(200);
    const sub2Body = (await sub2.json()) as { activated: boolean; review: string; releaseId: string };
    expect(sub2Body.activated).toBe(false);
    expect(sub2Body.review).toBe('pending');
    expect(sub2Body.releaseId).toMatch(/^1\.0\.0-/);

    // 线上 current 仍为 v1（未篡改线上服务）
    expect(fs.readFileSync(path.join(appCurrentCodeDir('pubstage'), 'index.html'), 'utf8')).toContain('LIVE-V1');

    // 管理员审批通过 → 正式切换 current 到 v2
    const app2 = await fetch(`${baseUrl}/api/admin/review/pubstage/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: adminCookie },
      body: JSON.stringify({ visibility: 'public' }),
    });
    expect(app2.status).toBe(200);
    expect(fs.readFileSync(path.join(appCurrentCodeDir('pubstage'), 'index.html'), 'utf8')).toContain('STAGED-V2');
  });

  it('存量扁平老应用平滑迁移到 appdata/ + releases/legacy-initial', () => {
    const legacyId = 'oldflat';
    const flatDir = appSiteDir(legacyId);
    fs.mkdirSync(path.join(flatDir, 'storage'), { recursive: true });
    fs.writeFileSync(path.join(flatDir, 'manifest.json'), JSON.stringify({ name: legacyId, version: '0.9.0', type: 'html' }));
    fs.writeFileSync(path.join(flatDir, 'index.html'), '<h1>legacy</h1>');
    const legacyDb = new Database(path.join(flatDir, 'app.sqlite'));
    legacyDb.exec('CREATE TABLE t (x TEXT); INSERT INTO t VALUES (\'from-legacy\');');
    legacyDb.close();
    fs.writeFileSync(path.join(flatDir, 'storage', 'a.txt'), 'persisted');
    const now = Date.now();
    getDb()
      .insert(apps)
      .values({
        id: legacyId,
        name: 'LegacyApp',
        visibility: 'private',
        kind: 'html',
        ownerUserId: adminId,
        upstream: '',
        enabled: true,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    expect(migrateLegacyAppSites()).toBeGreaterThanOrEqual(1);
    const migratedDb = new Database(path.join(appDataDir(legacyId), 'app.sqlite'), { readonly: true });
    expect((migratedDb.prepare('SELECT x FROM t').get() as { x: string }).x).toBe('from-legacy');
    migratedDb.close();
    expect(fs.readFileSync(path.join(appStorageDir(legacyId), 'a.txt'), 'utf8')).toBe('persisted');
    expect(fs.readFileSync(path.join(appCurrentCodeDir(legacyId), 'index.html'), 'utf8')).toBe('<h1>legacy</h1>');
    const rel = getDb().select().from(appReleases).where(eq(appReleases.appId, legacyId)).get();
    expect(rel?.releaseId).toBe('legacy-initial');
    expect(rel?.isCurrent).toBe(true);
  });
});

describe('Batch 3: SQLite VACUUM INTO 在线一致性热备 & 沙箱隔离状态', () => {
  it('创建热备 zip（默认不含 master.key），解压校验主库与子应用库 PRAGMA integrity_check = ok；可选含 master.key 与下载/删除', async () => {
    const createRes = await fetch(`${baseUrl}/api/admin/backups`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: adminCookie },
      body: JSON.stringify({ includeMasterKey: false }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { backup: { filename: string; includeMasterKey: boolean; appsBackedUp: string[] } };
    expect(created.backup.includeMasterKey).toBe(false);
    expect(created.backup.appsBackedUp).toContain('isoapp');
    if (process.platform !== 'win32') {
      const mode = fs.statSync(resolveBackupPath(created.backup.filename)).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    // 下载备份 zip 并解压校验 SQLite 完整性与下载审计留痕
    const dlRes = await fetch(`${baseUrl}/api/admin/backups/${encodeURIComponent(created.backup.filename)}`, {
      headers: { cookie: adminCookie },
    });
    expect(dlRes.status).toBe(200);
    const dlAudits = getDb()
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, 'admin.backup.downloaded'))
      .all();
    expect(dlAudits.some((r) => (r.detail ?? '').includes(created.backup.filename))).toBe(true);
    const zipBuf = Buffer.from(await dlRes.arrayBuffer());
    const zip = new AdmZip(zipBuf);
    const entryNames = zip.getEntries().map((e) => e.entryName);
    expect(entryNames).toContain('app.db');
    expect(entryNames).toContain('backup-manifest.json');
    expect(entryNames).toContain('appdata/isoapp/app.sqlite');
    expect(entryNames).toContain('appdata/isoapp/storage/note.txt');
    expect(entryNames).not.toContain('master.key');

    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'aap-bk-verify-'));
    try {
      zip.extractAllTo(tmpOut, true);
      const mainDb = new Database(path.join(tmpOut, 'app.db'), { readonly: true });
      const mainCheck = mainDb.pragma('integrity_check') as Array<{ integrity_check: string }>;
      mainDb.close();
      expect(mainCheck[0]?.integrity_check).toBe('ok');

      const subDb = new Database(path.join(tmpOut, 'appdata', 'isoapp', 'app.sqlite'), { readonly: true });
      const subCheck = subDb.pragma('integrity_check') as Array<{ integrity_check: string }>;
      subDb.close();
      expect(subCheck[0]?.integrity_check).toBe('ok');
    } finally {
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }

    // 勾选 includeMasterKey=true → 归档包含 master.key
    const createWithKey = await fetch(`${baseUrl}/api/admin/backups`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: adminCookie },
      body: JSON.stringify({ includeMasterKey: true }),
    });
    const withKey = (await createWithKey.json()) as { backup: { filename: string; includeMasterKey: boolean } };
    expect(withKey.backup.includeMasterKey).toBe(true);
    const dl2 = await fetch(`${baseUrl}/api/admin/backups/${encodeURIComponent(withKey.backup.filename)}`, {
      headers: { cookie: adminCookie },
    });
    const z2 = new AdmZip(Buffer.from(await dl2.arrayBuffer()));
    expect(z2.getEntries().map((e) => e.entryName)).toContain('master.key');

    // 列表与删除
    const listRes = await fetch(`${baseUrl}/api/admin/backups`, { headers: { cookie: adminCookie } });
    const listData = (await listRes.json()) as { backups: Array<{ filename: string }> };
    expect(listData.backups.length).toBeGreaterThanOrEqual(2);

    const delRes = await fetch(`${baseUrl}/api/admin/backups/${encodeURIComponent(created.backup.filename)}`, {
      method: 'DELETE',
      headers: { origin: baseUrl, cookie: adminCookie },
    });
    expect(delRes.status).toBe(200);

    // 探测沙箱隔离状态不抛错
    const iso = sandboxIsolationStatus();
    expect(['auto', 'on', 'off']).toContain(iso.mode);
  });
});
