# 雲端部署指南（軟體定價轉型財務診斷平台）

這份資料夾已移除 Windows 本機啟動器（`.bat` / `.ps1` / `python_portable/`）、舊版備份與 `key.txt`，並強化了 `server.py` 的安全性與雲端相容性：
- **監聽位址與 Port**：預設綁定 `0.0.0.0` 並自動讀取雲端平台的 `PORT` 環境變數。
- **靜態檔白名單**：僅開放 `/`、`index.html`、`styles.css`、`app.js`，外部無法透過網址讀取 `server.py`、`config.json` 或任何系統檔案。
- **健康檢查與安全標頭**：新增 `/healthz` 健康檢查端點、POST 1 MB 上限與基本安全標頭。

> **安全提醒**：你原本壓縮包內的 `key.txt` 含有 API 金鑰，已從此部署包移除；若該金鑰曾出現在公開或共用空間，建議順手到 Google AI Studio 廢止並重發一組新金鑰。

## 方法一：Render（最簡單，免費方案即可）
1. 將這個資料夾推上一個新的 **GitHub Repository**（公開或私人皆可）。
2. 登入 [Render](https://render.com/) → 點 **New +** → **Web Service** → 連結你的 GitHub Repository。
3. 確認設定：
   - **Runtime**: `Python 3`
   - **Build Command**: 留空（零外部 pip 依賴）
   - **Start Command**: `python3 server.py`
   - **Health Check Path**: `/healthz`
4. 點擊 **Create Web Service**，約 1～2 分鐘即會產生公開 HTTPS 網址。
   - 註：Render 免費方案閒置 15 分鐘會休眠，下次打開網頁需等待約 20～30 秒喚醒。

## 方法二：Railway / Google Cloud Run（Docker 部署）
本資料夾已附 `Dockerfile` 與 `Procfile`：
- **Railway**：連結 GitHub 後會自動偵測 `Procfile` 或 `Dockerfile` 並啟動。
- **Google Cloud Run**：在專案資料夾執行 `gcloud run deploy pricing-forensics --source . --allow-unauthenticated` 即可直接從 `Dockerfile` 建置上線。

## 本機預先測試
在本機有 Python 3 的環境下，於資料夾內執行：
```bash
python3 server.py
```
打開瀏覽器連到 `http://127.0.0.1:8765` 即可確認與雲端一致的運作效果。
