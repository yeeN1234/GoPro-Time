# GoPro 時間浮水印

在 Windows 透過 USB 瀏覽 GoPro 影片、預覽拍攝時間，並將指定區段匯出成帶時間浮水印的 MP4。App 以本機瀏覽器呈現，已用 HERO12 Black 驗證 USB 預覽、原片下載和 4K 區段匯出。

## 環境

- Windows、Node.js 22 或更新版本，以及 Chrome 或 Edge。[下載 Node.js](https://nodejs.org/en/download)
- 匯出和本機預覽轉檔需要具備 `drawtext` 與 `libx264` 的 FFmpeg。將 `ffmpeg.exe` 放在啟動檔旁邊，或加入系統 `PATH`。也可設定 `GOPRO_FFMPEG` 指向執行檔的完整路徑。[下載 Windows FFmpeg](https://ffmpeg.org/download.html#build-windows)
- USB 影片總覽需相機開機並支援 Open GoPro USB 連線。也可以開啟電腦上的原始 MP4。

## 使用方式

1. 雙擊 `GoPro-Time.cmd`，或在此資料夾執行 `npm start`。
2. 用 USB 接上 GoPro，從總覽選擇影片。App 會先透過 USB 串流相機的 LRV 低畫質副本，並顯示原片記錄的拍攝時間。
3. 用時間軸選擇區段，再按「匯出浮水印 MP4」。App 會使用高清原片。若要儲存整支原片，按「下載高清原片」。
4. 按 `Shift` + `?` 查看播放、跳轉、逐格和倍速快捷鍵。

## 開發與打包

在專案資料夾執行以下指令。測試會產生暫存影片，驗證拍攝時間、預覽轉檔和浮水印。`npm pack` 會建立原始碼套件。

~~~powershell
npm test
npm pack
~~~

設定 Chrome 路徑可啟用瀏覽器測試，包含快捷鍵、倍速、拖曳和區段匯出。

~~~powershell
$env:GOPRO_TEST_BROWSER = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
npm test
~~~

原始碼套件包含啟動檔、App 原始碼和測試。Node.js 與 FFmpeg 由使用端安裝，相機原片和匯出影片保存在本機。

## 上傳到 GitHub

在 GitHub 建立空白儲存庫。在這個專案資料夾設定遠端，再推送 main 分支。請把 URL 換成你的儲存庫 URL。

~~~powershell
git remote add origin https://github.com/OWNER/REPOSITORY.git
git push -u origin main
~~~
