/**
 * CLI 在线一致性热备命令（pnpm --filter @aap/server backup / node dist/cli/backup.js）：
 * 支持 cron 定时热备到 NAS 共享目录。
 * 参数：
 *   --include-master-key   将 data/master.key 一并打入压缩包（默认不包含）
 *   --out <path>           可选：创建完成后复制一份到指定路径或目录（如 NAS 挂载点）
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config/index.js';
import { closeDb, initDb } from '../db/index.js';
import { createHotBackup } from '../lib/backup.js';

function parseArgs(argv: string[]): { includeMasterKey: boolean; out: string | null } {
  let includeMasterKey = false;
  let out: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--include-master-key') includeMasterKey = true;
    else if (a === '--out' && argv[i + 1]) {
      out = argv[++i]!;
    }
  }
  return { includeMasterKey, out };
}

function main(): void {
  if (config.databaseTarget.kind !== 'sqlite') {
    console.error('[backup] 当前仅支持 SQLite 数据库热备');
    process.exit(1);
  }
  const args = parseArgs(process.argv.slice(2));
  initDb({ file: config.databaseTarget.file, migrationsDir: config.migrationsDir });
  try {
    const res = createHotBackup({ includeMasterKey: args.includeMasterKey });
    let copiedTo: string | null = null;
    if (args.out) {
      const target =
        fs.existsSync(args.out) && fs.statSync(args.out).isDirectory()
          ? path.join(args.out, res.filename)
          : args.out;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(res.filePath, target);
      copiedTo = target;
    }
    console.log(
      JSON.stringify(
        {
          ok: true,
          filename: res.filename,
          filePath: res.filePath,
          copiedTo,
          sizeBytes: res.sizeBytes,
          includeMasterKey: res.includeMasterKey,
          appsBackedUp: res.appsBackedUp,
        },
        null,
        2,
      ),
    );
  } finally {
    closeDb();
  }
}

main();
