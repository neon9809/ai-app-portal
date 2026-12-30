import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { setupTestDb, teardownTestDb, sessionCookieFor } from './testkit.js';
import { getDb } from '../db/index.js';
import { llmRoutes, llmUpstreams, localCredentials, sessions, users } from '../db/schema.js';
import { createApp } from '../app.js';
import { config } from '../config/index.js';
import { _resetMasterKeyForTest, encryptSecret, initMasterKey } from '../lib/cryptoSecrets.js';
import { hashPassword } from '../lib/passwords.js';
import { setSetting } from '../lib/settings.js';
import { _resetIsolationProbeForTest, _setIsolationProbeOverrideForTest, sandboxIsolationStatus } from '../lib/sandbox.js';

let dir: string;
let origDataDir: string;
let server: http.Server;
let baseUrl: string;
let adminId: number;
let aliceId: number;
let bobId: number;
let adminCookie: string;
let aliceCookie: string;
let bobCookie: string;

const ALICE_PASS = 'AlicePass!2026';
const BOB_PASS = 'BobPass!2026';

async function mcpCall(
  token: string,
  method: string,
  params?: Record<string, unknown>,
  id: number | string = 1,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/api/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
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
    db
      .insert(users)
      .values({ kind: 'local', username: 'b4admin', name: 'B4Admin', role: 'admin', mfaEnabled: true, createdAt: now })
      .run().lastInsertRowid,
  );
  aliceId = Number(
    db
      .insert(users)
      .values({ kind: 'local', username: 'b4alice', name: 'Alice', role: 'user', createdAt: now })
      .run().lastInsertRowid,
  );
  bobId = Number(
    db
      .insert(users)
      .values({ kind: 'local', username: 'b4bob', name: 'Bob', role: 'user', createdAt: now })
      .run().lastInsertRowid,
  );
  db.insert(localCredentials)
    .values({ userId: aliceId, passwordHash: await hashPassword(ALICE_PASS), updatedAt: now })
    .run();
  db.insert(localCredentials)
    .values({ userId: bobId, passwordHash: await hashPassword(BOB_PASS), updatedAt: now })
    .run();

  // 写入可用 LLM 上游与模型路由，验证 get_portal_spec 返回真实模型目录
  const upId = Number(
    db
      .insert(llmUpstreams)
      .values({
        name: 'demo-llm',
        baseUrl: 'http://127.0.0.1:19999/v1',
        apiKeyEnc: encryptSecret('sk-demo-key'),
        enabled: true,
        createdAt: now,
      })
      .run().lastInsertRowid,
  );
  db.insert(llmRoutes)
    .values([
      { model: 'glm-4.7', upstreamId: upId, upstreamModel: 'glm-4.7', enabled: true, createdAt: now },
      { model: 'deepseek-v3', upstreamId: upId, upstreamModel: 'deepseek-v3', enabled: true, createdAt: now },
    ])
    .run();

  adminCookie = sessionCookieFor(adminId);
  aliceCookie = sessionCookieFor(aliceId);
  bobCookie = sessionCookieFor(bobId);
  // 将 Alice / Bob 会话的 stepUpUntil 清空，模拟普通/自动恢复会话
  db.update(sessions).set({ stepUpUntil: null }).where(eq(sessions.userId, aliceId)).run();
  db.update(sessions).set({ stepUpUntil: null }).where(eq(sessions.userId, bobId)).run();

  const app = createApp();
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  (config as { dataDir: string }).dataDir = origDataDir;
  _resetIsolationProbeForTest();
  _resetMasterKeyForTest();
  teardownTestDb(dir);
});

