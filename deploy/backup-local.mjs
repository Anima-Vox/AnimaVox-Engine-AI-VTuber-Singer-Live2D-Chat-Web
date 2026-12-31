#!/usr/bin/env node
/**
 * 本机备份（Windows / Linux 都可用，只用 Node.js 内建功能）：
 * 把数据库做一份一致的快照（后端运行中也安全），连同模型调用日志复制到备份文件夹，保留 14 天。
 *
 * 用法（在仓库根目录）：node deploy/backup-local.mjs D:/AnimaVox-backup
 * 每天自动执行：Windows「工作排程器」新增工作 → 每天 04:00 →
 *   程序：node　参数：deploy/backup-local.mjs D:/AnimaVox-backup　起始位置：仓库根目录
 * 备份文件夹请放在另一颗硬盘或云端同步盘，不要和仓库同一个资料夹。
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dest = path.resolve(process.argv[2] || 'backups');
const dbPath = path.resolve('backend/data/animavox.db');
const logPath = path.resolve('backend/data/llm_calls.jsonl');
const now = new Date();
// 用电脑本地的日期命名（toISOString 是 UTC，台湾凌晨会变成前一天）
const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
const KEEP_DAYS = 14;

if (!existsSync(dbPath)) {
  console.error(`找不到数据库：${dbPath}（请在仓库根目录执行）`);
  process.exit(1);
}
mkdirSync(dest, { recursive: true });

const target = path.join(dest, `animavox-${day}.db`);
rmSync(target, { force: true });
const db = new DatabaseSync(dbPath, { readOnly: true });
// VACUUM INTO：在后端运行中也能取得一致的完整副本
db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
db.close();

if (existsSync(logPath)) {
  copyFileSync(logPath, path.join(dest, `llm_calls-${day}.jsonl`));
}

const cutoff = Date.now() - KEEP_DAYS * 86_400_000;
for (const name of readdirSync(dest)) {
  const file = path.join(dest, name);
  if (/^(animavox|llm_calls)-\d{4}-\d{2}-\d{2}\./.test(name) && statSync(file).mtimeMs < cutoff) {
    rmSync(file);
  }
}
console.log(`备份完成：${target}`);
