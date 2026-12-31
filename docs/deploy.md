# Deploy & Run

## Running locally

僅在隔離的開發目錄使用測試 Bot 和獨立資料。

```bash
npm ci
npx playwright install chromium
npx playwright install-deps chromium
cp .env.example .env   # fill in DISCORD_TOKEN
npm start
```

Node 24 內建 SQLite 即可搜尋。首次開啟 v1 資料庫會自動升級到 v2，為既有問答和共同事件建立 FTS5 索引。主機缺少 FTS5 時會使用本機 JavaScript 排序。可在隔離工作樹執行 `npm run eval:recall` 驗證。若不希望聊天額外使用模型改寫查詢詞，設定 `AI_MEMORY_QUERY_REWRITE=false`。

IG Reel 上傳與影片問答需要 `ffmpeg` 和 yt-dlp：`uv tool install "yt-dlp[default]"`。IG 改版後抓不到時先跑 `uv tool upgrade yt-dlp`，不用重啟 Bot。沒裝時 Reel 退回 viewer。

## Production deployment

GitHub main 是發布來源。正式機的 [watchdog](../scripts/bot-watchdog.sh) 從腳本中的 REPO 工作目錄啟動 Node，重啟會讀到當時的檔案，包括未提交變更。push 不會自行更新該目錄，磁碟上的 HEAD 也不能證明已執行中的程序載入哪一版。

### 先唯讀核對

在正式主機上執行。若沒有主機權限，將執行狀態標為待驗。

```bash
cd ~/side_projects/apps/discord-social-preview-bot || exit 1
git status -sb
git rev-parse HEAD
git worktree list
crontab -l | grep -E '^[[:space:]]*[^#[:space:]].*bot-watchdog[.]sh'
for pid in $(pgrep -f '^(/[^ ]*/)?node src/index.js$'); do
  printf '%s ' "$pid"
  readlink "/proc/$pid/cwd"
  readlink "/proc/$pid/exe"
done
```

核對 cron 指向此目錄的腳本、排程服務狀態、執行檔、完整參數和工作目錄。排程存在不保證服務正常。舊筆記所稱「watchdog 停用」已過時，維護前重新查證。腳本會重啟或終止重複程序，不能用來檢查狀態。只有經授權要停機維護時才暫停相應排程，記下原狀並於結束後恢復及驗證。

### 離線遷移至 SQLite

首次從 JSON 版本升級時，在一般發布步驟的快轉與重新啟動之間安排離線維護。先取得停機與遷移授權，暫停已核對的 watchdog，僅停止目標 Bot，確認沒有其他寫入者，並保留受限的回退副本。使用 Node 24 以上版本。

1. 確認資料目錄正確。工具讀取 `memory-preferences.json`、`ai-turn-log.json`、`user-profiles.json`、`guild-profiles.json`、`familiarity.json`、`repost-police.json`、`message-provenance.json`。未建立的類別視為空，七份全缺或檔案無法解析會停止。先核對既有檔案清單，特別確認停用設定沒有遺失。
2. 預演會在記憶體建表並完整核對，不建立磁碟資料庫。確認預演統計後再執行單筆交易匯入與驗證。以下命令適用於預設路徑，逐步確認結果後再執行下一步。

```bash
node scripts/migrate-to-sqlite.js --data-dir ./data --dry-run
node scripts/migrate-to-sqlite.js --data-dir ./data --verify
node scripts/migrate-to-sqlite.js --data-dir ./data --verify
```

3. 第一次 `--verify` 在提交前比較各表筆數、停用與重啟時間、問答配對、成員、別名證據、各類檔案及來源，再做外鍵和完整性檢查。第二次應顯示 `imported=false`、`verified=true`，只重讀核對。若失敗，保持服務停止，查明原因。不要用舊快照覆蓋已有寫入的資料庫。
4. 自訂資料庫路徑時，省略 `--data-dir` 並以程序環境明確設定與 Bot 相同的 `XIBAO_DB_PATH`。工具不讀取 `.env`。測試才使用 `--force`。全新安裝不需匯入。若專案資料目錄或資料庫旁有舊檔卻沒有匯入紀錄，Bot 會停止啟動，避免遺漏停用名單。
5. 驗證後才恢復 watchdog 並核對新程序。遷移工具保留原 JSON 和 `.bak`，人工確認後依留存政策移至受限封存或清除。恢復寫入後不再拿舊檔與新資料庫比對。若需回退，先停寫並保全最新資料和停用、刪除紀錄，避免直接回用過期的 JSON。WAL 模式下不要單獨複製執行中的主檔，應使用 SQLite 備份或先正常關閉所有連線。

