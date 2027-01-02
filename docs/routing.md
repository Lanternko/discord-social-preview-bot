# Platform Routing (`buildPreviewPayloads`)

Top-level dispatcher: [src/preview.js](../src/preview.js). Per-platform builders under [src/platforms/](../src/platforms/).

## 防雷與翻譯

[extractPreviewLinks](../src/url-routing.js) 先正規化網址，同一則訊息的相同網址優先防雷。從 [preview.js](../src/preview.js) 追到 [buildSpoilerPreview](../src/spoiler-preview.js) 和 [sendPreviews](../src/discord-io.js)。整張卡都要遮住，無法建卡時只貼防雷連結。[翻譯](../src/translation-preview.js) 的防雷結果僅供點擊者查看，不得更新公開卡片。用 `npm run test:routing` 和 `npm run test:translation` 驗證混貼、降級和私密回覆。

Threads 公開圖卡的「翻譯成繁體中文」會在原文連結下方加入引用。「查看原文」直接移除譯文。一般訊息編輯 `content`，有附圖的 V2 訊息只改第一個 `TextDisplay` 與末尾按鈕，送回完整元件列表以保留圖卡、相簿、影片、替代文字和剩餘張數。忙碌、成功、還原、失敗四種編輯都不帶 `files` 或 `attachments`，讓 Discord 保留原附件。同一則訊息一次只接受一次操作，按鈕 ID 超過 100 字元時不建立按鈕。譯文按完整字素截斷，連結、換行、Markdown 跳脫、引言符號和張數提示合計最多 2000 字元。

公開與防雷圖卡都可能使用 `IsComponentsV2`。翻譯以外層 `Container` 的 `spoiler: true` 辨識防雷訊息。防雷圖卡把原文連結、`attachment://SPOILER_threads.png`、照片相簿（`SPOILER_photo1.webp` 起）、張數提示與按鈕放在同一個防雷容器內。圖卡與每張原圖都另設 `spoiler: true`。渲染失敗保留原防雷容器。Discord 拒收附件或容器（413、40005、50035）時只重送防雷連結。防雷翻譯在只給點擊者看的回覆中再加一層防雷容器，公開訊息保持原狀。

## Threads

同一則訊息內的 Threads 分享網址會先依官方分享代碼合併防雷狀態，忽略 `#comments` 等片段。若有防雷分享網址無法解析出貼文代碼，該則訊息內的所有 Threads 預覽一律防雷，其他平台不受影響。

Threads 的 `/share/<token>` 會由 [src/threads-url.js](../src/threads-url.js) 展開成 `https://www.threads.com/@user/post/id`，之後 probe、viewer 與本機 fallback 全部只使用這個 canonical URL。Resolver 只允許精確的官方 HTTPS share URL，使用 `redirect: manual` 讀取單一 `Location`（不跟隨），並再次驗證官方 host 與 post path；timeout 2.5 秒、最多 4 個並行請求、同 URL inflight dedupe，以及最多 512 筆的正／負快取。解析失敗時保留原 share URL，不會請求轉址目的地。展開後再按區分大小寫的貼文代碼去重，合併不同官方網域、帳號別名及 `/media` 版本，保留首次出現的順序。任一版本有防雷就只建立一張防雷卡。

### 深色圖卡

[Threads 路由](../src/platforms/threads.js) 先依下表建好原預覽，再為有正式貼文網址的純文字、引用、回覆、單圖和一般多圖附上 `threadsCard`。只有影片的貼文也附上，標記 `video: true`。圖影混合、登入牆、空殼與 viewer 降級都沿用原路徑。GraphQL 保留每層作者、頭像、驗證、時間、正文、圖片尺寸與互動數，引用只取一層。資料中的零與缺值分開保留，畫面只顯示正數。等尺寸的 2 到 4 張照片先試[全景拼接](../src/panorama.js)，接得起來就送拼好的長圖，接不起來或長圖超過這則訊息的上限才用圖卡，沿用同一份下載結果。只有這種候選才在記憶體保留原檔，改走圖卡時立即釋放。

[送出前](../src/discord-io.js) 檢查 `AttachFiles` 權限和上傳上限。[渲染器](../src/threads-card.js) 統一用 480 CSS px 寬、正文 17 px 排版，輸出 1360 px 寬的 PNG。Discord 桌面版把單張圖縮放進 600×350 CSS px 的框，顯示寬是「600、檔案像素寬、350×寬高比」三者取小；手機約以螢幕內容寬顯示（以 312 px 估算，未實機量測）。檔案夠寬，兩端都不會被放大而變糊：

- 矮的圖卡在桌面顯示成 600 px 寬，字約 21 px；手機字約 11 px。曾改存 380 px 寬的小圖讓桌面字小一點，但高 DPI 螢幕上會糊，已放棄。
- 高的圖卡會被 350 px 高度縮小，因此高度上限 500 px，桌面字最小約 12 px。超過就依序省略直接父文、上文與引用的行數和互動列，最後才減少正文。省略到最後一級時，有正文的首篇、父文與引用只留作者和一行字，沒有正文的改留「N 張圖片」標記。再放不下時，上文只剩引用可留的，引用壓成一行。這個上限由 `test:pure` 用真的 Chromium 量測，沒裝瀏覽器時會略過並印出提示。

照片一律不畫進圖卡，只在卡內以「N 張圖片」小標記表示，原圖放在下方相簿。Discord 每張圖最高顯示 350 px，照片塞進圖卡只剩約 130×170 px；單獨放時 3:4 直圖有 263×350 px，點開可查看獨立上傳的照片（重新編碼為 WebP，長邊上限 2048）。代價是桌面上圖卡寬、照片窄，這是使用者在「同卡照片變小」「左文右圖手機太小」「等寬雙卡留白」「照片跨兩張有縫」之間選定的取捨。互動圖示沿用 Threads 網頁的造型。回覆優先保留首篇與目標，空間足夠才加直接父文。圖卡畫頭像、作者資訊、內文、引用、回覆脈絡與互動數。公開預覽依媒體分三種排法，都停用提及，原文網址以角括號避免自動展開。

