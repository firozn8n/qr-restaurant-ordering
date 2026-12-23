#!/bin/bash
# Nightly backup: makes a safe copy of the SQLite database and copies it, plus the dish photos,
# to a folder on the host. Schedule it with cron, for example at 3:00 AM:
#   30 21 * * * /root/qr-backup.sh >> /root/qr-backup.log 2>&1      (21:30 UTC = 3:00 AM India)
set -e
DATE=$(date +%F)
DEST=/root/qr-backups
mkdir -p "$DEST"
docker exec -i qr-order node - << 'EOF'
const fs = require("fs");
const Database = require("better-sqlite3");
fs.mkdirSync("/data/backups", { recursive: true });
const db = new Database("/data/restaurant.db");
const file = "/data/backups/nightly.db";
fs.rmSync(file, { force: true });
db.backup(file).then(() => { db.close(); console.log("DB backup saved"); });
EOF
docker cp "qr-order:/data/backups/nightly.db" "$DEST/restaurant-$DATE.db"
rm -rf "$DEST/photos-latest"
docker cp qr-order:/data/photos "$DEST/photos-latest"
find "$DEST" -name 'restaurant-*.db' -mtime +14 -delete
echo "Backup finished: $DATE"
