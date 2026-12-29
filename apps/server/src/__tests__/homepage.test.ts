/**
 * 首页分组、置顶/最近使用、访客可见性与卡片权限标记开关集成测试。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEFAULT_APP_GROUP_NAME, type AppsListResponse, type PortalBootstrap } from '@aap/shared';
import { createApp } from '../app.js';
import { loadConfig } from '../config/index.js';
import { getDb } from '../db/index.js';
import { users } from '../db/schema.js';
import { createUserPat } from '../lib/pat.js';
import { sessionCookieFor, setupTestDb, teardownTestDb } from './testkit.js';

let dir: string;
let server: Server;
let baseUrl: string;
let adminCookie: string;
let userACookie: string;
let userBCookie: string;
let userAId: number;

async function apiJson<T = Record<string, unknown>>(
  path: string,
  opts: { method?: string; cookie?: string; body?: unknown } = {},
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      ...(opts.cookie ? { cookie: opts.cookie } : {}),
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      origin: baseUrl,
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  return { status: res.status, data: (await res.json()) as T };
}

beforeAll(async () => {
  dir = setupTestDb().dir;
  const now = Date.now();
  const db = getDb();

  const admin = db
    .insert(users)
    .values({ kind: 'local', username: 'hpadmin', name: 'Admin', role: 'admin', mfaEnabled: true, createdAt: now })
    .run();
  const ua = db
    .insert(users)
    .values({ kind: 'local', username: 'hpalice', name: 'Alice', role: 'user', createdAt: now })
    .run();
  const ub = db
    .insert(users)
    .values({ kind: 'local', username: 'hpbob', name: 'Bob', role: 'user', createdAt: now })
    .run();

  userAId = Number(ua.lastInsertRowid);
  adminCookie = sessionCookieFor(Number(admin.lastInsertRowid));
  userACookie = sessionCookieFor(userAId);
  userBCookie = sessionCookieFor(Number(ub.lastInsertRowid));

  const app = createApp({ ...loadConfig({}), webDist: null });
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // 准备多个不同形态与可见性的应用（故意乱序创建以验证字母序）
  await apiJson('/api/admin/apps/html', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      id: 'zeta-pub',
      name: 'Zeta 公开工具',
      html: '<!doctype html><html><body>ZETA</body></html>',
      visibility: 'public',
    },
  });
  await apiJson('/api/admin/apps/html', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      id: 'alpha-login',
      name: 'Alpha 登录应用',
      html: '<!doctype html><html><body>ALPHA</body></html>',
      visibility: 'login',
    },
  });
  await apiJson('/api/admin/apps/html', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      id: 'beta-restricted',
      name: 'Beta 受限应用',
      html: '<!doctype html><html><body>BETA</body></html>',
      visibility: 'restricted',
      allowedUserIds: [userAId],
    },
  });
  // 通过 MCP 发布一个私有应用（验证不再标为「Agent 创建」或「用户提交」，而是归属默认分组）
  const pat = createUserPat(userAId, 'hp-mcp', 30);
  const mcpRes = await fetch(`${baseUrl}/api/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${pat.token}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'publish_app',
        arguments: {
          files: [
            {
              path: 'manifest.json',
              content: JSON.stringify({
                name: 'gamma-priv',
                display_name: 'Gamma 私有笔记',
                version: '1.0.0',
                type: 'html',
                entry: 'index.html',
              }),
            },
            { path: 'index.html', content: '<!doctype html><html><body>GAMMA</body></html>' },
          ],
        },
      },
    }),
  });
  expect(mcpRes.status).toBe(200);
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  teardownTestDb(dir);
});

describe('应用分组管理与默认分组字母排序', () => {
  it('未分配分组的应用统一归属「默认分组」（不再按 HTML/用户提交/Agent 创建分类），且按字母序返回', async () => {
    const r = await apiJson<AppsListResponse>('/api/apps', { cookie: userACookie });
    expect(r.status).toBe(200);
    expect(r.data.apps.map((a) => a.id)).toEqual([
      'alpha-login',
      'beta-restricted',
      'gamma-priv',
      'zeta-pub',
    ]);
    for (const a of r.data.apps) {
      expect(a.groupId).toBeNull();
      expect(a.groupName).toBe(DEFAULT_APP_GROUP_NAME);
      expect(a.category).toBe(DEFAULT_APP_GROUP_NAME);
    }
  });

  it('应用分组 CRUD + 分配应用 + 重命名同步 + 删除退回默认分组', async () => {
    // 非管理员不可操作
    const denied = await apiJson('/api/admin/app-groups', {
      method: 'POST',
      cookie: userACookie,
      body: { name: '非法创建' },
    });
    expect(denied.status).toBe(403);

    // 保留名与重名校验
    const reserved = await apiJson('/api/admin/app-groups', {
      method: 'POST',
      cookie: adminCookie,
      body: { name: DEFAULT_APP_GROUP_NAME },
    });
    expect(reserved.status).toBe(400);

    const g1 = await apiJson<{ ok: boolean; id: number }>('/api/admin/app-groups', {
      method: 'POST',
      cookie: adminCookie,
      body: { name: '办公效率', sort: 20 },
    });
    expect(g1.status).toBe(200);

    const dup = await apiJson('/api/admin/app-groups', {
      method: 'POST',
      cookie: adminCookie,
      body: { name: '办公效率' },
    });
    expect(dup.status).toBe(409);

    const g2 = await apiJson<{ ok: boolean; id: number }>('/api/admin/app-groups', {
      method: 'POST',
      cookie: adminCookie,
      body: { name: 'AI 助手', sort: 10 },
    });
    expect(g2.status).toBe(200);

    // 通过分组管理面板批量分配应用
    const assign = await apiJson(`/api/admin/app-groups/${g2.data.id}`, {
      method: 'PUT',
      cookie: adminCookie,
      body: { appIds: ['zeta-pub', 'alpha-login'] },
    });
    expect(assign.status).toBe(200);

    const listRes = await apiJson<{
      defaultGroupName: string;
      defaultGroupAppCount: number;
      groups: Array<{ id: number; name: string; sort: number; appCount: number }>;
    }>('/api/admin/app-groups', { cookie: adminCookie });
    expect(listRes.status).toBe(200);
    expect(listRes.data.groups.map((g) => g.name)).toEqual(['AI 助手', '办公效率']);
    expect(listRes.data.groups[0]?.appCount).toBe(2);
    expect(listRes.data.defaultGroupAppCount).toBe(2);

    // 重命名分组应同步到门户 /api/apps
    await apiJson(`/api/admin/app-groups/${g2.data.id}`, {
      method: 'PUT',
      cookie: adminCookie,
      body: { name: 'AI 智能工具', sort: 5 },
    });
    const portalApps = await apiJson<AppsListResponse>('/api/apps', { cookie: userACookie });
    const zeta = portalApps.data.apps.find((a) => a.id === 'zeta-pub')!;
    const beta = portalApps.data.apps.find((a) => a.id === 'beta-restricted')!;
    expect(zeta.groupId).toBe(g2.data.id);
    expect(zeta.groupName).toBe('AI 智能工具');
    expect(zeta.groupSort).toBe(5);
    expect(beta.groupId).toBeNull();
    expect(beta.groupName).toBe(DEFAULT_APP_GROUP_NAME);

    // 删除分组后，原组内应用自动回到「默认分组」（不报外键错误）
    const del = await apiJson(`/api/admin/app-groups/${g2.data.id}`, {
      method: 'DELETE',
      cookie: adminCookie,
    });
    expect(del.status).toBe(200);
    const afterDel = await apiJson<AppsListResponse>('/api/apps', { cookie: userACookie });
    expect(afterDel.data.apps.find((a) => a.id === 'zeta-pub')!.groupId).toBeNull();
    expect(afterDel.data.apps.find((a) => a.id === 'zeta-pub')!.groupName).toBe(DEFAULT_APP_GROUP_NAME);

    // 清理另一个测试分组
    await apiJson(`/api/admin/app-groups/${g1.data.id}`, { method: 'DELETE', cookie: adminCookie });
  });
});

describe('登录态首页置顶区与最近使用记录', () => {
  it('未登录访客置顶/最近使用为空且写接口返回 401；登录用户打开应用自动记录最近使用顺序', async () => {
    const anonApps = await apiJson<AppsListResponse>('/api/apps');
    expect(anonApps.data.pinnedAppIds).toEqual([]);
    expect(anonApps.data.recentAppIds).toEqual([]);

    const anonPin = await apiJson('/api/user/pinned-apps/zeta-pub', { method: 'POST' });
    expect(anonPin.status).toBe(401);

    // Alice 依次访问 zeta-pub → alpha-login → zeta-pub
    const v1 = await fetch(`${baseUrl}/app/zeta-pub/`, { headers: { cookie: userACookie, accept: 'text/html' } });
    expect(v1.status).toBe(200);
    await new Promise((r) => setTimeout(r, 15));
    const v2 = await fetch(`${baseUrl}/app/alpha-login/`, { headers: { cookie: userACookie, accept: 'text/html' } });
    expect(v2.status).toBe(200);
    await new Promise((r) => setTimeout(r, 15));
    const v3 = await fetch(`${baseUrl}/app/zeta-pub/`, { headers: { cookie: userACookie, accept: 'text/html' } });
    expect(v3.status).toBe(200);

    const aliceApps = await apiJson<AppsListResponse>('/api/apps', { cookie: userACookie });
    expect(aliceApps.data.pinnedAppIds).toEqual([]);
    expect(aliceApps.data.recentAppIds.slice(0, 2)).toEqual(['zeta-pub', 'alpha-login']);

    // Bob 未访问过，最近使用应隔离为空
    const bobApps = await apiJson<AppsListResponse>('/api/apps', { cookie: userBCookie });
    expect(bobApps.data.recentAppIds).toEqual([]);
  });

  it('登录用户可置顶/取消置顶/重排应用，不可置顶他人的私有应用', async () => {
    // Bob 尝试置顶 Alice 的私有应用 gamma-priv → 404（不泄露存在性）
    const forbiddenPin = await apiJson('/api/user/pinned-apps/gamma-priv', {
      method: 'POST',
      cookie: userBCookie,
    });
    expect(forbiddenPin.status).toBe(404);

    // Alice 置顶 beta-restricted 和 zeta-pub
    const p1 = await apiJson<{ ok: boolean; pinnedAppIds: string[] }>('/api/user/pinned-apps/beta-restricted', {
      method: 'POST',
      cookie: userACookie,
    });
    expect(p1.status).toBe(200);
    expect(p1.data.pinnedAppIds).toEqual(['beta-restricted']);

    const p2 = await apiJson<{ ok: boolean; pinnedAppIds: string[] }>('/api/user/pinned-apps/zeta-pub', {
      method: 'POST',
      cookie: userACookie,
    });
    expect(p2.status).toBe(200);
    expect(p2.data.pinnedAppIds).toEqual(['beta-restricted', 'zeta-pub']);

    const appsRes = await apiJson<AppsListResponse>('/api/apps', { cookie: userACookie });
    expect(appsRes.data.pinnedAppIds).toEqual(['beta-restricted', 'zeta-pub']);

    // 取消置顶 beta-restricted
    const del = await apiJson<{ ok: boolean; pinnedAppIds: string[] }>('/api/user/pinned-apps/beta-restricted', {
      method: 'DELETE',
      cookie: userACookie,
    });
    expect(del.status).toBe(200);
    expect(del.data.pinnedAppIds).toEqual(['zeta-pub']);

    // 批量重排
    const rep = await apiJson<{ ok: boolean; pinnedAppIds: string[] }>('/api/user/pinned-apps', {
      method: 'PUT',
      cookie: userACookie,
      body: { appIds: ['alpha-login', 'zeta-pub'] },
    });
    expect(rep.status).toBe(200);
    expect(rep.data.pinnedAppIds).toEqual(['alpha-login', 'zeta-pub']);
  });
});

describe('访客首页可见性配置与卡片权限标记开关', () => {
  it('默认访客可见全部非私有应用（绝不含私有应用），切换为 public_only 后访客仅见公开应用且登录用户不受影响', async () => {
    // 默认配置
    const boot1 = await apiJson<PortalBootstrap>('/api/portal/bootstrap');
    expect(boot1.data.portal?.guestAppVisibility).toBe('all');
    expect(boot1.data.portal?.showVisibilityBadge).toBe(true);

    const guestAll = await apiJson<AppsListResponse>('/api/apps');
    const guestAllIds = guestAll.data.apps.map((a) => a.id);
    expect(guestAllIds).toEqual(['alpha-login', 'beta-restricted', 'zeta-pub']);
    expect(guestAllIds).not.toContain('gamma-priv');

    // 非法枚举值返回 400
    const bad = await apiJson('/api/admin/settings', {
      method: 'PUT',
      cookie: adminCookie,
      body: { GUEST_APP_VISIBILITY: 'private_too' },
    });
    expect(bad.status).toBe(400);

    // 切换为仅公开应用 + 关闭卡片权限标记
    const upd = await apiJson('/api/admin/settings', {
      method: 'PUT',
      cookie: adminCookie,
      body: { GUEST_APP_VISIBILITY: 'public_only', SHOW_APP_VISIBILITY_BADGE: 'false' },
    });
    expect(upd.status).toBe(200);

    const boot2 = await apiJson<PortalBootstrap>('/api/portal/bootstrap');
    expect(boot2.data.portal?.guestAppVisibility).toBe('public_only');
    expect(boot2.data.portal?.showVisibilityBadge).toBe(false);

    // 访客仅能看到公开应用 zeta-pub（绝无登录/受限/私有应用）
    const guestPub = await apiJson<AppsListResponse>('/api/apps');
    expect(guestPub.data.apps.map((a) => a.id)).toEqual(['zeta-pub']);

    // 已登录用户 Alice 仍可正常看到全部非私有 + 自己的私有应用
    const aliceRes = await apiJson<AppsListResponse>('/api/apps', { cookie: userACookie });
    expect(aliceRes.data.apps.map((a) => a.id)).toEqual([
      'alpha-login',
      'beta-restricted',
      'gamma-priv',
      'zeta-pub',
    ]);
  });
});