- 沒有附圖時送 `<原文網址>`、`threads.png` 附件和適用的翻譯按鈕。
- 有照片時（單張、多張、借自引用或上文的都一樣），送一則 Components V2 訊息。原文連結下方的第一個 `MediaGallery` 只放 `attachment://threads.png`，第二個相簿放可逐張點開的照片（`photo1.webp` 起，長寬上限 2048）。照片由 bot 下載後一起上傳，因為 Threads 的圖片連結幾天就到期，Discord 不留副本，外連相簿之後會破圖。下載失敗會重試一次。整本超過上傳上限時，先把每張依序縮到長寬 1080 以內。重試後仍失敗或仍放不下的那張保留原連結、順序不變，**只有這種情況日後會破圖**。優先選目標貼文的相簿，沒有圖才依序找引用、直接上文與首篇，各層先看該篇再看其引用。只取一組相簿，最多顯示 9 張，因為 Discord 每則訊息限 10 個附件，圖卡佔一個。超過 9 張時在相簿下方標示其餘張數，翻譯按鈕放最下方。
- 只有影片時，圖卡在上，上傳的 `video.mp4` 在下方另一個 `MediaGallery`，可直接播放。影片抓不到或圖卡畫不出來，就回到原本的播放器或 viewer 鏈，已下載的影片直接沿用。圖卡加影片超過上傳上限時也一樣，保留播放器、放棄圖卡。缺 `AttachFiles` 時不下載影片，直接走 viewer 鏈。

Discord 搜尋讀不到圖裡的字，替代文字是否收錄尚未在用戶端實測。公開圖卡把內文放進替代文字，目標貼文在最前面，最多 1024 字元。防雷圖卡不放，避免內文外露。防雷的影片貼文不建圖卡。V2 訊息讀回時 `attachments` 是空的，[看圖](../src/ai/vision.js)、[看影片](../src/ai/video-context.js)和[聊天上下文](../src/ai/group-context.js)都從 `MediaGallery` 取媒體與替代文字。純文字圖卡則讀 `threads.png` 附件的替代文字。兩者都要求作者是西寶自己，且訊息開頭是 Threads 貼文連結，其他 bot 的同名附件或相簿不算。一般聊天與回顧都讀得到公開圖卡的內文。聊天另外要求原訊息還在，且貼連結的人沒有關閉記憶。

缺附件權限、超過上限、排隊過久或渲染失敗就用原預覽。公開附件被 413 或 40005 拒絕、公開 V2 元件被 50035 或 30015 拒絕時，只重送一次原 embed 或相簿。影片圖卡被 413 或 40005 拒絕時重送不帶影片的原預覽，元件被拒絕時沿用已下載的影片改走 embed。網路結果不明時不重送。

頭像由渲染器下載，貼文照片在送出前下載。同一則貼文的每張照片只下載一次，放相簿和拼全景共用結果，只有失敗會重試一次。貼文照片全程序共用 6 個下載名額，每則貼文含排隊合計 4 秒逾時。名額只管下載與解碼，拼接與縮圖不計。兩者都只接受 HTTPS 的 `cdninstagram.com`、`fbcdn.net` 或其子網域，每次轉址重新驗證。每張上限 5 MiB、1600 萬像素，只接受 JPEG、PNG 和 WebP 靜態點陣圖。解碼後重新編碼，離線 Chromium 僅讀取內嵌圖片和本機字型，禁用 Service Worker。頭像失效顯示帳號首字。設定見[環境變數](env.md)。

### 原預覽與降級順序

| Condition | Output |
|---|---|
| No video and either no image (`isTextOnly`) or `twitterCard === "summary"` | Custom embed (text only) |
| Multiple images (`imageCount > 1`) | Multi-image carousel embed — 顯示前 `MULTI_IMAGE_PREVIEW_COUNT` 張（default 3）。若被截斷，最後一個 embed 的 description 追加提示（e.g. `... 還有 6 張`）。沒有 button — 原本每個 embed 的標題就連回原貼文。檢查順序早於 video；混合 image+video 走 carousel **並**帶 `videoAttachment`（discord-io 把 mp4 下載後當附件上傳，可播放影片在圖集下方；放不下就只剩 carousel、影片降級為封面）|
| Has video / `videoCount > 0` (regardless of og:image presence) | 先試 `videoAttachment`（下載 mp4 → 上傳可播放影片）；放不下 / 停用 / 逾時 → 依 `THREADS_VIEWER_HOSTS` 順序逐一嘗試 viewer → local `embedFallback`（canonical link +「影片無法載入」note） |
| `summary_large_image` + single image | Custom embed with image |
| Generic / partial metadata | Compact text embed |
| Probe error | 依序嘗試 `THREADS_VIEWER_HOSTS` → local canonical `embedFallback` |
| Login wall (`isThreadsLoginWall` — probe returned `Threads • Log in` / generic `Join Threads to share ideas…`) | Treated as a probe error → same ordered viewer chain → local fallback |
| Content-less stub (`isContentlessStub` — 停在 permalink 但只有 `Threads` 標題，無 description／card／媒體／ancestors) | Treated as a probe error → same ordered viewer chain → local fallback |

Local fallback 卡一律從 canonical `/@user/post/` 取作者（author 欄＋標題「@user 的 Threads 貼文」），並抓作者公開頁的 og:image 當頭像（只限 threads.com、帳號字元白名單、圖片須在 cdninstagram/fbcdn、3s 逾時、1h 快取；抓不到就不放）。被牆的三種情況（導回首頁／login wall／stub）在 probe.js 拋出時帶 `error.walled`，卡片說明改成「未登入看不到＋可能原因」，不再只寫「無法載入」；log 看 `threads viewer fallback walled=true`。

