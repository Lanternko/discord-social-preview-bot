# Discord Social Preview Bot

貼社群連結，自動回完整預覽的 Discord bot——Threads、X、Instagram 這些 Discord 原生預覽常常壞掉的平台都能正常顯示，影片直接上傳成能播的。附帶一個害羞內向的 AI 人格「西寶」可以聊天。

### [👉 邀請西寶到你的伺服器](https://discord.com/oauth2/authorize?client_id=1491051091524059316&permissions=2815164231806016&scope=bot+applications.commands)

不想自己架設就直接邀請：預覽功能完整可用，AI 聊天每個伺服器每天 20 次免費（用 `/ai-key` 設定自己的 DeepSeek 金鑰就不限次數）。

<img width="609" height="484" alt="預覽範例" src="https://github.com/user-attachments/assets/51f4fd21-25cc-4a7d-befb-3c58bd5c9ae8" />
<img width="514" height="83" alt="西寶回覆" src="https://github.com/user-attachments/assets/74e30b1e-e0a0-4016-8e4c-5cfc3c838b71" />
<img width="855" height="109" alt="西寶回覆" src="https://github.com/user-attachments/assets/dacb0a19-0529-4832-ac58-d52c42acf566" />

---

## 功能

**連結預覽**

- **支援平台**：Threads / X (Twitter) / Instagram（貼文、Reels）/ Reddit / Pixiv / Bluesky / Bilibili / Facebook / Pinterest / 巴哈姆特 / PTT
- **影片能播**：Threads、Bilibili、Pinterest 等的影片會下載後直接上傳；太大放不下才改貼可播放的轉址連結
- **多圖相簿**、**長圖自動拼回一張**、X / Pixiv 的 R18 圖**打碼後上傳**
- **X 外文貼文一鍵翻譯**成繁體中文（按鈕切換，大家都看得到）
- **多層 fallback**：主要來源失敗會依序退到備用 viewer、OG 資訊卡，全部失敗才回「預覽載入失敗」
- 自動去除 `fbclid` / `utm_*` / `igsh` 等追蹤參數；同頻道 60 秒內同連結只回一次
- 用 `||網址||` 防雷時，西寶會遮住整張預覽卡。翻譯只顯示給點擊者，無法產生卡片時只貼防雷連結。同一則訊息可混貼一般與防雷網址，重複網址優先防雷。
- 訊息含 `nopreview` / `previewignore` / `fxignore` → 跳過
- 在西寶的訊息按 🗑️（或右鍵 → 應用程式 →「刪除西寶訊息」）可刪掉預覽

各平台的詳細路由與 fallback 順序見 [docs/routing.md](docs/routing.md)。

**@西寶 聊天**

- `@西寶` 就能聊天；附圖她看得到；記得頻道最近對話與群友的長期印象
- 說「講個故事」「模仿某某」「你會什麼」會觸發對應技能
- `抽籤` / `運勢` 抽今日運勢，`道歉` 固定台詞（不經 AI）
- 會用伺服器的貼圖與 emoji；`/voice` 讓她用語音回答

> 「西寶」只是預設名稱與人格：改 Discord 上的 bot 名稱即可改名，`.env` 設 `AI_PERSONA="你是..."` 即可換掉整個人格。

[查看西寶最近的更新](src/ai/skills/help-changelog.md)

---

## 指令

**大家都能用**

| 指令 | 用途 |
|---|---|
| `/help` | 功能與設定說明 |
| `/voice` | 讓西寶用語音回答 |
| `/memory off`、`on`、`status` | 清除並持續停用、重新開啟、查看設定（各伺服器獨立） |
| `/memory event text:週六兩點在車站集合` | 記下目前頻道或討論串的共同事件，其他成員也能查詢 |
| `/memory search query:集合` | 私下搜尋自己的個人問答。可指定來源頻道，選 `events:true` 改查該處的共同事件 |
| `/memory show\|guild\|forget-me` | 查看西寶對你、對這個群的記憶；`forget-me` 刪除你在該伺服器的記憶、對話紀錄、活躍度統計與重複貼文紀錄 |
| `/servers` | bot 加入了幾個伺服器 |

**伺服器設定**（任何人都能查看，更改需「管理伺服器」）

| 指令 | 用途 |
|---|---|
| `/ai-tier` | AI 方案 |
| `/ai-key set\|status\|remove` | 本伺服器的 DeepSeek 金鑰 |
| `/ai-chat` | 開關「回覆／@everyone 叫出西寶」 |
| `/repost-police` | 海巡警察：提醒 7 天內重複貼的貼文（預設開啟） |
| `/language` | 西寶的回覆語言 |
| `/schedule add\|list\|remove` | 每日排程（床邊故事 / 早安問候 / 今日回顧） |
| `/memory forget-user` | 刪除指定使用者的記憶（需管理員） |

### AI 方案

| 方案 | 回覆長度 | 對話記憶 | 同頻道近 10 分鐘前文 | 費用 |
|---|---|---|---|---|
| **入門**（預設） | 最多 4 句 | 8 輪 | 最近 8 則 | 預設每伺服器每天免費 20 次 |
| **標準** | 最多 8 句 | 40 輪 | 最近 15 則 | 需自備 DeepSeek 金鑰 |
| **精細** | 最多 15 句 | 60 輪 | 最近 15 則 | 需自備 DeepSeek 金鑰 |

免費用量另受全站上限限制。用完會收到提示，台北時間每天 0 點重置。`/ai-key status` 可查看實際生效的方案、文字模型設定及額度。

到 [platform.deepseek.com](https://platform.deepseek.com/) 申請金鑰並儲值 → `/ai-key set` → `/ai-tier level:標準`。自備有效金鑰後，入門方案也由該金鑰付費。**金鑰只用 `/ai-key set` 輸入，絕對不要貼在聊天裡。**

---

## 自己架設

需要 Node.js 24+ 與一個 Discord bot token；最少只填 `DISCORD_TOKEN` 就能跑。安裝步驟、AI 金鑰設定、Docker 與疑難排解見 **[docs/self-hosting.md](docs/self-hosting.md)**。

---

## 開發

- 入口 [src/index.js](src/index.js) 只負責啟動與派發；任務入口與模組分工見 [docs/architecture.md](docs/architecture.md)
- `npm test` 跑全部 smoke，說明見 [docs/scripts.md](docs/scripts.md)
- 部署與重啟見 [docs/deploy.md](docs/deploy.md)；貢獻流程與注意事項見 [AGENTS.md](AGENTS.md)

## License

尚未加上 license 檔。
