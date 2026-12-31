#!/usr/bin/env bash
# 每天备份数据库与模型调用日志，保留 14 天（只在 Linux 云服务器用）。
# 排程：crontab -e，加一行   0 4 * * * /opt/animavox/app/deploy/backup.sh
# 需要先安装：sudo apt install -y sqlite3
set -euo pipefail
APP=/opt/animavox/app
DEST=/opt/animavox/backups
mkdir -p "$DEST"
sqlite3 "$APP/backend/data/animavox.db" ".backup '$DEST/animavox-$(date +%F).db'"
cp "$APP/backend/data/llm_calls.jsonl" "$DEST/llm_calls-$(date +%F).jsonl" 2>/dev/null || true
find "$DEST" -type f -mtime +14 -delete