**回覆貼文的上文（reply context）**：分享出來的 Threads 連結很常是一則**回覆**，而 Threads 的 `og:description` 只帶那則回覆本身的文字——梗的鋪陳（被回覆的原貼文）完全不會進預覽。Probe 因此另外抓 `ancestors`：thread 頁面會把所有祖先貼文依 DOM 順序排在目標貼文之前，用**目標貼文自己的 permalink**（`<time>` 的 `<a href>`）定位目標，其前面的 `div[data-pressable-container]` 就是祖先鏈。**刻意不用捲動位置判斷**——頁面會自動把目標捲到頂端，但那是非同步的，用位置會踩到跟 media race 同一類的競態；permalink 不會。貼文內文則靠 role 辨識（`span[dir="auto"]` 且不在 `<a>`／`[role="button"]` 內、本身也不包 `<time>`），因為 Threads 的 class name 每次 build 都會換。

輸出格式（[src/platforms/threads.js](../src/platforms/threads.js) 的 `buildReplyDescription`）：祖先以 Discord 引言（`> `）呈現、標上 `**@作者**`，回覆本身在下方以 `↳ ` 開頭。鏈太深時只留 root（這串在講什麼）＋直接被回覆者（這則在回什麼），中間標 `⋯（中間還有 N 則）`。沒有主文時可用引用文字作為降級內容與翻譯來源。外部文字先跳脫 Discord Markdown、停用提及與網址展開，再加入 Bot 的引言和回覆前綴。PNG 和翻譯模型使用原文。

**Order is load-bearing.** See [src/platforms/threads.js](../src/platforms/threads.js) — the `if` ladder order determines which branch a mixed (image+video) post falls into. Hard-asserted by [scripts/routing-smoke.js](../scripts/routing-smoke.js):

- **MIXED case** (multi-image AND video → carousel gallery kept AND carries `videoAttachment` for a real uploaded video — NOT dropped to a bare video fixer that loses the images)
- **VIDEO-NO-IMAGE case** (video with `image=null` MUST still route to fixer chain — was a regression where `isTextOnly = !metadata.image` silently dropped these to text embed)

`isTextOnly` requires NO image AND NO video. A video-only post without `og:image` previously fell into the text-only branch and silently dropped the video.

**API 漏回媒體的補抓**：GraphQL 有時把含分享影片的貼文回成純文字（例如 `@sky650226/post/DesjdrOD8Mz`：`media_type=19`、候選圖片為空，但網頁內有影片）。API 沒有圖片或影片時，會再跑既有 Playwright probe，只接受已定位到目標貼文容器內的媒體，保留 API 原文與上文；補抓逾時、登入牆或找不到目標時仍保留文字卡。登入牆、重導首頁或空殼會加上 `walled`，即使 GraphQL 有文字也不產生 PNG。只有頭像 OG 圖不算補抓成功。這會讓真正的純文字貼文多一次瀏覽器讀取，結果沿用 metadata cache。`twitter:card=summary` 若同時抓到影片，仍走影片附件與 viewer fallback。

**Content-less stub guard** (`isContentlessStub` in [src/probe.js](../src/probe.js)): 被牆／已移除的貼文不一定會轉址離開 permalink，也不一定吐登入牆文案——2026-09-16 的 `@cuqhytr/post/DdRLvLZE-Rr` 停在原網址、17 個 meta tag、標題只有 `Threads`、沒有 description／card／媒體。那個形狀會掉進 `isTextOnly` 分支，被當成真的純文字貼文，產出一張內容只有「Threads」四個字的 embed。因此把「標題是裸站名（或空）且完全沒有內容」視為 probe miss，交給 viewer chain + local fallback。判準刻意保守：真貼文的標題一定帶作者（`X (@y) on Threads`），任何殘存的 postText／圖／影片／ancestors 都不會被丟掉。

**Login-wall guard** (`isThreadsLoginWall` in [src/probe.js](../src/probe.js)): Threads serves a logged-out `Threads • Log in` interstitial for sensitive / flagged posts even to a working probe. `fetchThreadsMetadata` detects it and throws. Discord 的 viewer unfurl 也會再驗證內容：空 embed、`Threads • Log in`、`Join Threads…` 與只有 `Thread` / `Threads` 的泛用卡片都視為失敗並嘗試下一個 viewer；第一個含實質文字或媒體的 embed 才停止。

Viewer 由 `THREADS_VIEWER_HOSTS` 設定，格式為最多三個逗號分隔的純 DNS hostname；預設順序 `fzthreads.com,fixthreads.seria.moe`。URL、path、port、IP、`localhost` 或超過三個值會在啟動時直接報錯。舊的 `FIXER_THREADS` / `FIXER_THREADS_SECONDARY` 仍作為相容設定。Threads 不帶 `recoverUrls`，預覽流程不抓取第三方 viewer HTML；所有 viewer 都失敗時改用已建好的 canonical local embed。

**Video attachment** ([src/video.js](../src/video.js)): a bot-built embed can't hold a playable video, so video / MIXED payloads carry `videoAttachment` (a direct mp4 URL). `sendPreviews` → `resolveOutgoing` downloads + re-uploads it as a Discord file (which DOES render an inline player). On any miss — disabled, guild not in `VIDEO_ATTACHMENT_GUILD_IDS`, over the guild's upload cap, at `VIDEO_ATTACHMENT_MAX_CONCURRENT`, or a fetch failure — it returns null and the payload keeps its existing behaviour (carousel for MIXED, fixer chain for video-only). A HEAD size pre-check + concurrency cap + per-fetch timeout keep a flood of video links from overwhelming the host. Env knobs in [env.md](env.md); pure gating asserted by `scripts/smoke.js`.

## Instagram

