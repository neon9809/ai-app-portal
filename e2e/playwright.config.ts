import fs from 'node:fs';
import path from 'node:path';
import { chromium, defineConfig } from '@playwright/test';

function resolveBrowserExecutable(): string | undefined {
  if (process.env.PLAYWRIGHT_EXECUTABLE_PATH) return process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  try {
    if (fs.existsSync(chromium.executablePath())) return undefined;
  } catch {
    /* ignore */
  }
  for (const candidate of ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

const executablePath = resolveBrowserExecutable();

export default defineConfig({
  testDir: __dirname,
  timeout: 90_000,
  globalSetup: require.resolve('./global-setup-entry'),
  globalTeardown: require.resolve('./global-teardown'),
  use: {
    baseURL: 'http://127.0.0.1:9910',
    locale: 'zh-CN',
    viewport: { width: 1280, height: 800 },
    ...(executablePath ? { launchOptions: { executablePath } } : {}),
  },
  reporter: [['list']],
  // 同一 worker 串行执行（共享服务端状态）
  workers: 1,
  outputDir: path.join(__dirname, '.run', 'artifacts'),
});