### Redeploy after merging

1. 確認已授權正式發布、指定版本與回退範圍。在獨立工作樹用該版本執行 `npm ci`、`npm test`。測試會寫入相對於工作目錄的資料，禁止在正式目錄測試。預演使用隔離資料與測試 Bot，禁止在共用目錄切換分支。
2. 確認正式工作樹乾淨且分支符合預期（既有部署使用 `fix/recap-deepseek-empty`）。記錄舊 SHA。執行 `git fetch origin main`，核對 `git rev-parse origin/main` 和核准的 SHA。若有差異、依賴尚未備妥、程序歸屬不明或無法快轉，停止。
3. 保留正式分支，以 `git merge --ff-only "$APPROVED_SHA"`（先將 APPROVED_SHA 設為核准的完整 SHA） 更新，核對 HEAD。重啟前再次核對唯一目標 PID、cwd、exe 與 argv。僅終止該 PID，讓已確認運作的 watchdog 重啟。禁止以全機程序名稱批次終止。
4. 確認新 PID、目錄和本次啟動日誌。若驗證失敗，停止後續發布，依核准範圍從 main 開修復分支還原該次變更、測試、經 PR 合併後再快轉。不要在正式目錄切回本機 main 或強制重設。

### Verify restart success

After restart, check `bot.log` for these lines (in this order):

```
Logged in as 西寶#<discriminator>
目前已加入 <N> 個伺服器
[ai] chain=<provider1> → <provider2> → ... timeout=<N>ms
```

If slash commands changed in the deploy, also look for:

```
[commands] registered /<name>   # first time seeing a new command
[commands] updated /<name>      # existing command's description changed
```

No `[commands]` line appears when all registered commands already match — this is normal after a no-op restart.

**Red flags** — grep for these:

```bash
grep -i 'error\|unhandled\|ECONN\|ENOTFOUND' bot.log
grep 'chain exhausted' bot.log   # AI chain drained for every mention
```

## Secrets

`.env` lives on this machine, not in git. To rotate keys: edit with `nano` directly, or scp from a trusted machine.

## Data retention (privacy)

The privacy policy states these numbers; the code that keeps them true is [src/data-retention.js](../src/data-retention.js) (daily sweep, also runs at startup) and [src/data-erasure.js](../src/data-erasure.js). Grep `[retention]`.

- **Turn log** (`exchanges`, `channel_events`): turns older than `AI_TURN_LOG_RETENTION_DAYS` (90) are pruned.
- **Repost records** (`repost_sightings`) expire after 90 days (`REPOST_RETENTION_DAYS`). Rankings default to the last 30 days. Tickets and startup retries of unresolved Threads shares still look back only 7 days (`REPOST_WINDOW_MS`). Turning off `/repost-police` deletes the guild's records at once.
- **One-time repost history**: put approved guild channel IDs (one per line) in `data/repost-police.json.request` before restart. The bot consumes it once, indexes supported links from the last seven days without posting, and logs per-channel totals under `[repost-history]`. A failed channel requires a new request.
- **Guilds the bot left**: `guildDelete` only records the time in `data/guild-departures.json`; the sweep erases that guild's data `GUILD_DATA_RETENTION_DAYS` (30) later, after re-checking the bot is still not a member. Rejoining cancels it. Guilds that left while the bot was down are picked up by comparing the stores against the guild list at sweep time — **so the first sweep after this ships starts the 30-day clock for every guild the bot has ever left.**
- **排程來源**保留七天。高頻資料已改由 SQLite 交易刪除，舊版 JSON 和 `.bak` 不再更新。低頻設定及排程維持 JSON，於整群交易提交後清除，若檔案操作失敗，離群清理會在下次掃描重試。
- **`bot.log`**: rotated by logrotate, 14 days kept. Config: [scripts/bot-logrotate.conf](../scripts/bot-logrotate.conf). It is a user crontab line, **not installed by the repo** — add it once per host:

  ```cron
  17 4 * * * /usr/sbin/logrotate -s $HOME/.local/state/dspb-logrotate.status $HOME/side_projects/apps/discord-social-preview-bot/scripts/bot-logrotate.conf
  ```

- **Manual snapshots are outside all of the above.** `data/backups/` and one-off copies like `data/user-profiles.json.pre-*` are made by hand and nothing prunes them — they keep whatever was erased since. Delete them once the migration they guard is settled.

## Future hardening (not yet done)

- systemd service for auto-restart on crash/reboot (cron watchdog above covers the common case)