- **Stories** (`/stories/<username>/`): no fixer works — bot immediately replies with owner username in 西寶 voice; skips embed-check pipeline entirely.
- **Photo posts (`/p/`) — own gallery first (2026-11-17)**: [src/instagram-embed.js](../src/instagram-embed.js) fetches Instagram's `/p/<code>/embed/captioned/` page (bare `Mozilla/5.0` UA — a full Chrome UA gets the JS shell with no `contextJSON`) (2 s timeout; live fetches take 0.3–0.7 s). Carousels carry the post as `contextJSON` (@user, caption, every slide); single photos ship `"contextJSON":null`, so they are read from the static markup instead (`EmbeddedMediaImage` srcset → first ≤1080w entry, `UsernameText`, `<div class="Caption">` up to `CaptionComments`) — refused when the page says `"isSidecar":true` (would show 1 of N) or `EmbedBrokenMedia` (video). All slides photos → bot-built gallery (`buildInstagramGalleryEmbeds`, first `INSTAGRAM_MAX_IMAGES`, 1080px uncropped rendition, 「還有 N 張」 hint), pre-rendered so it suppresses at once. Why: the viewer fallback deinstagram mosaics a carousel into one 720×360 tile (~360px per photo), others show only slide 1. Any video slide / video post / fetch miss or timeout / page with no post → the viewer chain below (a video `/p/` post costs one wasted ~0.5 s fetch; the URL can't tell it apart). Reels never fetch. Grep `[instagram]`.
- **Reels / video posts — real mp4 first (2026-12-27)**: the payload carries `videoAttachment: { instagramPage }`, which [src/video.js](../src/video.js) hands to [src/social-video.js](../src/social-video.js): disk cache → anonymous yt-dlp (≤720p H.264, 30 s) → under the guild's upload cap as is, over it re-encoded to fit → uploaded with an @user + caption card. Carousels, login-walled reels, a missing yt-dlp or anything that can't fit → the viewer chain below, unchanged. Live run 2026-12-27 on 14 reels from bot.log: 12 uploaded, mostly 1.7–3.5 s (a 23 MB one 10.8 s with re-encoding), 2 restricted ones fell back. YouTube keeps Discord's own player. Grep `[social-video]`, `[video] instagram`.
- **Posts / Reels**: [src/instagram-url.js](../src/instagram-url.js) first normalizes `instagram.com` / `www.instagram.com`, singularizes `/reels/` to `/reel/`, removes query tracking, and validates the post shortcode. Discord then tries `INSTAGRAM_VIEWER_HOSTS` in order (default `oginstagram.com,instagram7.com,deinstagram.com,fxig.seria.moe`；fxig 2026-09-30 加在最後一層：reel DdvF1gjTizh 前三家都壞（403／空／og:video 實為 jpeg）只有它播得出，但它對另一支 reel 又是空 embed，所以只當後備；2026-09-20 起 oginstagram 排第一：instagram7 對照片貼文只給 Instagram logo 當 og:image，Discord 會渲染出沒圖的卡，抽樣 8/8 貼文在 oginstagram 都有真媒體。兩家都只服務 Discord，我們主機自己抓會被 Cloudflare／403 擋，所以只能用 Discord 端實測比較). Empty embeds, login walls, unavailable/not-found cards, and generic no-media cards advance to the next viewer; the first meaningful text/media embed wins. All viewers failing → **OG recovery** from `INSTAGRAM_OG_RECOVERY_HOSTS` (`instagram7.com,deinstagram.com,fxig.seria.moe`) **plus instagram.com itself** — all fetched concurrently (`recoverStrategy.collect`), then **merged**: the richest answer wins and the others fill its gaps → weak-card restore → local placeholder embed linked to the canonical Instagram URL (`placeholderFallback`).

**Why the origin is in the recovery list (2026-09-21):** fetched from our host with a Discordbot UA, `www.instagram.com/{p,reel}/<code>/` still serves `og:image` (the real cover) and `og:title` (`波波在 Instagram: "<caption>"`) — a source no third-party viewer outage can take away. instagram7 complements it: it keeps the caption but answers with the Instagram glyph (`/rsrc.php/…`) as `og:image`, which `recoverStrategy.normalizeMeta` strips so it cannot pass as a cover. Merging the two gives 作者 + 讚數/caption + 真封面.

