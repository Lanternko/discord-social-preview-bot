# Deploy & Run

## Running locally

僅在隔離的開發目錄使用測試 Bot 和獨立資料。

```bash
npm ci
npm run memory:setup
npx playwright install chromium
npx playwright install-deps chromium
cp .env.example .env   # fill in DISCORD_TOKEN
npm start
```

每次安裝依賴後，需在實際執行目錄跑 `npm run memory:setup` 安裝約 130 MiB 的本機語意模型。模型缺失時只有文字及錯字搜尋。測試機可用 `TEST_MEMORY_MODEL=true npm run test:memory` 驗證。新增的 /memory 子指令在 Bot 重啟後由既有註冊流程更新。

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

- **Turn log** (`data/ai-turn-log.json`): turns older than `AI_TURN_LOG_RETENTION_DAYS` (90) are pruned.
- **Repost records** (`data/repost-police.json`): sightings older than 7 days (`REPOST_WINDOW_MS`) are pruned; `/repost-police` off deletes the guild's records at once.
- **One-time repost history**: put approved guild channel IDs (one per line) in `data/repost-police.json.request` before restart. The bot consumes it once, indexes supported links from the last seven days without posting, and logs per-channel totals under `[repost-history]`. A failed channel requires a new request.
- **Guilds the bot left**: `guildDelete` only records the time in `data/guild-departures.json`; the sweep erases that guild's data `GUILD_DATA_RETENTION_DAYS` (30) later, after re-checking the bot is still not a member. Rejoining cancels it. Guilds that left while the bot was down are picked up by comparing the stores against the guild list at sweep time — **so the first sweep after this ships starts the 30-day clock for every guild the bot has ever left.**
- **`.bak` files** are overwritten with the post-erasure state whenever something is erased.
- **`bot.log`**: rotated by logrotate, 14 days kept. Config: [scripts/bot-logrotate.conf](../scripts/bot-logrotate.conf). It is a user crontab line, **not installed by the repo** — add it once per host:

  ```cron
  17 4 * * * /usr/sbin/logrotate -s $HOME/.local/state/dspb-logrotate.status $HOME/side_projects/apps/discord-social-preview-bot/scripts/bot-logrotate.conf
  ```

- **Manual snapshots are outside all of the above.** `data/backups/` and one-off copies like `data/user-profiles.json.pre-*` are made by hand and nothing prunes them — they keep whatever was erased since. Delete them once the migration they guard is settled.

## Future hardening (not yet done)

- systemd service for auto-restart on crash/reboot (cron watchdog above covers the common case)
