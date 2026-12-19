# 接續工作

接手先核對 `git status -sb`、`git log -3 --oneline` 與 `git diff --stat origin/main...HEAD`。正式執行狀態另依[部署檢查](docs/deploy.md)，不可從分支名推定。已完成的改動查 Git 與[使用者更新](src/ai/skills/help-changelog.md)。

## 待確認：特定記憶的回想

在基準 `130d4e3`，以 16 筆有效細節測試，唯一含「大阪拉麵店」的資料排第 16。問「大阪拉麵店」能找到，問「你記得我上次說的大阪拉麵店嗎」卻只取最新 15 筆。簡體「你记得我吗」也未觸發一般回想。見[檢索流程](docs/memory.md)。

下一步先為兩個反例補測試，確認特定問題要如何保留命中項，以及簡繁支援範圍。尚未修改線上行為。保留一般回想、過期排除、人物隔離與總量限制。

## 已取代的決策

舊版此檔的「精細方案限定 Gemini 看圖」是早期構想，已由[現行圖片辨識鏈](docs/ai-providers.md#圖片辨識deepseek-vision)取代。方案限制查 [tier-config.js](src/tier-config.js)，舊決策可用 `git show 130d4e3:todo.md` 回查。

交接時逐項寫下分支與基準、已驗證結果、阻塞或未決問題、下一步及驗收。完成後移除該項，保留其他人的工作。