**Detection (this is the load-bearing half).** A dead viewer does not return an empty unfurl — it returns a well-formed card saying "Temporarily unavailable / Couldn't load this post right now" (OGInstagram, 2026-09-21). The shared error vocabulary lives in [src/viewer-cards.js](../src/viewer-cards.js): HARD wording (只可能來自錯誤頁：temporarily unavailable / couldn't load / not found / something went wrong / rate limit / login wall) 一律否決，即使卡片有圖；SOFT wording（真 caption 也可能出現：try again / not available / private）只在沒有媒體時否決。IG 另外要求**必須有封面**（每則 IG 貼文都是照片或影片），且 viewer 自家 logo（`/rsrc.php/`、`logo.png` 之類）不算封面。判定被拒時 log 會印出實際卡片文字與理由（`reason=error:…`），新的失敗詞彙照著補進同一份清單即可。

**Dead video behind a good card (2026-09-30).** deinstagram kept `og:video` (play button) while the mp4 URL answered with a cover jpeg → Discord showed 「顯示影片失敗」 yet the card had text + cover so it passed. For Instagram, [src/embed-video-check.js](../src/embed-video-check.js) now probes each embed's `video.url` (Range 0-0 GET, 4s) and demotes the card (`reason=video-is-image` / `video-http-NNN`) so the chain moves to the next viewer. Only positive evidence rejects — timeout / blocked / unknown content-type is trusted. Wired via `classifyViewerPreviewChecked` in discord-io.

**Weak card（半成品卡）**: 有 caption 但沒有封面的 IG 卡不算成功，但也不丟掉——鏈條繼續找有封面的版本，全失敗時再把它貼回來（`layer=weak-viewerN`），OG recovery 成功時則把它的 caption/作者補進恢復卡。嚴格偵測因此不會讓使用者看到比原本更差的東西。

Viewer config accepts at most three plain DNS hostnames (Instagram: four) and retains legacy `FIXER_INSTAGRAM` / `FIXER_INSTAGRAM_SECONDARY` compatibility.

**Why these lists (2026-09-15):** bot.log since 2026-08-31 (264 previews) — instagram7 won ~68%, deinstagram 23, fxig only 9, all-failed 17. A reel then failed on all three while another bot's `oginstagram.com` unfurled fine, so oginstagram replaced fxig as viewer #2. oginstagram serves our host a Cloudflare challenge (403) but lets Discord's crawler through, so it is a Discord-side viewer only. Conversely, fetched from our host, instagram7 has the richest OG (@user + likes + caption + thumbnail) while fxig / deinstagram only give a generic title + cover — so instagram7 leads the OG recovery list. The placeholder ranks *below* OG recovery because it carries no post content.

## Bilibili

API-first via `https://api.bilibili.com/x/web-interface/view?bvid=...`. Success → custom embed (title / desc / cover / UP 主) **carrying a `videoAttachment`** — the direct mp4 at `https://media.<FIXER_BILIBILI>/video/<bvid>/1` (verified: `200 video/mp4`, no auth token; the `?_=` query is a cache-buster only). `resolveOutgoing` downloads + re-uploads it as a playable Discord video (MIXED-style, same mechanism as Threads). When the upload succeeds it **swaps the cover embed for a cover-less `videoAttachmentEmbeds`** (title / UP 主 / desc only) — the cover is just a still frame of the video, so keeping it would duplicate the player. On any miss (disabled / guild not allow-listed / over the upload cap / at `VIDEO_ATTACHMENT_MAX_CONCURRENT` / fetch fail) the attachment resolves to null and the payload keeps its full cover embed — no regression. (The embed swap is generic: `resolveOutgoing` applies `videoAttachmentEmbeds` whenever a video attaches; the Threads MIXED carousel omits it, so its gallery — whose images differ from the video — is untouched.) Bilibili is a video platform, so the mp4 is constructed straight from the BVID (no extra fetch). Failure (API error) → `FIXER_BILIBILI` (vxbilibili.com) with OG recovery. b23.tv short links are followed via redirect first.

## Pinterest

Hosts: `pinterest.com` + any country subdomain/TLD (`tw.pinterest.com`, `pinterest.co.uk`, …, matched by pattern in `url-routing.js`) and `pin.it`.

| Case | Result |
|---|---|
| pidgets hit, image only | custom embed (title / pinner / 564x image) |
| pidgets hit, `videos.video_list.V_720P` present | same embed + `videoAttachment`; uploaded → cover-less embed (`videoAttachmentEmbeds`) |
| pin.it that doesn't land on `/pin/<id>/`, deleted/private pin, API error | fixembed + OG recovery (fixer URL, then the pin page) |

Why pidgets and not og tags: the pin page's og:title/og:url frequently belong to a *different* (related) pin. Why not `is_video`: it's true on pins with no video list and false on pins that have one.

## Other platforms

| Platform | Hosts (`isXxxUrl`) | Fixer env var | Default |
|---|---|---|---|
| X / Twitter | x.com, twitter.com, mobile.twitter.com | `FIXER_TWITTER` (+ `FIXER_TWITTER_SECONDARY`) | `fxtwitter.com` (→ `vxtwitter.com`) |
| Reddit | reddit.com, old.reddit.com, redd.it | `FIXER_REDDIT` | `rxddit.com` |
| Pixiv | pixiv.net | `FIXER_PIXIV` | `phixiv.net` |
| Bluesky | bsky.app | `FIXER_BLUESKY` | `bskx.app` |
| Facebook | facebook.com, m.facebook.com, fb.watch | `FIXER_FACEBOOK` | `facebed.com` |
| Bahamut | forum.gamer.com.tw, m.gamer.com.tw | — | Custom embed via 純 fetch 快路徑（[bahamut-fetch.js](../src/bahamut-fetch.js)，~150-460ms），miss 才退 playwright probe（`[preview] bahamut-custom ... source=http|probe`）；登入 cookie 兩條路都吃。 Embed image = 文章第一張圖（GIF 會動）, og:image 只在文章沒圖時墊底（全站預設的 `bahaLOGO_*` 不算，純文字文就不放圖）；description 取 `.c-article__content` 的 innerText 保留原文分行（og:description 會把換行壓平，只當後備）；文章有 YouTube 嵌入時第一支影片網址當 message content，讓 Discord 自己 unfurl 出播放器（bot embed 塞不了播放器）。標題砍掉「@板名 哈啦板 - 巴哈姆特」尾巴、author 只留「暱稱 (帳號)」。restricted board → public-summary embed with login notice。場外（兒少保護警示）：設了 `BAHA_USER_ID`/`BAHA_PASSWORD` 就帶登入 cookie probe（被牆 → 強制重登再試一次），沒設或仍被牆 → 警示文字不當摘要、退回原連結 |
| PTT | ptt.cc | — | Custom embed via 純 fetch 快路徑（[ptt-fetch.js](../src/ptt-fetch.js)：靜態 HTML + `over18=1` cookie，~5-90ms）；miss（404 / 被導去年齡牆 / 版型改動）才退 playwright probe。兩條路吐同一個 metadata shape，`[preview] ptt-custom ... source=http|probe` 看得出走哪條 |

**pixiv 多頁作品走 embed 輪播、R18 走打碼卡**：phixiv 的 unfurl 只給第 1 頁、也不透露 R18。頁數／標題／作者／`xRestrict` 改打 pixiv 自己的 `www.pixiv.net/ajax/illust/<id>`（免金鑰免登入；phixiv 的 API 已停用並在回應裡指向這支）。第 2 頁以後的圖把首頁網址的 `_p0_` 換成 `_pN_` 即可，最多 `PIXIV_MAX_IMAGES`（預設 4）。**圖一定要走 phixiv 代理網址**——`i.pximg.net` 有 referer 防盜連，Discord 抓不到。R18（`xRestrict` > 0）的 `urls` 在未登入時整組是 null，改從 phixiv unfurl 的 og:image 取首頁再推算其餘頁。單頁全年齡作品維持 phixiv unfurl。grep `[pixiv]`。

**X 的純文字／單圖貼文先讓 Discord 原生 embed 上**：2026-09-27 拿 bot.log 真實連結實測原生 unfurl——單圖 29/29 有本文＋原尺寸大圖、純文字 2/2 有本文、約 0.9s 出現；影片 9/9 只有靜態封面（0 支能播）。所以非 R18、無影片、≤1 張圖、而且 `api.fxtwitter.com` 查得到的貼文，payload 帶 `nativeEmbedCheck: { statusId, requireImage }`，[src/native-embed.js](../src/native-embed.js) 每秒重抓使用者訊息、最多等 `NATIVE_EMBED_WAIT_MS`，看有沒有 `url` 含 `/status/<id>`、有文字（單圖還要有圖）的 embed。**全有或全無**：同一則訊息只要有一個 payload 不能交給原生、或任一張原生卡沒到，就整批照舊發——西寶成功後會 suppress 使用者訊息的**全部** embed，只補一半會把好的原生卡一起收掉。放手時 log `[native] discord embed ok, skip <url>`。

**X 的多圖貼文（非 R18）走 embed 輪播**：一張圖一個 embed、`url` 都指向同一則貼文，Discord 會併成一個相簿；圖直接指 `pbs.twimg.com?name=large`，由 Discord 去抓，bot 不經手流量。fixer unfurl 只給得出一張（fxtwitter 是 mosaic、vxtwitter 是 rendercombined 拼貼），所以多圖才自己組。單圖與含影片的貼文維持 fixer unfurl（影片要留原生播放器）。grep `[twitter] carousel`。

**切片全景圖（X、pixiv、Threads）**：畫師常把一張寬圖切成 2～4 張等大直條上傳，Discord 相簿把 4 張排成 2×2 就斷掉了。尺寸全部相同且沒被截斷時（X 看 fxtwitter 的尺寸；pixiv 多打一次 `/ajax/illust/<id>/pages`，只在 2～4 頁時打；Threads 用 GraphQL 每張 `candidates[0]` 的寬高、只看不含影片的輪播——probe 路徑沒尺寸就不拼），payload 另帶 `panoramaImages`；`resolveOutgoing` → [src/panorama.js](../src/panorama.js) 下載後逐道檢查接縫，**每一道**都要過四關才拼：①連續（接縫差異 ≤ 圖內相鄰欄差異的 4 倍）②有紋理（純色邊緣不算證據）③不是畫框（接縫要明顯比「這張自己的左右緣」更像——共用邊框/背景的漫畫頁、差分會在這關被擋）④對得準（上下錯開幾 px 要變差）。門檻用實測校過：真全景切片 162/171 會拼（漏掉的是接縫落在純色區，只是退回相簿），真實多頁作品 0/56、隨機湊對 0/3192 誤拼（只用①② 時是 2 件與 7/3192）。Threads 拿 prod log 裡 270 則 2～4 張純圖輪播重跑：73 則等大（多是手機照），拼了 1 則且是真全景，0 誤拼——少見但成本只有下載＋約 0.5s CPU、不耗 token。過關就用 sharp 橫拼成 `panorama.jpg`（寬上限 4096）掛在主 embed；任何一關不過/下載失敗/超過上傳上限/guild 不允許 → 原相簿照發。沿用影片附件的閘門（`VIDEO_ATTACHMENT_*`）。R-18 走打碼附件，不拼。grep `[panorama]`。

**X 的 R18 貼文（`possibly_sensitive`）走西寶自製卡**：建 payload 時查 `api.fxtwitter.com/status/<id>`，是敏感且有照片就不貼 fixer 連結（viewer 會把圖直接攤開），改成 author＋內文的 embed，底下把照片全部（最多 `TWEET_SPOILER_MAX_IMAGES`＝4，Twitter 單則上限）以 `SPOILER_` 檔名上傳成打碼附件——fixer unfurl 只看得到首圖或一張四合一拼圖，自製卡才每張都在、也才打得了碼。圖取 `?name=large`（長邊 2048，約 orig 的 1/4 大小）。超過上限／停用／併發滿／下載失敗 → 退成 `🔞 ||vxtwitter 連結||`，讓 Discord 自己把 unfurl 打碼。敏感的影片貼文不走這條（要整支下載才蓋得住縮圖），維持 fixer 鏈。grep `[spoiler]`。

X 的 fxtwitter unfurl 會被判無效而改貼 vxtwitter 的三種情況：「This post is unavailable」殘頁、只剩「名字 (@帳號)」沒內文也沒圖、以及貼文明明有媒體（建 payload 時非同步查 `api.fxtwitter.com/status/<id>`，embed check 時才 await）卻 unfurl 成沒圖的卡。查詢失敗/逾時就不要求媒體。grep `[twitter]`。

除 Threads 外的 URL-only platforms（X / Reddit / Pixiv / Bluesky / Facebook / Bilibili-fixer-fallback / Instagram）都帶 `recoverUrls`，讓 empty-embed detector 用 OG metadata recovery。Threads 刻意不做 bot-side viewer fetch，改走 local canonical embed。

Facebook 的 OG recovery 比較特別：facebed 沒快取、每次都即時爬 Facebook（常態 2–5s），所以 `recoverStrategy` 設成 **同時抓** facebed 與 facebook.com 本身（UA=`facebookexternalhit/1.1`，逾時 15s），先回來的贏。facebook.com 對不存在/不公開的貼文會回 200 登入牆（「登入或註冊即可查看」），用 `requireOgUrl` 擋（真貼文才有 og:url）。

**Reddit short links** (`redd.it/<id>`) now correctly route to `rxddit.com/<id>` (was: falling into FixEmbed wrapper because `buildFallbackUrl` only matched `reddit.com` / `www.reddit.com`).

## Empty embed detection (`checkAndHandleEmptyEmbeds`)

For URL-only payloads (fixer links), the bot waits `EMBED_CHECK_DELAY_MS` then re-fetches the message. **Six-layer fallback** — every layer must fail before apology:

1. **Primary `content`** (fixer URL) — Discord unfurled it → done ✓
2. **`fallbackContents`**（任意長度的 ordered viewer list；舊 `fallbackContent` 自動相容成單一元素）— 每次 edit 後等待 `EMBED_CHECK_DELAY_MS`，第一個有效 unfurl 即停止 ✓
3. **`embedFallback`** (pre-built embed payload) — edit message, no further waiting needed. Done ✓
4. **OG recovery (`recoverUrls`)** — for each candidate URL, plain HTTP fetch + parse `og:title` / `og:description` / `og:image`, build a generic embed and edit. Implementation: [src/og-fallback.js](../src/og-fallback.js). Done ✓
5. **Weak-card restore** — 若某層 viewer 曾給出「有文字、沒媒體」的半成品卡（目前只有 IG 會這樣分級），把那個 viewer URL 貼回去。排在 OG recovery 之下，因為 OG recovery 的卡保證有封面。Done ✓
6. **`placeholderFallback`** (content-less link card, e.g. Instagram「預覽目前無法載入」) — edit message. Ranks below everything above, unlike `embedFallback` which holds real metadata. Done ✓

每一層成功都會留下一行 `[preview] chain resolved platform=<平台> layer=<viewer1|viewer2|…|og-recover|weak-viewerN|placeholder>`，全滅則是 `[preview] chain exhausted platform=…`。要看某平台的健康度直接 grep 這兩行。

Only if all six fail (or each is null/missing) → delete message + reply failure message. Threads payload 永遠提供 local `embedFallback`，所以 viewer 全失敗時仍保留 canonical click-through；其他平台維持原有 OG recovery / apology 行為。Returns `{ allSucceeded: false }` so [src/index.js](../src/index.js) knows NOT to suppress the user's native Discord embed.

This is the "至少要顯示 description" guarantee: as long as at least one fixer host (or the original platform URL for non-auth-walled cases) returns OG tags, the user gets at least a title/description embed.

## Suppress-original deferral

`suppressOriginalEmbeds` is **only** called after `checkAndHandleEmptyEmbeds` returns `{ allSucceeded: true }` for messages with any URL-only payload. Pre-rendered embed payloads (Threads probe success, Bilibili API success, Bahamut/PTT custom embeds) suppress immediately because they're guaranteed to render. Why: if our preview ends up deleted, the user's native Discord embed must still be visible — otherwise they lose all preview.

## URL normalization (`normalizeUrl`)

Strips tracking params before any routing/dedupe. Two lists:

- **`UNIVERSAL_TRACKING_PARAMS`** — stripped on any host (UTM, click IDs like `fbclid`/`gclid`, `mibextid`, etc.)
- **`HOST_GATED_TRACKING_PARAMS`** — stripped only on matching hosts. E.g. `t`/`s` on X/Twitter but **NOT** on YouTube where `t` is a timestamp; `igsh*` on Instagram; Bilibili `share_*`/`spm_id_from`/etc.

**When adding a param**: decide if it's meaningful on any supported host — if yes, gate it.

## Ignore markers

Users can suppress the bot by including `nopreview`, `previewignore`, or `fxignore` anywhere in their message.

## Dedup

- **Channel+URL window**: same channel + URL won't trigger a second reply within 60 s (`DEDUPE_WINDOW_MS`).
- **`inFlightReplies` Set**: prevents duplicate processing if `messageCreate` fires twice (Discord gateway reconnect). Two key formats:
  - URL preview path: `msgId:urls.join("|")`
  - Mention path: `mention:msgId`

## 海巡警察（重複貼文）

[src/repost-police.js](../src/repost-police.js)，`/repost-police` 開關，預設開啟。`index.js` 在預覽去重之前呼叫，送出罰單後略過整則訊息的預覽並嘗試隱藏原生嵌入，失敗只記 `[repost]`。

- **比對**：`postKeyOf` 取各平台的貼文 ID，忽略網域寫法、作者名與追蹤參數。Threads 分享連結先由官方轉址還原。若失敗，海巡依序向已設定的 viewer 查詢短網址，只讀前 64 KiB 的 canonical 標籤，驗證官方網域及貼文路徑，不跟隨轉址。啟動時會重新解析七天內未展開的短網址，按伺服器合併紀錄。其他平台的短網址不展開，只認同一條短網址。個人頁、首頁回傳 `null`，不比對。
- **開罰**：查近 7 天最早一筆和最近四筆候選，依時間從早到晚找出可引用的原文。本人重貼也開罰。確定已刪除的移出紀錄再看下一則，查不到狀態的跳過。
- **隱私**：罰單整個頻道都看得到，所以 `canCite` 除了貼文者，也要求能看本頻道的身分組都看得到原頻道，無法確定就不提。
- **資料**：[src/repost-store.js](../src/repost-store.js) 存貼文代號與 ID，不存內文或名字。`/memory off` 的成員只比對、不記錄。
- 含忽略標記或 @西寶 的訊息不走預覽流程，也不列入比對。

### 巡迴榜

問「@西寶 統計一下 誰是最會巡迴的」或「@西寶 誰重貼最多」，[巡迴榜](../src/repost-ranking.js) 預設查近 30 天的海巡紀錄，不呼叫 AI。可指定「巡迴週榜」（7 天）、「巡迴月榜」（30 天）、「巡迴季榜」（90 天），或「近 14 天誰重貼最多」。天數可填 1 到 90，從查詢當下往回算。最多列 5 人，同次數並列，不發送提及通知。海巡關閉、無法查詢或沒有重貼時各有提示。

只採用本頻道與同伺服器全員可讀的公開文字、公告頻道。先排除不可見、已停用記憶或早於重新啟用時間的紀錄，再按貼文代號找統計期間內的首貼。其後每則重貼訊息算一次，含本人重貼，一則含多篇重貼也只算一次。例如同一篇只貼了兩次，相隔 8 天，月榜會算一次重貼，海巡不開罰。

海巡紀錄保留 90 天。榜單使用留存紀錄，含經核准的回溯資料。延長保存期限不會自動補回舊版淘汰的紀錄，也不會擴大啟動時的短網址重試或一次性歷史回溯範圍。

## Deleting 西寶's messages (🗑️ reaction)

Handler: [src/reaction-delete.js](../src/reaction-delete.js), wired as `messageReactionAdd` in [src/index.js](../src/index.js). For the "傳錯連結想清掉誤發預覽" case — react 🗑️ on the bot's message and it deletes that message.

- **Scope**: any message authored by 西寶 (preview, AI reply, fortune, recap…), never anyone else's.
- **Emoji**: 🗑️ only (`U+1F5D1`). `isTrashEmoji` strips the optional `U+FE0F` variation selector so both `🗑` and `🗑️` match; other emoji (❌, 🚮) are ignored.
- **Context menu twin**: right-click a message → Apps > `刪除西寶訊息` (message context menu command, registered in [src/commands.js](../src/commands.js) as `DELETE_MESSAGE_COMMAND`, handled by `handleDeleteMessageContext`). Same `isAuthorizedToDelete` gate as the reaction; unlike the reaction every path replies ephemerally (interactions must be acknowledged).
- **Authorization** (conservative, to stop griefing):
  0. A **bot owner** (`BOT_OWNER_IDS` env, comma-separated user IDs) → delete, any guild, no other checks. Checked first — works even on orphaned previews whose reference is gone.
  1. The **link poster** — 西寶's preview is a `message.reply`, so `fetchReference()` gives the original author's id with no persistent state. If the reactor is that author → delete.
  2. A **`ManageMessages` mod** in that channel → delete (cleans up others' / orphaned previews).
  - Reactions from bots are ignored; a message 西寶 didn't author is never touched — owner privilege included.
- **Gap (by design, no state kept)**: if the poster deletes their *original* message first, the preview orphans and `fetchReference()` can no longer prove authorship — then only a `ManageMessages` mod or a bot owner can 🗑️ it. React on the preview *before* deleting the original, or just let a mod clear it.
- **Requires**: `GuildMessageReactions` intent + `Partials.Message/Channel/Reaction` (so a 🗑️ on a pre-restart, uncached message still fires the event). Both set in [src/index.js](../src/index.js).
- Grep `[delete]`. Authorization matrix asserted by `scripts/routing-smoke.js`; `isTrashEmoji` by `scripts/smoke.js`.

## 路由修改前檢查

[probe](../src/probe.js) 預設透過[共用瀏覽器池](../src/browser-pool.js) 呼叫 [threads-probe.cjs](../src/threads-probe.cjs) 的解析函式。每次探測獨立設定 Cookie 並關閉環境。CLI 和自訂子程序沿用同一解析器。修改對應路徑時檢查下列限制。

- **Threads metadata is GraphQL-first, chromium-second.** [src/threads-graphql.js](../src/threads-graphql.js) decodes the shortcode to a numeric post id and POSTs `threads.com/api/graphql` — media counts and the direct mp4 URL come back as *fields*, so the DOM race that used to turn video posts into still covers can't happen, and it's ~4x faster (1.2s vs 5s). It returns null on any miss and probe.js falls back to the Playwright probe; the probe stays the safety net for walled posts. **`THREADS_GRAPHQL_DOC_ID` rots** — Meta rotates it, and when it does everything silently degrades to the slow path. Grep `[threads-gql] api error`.
- **Threads routing order in `buildPreviewPayloads` is load-bearing.** The `if` ladder order determines which branch a mixed (image + video) post falls into — multi-image is checked before video, so a MIXED post stays a carousel gallery and carries a `videoAttachment` (discord-io downloads the mp4 and uploads it as a playable video below the gallery), rather than dropping to a bare video fixer. Hard-asserted by `scripts/routing-smoke.js` (MIXED case). Run `npm run test:routing` before merging any reorder.
- **Video attachment is the only way to show a playable video the bot controls.** Bot-built embeds can't hold a video, so [src/video.js](../src/video.js) downloads the mp4 and re-uploads it. It's the last thing `sendPreviews` resolves (`resolveOutgoing`); on ANY miss (disabled / guild not allow-listed / over the guild upload cap / at the concurrency cap / fetch fail) it returns null and the payload keeps its existing behaviour (carousel for MIXED, fixer chain for video-only). Discord still 413s some uploads under our per-tier cap (tier 0/1 really cut at 20 MiB, so we cap at 19.9) — `sendPreviews` catches 40005/413 and resends the payload as a miss, so the post never vanishes. Grep `upload rejected 413`. Guards: HEAD size pre-check, `VIDEO_ATTACHMENT_MAX_CONCURRENT`, per-fetch timeout — so a flood of video links can't overwhelm the host. Grep `[video]`.
- **`normalizeUrl` tracking-param lists are NOT interchangeable.** `t` is a tracking param on X/Twitter but a timestamp on YouTube — that's why there's a `HOST_GATED_TRACKING_PARAMS` list. When adding a param, decide if it's meaningful on any supported host and gate accordingly.
- **偵測失敗比多一層 fallback 更重要。** 壞掉的 viewer 不會回空卡，而是回一張漂亮的錯誤卡（"Temporarily unavailable / Couldn't load this post right now"），舊的片語清單認不得就當成功放過，整條鏈一層都沒跑（IG，2026-09 一週三次）。錯誤詞彙統一在 [src/viewer-cards.js](../src/viewer-cards.js)：HARD 一律否決、SOFT 只在沒媒體時否決；IG 另外強制要有封面，viewer 自家 logo（`/rsrc.php/`）不算。被拒時 log 會印實際卡片文字，新詞彙補進同一份清單。詳見 [routing.md](routing.md)。
- **Suppress original embed is deferred for URL-only previews.** When the bot's preview is URL-only, `suppressOriginalEmbeds` runs only AFTER `checkAndHandleEmptyEmbeds` confirms success. Why: if every layer above fails and we delete our preview, the user's native Discord embed must still be visible — otherwise they lose all preview. Pre-rendered embed payloads (Threads probe success, Bilibili API success, Bahamut/PTT) suppress immediately.
