import { test, expect } from '@playwright/test';
import { generate } from 'otplib';
import {
  PORTAL,
  V03_USER_USERNAME,
  V03_USER_PASSWORD,
  V03_ADMIN_USERNAME,
  V03_ADMIN_PASSWORD,
  readV03AdminTotp,
} from './global-setup';

async function mcpCall(
  pat: string,
  id: number,
  method: string,
  params?: Record<string, unknown>,
): Promise<{ status: number; json: { result?: Record<string, unknown>; error?: { code: number; message: string } } }> {
  const res = await fetch(`${PORTAL}/api/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${pat}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }),
  });
  return { status: res.status, json: (await res.json()) as { result?: Record<string, unknown>; error?: { code: number; message: string } } };
}

/** v0.3 验收主链路①：/agent-publish 签发 PAT → MCP publish_app 直推私有应用 → 推新版 → 个人中心一键回滚 */
test('v0.3 MCP 直推发布（默认私有）→ 版本更新 → 个人中心一键回滚', async ({ page }) => {
  // 1. 普通用户登录落地首页（同时回归验证 BroadcastChannel 不误清卡片墙）
  await page.goto('/login');
  await page.getByPlaceholder('用户名').fill(V03_USER_USERNAME);
  await page.getByPlaceholder('密码').fill(V03_USER_PASSWORD);
  await page.getByRole('button', { name: /^登\s*录$/ }).click();
  await page.waitForURL(`${PORTAL}/`);
  await expect(page.getByText('演示应用')).toBeVisible();

  // 2. 前往 Agent 一键直推发布页签发 PAT
  await page.goto('/agent-publish');
  await expect(page.getByText('Agent 一键直推发布（MCP）')).toBeVisible();
  await page.getByPlaceholder('如：我的 ZCode 办公电脑').fill('E2E MCP Agent');
  await page.getByRole('button', { name: '验证身份并生成发布令牌' }).click();

  // 明文 PAT 仅展示一次，且自动填入下方模板
  const patCode = page.locator('code', { hasText: /^aap_pat_/ }).first();
  await expect(patCode).toBeVisible();
  const pat = (await patCode.textContent())!.trim();
  expect(pat).toMatch(/^aap_pat_[a-zA-Z0-9_-]{16,}$/);
  await expect(page.locator('pre').first()).toContainText(pat);

  // 3. 模拟 Agent 通过 /api/mcp 拉取规范并直推 v1.0.0 HTML 应用
  const specRes = await mcpCall(pat, 1, 'tools/call', { name: 'get_portal_spec', arguments: {} });
  expect(specRes.status).toBe(200);
  expect(specRes.json.error).toBeUndefined();

  const pub1 = await mcpCall(pat, 2, 'tools/call', {
    name: 'publish_app',
    arguments: {
      files: [
        {
          path: 'manifest.json',
          content: JSON.stringify({
            name: 'e2e-mcp-notes',
            display_name: 'E2E MCP 笔记',
            version: '1.0.0',
            type: 'html',
            entry: 'index.html',
          }),
        },
        {
          path: 'index.html',
          content: '<!doctype html><html><body><h1 id="mcp-ver">MCP-RELEASE-V1</h1></body></html>',
        },
      ],
    },
  });
  expect(pub1.status).toBe(200);
  expect(pub1.json.error).toBeUndefined();
  const pub1Text = ((pub1.json.result?.content as Array<{ text?: string }>) ?? [])[0]?.text ?? '';
  const pub1Payload = JSON.parse(pub1Text) as { ok: boolean; appId: string; releaseId: string; visibility: string };
  expect(pub1Payload.ok).toBe(true);
  expect(pub1Payload.appId).toBe('e2e-mcp-notes');
  expect(pub1Payload.releaseId).toBe('1.0.0');
  expect(pub1Payload.visibility).toBe('private');

  // 匿名访问私有应用必须被拦（302 去登录或 401/403，绝不 200）
  const anon = await fetch(`${PORTAL}/app/e2e-mcp-notes/`, { redirect: 'manual' });
  expect([302, 401, 403]).toContain(anon.status);

  // 本人访问直达 v1（普通用户包经 G1 iframe 沙箱渲染，外壳带门户悬浮球，点击展开胶囊条）
  await page.goto('/app/e2e-mcp-notes/');
  const sandboxAttr = await page.locator('iframe').first().getAttribute('sandbox');
  expect(sandboxAttr ?? '').toContain('allow-scripts');
  expect(sandboxAttr ?? '').not.toContain('allow-same-origin');
  await page.locator('#aap-chrome-ball').click();
  await expect(page.getByRole('button', { name: /切换应用/ })).toBeVisible();
  await expect(page.frameLocator('iframe').first().locator('#mcp-ver')).toHaveText('MCP-RELEASE-V1');

  // 4. 推送 v2.0.0 新版并验证页面生效
  const pub2 = await mcpCall(pat, 3, 'tools/call', {
    name: 'publish_app',
    arguments: {
      files: [
        {
          path: 'manifest.json',
          content: JSON.stringify({
            name: 'e2e-mcp-notes',
            display_name: 'E2E MCP 笔记',
            version: '2.0.0',
            type: 'html',
            entry: 'index.html',
          }),
        },
        {
          path: 'index.html',
          content: '<!doctype html><html><body><h1 id="mcp-ver">MCP-RELEASE-V2</h1></body></html>',
        },
      ],
    },
  });
  expect(pub2.status).toBe(200);
  expect(pub2.json.error).toBeUndefined();
  await page.goto('/app/e2e-mcp-notes/');
  await expect(page.frameLocator('iframe').first().locator('#mcp-ver')).toHaveText('MCP-RELEASE-V2');

  // 5. 个人中心「我的应用」→ 打开版本历史抽屉 → 一键回滚到 1.0.0
  await page.goto('/account?tab=myapps');
  const appRow = page.locator('tr', { hasText: 'e2e-mcp-notes' });
  await expect(appRow).toBeVisible();
  await appRow.getByRole('button', { name: '版本/回滚' }).click();

  const drawer = page.locator('.ant-drawer-content');
  await expect(drawer.getByText('版本历史 / 回滚：E2E MCP 笔记')).toBeVisible();
  const rel1Row = drawer.locator('tr', { hasText: '1.0.0' });
  await expect(rel1Row).toBeVisible();
  await rel1Row.getByRole('button', { name: '切回此版' }).click();
  await page.locator('.ant-popconfirm button.ant-btn-primary').click();
  await expect(page.getByText(/已切换回版本 1\.0\.0/)).toBeVisible();
  await drawer.locator('button.ant-drawer-close').click();

  // 确认 HTML 形态 MCP 包也可在「我的应用」提交审核
  await appRow.getByRole('button', { name: '提交审核' }).click();
  await expect(page.getByText('已提交审核')).toBeVisible();
  await expect(appRow.getByText('审核中')).toBeVisible();

  // 6. 重新访问应用：已切回 v1
  await page.goto('/app/e2e-mcp-notes/');
  await expect(page.frameLocator('iframe').first().locator('#mcp-ver')).toHaveText('MCP-RELEASE-V1');
});

let v03AdminCookies: Array<{ name: string; value: string; domain: string; path: string }> = [];

/** v0.3 验收主链路②：管理后台 SQLite VACUUM INTO 在线热备（创建 → 下载校验 zip → 删除） */
test('v0.3 管理后台在线热备：创建快照 → 下载校验 → 删除', async ({ page }) => {
  const totpInfo = readV03AdminTotp();
  await page.goto('/login');
  await page.getByPlaceholder('用户名').fill(V03_ADMIN_USERNAME);
  await page.getByPlaceholder('密码').fill(V03_ADMIN_PASSWORD);
  await page.getByRole('button', { name: /^登\s*录$/ }).click();
  await expect(page.getByText('已验证密码，请完成多因子认证')).toBeVisible();

  // 使用比 setup 确认窗口更新的窗口（C+1），避开同窗口重放保护
  const curWin = Math.floor(Date.now() / 1000 / 30);
  const nextWin = Math.max(totpInfo.lastUsedWindow + 1, curWin + 1);
  const code = await generate({ secret: totpInfo.secret, epoch: nextWin * 30 });
  await page.getByPlaceholder('6 位验证码或恢复码 xxxx-xxxx').fill(code);
  await page.getByRole('button', { name: /^验\s*证$/ }).click();
  await page.waitForURL(`${PORTAL}/`);
  v03AdminCookies = (await page.context().cookies()).map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
  }));

  await page.getByRole('button', { name: /^管\s*理$/ }).click();
  await page.getByRole('tab', { name: '数据备份' }).click();
  await expect(page.getByText('SQLite 在线一致性热备（VACUUM INTO）')).toBeVisible();

  // 创建在线热备快照
  await page.getByRole('button', { name: '立即创建热备快照' }).click();
  await expect(page.getByText(/热备快照已创建/)).toBeVisible();

  const backupCode = page.locator('code', { hasText: /^aap-backup-.*\.zip$/ }).first();
  await expect(backupCode).toBeVisible();
  const filename = (await backupCode.textContent())!.trim();

  // 通过带登录态的请求下载并校验 zip 文件头（PK\x03\x04）
  const dl = await page.request.get(`/api/admin/backups/${encodeURIComponent(filename)}`);
  expect(dl.status()).toBe(200);
  const body = await dl.body();
  expect(body.length).toBeGreaterThan(500);
  expect(body[0]).toBe(0x50); // 'P'
  expect(body[1]).toBe(0x4b); // 'K'

  // 删除快照并确认从列表移除
  const row = page.locator('tr', { hasText: filename });
  await row.getByRole('button', { name: /^删\s*除$/ }).click();
  await page.locator('.ant-popconfirm button.ant-btn-primary').click();
  await expect(page.getByText('已删除')).toBeVisible();
  await expect(page.locator('code', { hasText: filename })).toHaveCount(0);
});

/** v0.3 验收主链路③：应用分组管理、首页字母序/置顶与最近使用区、访客可见性与卡片权限标记开关 */
test('首页分组管理 + 置顶/最近使用区 + 访客仅公开与卡片标记开关', async ({ page, browser }) => {
  test.skip(v03AdminCookies.length === 0, '依赖链路②建立的管理员会话');
  await page.context().addCookies(v03AdminCookies);

  // 通过管理员 API 准备两个测试 HTML 应用（一个需登录、一个公开）
  const c1 = await page.request.post('/api/admin/apps/html', {
    headers: { origin: PORTAL },
    data: {
      id: 'e2e-login-tool',
      name: 'Alpha 登录工具',
      description: '仅登录可见',
      html: '<!doctype html><html><body>LOGIN-TOOL</body></html>',
      visibility: 'login',
    },
  });
  expect(c1.status()).toBe(200);

  const c2 = await page.request.post('/api/admin/apps/html', {
    headers: { origin: PORTAL },
    data: {
      id: 'e2e-pub-tool',
      name: 'Beta 公开工具',
      description: '访客公开可用',
      html: '<!doctype html><html><body>PUB-TOOL</body></html>',
      visibility: 'public',
    },
  });
  expect(c2.status()).toBe(200);

  // 1. 管理后台 → 应用管理 → 新建应用分组并分配应用
  await page.goto('/admin');
  await page.getByRole('tab', { name: '应用管理' }).click();
  const groupCard = page.locator('.ant-card', { hasText: '应用分组管理' }).first();
  await expect(groupCard).toBeVisible();
  await groupCard.getByRole('button', { name: '新建分组' }).click();

  const createModal = page.locator('.ant-modal-content', { hasText: '新建应用分组' });
  await createModal.getByPlaceholder('如：AI 助手、研发工具、办公效率').fill('效率工具');
  await createModal.getByRole('button', { name: /^创\s*建$/ }).click();
  await expect(page.getByText('分组已创建')).toBeVisible();

  const effRow = groupCard.locator('tr', { hasText: '效率工具' });
  await expect(effRow).toBeVisible();
  await effRow.getByRole('button', { name: '分配应用' }).click();

  const assignModal = page.locator('.ant-modal-content', { hasText: '分配应用：效率工具' });
  await assignModal.locator('.ant-select-selector').click();
  await page.locator('.ant-select-item-option', { hasText: 'Beta 公开工具' }).click();
  await page.keyboard.press('Escape');
  await assignModal.getByRole('button', { name: '保存分配' }).click();
  await expect(page.getByText('分组应用已更新')).toBeVisible();

  // 2. 回到首页验证分组展示 + 置顶区 + 最近使用回落
  await page.goto('/');
  await expect(page.locator('h3', { hasText: '效率工具' })).toBeVisible();
  await expect(page.locator('h3', { hasText: '默认分组' })).toBeVisible();

  // 点击置顶按钮 → 顶部出现「置顶应用」区
  await page.getByRole('button', { name: '置顶 Beta 公开工具' }).first().click();
  const pinnedSec = page.getByTestId('pinned-section');
  await expect(pinnedSec).toBeVisible();
  await expect(pinnedSec.getByText('Beta 公开工具')).toBeVisible();

  // 取消置顶后访问演示应用 → 回到首页自动显示「最近使用」区
  await pinnedSec.getByRole('button', { name: '取消置顶 Beta 公开工具' }).click();
  await expect(pinnedSec).toHaveCount(0);

  await page.goto('/app/demo/');
  await expect(page.locator('#upstream-marker')).toHaveText('DEMO-UPSTREAM-OK');
  await page.goto('/');
  const recentSec = page.getByTestId('recent-section');
  await expect(recentSec).toBeVisible();
  await expect(recentSec.getByText('演示应用')).toBeVisible();

  // 3. 在管理后台切换：访客仅见公开应用 + 隐藏卡片权限标记
  await page.goto('/admin');
  await page.getByRole('tab', { name: '应用管理' }).click();
  const visForm = page.locator('form', { hasText: '首页展示与可见性' }).first();
  await expect(visForm).toBeVisible();
  await visForm.locator('.ant-select-selector').click();
  await page.locator('.ant-select-item-option', { hasText: '仅公开应用' }).click();
  const badgeSwitch = visForm.locator('.ant-switch').first();
  if ((await badgeSwitch.getAttribute('class'))?.includes('ant-switch-checked')) {
    await badgeSwitch.click();
  }
  await visForm.getByRole('button', { name: /保存/ }).click();
  await expect(page.getByText('已保存并即时生效')).toBeVisible();

  // 4. 未登录访客打开首页：只见公开应用、无权限标记 Tag、无置顶/最近区
  const guestCtx = await browser.newContext({ baseURL: PORTAL, locale: 'zh-CN' });
  const guestPage = await guestCtx.newPage();
  await guestPage.goto('/');
  await expect(guestPage.getByText('Beta 公开工具')).toBeVisible();
  await expect(guestPage.getByText('演示应用')).toBeVisible();
  await expect(guestPage.getByText('Alpha 登录工具')).toHaveCount(0);
  await expect(guestPage.getByText('E2E MCP 笔记')).toHaveCount(0);
  await expect(guestPage.locator('.ant-tag')).toHaveCount(0);
  await expect(guestPage.getByTestId('pinned-section')).toHaveCount(0);
  await expect(guestPage.getByTestId('recent-section')).toHaveCount(0);
  await guestCtx.close();

  // 还原默认设置，避免影响后续测试
  await page.request.put('/api/admin/settings', {
    headers: { origin: PORTAL },
    data: { GUEST_APP_VISIBILITY: 'all', SHOW_APP_VISIBILITY_BADGE: 'true' },
  });
});
