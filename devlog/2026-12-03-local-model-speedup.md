# 開發日誌：2026-12-03（本機模型加速、期末改版規劃）

接續 `2026-11-14-free-deployment-plan.md`。

## 背景
- 期中簡報已完成。期末改版要做的就是期中簡報「下一步」：部署到雲端、擴大模型實測、壓測與成本統計。
- 雲端連本機 LM Studio：先採用 `docs/deploy.md` 第 8 節的通道方案（線上用 Gemini，課堂展示經 ngrok／Cloudflare 通道接 LM Studio）。
- 實測：gemma-4-e4b 在使用者筆電（RTX 4050 Laptop 6 GB、記憶體 16 GB）上約每秒 12 個 token，Google 地圖的圓山大飯店能正確辨識，但等待太久。
  經通道呼叫時，單次辨識要盡量壓在 30 秒內（見 CLAUDE.md「已知問題」中 Chrome 背景腳本的限制）。
- LM Studio 引擎已確認是 CUDA 12 llama.cpp。

## 已完成
- [x] **縮短模型輸出**（`backend/app/providers.py`）：劇本從 3～5 步改成剛好 3 步；每段台詞上限 80 字改 50 字；結構化輸出的步驟上限 6 改 4。
  - `max_tokens` 維持 1500：曾改成 800，gemma-4-e4b 輸出的 JSON 被截斷（後端 `模型回覆中找不到 JSON`、回 502），已改回。`max_tokens` 只是上限，不影響速度。
- [x] **縮小上傳圖片**（`extension/content.js`）：`MAX_SIDE` 768 改 512 px。dHash 只取 9×8，對快取沒有影響。
- [x] 本機 `backend/.env`（不提交）：`PROVIDER=lmstudio`、`LMSTUDIO_MODEL=google/gemma-4-e4b`、`LMSTUDIO_TIMEOUT_S=80`（低於擴充功能 90 秒逾時）、`DAILY_FREE_LIMIT=30`（方便本機測試）。

## 實測結果（圓山大飯店，Google 地圖街景，gemma-4-e4b）
- 改版前：約 32 秒。LM Studio 紀錄：`completion_tokens` 1059，其中 `reasoning_tokens` 758（72% 花在看不到的思考）。換算約每秒 33 token，顯示卡運作正常，慢是因為思考。
- **LM Studio 關閉思考後：約 10 秒**，辨識正確。
  - 設定位置：LM Studio → Model Server → 右側模型面板 → Inference → **Reasoning** → 勾選 Reasoning Budget 並設為 0。
  - 這是 LM Studio 端的設定，不在程式裡；換電腦或換模型（例如 Qwen3.5 預設也會思考）都要重設。
  - 驗證方式：Server Logs 的 `reasoning_tokens` 應為 0 或很小。
- 第二個景點：中山堂約 11 秒。
- 結論：10～11 秒低於 30 秒的目標，暫時不需要換 Qwen3.5-4B。

## 測試基線
- 這兩項修改沒有被測試直接檢查（測試裡沒有用到這些數字）。
- [x] Windows（新版 `.venv`）執行 `run-tests.bat`：**53 passed、15 skipped**，1 個警告（Starlette 對 httpx 的棄用提醒，同 11/14）。

## Render 第一次部署失敗（已修正 `render.yaml`）
- Blueprint 名稱 `landmark-guide`，服務 `landmark-backend` 第一次部署顯示 Failed deploy（不到 1 分鐘）。
- 原因：`render.yaml` 設了 `rootDir: backend`，而 Render 的 `dockerContext`、`dockerfilePath` 是**相對於 rootDir**（Render Blueprint 文件），
  原本寫的 `backend`、`backend/Dockerfile` 會變成 `backend/backend/...`。
