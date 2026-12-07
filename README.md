# Han1meViewer PC

Windows 桌面端客户端：本地 FastAPI 服务 + 内嵌 WebView2 原生窗口（pywebview）。
浏览、搜索、详情、收藏、稍后观看、清单、历史、下载、播放全在同一个窗口里，
另外带了一堆桌面端才有的东西 —— 播放清单可拖宽拖高、连播 / 倍速 / 循环、
竖向音量条与滚轮调音量、本地文件夹当合集、ffmpeg 抽帧缩略图、
覆盖式更新（只换程序，`data\` 一个字节都不动）。

> 🔞 **R18**：本项目只是客户端外壳，内容来自第三方站点。未满 18 岁请勿使用。

## 目录

| 路径 | 说明 |
| --- | --- |
| `app.py` | 全部后端：本地服务、站点抓取、下载队列、ffmpeg 抽帧、本地合集扫描、更新与版本接口 |
| `static/` | 前端：`index.html` / `app.js` / `style.css` / `hls.min.js` / 图标 |
| `tools/` | 运行时依赖（**不进版本库**）：`ffmpeg.exe` / `ffprobe.exe` / `yt-dlp.exe` |
| `data/` | 用户数据：记录、下载、缓存、封面、缩略图（**不进版本库**） |
| `README-PC.md` | 完整开发与使用文档，几十个版本的改动逐条记在里面 |

## 跑起来

```bash
py -3 -m pip install -r requirements.txt
py -3 app.py --window
```

默认 `http://127.0.0.1:8788/`，可用环境变量改：`HAN1ME_PC_PORT`、`HAN1ME_PC_DATA`
（把数据目录挪到程序目录外面，覆盖更新时天然不受影响）、`HAN1ME_PC_DEBUG=<CDP 端口>`、`HAN1ME_FFMPEG`。

`ffmpeg` / `ffprobe` 的查找顺序：环境变量 → 包内 `tools\` → `PATH` → `C:\ffmpeg\bin`。
没有 `ffmpeg` 时下载与抽帧功能降级，其余照常。

## 更新

便携版里带 `更新PC版.cmd`：把 `Han1meViewer-PC-更新包.zip` 放到程序目录，双击它 ——
白名单只覆盖 `app.py` / `static\` / `README-PC.md` / `使用说明.txt` / `update-pc.ps1`，
先备份到 `备份\<旧版本>-<时间>\`，`app.py` 语法过不去就整份回退，`data\` 全程不碰。

## 许可

Apache-2.0，见 [LICENSE](LICENSE)。