describe('Batch 4: MCP Server + PAT 步升签发 + Agent 直推发布闭环', () => {
  let alicePat = '';
  let alicePatId = 0;
  let bobPat = '';

  it('未步升拒签 PAT（403 STEP_UP_REQUIRED）→ 密码步升后签发 aap_pat_ 令牌并脱敏列表', async () => {
    const denied = await fetch(`${baseUrl}/api/user/pats`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: aliceCookie },
      body: JSON.stringify({ name: 'My Agent PC', ttlDays: 30 }),
    });
    expect(denied.status).toBe(403);
    const deniedBody = (await denied.json()) as { error: { code: string } };
    expect(deniedBody.error.code).toBe('STEP_UP_REQUIRED');

    // 完成密码步升
    const stepUp = await fetch(`${baseUrl}/api/auth/step-up/password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: aliceCookie },
      body: JSON.stringify({ password: ALICE_PASS }),
    });
    expect(stepUp.status).toBe(200);

    const created = await fetch(`${baseUrl}/api/user/pats`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: aliceCookie },
      body: JSON.stringify({ name: 'My Agent PC', ttlDays: 30 }),
    });
    expect(created.status).toBe(200);
    const cData = (await created.json()) as {
      ok: boolean;
      pat: { id: number; name: string; token: string; tokenPrefix: string; scopes: string };
    };
    expect(cData.ok).toBe(true);
    expect(cData.pat.token.startsWith('aap_pat_')).toBe(true);
    expect(cData.pat.scopes).toBe('mcp:publish');
    alicePat = cData.pat.token;
    alicePatId = cData.pat.id;

    // 列表仅返回前缀，不泄明文或哈希
    const listRes = await fetch(`${baseUrl}/api/user/pats`, { headers: { cookie: aliceCookie } });
    const listData = (await listRes.json()) as { pats: Array<Record<string, unknown>> };
    expect(listData.pats.length).toBe(1);
    expect(listData.pats[0]?.tokenPrefix).toBe(cData.pat.tokenPrefix);
    expect(listData.pats[0]?.token).toBeUndefined();
    expect(listData.pats[0]?.tokenHash).toBeUndefined();

    // 同时给 Bob 步升签一枚 PAT 供冲突测试
    await fetch(`${baseUrl}/api/auth/step-up/password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: bobCookie },
      body: JSON.stringify({ password: BOB_PASS }),
    });
    const bobRes = await fetch(`${baseUrl}/api/user/pats`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: bobCookie },
      body: JSON.stringify({ name: 'Bob Agent', ttlDays: 7 }),
    });
    bobPat = ((await bobRes.json()) as { pat: { token: string } }).pat.token;
  });

  it('模拟 Agent 走 /api/mcp：initialize / resources / get_portal_spec / validate_app_package / publish_app / list_my_apps', async () => {
    // 1. 无效 Token → 401
    const unauth = await mcpCall('aap_pat_invalid_token_1234567890', 'initialize');
    expect(unauth.status).toBe(401);

    // 2. initialize（即使带异源 Origin 头也不受浏览器 CSRF 干扰）
    const init = await mcpCall(alicePat, 'initialize', { protocolVersion: '2025-03-26' }, 1, {
      origin: 'https://external-agent-client.example',
    });
    expect(init.status).toBe(200);
    const initRes = init.body.result as { serverInfo: { name: string }; capabilities: { tools: unknown; resources: unknown } };
    expect(initRes.serverInfo.name).toBe('ai-app-portal');
    expect(initRes.capabilities.tools).toBeDefined();
    expect(initRes.capabilities.resources).toBeDefined();

    // 3. resources/list & resources/read
    const resList = await mcpCall(alicePat, 'resources/list', {}, 2);
    const uris = ((resList.body.result as { resources: Array<{ uri: string }> }).resources).map((r) => r.uri);
    expect(uris).toEqual(['aap://docs/app-develop-skill', 'aap://portal/capabilities']);

    const readCaps = await mcpCall(alicePat, 'resources/read', { uri: 'aap://portal/capabilities' }, 3);
    const capsText = (readCaps.body.result as { contents: Array<{ text: string }> }).contents[0]!.text;
    const capsJson = JSON.parse(capsText) as { availableModels: string[] };
    expect(capsJson.availableModels).toContain('glm-4.7');
    expect(capsJson.availableModels).toContain('deepseek-v3');

    // 4. tools/list & get_portal_spec
    const tList = await mcpCall(alicePat, 'tools/list', {}, 4);
    const toolNames = ((tList.body.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    expect(toolNames).toEqual(['get_portal_spec', 'validate_app_package', 'publish_app', 'list_my_apps']);

    const spec = await mcpCall(alicePat, 'tools/call', { name: 'get_portal_spec', arguments: {} }, 5);
    const specResult = spec.body.result as {
      structuredContent: { specFile: string; specMarkdown: string; capabilities: { availableModels: string[] } };
    };
    expect(specResult.structuredContent.specFile).toBe('app-develop.skill-v0.3.md');
    expect(specResult.structuredContent.specMarkdown).toContain('publish_app');
    expect(specResult.structuredContent.capabilities.availableModels).toContain('glm-4.7');

    // 5. validate_app_package：路径穿越被拒，合法包通过
    const badVal = await mcpCall(
      alicePat,
      'tools/call',
      {
        name: 'validate_app_package',
        arguments: {
          files: [{ path: '../evil.py', content: 'print(1)' }],
        },
      },
      6,
    );
    expect((badVal.body.result as { isError: boolean }).isError).toBe(true);

    const appFilesV1 = [
      {
        path: 'manifest.json',
        content: JSON.stringify({
          name: 'agent-echo',
          display_name: 'Agent 直推回声工具',
          version: '1.0.0',
          type: 'python',
          runtime: 'invoked',
          entry: 'mod.py',
          capabilities: [],
        }),
      },
      {
        path: 'mod.py',
        content: `def handle(inp, aap):\n    return {"ver": "1.0.0", "echo": inp.get("text", "")}\n`,
      },
    ];

    // 默认关闭普通用户自传 Python 应用：validate_app_package 与 publish_app 均应拦截
    const deniedVal = await mcpCall(
      alicePat,
      'tools/call',
      { name: 'validate_app_package', arguments: { files: appFilesV1 } },
      70,
    );
    expect((deniedVal.body.result as { isError?: boolean }).isError).toBe(true);
    const deniedPub = await mcpCall(
      alicePat,
      'tools/call',
      { name: 'publish_app', arguments: { files: appFilesV1 } },
      71,
    );
    expect((deniedPub.body.result as { isError?: boolean }).isError).toBe(true);

    // 管理员在强隔离就绪前提下开启 ALLOW_USER_PYTHON_UPLOAD，普通用户方可经 MCP 直推 Python 包
    if (!sandboxIsolationStatus().active) {
      _setIsolationProbeOverrideForTest({ bwrap: true, bwrapPath: null, reason: 'test-strong-isolation' });
    }
    setSetting('ALLOW_USER_PYTHON_UPLOAD', 'true');

    const goodVal = await mcpCall(
      alicePat,
      'tools/call',
      { name: 'validate_app_package', arguments: { files: appFilesV1 } },
      7,
    );
    expect((goodVal.body.result as { isError?: boolean }).isError).toBe(false);
    expect((goodVal.body.result as { structuredContent: { valid: boolean; mode: string } }).structuredContent).toMatchObject({
      valid: true,
      mode: 'create',
    });

    // 6. publish_app：直接传源码数组发布，强制 private，仅本人可见可跑，同事不可见
    const pub = await mcpCall(
      alicePat,
      'tools/call',
      { name: 'publish_app', arguments: { files: appFilesV1 } },
      8,
    );
    const pubRes = (pub.body.result as {
      isError?: boolean;
      structuredContent: {
        ok: boolean;
        appId: string;
        releaseId: string;
        visibility: string;
        reviewStatus: string;
        activated: boolean;
        previewUrl: string;
        manageUrl: string;
        missingEnvVars: string[];
      };
    });
    expect(pubRes.isError).toBeFalsy();
    expect(pubRes.structuredContent).toMatchObject({
      ok: true,
      appId: 'agent-echo',
      releaseId: '1.0.0',
      visibility: 'private',
      reviewStatus: 'none',
      activated: true,
      missingEnvVars: [],
    });
    expect(pubRes.structuredContent.previewUrl).toContain('/run/agent-echo');
    expect(pubRes.structuredContent.manageUrl).toContain('/account?tab=myapps');

    // 验证隐私隔离：Bob 列表中不可见且调用返回 403；Alice 本人可正常执行
    const bobApps = await fetch(`${baseUrl}/api/apps`, { headers: { cookie: bobCookie } });
    const bobAppsData = (await bobApps.json()) as { apps: Array<{ id: string }> };
    expect(bobAppsData.apps.some((a) => a.id === 'agent-echo')).toBe(false);

    const bobRun = await fetch(`${baseUrl}/api/apps/agent-echo/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: bobCookie },
      body: JSON.stringify({ input: { text: 'hi' } }),
    });
    expect(bobRun.status).toBe(403);

    const aliceRun = await fetch(`${baseUrl}/api/apps/agent-echo/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: aliceCookie },
      body: JSON.stringify({ input: { text: 'hello mcp' } }),
    });
    expect(aliceRun.status).toBe(200);
    const aliceRunData = (await aliceRun.json()) as { status: string; result: { ver: string; echo: string } };
    expect(aliceRunData.status).toBe('ok');
    expect(aliceRunData.result).toEqual({ ver: '1.0.0', echo: 'hello mcp' });

    // 7. list_my_apps：Alice 可见自己的应用，Bob 列表为空
    const aliceList = await mcpCall(alicePat, 'tools/call', { name: 'list_my_apps', arguments: {} }, 9);
    const aliceListItems = (aliceList.body.result as { structuredContent: { apps: Array<{ id: string; currentVersion: string }> } })
      .structuredContent.apps;
    expect(aliceListItems.some((a) => a.id === 'agent-echo' && a.currentVersion === '1.0.0')).toBe(true);

    const bobList = await mcpCall(bobPat, 'tools/call', { name: 'list_my_apps', arguments: {} }, 10);
    expect((bobList.body.result as { structuredContent: { apps: unknown[] } }).structuredContent.apps.length).toBe(0);

    // 8. Bob 试图用自己的 PAT 推送同名 agent-echo → 被拒绝冲突
    const bobConflict = await mcpCall(bobPat, 'tools/call', { name: 'publish_app', arguments: { files: appFilesV1 } }, 11);
    expect((bobConflict.body.result as { isError?: boolean }).isError).toBe(true);

    // 9. Alice 提交审核 → 管理员指定 visibility='login' 审批通过 → Bob 可正常访问运行
    const subRev = await fetch(`${baseUrl}/api/apps/agent-echo/submit-review`, {
      method: 'POST',
      headers: { origin: baseUrl, cookie: aliceCookie },
    });
    expect(subRev.status).toBe(200);

    const approve = await fetch(`${baseUrl}/api/admin/review/agent-echo/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: adminCookie },
      body: JSON.stringify({ visibility: 'login' }),
    });
    expect(approve.status).toBe(200);

    const bobRunAfter = await fetch(`${baseUrl}/api/apps/agent-echo/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: bobCookie },
      body: JSON.stringify({ input: { text: 'colleague ok' } }),
    });
    expect(bobRunAfter.status).toBe(200);
    expect(((await bobRunAfter.json()) as { result: { ver: string; echo: string } }).result).toEqual({
      ver: '1.0.0',
      echo: 'colleague ok',
    });

    // 10. 已对同事开放后，Alice 经 MCP 推未签名 v2 → 落入待审快照不替换线上 v1
    const appFilesV2 = [
      {
        path: 'manifest.json',
        content: JSON.stringify({
          name: 'agent-echo',
          display_name: 'Agent 直推回声工具',
          version: '2.0.0',
          type: 'python',
          runtime: 'invoked',
          entry: 'mod.py',
          capabilities: [],
        }),
      },
      {
        path: 'mod.py',
        content: `def handle(inp, aap):\n    return {"ver": "2.0.0", "echo": inp.get("text", "")}\n`,
      },
    ];
    const pubV2 = await mcpCall(alicePat, 'tools/call', { name: 'publish_app', arguments: { files: appFilesV2 } }, 12);
    expect((pubV2.body.result as { structuredContent: { activated: boolean; reviewStatus: string } }).structuredContent).toMatchObject({
      activated: false,
      reviewStatus: 'pending',
    });
    const stillV1 = await fetch(`${baseUrl}/api/apps/agent-echo/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: bobCookie },
      body: JSON.stringify({ input: { text: 'check' } }),
    });
    expect(((await stillV1.json()) as { result: { ver: string } }).result.ver).toBe('1.0.0');
  });

  it('吊销 PAT 或修改密码后，/api/mcp 立即返回 401', async () => {
    // 吊销 Alice 的 PAT
    const del = await fetch(`${baseUrl}/api/user/pats/${alicePatId}`, {
      method: 'DELETE',
      headers: { origin: baseUrl, cookie: aliceCookie },
    });
    expect(del.status).toBe(200);

    const afterRevoke = await mcpCall(alicePat, 'ping');
    expect(afterRevoke.status).toBe(401);

    // Bob 修改密码 → Bob 的 PAT 也被联动吊销
    const chg = await fetch(`${baseUrl}/api/auth/change-password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl, cookie: bobCookie },
      body: JSON.stringify({ currentPassword: BOB_PASS, newPassword: 'BobNewPass!2026' }),
    });
    expect(chg.status).toBe(200);

    const bobAfterChg = await mcpCall(bobPat, 'ping');
    expect(bobAfterChg.status).toBe(401);
  });
});
