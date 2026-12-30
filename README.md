# Han1meViewer PC

Windows 桌面端客户端：本地 FastAPI 服务 + 内嵌 WebView2 原生窗口（pywebview）。
浏览、搜索、详情、收藏、稍后观看、清单、历史、下载、播放全在同一个窗口里。
播放清单可拖宽拖高，带连播 / 倍速 / 循环、竖向音量条与滚轮调音量、
本地文件夹当合集、ffmpeg 抽帧缩略图，更新只换程序，`data\` 一个字节都不动。

> 🔞 **R18**：本项目只是客户端外壳，内容来自第三方站点。未满 18 岁请勿使用。

## 直接下载就能用（推荐）

去 [**Releases**](../../releases/latest) 下这两个文件之一：

| 文件 | 大小 | 什么时候下它 |
| --- | --- | --- |
| `Han1meViewer-PC-v354-portable.zip` | 约 190 MB | **第一次用，下这个。** 自带 Python 运行时和 ffmpeg / ffprobe / yt-dlp，解压就能跑 |
| `Han1meViewer-PC-v354-update.zip` | 约 1.4 MB | 已经在用旧版，只想换程序文件 |

**四步打开：**

1. 右键 zip → 属性 → 勾上「解除锁定」→ 确定（浏览器下载的包会被 Windows 打「来自 Internet」标记，
   不解除的话偶尔会被 SmartScreen 拦，或者 WebView2 打死不肯加载页面）
2. 解压到任意目录，比如 `D:\Han1meViewer-PC`
3. 双击目录里的 `启动PC版.cmd`
4. 窗口自己弹出来；点关闭按钮会收进右下角系统托盘，点托盘图标或任务栏图标都直接把后台窗口拉回来，右键托盘可彻底退出；没反应就双击 `结束PC版.cmd`

不用装 Python，不用装浏览器。窗口用系统自带的 Microsoft Edge WebView2 运行时
（装了 Edge 就有）；万一没有会自动退回 Edge 无边框窗口，再没有就用默认浏览器
打开本机地址 `http://127.0.0.1:8788/`。系统要求 Windows 10 / 11 64 位。

**以后更新**：把新的 `Han1meViewer-PC-v354-update.zip` 放进程序目录（不用改名，
浏览器另存成 `Han1meViewer-PC-update (1).zip` 也能认出），双击 `更新PC版.cmd`——
白名单只覆盖 `app.py` / `static\` / `README-PC.md` / `使用说明.txt` / `update-pc.ps1`，
先备份到 `备份\<旧版本>-<时间>\`，新 `app.py` 语法过不去就整份回退，
**`data\` 全程不碰**：下载好的片子、收藏、历史、清单、cookie、设置全留着。

想连数据目录都放到程序外面（换整包也碰不到）：

```bat
set HAN1ME_PC_DATA=D:\我的记录\hanime
启动PC版.cmd
```

## 源码跑（仓库里只有源码）

`data\` 和 `tools\` 都在 `.gitignore` 里——前者是运行后自己长出来的运行目录，后者是
ffmpeg / ffprobe / yt-dlp 这几个二进制依赖。克隆下来要自己补 `tools\`：

```bash
git clone https://github.com/m2316630729-debug/Han1meViewer-PC.git
cd Han1meViewer-PC
py -3 -m pip install -r requirements.txt
py -3 app.py --window
```

- `tools\ffmpeg.exe`、`tools\ffprobe.exe`：抽帧缩略图、HLS 转 MP4 用。缺了只是没缩略图、
  `.ts` 下载失败，其余照常。也可 `set HAN1ME_FFMPEG=D:\某处\ffmpeg.exe`，或让它在 `PATH` / `C:\ffmpeg\bin`。
- `tools\yt-dlp.exe`：外站片单要用，`py -3 -m pip install yt-dlp` 也能被找到。
- `data\` 程序自己建自己填，不用手抄。

默认 `http://127.0.0.1:8788/`，可用环境变量改：`HAN1ME_PC_PORT`、`HAN1ME_PC_DATA`
（把数据目录挪到程序目录外面，覆盖更新时天然不受影响）、`HAN1ME_PC_DEBUG=<CDP 端口>`、`HAN1ME_FFMPEG`。

## 目录

| 路径 | 说明 |
| --- | --- |
| `app.py` | 全部后端：本地服务、站点抓取、下载队列、ffmpeg 抽帧、本地合集扫描、更新与版本接口 |
| `static/` | 前端：`index.html` / `app.js` / `style.css` / `hls.min.js` / 图标 |
| `tools/` | 运行时依赖（**不进版本库**）：`ffmpeg.exe` / `ffprobe.exe` / `yt-dlp.exe` |
| `data/` | 用户数据：记录、下载、缓存、封面、缩略图（**不进版本库**） |
| `README-PC.md` | 完整开发与使用文档，几十个版本的改动逐条记在里面 |
| `update-pc.ps1` / `更新PC版.cmd` | 覆盖式更新器 |

## 许可

Apache-2.0，见 [LICENSE](LICENSE)。内容版权归原站与原作者，本项目不附带、不托管任何内容。
