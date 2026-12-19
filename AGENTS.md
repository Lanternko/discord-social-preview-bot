全程以繁體中文回覆。

開發規則：
1. 新功能、行為變更、整體重構，一律在新分支上工作，不直接修改 main。
2. 只有文件 typo 或非常小的安全修補，才考慮直接在 main 處理；若有疑問，仍優先開分支。
3. 只要變更會影響遠端伺服器或協作者，就必須 commit 並 push 到 GitHub，不能只停留在本機。
4. 回報狀態時要清楚說明：目前分支、是否已 commit、是否已 push。
5. 修改文件時要明確指出檔案位置。
6. 維持既有檔名，不任意改名。

此 repo 的實務規則：
- 遠端伺服器是看 GitHub 分支/主線，不看本機工作樹。
- 本機測試可以先做，但只要使用者要求交付，就要 push。
- 若遠端歷史被重寫，先 fetch --all --prune，再 reset 到 origin 對應分支。

## 開工與交付

- 先看 `git status -sb`、`git worktree list`。正式 Bot 從共用主工作樹啟動，未提交修改也會在重啟後生效。禁止在該處開發、切分支、跑測試或直接提交。從最新 `origin/main` 建獨立 worktree，使用 Node 24+、`npm ci`，不連結正式 `data/` 或 `.env`。
- 保持單一職責與變更範圍。逐檔檢查暫存差異，不提交金鑰、日誌、資料或依賴連結。不得替 Gemini 金鑰專案啟用計費。
- 推送工作分支，透過 PR 合入 main，禁止直推 main。合併前在隔離環境通過 `npm test`。回報分支、commit、push、測試狀態。推送不代表授權合併、重啟或正式部署，操作前查[部署流程](docs/deploy.md)。
- 上述歷史重寫流程只適用於確認可重建、已保全未提交工作的目標分支。正式目錄若無法快轉就停止，見[部署](docs/deploy.md)。

## 依任務選讀

| 需求 | 先看 | 驗收 |
|---|---|---|
| 預覽、防雷、翻譯、影片、空卡 | [路由](docs/routing.md)、[防雷](docs/routing.md#防雷與翻譯) | test:routing，翻譯另跑 test:translation |
| 西寶按表情、貼圖、人格、技能 | [人格](docs/persona.md)、[按表情](docs/persona.md#按表情reactions)、[技能](docs/skills.md) | test:pure、test:skills |
| 回顧失敗、HTTP 400、冷卻、圖片辨識 | [供應商](docs/ai-providers.md)、[回顧失敗](docs/ai-providers.md#回顧失敗http-400-與餘額誤報) | test:circuit |
| 忘記群友、別名、證據、刪除記憶 | [記憶](docs/memory.md) | test:pure、test:circuit |
| 接續未完工作、舊決策 | [交接](todo.md) | 核對分支、差異與未驗項 |

其他任務查[架構](docs/architecture.md)、[設定](docs/env.md)、[測試](docs/scripts.md)。只讀命中章節，歷史評測 JSON 按需取用。規則改在此處，領域細節留在對應文件。