- 修正：`dockerContext: .`、`dockerfilePath: ./Dockerfile`。要推到 GitHub 後在 Render 按 Manual sync 才會生效。
- 已推送 `1b4e96f`。注意：服務頁的 Manual Deploy 不會重新套用 `render.yaml`，要用 Blueprint 頁的 Manual sync（或在服務 Settings 改路徑）。
- **2026-12-03 14:00 部署成功（Live）**：建置約 56 秒，應用程式啟動完成（含連線 Neon），`/health` 回 200。
- [x] `/api/stats`（帶 ADMIN_TOKEN）正常回應，代表 Neon 連線正常。
- 雲端第一次辨識失敗：Render Logs 顯示 Gemini 回 `404 Not Found`。原因：`gemini-2.5-flash-lite` 已停用（Google 淘汰清單列停用日 2026-10-16，建議改 `gemini-3.1-flash-lite`）。
  - 修正：Render Environment 的 `LMSTUDIO_MODEL` 改 `gemini-3.1-flash-lite`；`render.yaml`、`.env.example`、`docs/deploy.md` 同步修改（要推送，否則 Blueprint sync 會改回舊值）。
  - 注意：Gemini 3 以上會思考，若 JSON 被截斷再調 `LMSTUDIO_REASONING_EFFORT` 或 `max_tokens`。
- [ ] 待驗證：換模型後的雲端辨識結果與秒數。
- 換成 `gemini-3.1-flash-lite` 後雲端辨識回 `400 Bad Request`，但 Render Logs 只有狀態碼、看不出原因。
  - 本機直接呼叫 Gemini 排除：金鑰有效、模型可用；與後端相同的辨識請求（系統提示＋結構化輸出＋圖片）成功；加 `reasoning_effort: none` 也成功；Render 也沒有設 `LMSTUDIO_REASONING_EFFORT`。
  - `providers.py` 新增 `_raise_for_status()`：錯誤時把模型服務回傳的內容（前 500 字）放進例外訊息，Render Logs 就能看到 400 的真正原因。仍是 `httpx.HTTPStatusError`，既有測試不受影響。
  - 加上錯誤內容後看到真正原因：`400 FAILED_PRECONDITION: User location is not supported for the API use.`
    Gemini 拒絕來自 Render **新加坡**區的連線（Google 論壇有多人回報同樣情形，改用 Render Oregon 區即解決）；本機（台灣）呼叫正常。
  - 修正：`render.yaml` 的 `region` 改 `oregon`。Render 不能改既有服務的區域，要刪掉舊的 Blueprint／服務重建；Neon 建議也重建在 AWS US West (Oregon) 降低資料庫延遲。
- **14:58 雲端辨識成功**：Render Oregon（`landmark-backend-eqc6.onrender.com`）＋ Gemini 3.1 Flash-Lite，中山堂辨識正確。重建時三個機密值要在服務的 Environment 補上（Blueprint 漏填會因缺 `DATABASE_URL` 啟動失敗）。

## 未完成／下一步
1. [x] 啟動新版後端、載入新版擴充功能，量辨識時間（見上方實測結果）。
   - [x] 執行 `run-tests.bat` 確認測試基線。
2. [ ] （選用，目前不急）下載 Qwen3.5-4B（Q4_K_M，約 3 GB，6 GB 顯示卡放得下），和 gemma-4-e4b 比較速度與正確率；換模型時改 `.env` 的 `LMSTUDIO_MODEL`。
   - 不建議 9B：6 GB 顯示卡放不下，會有一部分落到 CPU 反而更慢。
   - 速度檢查：載入時 GPU Offload 拉滿；辨識時工作管理員的 NVIDIA GPU 使用率應升高；系統記憶體曾到 95%，測試前先關閉其他程式。
3. [ ] （使用者）依 `docs/deploy.md` 註冊 Neon、Google AI Studio、Render；GitHub 儲存庫設定需由擁有者處理。
4. [ ] 部署後：擴充功能指向 Render 網址；LM Studio 開 API 金鑰驗證並建立通道。
5. [ ] `eval_landmarks.py` 測 20～30 張地標（Gemini 對 LM Studio）；`loadtest.py` 對雲端壓測。

## 待確認
- 期末報告日期。
- 課程是否規定全程使用 LM Studio。

## 2026-12-04 補記：Neon 改到 Oregon
- 原本 Neon 專案在新加坡（`ap-southeast-1`），Render 在 Oregon，每次查快取都橫跨太平洋。已在 Neon 新建 AWS US West 2 (Oregon) 專案，Render 的 `DATABASE_URL` 換成新的 pooled 連線字串。
- `docs/deploy.md`、`CLAUDE.md`、`.env.example` 裡的新加坡說明同步改成 Oregon。
- [ ] 待確認新資料庫正常後，刪除 Neon 新加坡的舊專案（舊連線字串曾外流，刪除後作廢）。
