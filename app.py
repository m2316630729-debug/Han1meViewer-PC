"""Han1meViewer PC — Windows 桌面端客户端（本地服务 + 内嵌窗口）。"""
from __future__ import annotations

import asyncio
import queue
import base64
import difflib
import json
import os
import re
import hashlib
import html as html_module
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
import uuid
import webbrowser
from datetime import datetime
from dataclasses import dataclass, asdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Optional
import urllib.parse
from urllib.parse import quote, unquote, urljoin, urlparse, parse_qs

import httpx
from bs4 import BeautifulSoup, Tag
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, HTMLResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

APP_DIR = Path(__file__).resolve().parent
# 静态资源默认跟着包走；HAN1ME_PC_STATIC 可以把它指到别处
# （安卓端 python 源码在 apk 的 zip 里，读不到同级 static，只能落到私有目录再指过来）。
STATIC_DIR = Path(os.environ.get("HAN1ME_PC_STATIC") or (APP_DIR / "static"))
# 版本号：更新包靠它判断新旧，/api/version 也读这里。
# 每次发版改这一行（和 static/index.html 里的 ?v= 一起改）。
APP_VER = "v530"
# 数据目录默认跟着包走；HAN1ME_PC_DATA 可以把它挪到别处。
# 开测试实例时**必须**用这个指到临时目录 —— 两个进程共用一份 data 会互相改
# 对方的下载记录、甚至在对方正在下的时候把半截文件挪走。
DATA_DIR = Path(os.environ.get("HAN1ME_PC_DATA") or (APP_DIR / "data"))
DATA_DIR.mkdir(exist_ok=True)
IMG_DIR = DATA_DIR / "images"
IMG_DIR.mkdir(exist_ok=True)

BASES = [
    "https://hanime1.me/",
    "https://hanime1.com/",
    "https://www.hanime19.net/",
]
# 每个站点的首页路径：hanime19 镜像的根路径返回 500，真正的内容页在 /enter。
# fetch("") 首页要落到 HOME_PATHS[base] 上。
HOME_PATHS: dict[str, str] = {"https://www.hanime19.net/": "enter"}
def _home_path(base: str) -> str:
    return HOME_PATHS.get(base, "")
# Cloudflare 只拦 Python 的 TLS 指纹：同一个 UA，httpx 拿 403、curl 拿 200。
# 非 Windows 平台上 ctypes.windll / wintypes 不存在；窗口相关的调用点全都包在
# try/except 里，这里挂一个惰性桩，让它们统一抛 OSError 后被吞掉，不影响抓页和播放。
if os.name != "nt":
    import ctypes as _ctypes

    class _NoWinDll:
        def __getattr__(self, _name):
            raise OSError("Windows-only API on this platform")

    _ctypes.windll = _NoWinDll()

# 所以所有抓取、分片、图片、视频一律走 curl.exe 子进程。
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8"
REQ_TIMEOUT = 60


def _detect_proxy() -> str:
    """读取系统代理（Windows 注册表 / 其它平台环境变量），并验证端口是否真的可连。"""
    candidate = ""
    try:
        import winreg

        key = winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                             r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
        enable, _ = winreg.QueryValueEx(key, "ProxyEnable")
        server, _ = winreg.QueryValueEx(key, "ProxyServer")
        if enable and server:
            candidate = server if ":" in server else f"{server}:80"
            if "=" in candidate:
                parts = dict(p.split("=", 1) for p in candidate.split(";") if "=" in p)
                candidate = parts.get("https") or parts.get("http") or ""
    except Exception:
        candidate = (os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
                     or os.environ.get("HTTP_PROXY") or os.environ.get("http_proxy") or "")
    for url in [candidate, "127.0.0.1:7897", "127.0.0.1:7890", "127.0.0.1:10809", "127.0.0.1:1080"]:
        if not url:
            continue
        url = url if "://" in url else "http://" + url
        host, _, port = url.split("://", 1)[1].partition(":")
        try:
            with socket.create_connection((host, int(port or 80)), timeout=0.6):
                return url
        except Exception:
            continue
    return ""


_PROXY_PORTS = (7897, 7890, 10809, 1080, 80)


def _proxy_alive(host: str, port: int) -> bool:
    try:
        with socket.create_connection((host, int(port)), timeout=0.6):
            return True
    except Exception:
        return False


def _proxy_alive_url(url: str) -> bool:
    """设置里存着的代理地址现在还连得上吗。

    以前只在「代理为空」时探一次端口，存过 http://127.0.0.1:7897 之后就再也不查了 ——
    Clash 关掉以后程序毫无提示，每次抓取静默失败，界面只能退回本机旧记录。
    """
    v = (url or "").strip()
    if "://" in v:
        v = v.split("://", 1)[1]
    host, _, port = v.partition(":")
    host = host.strip("[]")
    if not host:
        return False
    try:
        p = int(port) if (port or "").strip() else 80
    except Exception:
        p = 80
    return _proxy_alive(host, p)


def _normalize_proxy(value: str) -> str:
    """把用户填的代理地址补成 curl 能用的完整形式（补协议、补端口）。"""
    v = (value or "").strip()
    if not v:
        return ""
    # 兼容 http=...;https=... 这种系统代理写法
    if "=" in v and ";" in v:
        parts = dict(p.split("=", 1) for p in v.split(";") if "=" in p)
        v = parts.get("http") or parts.get("https") or v
    elif ";" in v:
        v = next((p for p in v.split(";") if p.strip()), v)
    scheme = "http"
    if "://" in v:
        scheme, v = v.split("://", 1)
    host, sep, port = v.partition(":")
    if not host:
        return ""
    host_part = f"[{host}]" if ":" in host and not host.startswith("[") else host
    if not sep or not port:
        # 只写了主机名没写端口：找个真能连的端口补上
        for p in _PROXY_PORTS:
            if _proxy_alive(host.strip("[]"), p):
                return f"{scheme}://{host_part}:{p}"
        return f"{scheme}://{host_part}"
    return f"{scheme}://{host_part}:{port}"


app = FastAPI(title="Han1meViewer PC")

_progress: dict[str, dict[str, Any]] = {}
# 速度采样：path -> {written, at, rate}；「下载中」页要显示 MB/s 和剩余时间
_dl_meter: dict[str, dict[str, float]] = {}

# 暂停 / 取消：用户点下去先记在这两个集合里，下载循环每秒看一次，
# 看到就把手上那条 curl / yt-dlp 掐掉（_dl_procs 里存着它们的句柄），
# 暂停保留已下的分片，取消连分片一起删。
_dl_pause: set[str] = set()
_dl_cancel: set[str] = set()
_dl_procs: dict[str, set] = {}

# 每个分片「应该有多长」。_parts_written 累加时按它封顶：CDN 偶尔忽略 Range、
# 把整片灌进一个 4 MB 的分片（实测 1.1 GB 的片子出现过单块 911 MB），
# 分片总和于是冲到总长好几倍，min(total, ...) 一夹就成了假的 100%。
_part_cap: dict[str, int] = {}
# 已经下完全部分片、正在拼成品的任务（str(path)）。这段时间进度是满的但还没完，
# 界面上要显示「拼接中」，不能又变成「100% · 连接中」让人以为卡死。
_merging: set[str] = set()


class _DlStop(Exception):
    """暂停 / 取消：从下载函数里往上抛，让 worker 知道这不是「失败」。"""

    def __init__(self, why: str):
        super().__init__(why)
        self.why = why  # "paused" | "cancelled"


def _stop_why(key: str) -> str:
    if not key:
        return ""
    if key in _dl_cancel:
        return "cancelled"
    if key in _dl_pause:
        return "paused"
    return ""


def _dl_kill(key: str) -> None:
    """掐掉这条任务手上所有在跑的 curl / yt-dlp —— 连它拉起的子进程一起。

    yt-dlp 下 HLS 时会 fork 出 ffmpeg，那些孙进程也攥着同一个 stdout 管道。
    只 kill 本体的话管道不关，worker 里的 readline() 就永远等不到 EOF，
    「取消」在界面上等于没反应（实测记录一直挂着 downloading、分片还在涨）。
    """
    for proc in list(_dl_procs.get(key) or ()):
        try:
            if proc.poll() is None:
                proc.kill()
        except Exception:
            pass
        try:
            pid = int(proc.pid or 0)
        except Exception:
            pid = 0
        if pid:
            try:
                subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)],
                               creationflags=_NO_WIN, capture_output=True, timeout=10)
            except Exception:
                pass


def _drop_parts_only(path: Path) -> None:
    """只清分片和拼接中间件，成品文件留下。

    下完那一刻要清的是 `.pN` 和 `.join`，`_drop_partials` 连成品一起删——
    以前在收尾分支里误用了它，结果每一部片都是「拼好 → 校验通过 → 立刻删掉」，
    记录写着 done、盘上什么都没有（409650 就是这么丢的）。
    """
    for p in _part_files(path):
        p.unlink(missing_ok=True)
    path.with_suffix(path.suffix + ".join").unlink(missing_ok=True)


def _drop_partials(path: Path) -> None:
    """取消 / 重下前清场：分片、拼接中间件、yt-dlp 的 part / 分轨、成品都删干净。"""
    _drop_parts_only(path)
    for ext in (".part", ".ytdl"):
        path.with_suffix(path.suffix + ext).unlink(missing_ok=True)
    try:
        # yt-dlp 的音视频分轨：`名字.f30280.m4a`。同样不能用 glob（名字里带方括号）
        for p in path.parent.iterdir():
            if p.name.startswith(path.stem + ".f") and p.is_file():
                p.unlink(missing_ok=True)
    except OSError:
        pass
    # yt-dlp 的 HLS 原生下载器（--no-part）会把每片写成 `名字.mp4-Frag123`。
    # 这些既不是 .part 也不是 .pN，以前取消一次就在盘上留一百多个、两百多 MB。
    pre = path.name + "-Frag"
    try:
        cand = [p for p in path.parent.iterdir()
                if p.name.startswith(pre) and p.is_file()]
    except OSError:
        cand = []
    # 逐个删：整段包一个 try 的话，第一个撞上还没放开的句柄就会把剩下的全跳过
    for p in cand:
        try:
            p.unlink(missing_ok=True)
        except OSError:
            pass
    path.unlink(missing_ok=True)


def _drop_junk_loose(path: Path) -> None:
    """按成品路径清一遍「名字前缀对上、后缀是数字」的残留分片。

    `_part_files` 只认 `名字.pN`，而分片实际叫 `名字.mp4.pN`（成品是 `名字.mp4`），
    两边路径的前缀对得上；拼接改名后 worker 把 key 换成成品路径，
    收尾那一句 `_drop_parts_only(path)` 的 path 已经是成品，能对上；
    但 HLS 重封装后会再换一次 key，那一次就漏了。这里按成品名无条件再扫一遍。
    """
    pre = path.name + ".p"
    try:
        cand = [p for p in path.parent.iterdir() if p.name.startswith(pre) and p.is_file()]
    except OSError:
        return
    for p in cand:
        try:
            p.unlink(missing_ok=True)
        except OSError:
            pass


def _junk_files(path: Path) -> list[Path]:
    """这条任务还在盘上留着的临时件：`.pN` 分片 + yt-dlp 的 `-FragN`。

    `_part_files()` 只认 `.pN`，拿它判断「清干净没有」会把 `-FragN` 当成
    已经干净 —— 实测取消后一轮就 return，剩下 6 个 Frag 挂在目录里。
    """
    out = list(_part_files(path))
    pre = path.name + "-Frag"
    try:
        out += [p for p in path.parent.iterdir()
                if p.name.startswith(pre) and p.is_file()]
    except OSError:
        pass
    return out


def _drop_after_kill(path: Path, rounds: int = 3, wait: float = 0.6) -> None:
    """掐掉 curl 之后清分片：进程刚被杀时文件句柄还没放开，
    `_drop_partials` 里的 unlink 会撞 WinError 32 被 except OSError 吞掉，
    分片就留在盘上（实测能剩 88 个 / 240 MB）。所以这里等一会儿再清，
    并且按剩余文件数决定要不要再来一轮。"""
    for i in range(rounds):
        _drop_partials(path)
        if not _junk_files(path):
            return
        time.sleep(wait * (i + 1))

_state: dict[str, Any] = {
    "base": BASES[0],
    "base_locked": False,
    "proxy": "",
    "cookies": "",
    "favorites": set(),
    "history": [],
    "downloads": [],
    "appearance": {"theme": "photo", "dim": 0},
    "custom_sites": [],
    # 同时下几部：1~8，默认 3。worker 数量是固定的，这个数决定同时在跑几条
    "dl_conc": 3,
    # 整页字号缩放：80~160 的百分比，前端写成 CSS 变量 --ui-fs
    "ui_fs": 100,
}

BG_FILE = DATA_DIR / "background.img"
BG_META = DATA_DIR / "background.json"
# 内置默认背景：跟着 static 一起打包，data/ 里没有自定义图的时候就拿它顶上
BG_DEFAULT = STATIC_DIR / "bg-default.jpg"

for name, key, default in (("favorites.json", "favorites", set()), ("history.json", "history", []),
                           ("downloads.json", "downloads", [])):
    try:
        raw = json.loads((DATA_DIR / name).read_text("utf-8"))
        _state[key] = set(raw) if isinstance(default, set) else raw
    except Exception:
        pass


# 下载进度平时只活在内存里：进程被强杀（任务管理器结束、断电、崩溃）就什么都不剩，
# 重启后页面把它当「已完成」，可盘上只有一堆 .pN 分片，点播放是空的。
# 所以把「正在下那几条」的进度写进 data/progress.json，启动时读回来改成「已中断」，
# 分片一个都不删 —— 开机自动接着下，已下的部分不重来。
_PROGRESS_FILE = DATA_DIR / "progress.json"
_interrupted: list[str] = []
_boot_done = [False]
# 这次开机是接着上次下的那几条：页面上标一句「接着上次下」，让用户知道没从头再来
_resumed: set[str] = set()
_prog_at = [0.0]


def _progress_save(force: bool = False) -> None:
    """把还在下的那几条进度写到盘上（限流：默认 3 秒最多一次）。"""
    now = time.time()
    if not force and now - _prog_at[0] < 3.0:
        return
    _prog_at[0] = now
    alive = {str(d.get("path") or "") for d in (_state.get("downloads") or [])}
    out: dict[str, dict[str, Any]] = {}
    for k, v in list(_progress.items()):
        if k not in alive or not isinstance(v, dict):
            continue
        if v.get("status") not in ("queued", "downloading", "paused"):
            continue
        out[k] = {kk: v.get(kk) for kk in
                  ("status", "written", "total", "started", "frag_done", "frag_total")
                  if v.get(kk) is not None}
    try:
        _PROGRESS_FILE.write_text(json.dumps(out, ensure_ascii=False), "utf-8")
    except OSError:
        pass


try:
    _saved_prog = json.loads(_PROGRESS_FILE.read_text("utf-8"))
except Exception:
    _saved_prog = {}
if isinstance(_saved_prog, dict):
    _known = {str(d.get("path") or "") for d in _state["downloads"]}
    for _k, _v in _saved_prog.items():
        if _k not in _known or not isinstance(_v, dict):
            continue
        _st = str(_v.get("status") or "")
        if _st not in ("queued", "downloading", "paused"):
            continue
        _progress[_k] = {
            "total": int(_v.get("total") or 0),
            "written": int(_v.get("written") or 0),
            "status": "paused",
            "started": float(_v.get("started") or 0) or None,
            "frag_done": int(_v.get("frag_done") or 0),
            "frag_total": int(_v.get("frag_total") or 0),
        }
        # 用户自己按的暂停：重启后还是暂停，别擅自开始下。
        # 只有当时还在排队 / 在下（= 被强杀）的才自动接着下。
        if _st in ("queued", "downloading"):
            _interrupted.append(_k)

# 镜像站没有登录区：订阅 / 稍后观看 / 赞 / 清单这些写操作没有地方落，
# 全部记在本机 data/local.json 里。lib 是看过的影片快照（标题、封面），
# 让本机收藏/历史列表能直接画成卡片，不用为每条再抓一次详情页。
_local_file = DATA_DIR / "local.json"


def _local_default() -> dict[str, Any]:
    # owner 只存一个显示名（侧栏左上角 + 导出文件名都读它）；空字符串 = 用默认的「本机记录」
    return {"subs": [], "saves": [], "likes": [], "dislikes": [], "playlists": [], "lib": {},
            "owner": {"name": "", "at": 0.0}}


_state["local"] = _local_default()
try:
    _raw_local = json.loads(_local_file.read_text("utf-8"))
    if isinstance(_raw_local, dict):
        for _k, _v in _raw_local.items():
            if _k == "lib" and isinstance(_v, dict):
                _state["local"]["lib"] = _v
            elif _k == "owner" and isinstance(_v, dict):
                _state["local"]["owner"] = {"name": str(_v.get("name") or "")[:40],
                                            "at": float(_v.get("at") or 0)}
            elif _k in _state["local"] and isinstance(_v, list):
                _state["local"][_k] = _v
except Exception:
    pass


try:
    cookie_file = DATA_DIR / "cookies.txt"
    if cookie_file.exists():
        _state["cookies"] = cookie_file.read_text("utf-8").strip()
except Exception:
    pass

try:
    settings_file = DATA_DIR / "settings.json"
    if settings_file.exists():
        saved = json.loads(settings_file.read_text("utf-8"))
        _cs = saved.get("custom_sites")
        if isinstance(_cs, list):
            _state["custom_sites"] = [u for u in _cs if isinstance(u, str) and u.startswith(("http://", "https://"))][:10]
        if saved.get("base") in BASES:
            _state["base"] = saved["base"]
            _state["base_locked"] = bool(saved.get("locked"))
        if saved.get("proxy"):
            _state["proxy"] = _normalize_proxy(saved["proxy"])
        _ap = saved.get("appearance")
        if isinstance(_ap, dict):
            _state["appearance"] = {
                "theme": _ap.get("theme") if _ap.get("theme") in ("dark", "light", "photo") else "dark",
                "dim": max(0, min(100, int(_ap.get("dim", 45) or 0))),
            }
        _dc = saved.get("dl_conc")
        if isinstance(_dc, int) and 1 <= _dc <= 8:
            _state["dl_conc"] = _dc
        _uf = saved.get("ui_fs")
        if isinstance(_uf, int) and 80 <= _uf <= 160:
            _state["ui_fs"] = _uf
except Exception:
    pass

if not _state["proxy"]:
    _state["proxy"] = _detect_proxy()


def save_state() -> None:
    (DATA_DIR / "favorites.json").write_text(
        json.dumps(sorted(_state["favorites"]), ensure_ascii=False), "utf-8")
    (DATA_DIR / "history.json").write_text(
        json.dumps(_state["history"][:500], ensure_ascii=False), "utf-8")
    try:
        # 以前这里只留最近 300 条：超过 300 条后一保存/重启，老记录的 code/作者/封面就丢了，
        # 磁盘文件还在却被目录扫描成「未归类」的孤儿（code 空、原站也认不出已下载）。全部保留。
        slim = [{k: v for k, v in d.items() if k not in ("size", "exists", "queue", "status")}
                for d in _state["downloads"]]
        (DATA_DIR / "downloads.json").write_text(
            json.dumps(slim, ensure_ascii=False), "utf-8")
        loc = _state.get("local") or {}
        lib = loc.get("lib") or {}
        # 快照只留最近 1500 部，免得文件越长越大
        if len(lib) > 1500:
            keep = sorted(lib.items(), key=lambda kv: kv[1].get("at", 0), reverse=True)[:1500]
            loc["lib"] = dict(keep)
        (DATA_DIR / "local.json").write_text(
            json.dumps(loc, ensure_ascii=False), "utf-8")
    except Exception:
        pass
    try:
        _progress_save(force=True)
    except Exception:
        pass


# ── 传输层：一律 curl ────────────────────────────────────────────────────────
# 视频 CDN 与页面站点路由可以相反（片源 CDN t33.cdn2020.com 走代理 451、直连 200；
# hanime1 的 vdownload.hembed.com 反向）。首次访问某主机两种路线各试一次，记住结果。
_route: dict[str, bool] = {}  # host -> True = 必须直连
# 封面图是「可以晚点出现」的资源，不能和页面接口抢线程：图床只用自己的异步连接；
# 浏览器也把图片放到另一个回环主机名（见 static/app.js 的 imgSrc），并用另一张
# 连接去加载新页封面。旧页面的图会在切页时取消，绝不排队挡在新页面之前。
_IMG_FAIL_UNTIL: dict[str, float] = {}
# 有些图床会返回 HTTP 200、Content-Type 也写着 image/*，正文却是加密/混淆数据。
# 运行中实际撞见这种响应后记下主机名，下载库改用本地视频抽帧当封面。
_IMG_MASQ_HOSTS: set[str] = set()


def _host(url: str) -> str:
    try:
        return urlparse(url).netloc
    except Exception:
        return ""


def _is_bili_url(url: str) -> bool:
    """是不是 B 站链接（bilibili.com / b23.tv 短链 / bili2233 等）。"""
    try:
        h = (urlparse(str(url or "")).hostname or "").lower()
    except Exception:
        return False
    return bool(h) and any(h == d or h.endswith("." + d) for d in
                           ("bilibili.com", "bilibili.tv", "b23.tv", "bili2233.cn"))


# pythonw 没有控制台，直接起 curl.exe（控制台程序）时系统会给它新分配一个 conhost，
# 于是屏幕上每抓一次页/每一片视频就闪一个黑窗口。CREATE_NO_WINDOW 让它无控制台运行。
_NO_WIN = 0x08000000 if os.name == "nt" else 0


# ── HTTP 客户端：curl 子进程 / httpx 两条实现 ───────────────────────────────
# 安卓端没有 curl.exe、也没有 creationflags，所以把网络层收成一层：
# 上层照旧拼 curl 风格的 args，这里解析成 httpx 调用。
# Windows 上 curl.exe 现成、视频首帧比 httpx 快一倍（实测 2.4s vs 5s），所以默认仍走 curl；
# 非 Windows（安卓等）没有 curl.exe，强制 httpx —— 这正是跨平台要的那条路。
# 想在 Windows 上试 httpx 链路可设 HAN1ME_USE_HTTPX=1。
# v494：别的电脑可能是精简版/老版 Win10，系统里根本没有 curl.exe（Win10 1803 才自带）。
# 以前这里只看系统名，Windows 一律走 curl，缺了它所有抓取都 FileNotFoundError，
# 界面就「一直正常不了」。现在先找 curl.exe，找不到自动降到自带的 httpx。
_CURL_EXE = (shutil.which("curl.exe") or shutil.which("curl")) if os.name == "nt" else None
_USE_HTTPX = (os.name != "nt" or not _CURL_EXE or
              os.environ.get("HAN1ME_USE_HTTPX", "").strip().lower() in ("1", "true", "yes", "on"))

# curl 的 -w 变量在 httpx 里没有对应的细分计时，统一用总耗时近似。
_PROBE_KEYS = ("time_namelookup", "time_connect", "time_appconnect",
               "time_pretransfer", "time_starttransfer", "time_total")


class _HttpJob:
    """假装成 Popen，让 _dl_kill / _dl_procs 那套暂停 / 取消逻辑照旧能用。"""

    def __init__(self) -> None:
        self.client: Optional[httpx.Client] = None
        self.pid = 0                      # 没有 OS 进程号，_dl_kill 里的 taskkill 会跳过
        self._done = False
        self.cancelled = False

    def poll(self) -> Optional[int]:
        return 0 if self._done else None

    def kill(self) -> None:
        self.cancelled = True
        if self.client is not None:
            try:
                self.client.close()
            except Exception:
                pass

    def close(self) -> None:
        self.kill()


def _parse_curl_args(args: list[str]) -> dict[str, Any]:
    """把 curl 参数数组解析成 httpx 能用的结构。没用到的 flag 一律忽略。"""
    out: dict[str, Any] = {
        "headers": {}, "method": "GET", "data": None, "url": "",
        "dest": "", "dump": False, "write": "", "range": "",
        "head": False, "proxy": "", "insecure": False, "resume": False,
        "cookies": [], "cookie_jar_write": "",
    }
    takes_value = {"-A", "-H", "-x", "-r", "-o", "-w", "-D", "-X", "-b", "-c",
                   "--data-binary", "--data", "--connect-timeout", "--max-time",
                   "--speed-limit", "--speed-time", "--retry", "--max-filesize"}
    # 展开合并短 flag：-sSLI / -skL / -sS 这种。只在整串都是「无值短 flag」时展开，
    # 免得把 -oFILE / -Axxx 这种带值的拆坏。
    bare_short = set("sSLkvIf")
    i, n = 0, len(args)
    while i < n:
        a = args[i]
        if a == "curl.exe" or a == "curl":
            i += 1
            continue
        if len(a) > 2 and a.startswith("-") and not a.startswith("--") and set(a[1:]) <= bare_short:
            args = args[:i] + ["-" + c for c in a[1:]] + args[i + 1:]
            n = len(args)
            continue
        if a in takes_value:
            v = args[i + 1] if i + 1 < n else ""
            i += 2
            if a == "-A":
                out["headers"]["User-Agent"] = v
            elif a == "-H" and ":" in v:
                k, vv = v.split(":", 1)
                out["headers"][k.strip()] = vv.strip()
            elif a == "-x":
                out["proxy"] = v
            elif a == "-r":
                out["range"] = v
            elif a == "-o":
                out["dest"] = v
            elif a == "-w":
                out["write"] = v
            elif a == "-D":
                out["dump"] = True
            elif a == "-X":
                out["method"] = v.upper()
            elif a == "-c":
                out["cookie_jar_write"] = v
            elif a == "-b":
                out["cookies"].append(v)
            elif a in ("--data-binary", "--data"):
                out["data"] = v.encode("utf-8") if isinstance(v, str) else v
                if out["method"] == "GET":
                    out["method"] = "POST"
            elif a == "-C":
                out["resume"] = True
            continue
        if a in ("-I", "--head"):
            out["head"] = True
        elif a in ("-k", "--insecure"):
            out["insecure"] = True
        elif a == "--compressed":
            out["headers"].setdefault("Accept-Encoding", "gzip, deflate")
        elif not a.startswith("-"):
            out["url"] = a          # 最后一个非 flag 参数就是 URL
        i += 1
    return out


def _httpx_request(args: list[str], timeout: int, job: Optional[_HttpJob] = None):
    """执行一条 curl 风格的请求，返回 (stdout, stderr, rc)。"""
    p = _parse_curl_args(args)
    if not p["url"].startswith("http"):
        return b"", b"no url", 2
    dest = Path(p["dest"]) if p["dest"] and p["dest"] not in ("NUL", os.devnull, "-") else None
    if p["resume"] and dest is not None and dest.exists():
        p["headers"]["Range"] = f"bytes={dest.stat().st_size}-"
    elif p["range"]:
        p["headers"]["Range"] = "bytes=" + p["range"]
    client = httpx.Client(timeout=httpx.Timeout(timeout, connect=8.0), follow_redirects=True,
                          verify=not p["insecure"], proxy=p["proxy"] or None,
                          limits=httpx.Limits(max_connections=2))
    if job is not None:
        job.client = client
    t0 = time.time()
    try:
        # -b / -c：把 curl 的 cookie jar 语义翻成 httpx 的 Cookie 头 / 响应落盘
        cookies: list[str] = []
        for c in p["cookies"]:
            if "=" in c and not Path(c).exists():
                cookies.append(c)
            else:
                try:
                    for line in Path(c).read_text(encoding="utf-8", errors="replace").splitlines():
                        if not line.strip() or line.startswith("#"):
                            continue
                        f = line.split("\t")
                        if len(f) >= 7:
                            cookies.append(f"{f[5]}={f[6]}")
                except Exception:
                    pass
        if cookies:
            p["headers"]["Cookie"] = "; ".join(cookies)
        kw: dict[str, Any] = {"headers": p["headers"]}
        if p["data"] is not None:
            kw["content"] = p["data"]
        if dest is not None:
            # 大文件走流，别一次性塞进内存
            mode = "ab" if p["resume"] and dest.exists() else "wb"
            written = 0
            with client.stream(p["method"], p["url"], **kw) as r:
                with dest.open(mode) as fh:
                    for chunk in r.iter_bytes(64 * 1024):
                        if job is not None and job.cancelled:
                            return b"", b"cancelled", 1
                        fh.write(chunk)
                        written += len(chunk)
            resp = r
        elif p["head"]:
            resp = client.head(p["url"], **kw)
        else:
            resp = client.request(p["method"], p["url"], **kw)
        el = time.time() - t0
        if p["cookie_jar_write"]:
            try:
                lines = ["# Netscape HTTP Cookie File"]
                for k, v in resp.cookies.items():
                    lines.append(f".bilibili.com\tTRUE\t/\tFALSE\t0\t{k}\t{v}")
                Path(p["cookie_jar_write"]).write_text("\n".join(lines) + "\n", encoding="utf-8")
            except Exception:
                pass
        parts: list[bytes] = []
        # curl -I 把响应头当 stdout 输出，-D 也把头打出来；stream-mux 的 clen()
        # 就是靠正则从这份文本里抠 Content-Length 的。
        if p["head"] or p["dump"]:
            h = f"HTTP/1.1 {resp.status_code}\r\n"
            for k, v in resp.headers.items():
                h += f"{k}: {v}\r\n"
            parts.append((h + "\r\n").encode("utf-8", "replace"))
        # curl 默认把响应体写到 stdout；抓取链路全靠它判成败，必须照做。
        if dest is None and not p["head"]:
            parts.append(resp.content)
        if p["write"]:
            fmt = p["write"]
            fmt = fmt.replace("%{http_code}", str(resp.status_code))
            fmt = fmt.replace("%{url_effective}", str(resp.url))
            fmt = fmt.replace("%{size_download}", str(len(resp.content) if dest is None else written))
            for k in _PROBE_KEYS:
                fmt = fmt.replace("%{" + k + "}", f"{el:.6f}")
            parts.append(fmt.encode("utf-8", "replace"))
        return b"".join(parts), b"", 0
    except Exception as exc:
        return b"", f"{type(exc).__name__}: {exc}".encode("utf-8", "replace")[:400], 1
    finally:
        if job is None:
            try:
                client.close()
            except Exception:
                pass
        if job is not None:
            job._done = True


def _curl_native(args: list[str], timeout: int = 200) -> subprocess.CompletedProcess:
    return subprocess.run([_CURL_EXE or "curl.exe", "-sSL", "--compressed", "--connect-timeout", "8", "--max-time", str(timeout)] + args,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout + 30,
                          creationflags=_NO_WIN)


def _curl(args: list[str], timeout: int = 200) -> subprocess.CompletedProcess:
    if not _USE_HTTPX:
        return _curl_native(args, timeout)
    out, err, rc = _httpx_request(args, timeout)
    return subprocess.CompletedProcess(args, rc, out, err)


def _curl_k(args: list[str], timeout: int = 200, key: str = "") -> subprocess.CompletedProcess:
    """和 _curl 一样，但把句柄登记到 key 上，暂停 / 取消时能从外面掐掉。"""
    if not _USE_HTTPX:
        proc = subprocess.Popen([_CURL_EXE or "curl.exe", "-sSL", "--compressed", "--max-time", str(timeout)] + args,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                creationflags=_NO_WIN)
        if key:
            _dl_procs.setdefault(key, set()).add(proc)
        try:
            out, err = proc.communicate(timeout=timeout + 30)
        except subprocess.TimeoutExpired:
            proc.kill()
            out, err = proc.communicate()
        finally:
            if key:
                _dl_procs.get(key, set()).discard(proc)
        return subprocess.CompletedProcess(proc.args, proc.returncode, out, err)
    job = _HttpJob()
    if key:
        _dl_procs.setdefault(key, set()).add(job)
    try:
        out, err, rc = _httpx_request(args, timeout, job)
    finally:
        if key:
            _dl_procs.get(key, set()).discard(job)
        job.kill()
    return subprocess.CompletedProcess(args, rc, out, err)


class _HttpStdout:
    """像管道一样按块吐字节；httpx 在后台线程里拉，本线程只读队列。"""

    def __init__(self, q: "queue.Queue", stop: threading.Event) -> None:
        self._q = q
        self._stop = stop
        self._buf = b""
        self._eof = False

    def read1(self, n: int = 64 * 1024) -> bytes:
        if self._buf:
            out, self._buf = self._buf[:n], self._buf[n:]
            return out
        if self._eof:
            return b""
        while True:
            if self._stop.is_set():
                return b""
            try:
                item = self._q.get(timeout=0.5)
            except Exception:
                continue
            if item is None:
                self._eof = True
                return b""
            if len(item) > n:
                self._buf = item[n:]
                return item[:n]
            return item

    def read(self, n: int = -1) -> bytes:
        if n is None or n < 0:
            chunks = []
            while True:
                c = self.read1(64 * 1024)
                if not c:
                    break
                chunks.append(c)
            return b"".join(chunks)
        return self.read1(n)

    def close(self) -> None:
        self._stop.set()


class _HttpStreamProc:
    """假装 Popen：视频流那套 proc.stdout.read1 / kill / wait 原样能用。"""

    def __init__(self, args: list[str], timeout: int = 200) -> None:
        p = _parse_curl_args(args)
        self.args = args
        self.pid = 0
        self.returncode: Optional[int] = None
        self._stop = threading.Event()
        self._q: "queue.Queue" = queue.Queue(maxsize=64)
        url = p["url"]
        headers = dict(p["headers"])
        if p["range"]:
            headers["Range"] = "bytes=" + p["range"]
        if p["cookies"]:
            cookies = []
            for c in p["cookies"]:
                if "=" in c and not Path(c).exists():
                    cookies.append(c)
            if cookies:
                headers["Cookie"] = "; ".join(cookies)

        def run() -> None:
            try:
                with httpx.Client(timeout=timeout, follow_redirects=True,
                                  verify=not p["insecure"], proxy=p["proxy"] or None,
                                  limits=httpx.Limits(max_connections=2)) as c:
                    with c.stream(p["method"], url, headers=headers) as r:
                        for chunk in r.iter_bytes(64 * 1024):
                            if self._stop.is_set():
                                break
                            try:
                                self._q.put(chunk, timeout=1)
                            except Exception:
                                break
            except Exception:
                pass
            finally:
                try:
                    self._q.put(None, timeout=1)
                except Exception:
                    pass

        self._th = threading.Thread(target=run, daemon=True)
        self._th.start()
        self.stdout = _HttpStdout(self._q, self._stop)

    def poll(self) -> Optional[int]:
        return None if self._th.is_alive() else 0

    def kill(self) -> None:
        self._stop.set()
        try:
            self.stdout.close()
        except Exception:
            pass

    def wait(self, timeout: Optional[float] = None) -> int:
        self._th.join(timeout)
        return -1 if self._stop.is_set() else 0


def _spawn_curl_stream(args: list[str], timeout: int = 200):
    """起一条可流式读取的请求。curl 模式返回真 Popen，httpx 模式返回替身。"""
    if _USE_HTTPX:
        return _HttpStreamProc(args, timeout)
    return subprocess.Popen([_CURL_EXE or "curl.exe"] + args,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            creationflags=_NO_WIN)


def _page_args(url: str, proxy: bool) -> list[str]:
    args = ["-A", UA, "-H", f"Accept: {ACCEPT}",
            "-H", "Accept-Language: zh-CN,zh;q=0.9,en;q=0.8",
            "-H", "Upgrade-Insecure-Requests: 1"]
    if _state["cookies"]:
        args += ["-H", f"Cookie: {_state['cookies']}"]
    ref = _state["base"]
    if ref and not url.startswith(ref):
        args += ["-H", f"Referer: {ref}"]
    if proxy and _state["proxy"]:
        args += ["-x", _state["proxy"]]
    return args + [url]


def _get_text(url: str, timeout: int = 60, hedge: bool = False) -> str:
    """抓页面：始终先直连，直连失败且代理确实在线时才走代理兜底。

    旧代码把 np 当成「要不要走代理」传反了：注释写默认直连，实际首轮就带 -x。
    系统里只要还存着一个半死的代理（端口不转发），每次搜索都要先等一次
    代理超时。现在先直连；只有直连失败、并且本机代理端口真的能连上时，
    才尝试代理。镜像偶尔 TLS 抖动时再直连重试一轮，不再在死代理上反复等待。
    """
    err = ""
    host = _host(url)
    key = "page:" + host
    if hedge:
        # 搜索页单独加一层对冲：同一条直连请求同时发两份，谁先成功用谁。
        # 站点偶发单条连接卡住或 TLS 握手失败（curl 28 / curl 35），另一条通常
        # 1~2 秒就回来；整轮两份都失败时稍等再来一轮，不把偶发失败丢给用户。
        # 慢的那条到 timeout 自己结束，成功返回后不再等它。
        from concurrent.futures import ThreadPoolExecutor, wait, FIRST_COMPLETED

        for hround in range(2):
            ex = ThreadPoolExecutor(max_workers=2, thread_name_prefix="search-hedge")
            futs = [ex.submit(_curl, _page_args(url, False), timeout) for _ in range(2)]
            pending = set(futs)
            try:
                while pending:
                    done, pending = wait(pending, return_when=FIRST_COMPLETED)
                    for fut in done:
                        try:
                            r = fut.result()
                        except Exception as exc:
                            err = f"curl {type(exc).__name__}: {exc}"
                            continue
                        body = r.stdout.decode("utf-8", "replace")
                        if r.returncode == 0 and len(body) > 1000 and "Attention Required" not in body[:4000]:
                            _route[key] = True
                            return body
                        err = f"curl {r.returncode} {r.stderr.decode('utf-8', 'replace')[:120]}"
            finally:
                ex.shutdown(wait=False, cancel_futures=True)
            if hround == 0:
                time.sleep(0.25)
        proxy_url = _state["proxy"] if _state["proxy"] else ""
        if proxy_url and _proxy_alive_url(proxy_url):
            r = _curl(_page_args(url, True), timeout)
            body = r.stdout.decode("utf-8", "replace")
            if r.returncode == 0 and len(body) > 1000 and "Attention Required" not in body[:4000]:
                _route[key] = False
                return body
            err = f"curl {r.returncode} {r.stderr.decode('utf-8', 'replace')[:120]}"
        raise RuntimeError(err or "抓取失败")
    for attempt in range(2):
        r = _curl(_page_args(url, False), timeout)
        body = r.stdout.decode("utf-8", "replace")
        if r.returncode == 0 and len(body) > 1000 and "Attention Required" not in body[:4000]:
            _route[key] = True
            return body
        err = f"curl {r.returncode} {r.stderr.decode('utf-8', 'replace')[:120]}"
        proxy_url = _state["proxy"] if _state["proxy"] else ""
        if proxy_url and _proxy_alive_url(proxy_url):
            r = _curl(_page_args(url, True), timeout)
            body = r.stdout.decode("utf-8", "replace")
            if r.returncode == 0 and len(body) > 1000 and "Attention Required" not in body[:4000]:
                _route[key] = False
                return body
            err = f"curl {r.returncode} {r.stderr.decode('utf-8', 'replace')[:120]}"
        if attempt < 1:
            time.sleep(0.4)
    raise RuntimeError(err or "抓取失败")


def _get_ajax(url: str, timeout: int = 60) -> str:
    """站点的 AJAX 接口（/loadComment、/loadReplies）：要 X-Requested-With，返回 JSON 文本。"""
    err = ""
    host = _host(url)
    routes = [False]
    proxy_url = _state["proxy"] if _state["proxy"] else ""
    if proxy_url and _proxy_alive_url(proxy_url):
        routes.append(True)
    for use_proxy in routes:
        args = _page_args(url, use_proxy)
        args = args[:-1] + ["-H", "X-Requested-With: XMLHttpRequest",
                            "-H", "Accept: application/json, text/javascript, */*; q=0.01", args[-1]]
        r = _curl(args, timeout)
        body = r.stdout.decode("utf-8", "replace")
        if r.returncode == 0 and len(body) > 20 and "Attention Required" not in body[:2000]:
            _route["page:" + host] = not use_proxy
            return body
        err = f"curl {r.returncode} {r.stderr.decode('utf-8', 'replace')[:120]}"
    raise RuntimeError(err or "AJAX 请求失败")


def _curl_bytes(url: str, no_proxy: Optional[bool] = None, timeout: int = 200,
                referer: str = "") -> bytes:
    host = _host(url)
    route = _route.get(host) if no_proxy is None else no_proxy
    order = [route] if route is not None else [False, True]
    if route is not None:
        order = [route, not route]
    last = ""
    ref = referer or _state["base"] or ""
    head = ["-A", UA] + (["-H", f"Referer: {ref}"] if ref else [])
    for np in order:
        r = _curl(head + ([] if not _state["proxy"] or np else ["-x", _state["proxy"]]) + [url], timeout)
        if r.returncode == 0 and r.stdout:
            _route[host] = np
            return r.stdout
        last = f"curl {r.returncode}: {r.stderr.decode('utf-8', 'replace')[:160]}"
    raise RuntimeError(last or "curl 失败")


def _is_playlist(path: Path) -> bool:
    """兜底判断：服务器有时不给视频，回一个 #EXTM3U 占位列表（几十~几百字节）。"""
    try:
        head = path.read_bytes()[:64]
    except OSError:
        return False
    return head.lstrip().startswith(b"#EXTM3U")


def _curl_to_file(url: str, path: Path, tries: int = 4, referer: str = "",
                  key: str = "") -> None:
    """下载到文件：限速检测掉线 + 断点续传 + 代理/直连两条路线轮换。

    CDN 经常在传到一半时把连接晾着不动，curl 不加 --speed-limit 会永远挂着，
    所以这里给 40 秒 3KB/s 的下限，卡住就断开按 -C - 续传，最多换着路线重试 4 次。

    **必须带 Referer**：镜像的 vckeepw.top CDN 没看到 Referer 时会回一段
    `#EXTM3U / player.centercdn.top/tip.ts` 的占位列表（143 字节），
    以前被当成「下载完成」，用户那边就是 0.0 MB、播不了。
    """
    host = _host(url)
    route = _route.get(host)
    # 未知主机先直连：视频 CDN 直连比走代理快一个数量级（代理那条 TLS 常被重置），
    # 失败再换代理。图片那条 _curl_image 的另一套顺序不动，图床大多要代理。
    order = [True, False] if route is None else [route, not route]
    ref = referer or _state["base"] or ""
    last = ""
    for attempt in range(tries):
        why = _stop_why(key)
        if why:
            raise _DlStop(why)
        np = order[attempt % 2]
        have = path.stat().st_size if path.exists() else 0
        args = ["-A", UA, "--connect-timeout", "20",
                "--speed-limit", "3072", "--speed-time", "40"]
        if ref:  # 镜像 CDN 会 302 到另一个域，那里同样要 Referer，所以无条件带
            args += ["-H", f"Referer: {ref}"]
        if have:
            args += ["-C", "-"]
        args += ([] if not _state["proxy"] or np else ["-x", _state["proxy"]])
        r = _curl_k(args + ["-o", str(path), url], 1800, key)
        size = path.stat().st_size if path.exists() else 0
        err = r.stderr.decode("utf-8", "replace")
        if r.returncode == 0 and size > 1024 and not _is_playlist(path):
            _route[host] = np
            return
        why = _stop_why(key)
        if why:
            raise _DlStop(why)
        last = f"curl {r.returncode}: {err[:160].strip() or '连接被源中途掐断'}"
        if r.returncode == 0 and size <= 1024:
            # rc=0 却几乎没数据：源把连接关了但 curl 认为正常结束，说清楚点
            last = f"源只回了 {size} 字节就断流"
        if size <= have and ("range" in err.lower() or r.returncode == 33):
            path.unlink(missing_ok=True)  # 服务器不支持续传：整段重来
        elif size <= 1024 or _is_playlist(path):
            path.unlink(missing_ok=True)  # 占位列表 / 空文件：重来，别留着
    path.unlink(missing_ok=True)
    raise RuntimeError(f"下载失败 {last}")


def _looks_like_image(path: Path) -> bool:
    try:
        head = path.read_bytes()[:12]
    except Exception:
        return False
    return (head.startswith(b"\xff\xd8\xff") or head.startswith(b"\x89PNG")
            or head.startswith(b"GIF8") or head.startswith(b"RIFF") or head.startswith(b"<svg"))


async def _curl_image(url: str, path: Path) -> None:
    """图片专用异步抓取，可随浏览器断开而取消；跳过证书校验（部分图床证书主机名不匹配）。

    路线像页面一样两头试：主站图床（tutu1.space / hembed）通常要代理，
    直连镜像的图床（simg-*.vcwinford.cc）反而只有直连能出图、走代理直接 000。
    按主机记住成功的那条，下次直接用。
    """
    host = _host(url)
    route = _route.get(host)
    order = [False, True] if route is None else [route, not route]
    refs = (None, "https://www.bilibili.com/", "https://hanime1.me/", _state["base"])
    deadline = time.monotonic() + 20.0
    path.unlink(missing_ok=True)
    for np in order:
        proxy = _state["proxy"] if (_state["proxy"] and not np) else None
        for ref in refs:
            left = deadline - time.monotonic()
            if left < 1.5:
                break
            tmp = path.with_name(f"{path.name}.{uuid.uuid4().hex[:8]}.part")
            try:
                headers = {"User-Agent": UA, "Accept": "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8"}
                if ref:
                    headers["Referer"] = ref
                tmo = httpx.Timeout(min(7.0, max(1.0, left)), connect=min(3.0, max(1.0, left)))
                async with httpx.AsyncClient(timeout=tmo, follow_redirects=True, verify=False,
                                             proxy=proxy, limits=httpx.Limits(max_connections=2)) as client:
                    async with client.stream("GET", url, headers=headers) as r:
                        if r.status_code < 400:
                            total = 0
                            with tmp.open("wb") as fh:
                                async for chunk in r.aiter_bytes(64 * 1024):
                                    total += len(chunk)
                                    if total > 30 * 1024 * 1024:
                                        break
                                    fh.write(chunk)
                            if total > 0 and _looks_like_image(tmp):
                                tmp.replace(path)
                                _route[host] = np
                                return
                            if total > 0 and str(r.headers.get("content-type") or "").lower().startswith("image/"):
                                try:
                                    _hn = (urlparse(url).hostname or "").lower()
                                except Exception:
                                    _hn = ""
                                if _hn:
                                    _IMG_MASQ_HOSTS.add(_hn)
            except asyncio.CancelledError:
                raise
            except Exception:
                pass
            finally:
                tmp.unlink(missing_ok=True)
        if time.monotonic() >= deadline - 1.5:
            break
    path.unlink(missing_ok=True)
    raise RuntimeError("图片拉取失败")


async def _fetch_image_watch(url: str, path: Path, request: Request) -> bool:
    """在等待图片时盯住浏览器连接；用户切页/关页后尽快取消旧图抓取与上游传输。"""
    job = asyncio.create_task(_curl_image(url, path))
    try:
        while not job.done():
            done, _ = await asyncio.wait({job}, timeout=0.15)
            if job in done:
                break
            if await request.is_disconnected():
                job.cancel()
                try:
                    await job
                except BaseException:
                    pass
                return False
        await job
        return True
    except BaseException:
        if not job.done():
            job.cancel()
            try:
                await job
            except BaseException:
                pass
        raise


# ── 站点抓取 ───────────────────────────────────────────────────────────────
async def fetch(path: str, *, params: Optional[dict[str, Any]] = None, rescue: bool = True,
                timeout: Optional[int] = None, hedge: bool = False) -> str:
    """优先用户选定站点；它不通时自动救援到可用站点，绝不让界面卡在 502。

    设置里锁定过站点（base_locked）时不再自动改站点，否则用户手选的站点会被
    一次偶发 403 悄悄换掉；批量下载等后台任务传 rescue=False，避免顺手改站点。
    """
    errors: list[str] = []
    qs = ""
    if params:
        from urllib.parse import urlencode

        qs = "?" + urlencode({k: v for k, v in params.items() if v not in ("", None)}, doseq=True)
    others = [b for b in BASES if b != _state["base"]] if (rescue and not _state.get("base_locked")) else []
    for base in [_state["base"]] + others:
        url = urljoin(base, path or _home_path(base)) + qs
        try:
            html = await asyncio.to_thread(_get_text, url, timeout or 60, hedge)
        except Exception as exc:
            errors.append(f"{base} -> {exc}")
            continue
        if base != _state["base"]:
            _state["rescue_from"] = _state["base"]
            _state["base"] = base
        return html
    hint = "（站点已锁定，可在左侧「站点」换一个或取消锁定再试）" if _state.get("base_locked") else ""
    raise HTTPException(502, "站点请求失败：" + "；".join(errors) + hint)


def video_code(value: str) -> Optional[str]:
    m = re.search(r"(?:watch\?v=|/v/|v=)(\d+)", value or "")
    return m.group(1) if m else None


def _clean_tag(text: str) -> str:
    t = re.sub(r"\s*\(\d+\)\s*$", "", text or "").strip()
    t = t.lstrip("#").strip()
    return "" if t.lower() in ("add", "remove", "cast", "") else t


def parse_card(node) -> Optional[dict[str, Any]]:
    a = None
    for cand in node.select("a[href]"):
        if video_code(cand.get("href", "")):
            a = cand
            break
    if a is None:
        parent_a = node.find_parent("a")
        if parent_a is not None and video_code(parent_a.get("href", "")):
            a = parent_a
    code = video_code(a.get("href", "")) if a is not None else None
    if not code:
        return None
    img = node.select_one("img.main-thumb") or node.select_one("img")
    title_node = node.select_one("div.title, h4.video-title, div[class$=title]")
    title = title_node.get_text(" ", strip=True) if title_node else (img.get("alt", "") if img else "")
    cover = ""
    if img:
        cover = img.get("data-src") or img.get("src") or ""
        if cover.startswith("//"):
            cover = "https:" + cover
        elif cover.startswith("/"):
            cover = urljoin(_state["base"], cover)
    dur = node.select_one("div.duration") or node.select_one("div[class*=duration]")
    stats = [re.sub(r"^thumb_up\s*", "", x.get_text(" ", strip=True)) for x in node.select("div.stat-item")]
    stat = " · ".join(s for s in stats if s)
    sub_el = node.select_one("div.subtitle") or node.select_one("div.video-meta-data")
    sub = sub_el.get_text(" ", strip=True) if sub_el else ""
    # 只转冒号后面那截（作者名是日文/英文原名，不能动）
    if "•" in sub:
        _who, _tail = sub.rsplit("•", 1)
        sub = _who + "• " + _cn(_tail.strip())
    else:
        sub = _cn(sub)
    # 卡片右下角「作者 · 2.5D · 12小时前」里的类型，单独取出来给下载页分类用
    g_el = node.select_one("div.meta-stats a[href*='genre=']")
    return {
        "code": code,
        "title": title.strip() or f"视频 {code}",
        "cover": cover,
        "duration": dur.get_text(strip=True) if dur else "",
        "views": _cn(stat),
        "subtitle": sub,
        "genre": _genre_label(g_el.get_text(" ", strip=True)) if g_el else "",
        "favorite": code in _state["favorites"],
    }


def parse_cards(html: str, selector: str, limit: int = 240) -> list[dict[str, Any]]:
    if isinstance(html, (BeautifulSoup, Tag)):
        soup = html
    else:
        soup = BeautifulSoup(html, "lxml")
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for node in soup.select(selector):
        item = parse_card(node)
        if item and item["code"] not in seen:
            seen.add(item["code"])
            out.append(item)
            if len(out) >= limit:
                break
    return out


CARD_SEL = ("div.horizontal-card, div.video-item-container, div[class*=playlist-hover-wrap], "
            "a[class*=home-rows-videos-div], div[class*=home-rows-videos-div]")

_PL_UP_CACHE: dict[str, tuple[float, dict[str, dict], bool]] = {}


def _expand_playlist(html: str, playlist: list[dict], base_url: str = "") -> list[dict]:
    """站点播放清单首屏只渲染约 41 条，完整顺序藏在 watch 页 JS 的 allIds 里。
    滚动时靠 /video/load-playlist-chunk 补，那个 AJAX 常被维护页挡住；
    这里直接读 allIds，缺的卡片从作者上传页逐页补齐，再按 allIds 重排。"""
    m = re.search(r"let\s+allIds\s*=\s*\[([^\]]*)\]", html or "")
    if not m:
        return playlist
    all_ids = [x.strip().strip("\"'") for x in m.group(1).split(",") if x.strip()]
    all_ids = [x for x in all_ids if x.isdigit()]
    if len(all_ids) <= len(playlist):
        return playlist
    have = {str(c.get("code")) for c in playlist}
    missing = [cid for cid in all_ids if cid not in have]
    if not missing:
        return playlist
    missing_set = set(missing)
    by_code = {str(c.get("code")): c for c in playlist}

    # 作者上传页：每页 60 条，老作品在第 2 页及以后；逐页抓到补齐或抓空为止。
    um = re.search(r"/user/(\d+)/uploaded", html or "")
    if um:
        uid = um.group(1)
        now = time.time()
        cached = _PL_UP_CACHE.get(uid)
        if not cached or now - cached[0] > 300:
            up_cards: dict[str, dict] = {}
            exhausted = False
            try:
                base = base_url or _state["base"]
                for page in range(1, 9):
                    up_url = urljoin(base, f"user/{uid}/uploaded" + (f"?page={page}" if page > 1 else ""))
                    up_html = _get_text(up_url)
                    fresh = 0
                    for c in parse_cards(up_html, CARD_SEL, 500):
                        code = str(c.get("code"))
                        if code and code not in up_cards:
                            up_cards[code] = c
                            fresh += 1
                    if fresh == 0 or all(cid in up_cards for cid in missing):
                        exhausted = fresh == 0
                        break
            except Exception:
                pass
            if up_cards:
                cached = (now, up_cards, exhausted)
                _PL_UP_CACHE[uid] = cached
            elif cached:
                cached = (cached[0], cached[1], cached[2])
        up_cards = cached[1] if cached else {}
        for cid in missing:
            c = up_cards.get(cid)
            if c and cid not in by_code:
                by_code[cid] = c

    # 仍缺的用最小占位：code 对了前端就能点开（详情会现抓）
    for cid in missing:
        if cid not in by_code:
            by_code[cid] = {"code": cid, "title": f"视频 {cid}", "cover": "",
                            "duration": "", "views": "", "subtitle": "",
                            "genre": "", "favorite": False}

    return [by_code[cid] for cid in all_ids if cid in by_code]


# 影片类型（站点 search?genre= 的取值）。站点用繁体原词，前面是简体显示名。
GENRES = [
    ("裏番", "里番"), ("泡麵番", "泡面番"), ("Motion Anime", "Motion Anime"),
    ("3DCG", "3DCG"), ("2.5D", "2.5D"), ("2D動畫", "2D动画"),
    ("AI生成", "AI生成"), ("MMD", "MMD"), ("Cosplay", "Cosplay"),
    ("新番預告", "新番预告"),
]
_GENRE_CN = {v: cn for v, cn in GENRES}

# 卡片角标是「作者 • 12小時前」，冒号后面那截是站点给的界面文字（繁体的时间单位），
# 显示前统一换成简体。影片标题不动 —— 里面是日文原名，逐字替换会把「動画」写成「动画」。
_CN_WORDS = {
    "分鐘前": "分钟前", "分鐘": "分钟", "小時前": "小时前", "小時": "小时",
    "秒前": "秒前", "天前": "天前", "日內": "日内", "週前": "周前", "週": "周",
    "個月前": "个月前", "個月": "个月", "年前": "年前", "剛剛": "刚刚",
    "觀看次數": "观看次数", "播放次數": "播放次数", "萬": "万", "次": "次",
}


def _cn(text: str) -> str:
    """把站点给的界面文字（时间、播放量）转成简体。"""
    s = text or ""
    for k, v in _CN_WORDS.items():
        if k != v:
            s = s.replace(k, v)
    return s


def _genre_label(raw: str) -> str:
    """把站点给的类型原词（可能是繁体、可能带空格）统一成简体显示名。"""
    s = (raw or "").strip()
    if not s:
        return ""
    return _GENRE_CN.get(s, _GENRE_CN.get(s.replace("动画", "動畫"), s))


def _search_keyword(title: str) -> str:
    """把文件名/标题收拾成能拿去站点搜的关键词（去掉清晰度、WIP 之类的修饰）。"""
    q = re.sub(r"[_\-.]+", " ", title or "")
    q = re.sub(r"\b(2160p|1080p|720p|480p|4k|8k|hdr|wip|final|uncensored)\b", " ", q, flags=re.I)
    q = re.sub(r"\s+", " ", q).strip()
    if len(q) > 60:
        q = " ".join(q.split()[:6])
    return q


def _best_match(cards: list[dict[str, Any]], title: str) -> tuple[dict[str, Any] | None, float]:
    """在一堆卡片里找标题最接近这张的（归一化后比相似度）。"""
    norm = lambda s: re.sub(r"[^0-9a-z\u3040-\u30ff\u4e00-\u9fff]+", "", str(s).lower())
    me = norm(title)
    best, score = None, 0.0
    for c in cards:
        other = norm(c.get("title", ""))
        if not other:
            continue
        s = difflib.SequenceMatcher(None, me, other).ratio()
        if s > score:
            best, score = c, s
    return best, score


def _section_more(href: str) -> dict[str, str]:
    """把每组标题那条「查看更多」链接拆成前端能直接用的检索条件。

    站点给的是 a.horizontal-row-title 的 href，形如
      /search?sort=最新上市
      /search?genre=裏番&sort=最新上傳
    只认 sort / genre 两个键 —— 别的参数（page 之类）交给前端自己管。
    """
    out: dict[str, str] = {}
    if not href:
        return out
    try:
        qs = urlparse(urljoin("https://x/", href)).query
    except Exception:
        return out
    for k, v in urllib.parse.parse_qsl(qs):
        if k in ("sort", "genre") and v:
            out[k] = v
    return out


def parse_home(html: str) -> list[dict[str, Any]]:
    """首页分组：兼容两种 DOM：标题 a + 卡片 div 平级、容器内 h4 两种排布。

    每组额外带一个 more：{sort?, genre?}，前端拿它在标题右侧画「查看更多 ›」，
    点一下就是原站那条「查看更多」对应的检索页。
    """
    soup = BeautifulSoup(html, "lxml")
    root = soup.select_one("#home-rows-wrapper")
    if root is None:
        root = soup
    sections: list[dict[str, Any]] = []
    heading = ""
    more: dict[str, str] = {}

    def push(title: str, node, extra: dict[str, str] | None = None) -> None:
        cards = parse_cards(node, CARD_SEL, 60)
        if cards:
            sec: dict[str, Any] = {"title": title or f"推荐 {len(sections) + 1}", "items": cards}
            if extra:
                sec["more"] = extra
            sections.append(sec)

    for child in root.find_all(recursive=False):
        own = child.select_one("h3") if child.name == "a" else child.select_one("h4, h3, h2, .row-title")
        if own is not None:
            raw = "".join(node for node in own.find_all(string=True, recursive=True)
                          if node.parent.name not in ("div", "span", "i"))
            heading = re.sub(r"查看\s*更\s*多|arrow_forward.*", "", raw).strip()
            if not heading:
                heading = re.sub(r"查看\s*更\s*多|arrow_forward.*", "", own.get_text(" ", strip=True)).strip()
            more = _section_more(child.get("href")) if child.name == "a" else {}
        if child.name == "a" and child.select_one("h3"):
            continue
        push(heading, child, more)
        heading = ""
        more = {}
    if not sections:
        push("", root)
    return sections


def parse_max_page(html: str, page: int = 1) -> int:
    """分页最大页。当前页高亮项是 <span>，所以要把 li.active / .active 的文本一并算进来。"""
    soup = BeautifulSoup(html, "lxml")
    nums: list[int] = []
    for a in soup.select(".pagination a.page-link, .pagination a, .pagination li.active span, .pagination .active, .pagination span"):
        t = a.get_text(strip=True)
        if t.isdigit():
            nums.append(int(t))
    return max(nums) if nums else max(1, page)


def parse_artists(html: str) -> list[dict[str, Any]]:
    """原站 type=artist 搜索结果：div.search-artist-card（作者名 / 头像 / 作品数）。"""
    soup = BeautifulSoup(html or "", "lxml")
    out: list[dict[str, Any]] = []
    for node in soup.select(".search-artist-card"):
        nm = node.select_one(".search-artist-title")
        name = nm.get_text(" ", strip=True) if nm else ""
        if not name:
            continue
        cnt = node.select_one(".search-artist-count")
        count = cnt.get_text(" ", strip=True) if cnt else ""
        avatar = ""
        for im in node.select("img"):
            src = str(im.get("src") or im.get("data-src") or "")
            if src and "card_artist_background" not in src:
                avatar = src
                break
        a = node.select_one("a.overlay[href]") or node.select_one("a[href]")
        href = str(a.get("href") or "") if a else ""
        out.append({"name": name, "count": count, "avatar": avatar, "href": href})
    return out


def parse_artist_max_page(html: str, page: int = 1) -> int:
    """作者搜索页的分页写在 form#skip-page-form 的「/ N」里，不走 .pagination。"""
    soup = BeautifulSoup(html or "", "lxml")
    for el in soup.select(".skip-page-wrapper, .search-pagination"):
        m = re.search(r"/\s*(\d+)", el.get_text(" ", strip=True))
        if m:
            return max(1, int(m.group(1)))
    m = re.search(r"validateNumberInput\([^)]*,\s*\d+\s*,\s*(\d+)\s*\)", html or "")
    if m:
        return max(1, int(m.group(1)))
    return max(1, page)


@dataclass
class Video:

    code: str
    title: str
    chinese_title: str = ""
    cover: str = ""
    introduction: str = ""
    upload_time: str = ""
    views: str = ""
    tags: list[str] | None = None
    tag_items: list[dict[str, str]] | None = None
    sources: list[dict[str, str]] | None = None
    artist: str = ""
    artist_avatar: str = ""
    artist_link: str = ""
    genre: str = ""
    like_pct: str = ""
    like_count: str = ""
    comments_count: int = 0
    playlist: list[dict[str, Any]] | None = None
    related: list[dict[str, Any]] | None = None
    playlist_title: str = ""
    playlist_id: str = ""
    favorite: bool = False
    artist_id: str = ""
    subscribed: bool = False
    sub_user_id: str = ""

    def pub(self) -> dict[str, Any]:
        d = asdict(self)
        d["favorite"] = self.code in _state["favorites"]
        return d


_CANON_PAT = re.compile(r'<link[^>]+rel="canonical"[^>]+href="([^"]+)"', re.I)


def _playlist_info(soup: BeautifulSoup) -> tuple[str, str]:
    """播放清单页头：标题 + 清单 ID。

    站点的清单标题只在详情页 `.video-playlist-wrapper h4 a` 里出现，
    同一个清单里的每一集都能读到同一个标题和 list 参数；没有清单就返回空。
    """
    wrap = soup.select_one(".video-playlist-wrapper")
    if wrap is None:
        return "", ""
    a = wrap.select_one('h4 a[href*="playlist"]')
    if a is None:
        return "", ""
    title = re.sub(r"\s+", " ", a.get_text(" ", strip=True) or "").strip()
    href = a.get("href") or ""
    pid = ""
    try:
        pid = str((parse_qs(urlparse(href).query).get("list") or [""])[0]).strip()
    except Exception:
        pid = ""
    if not pid:
        m = re.search(r"[?&]list=([^&#]+)", href)
        pid = m.group(1) if m else ""
    pid = re.sub(r"[^0-9A-Za-z_-]", "", pid)[:40]
    return _safe_name(title, 80), pid


def _canonical_url(html: str) -> str:
    """页面自己声明的地址。

    镜像的 /watch?v=NNN 会 302 到真正出片的那个域名，
    页面里的 canonical / og:url 就是那个域名。站内原页要开的是这个地址，
    否则用户点开看到的域名和程序里显示的站点对不上。
    """
    m = _CANON_PAT.search(html or "")
    if not m:
        m = re.search(r'property="og:url"[^>]+content="([^"]+)"', html or "", re.I)
    url = (m.group(1) if m else "").strip()
    return url if url.startswith(("http://", "https://")) and "watch?v=" in url else ""


def parse_video(html: str, code: str, base_url: str = "") -> Video:
    soup = BeautifulSoup(html, "lxml")
    title_el = soup.select_one("#shareBtn-title")
    if title_el is None:
        meta = soup.select_one('meta[property="og:title"]')
        title = re.sub(r"\s*-\s*H動漫.*$", "", meta.get("content", "")) if meta else f"视频 {code}"
        title = re.sub(r"\s*-\s*Hanime1\.me.*$", "", title).strip()
    else:
        title = title_el.get_text(" ", strip=True)

    intro_el = soup.select_one("div[class^=video-caption-text], div.video-caption-text, .video-description")
    intro = intro_el.get_text(" ", strip=True) if intro_el else ""
    chinese = ""
    if intro_el and isinstance(intro_el.previous_sibling, str):
        chinese = intro_el.previous_sibling.strip()

    meta_text = " ".join(x.get_text(" ", strip=True) for x in soup.select(".video-details-wrapper"))
    m = re.search(r"(20\d{2}-\d{2}-\d{2})", meta_text)
    upload_time = m.group(1) if m else ""
    vm = re.search(r"(?:觀看次數|观看次数|播放次數)[：:]\s*([\d,\.]+[萬万]?次?)", meta_text)
    views = vm.group(1) if vm else ""

    tags: list[str] = []
    tag_items: list[dict[str, str]] = []
    seen: set[str] = set()
    # hanime1: .single-video-tag 里每个标签指回 /search?query= 或 ?tags[]=（value 是站点用的繁体原词）
    for node in soup.select(".single-video-tag"):
        for a in (node.select("a") or [node]):
            text = _clean_tag(a.get_text(" ", strip=True))
            if not text or text in seen:
                continue
            seen.add(text)
            tags.append(text)
            href = a.get("href", "") if hasattr(a, "get") else ""
            tm = re.search(r"[?&]tags(?:%5B%5D|\[\])=(.*?)(?:&|$)", href)
            qm = re.search(r"[?&]query=(.*?)(?:&|$)", href)
            if tm:
                tag_items.append({"kind": "tag", "value": unquote(tm.group(1)), "label": text})
            elif qm:
                tag_items.append({"kind": "query", "value": unquote(qm.group(1)), "label": text})
            else:
                tag_items.append({"kind": "query", "value": text, "label": text})
    if not tags:
        scope = soup.select_one("div.video-details-wrapper.desktop-inline-mobile-block")
        if scope:
            artist_el0 = scope.select_one("#video-artist-name")
            av = artist_el0.get_text(" ", strip=True) if artist_el0 else ""
            for a in scope.select('a[href*="search?genre="], a[href*="search?tags"]'):
                text = _clean_tag(a.get_text(" ", strip=True))
                if text and text != av and text not in seen:
                    seen.add(text)
                    tags.append(text)
                    tag_items.append({"kind": "query", "value": text, "label": text})

    sources: list[dict[str, str]] = []
    player = soup.select_one("video#player")
    if player:
        for src in player.find_all("source"):
            # 登录后站点把片源做成懒加载：<source data-src="...">，只读 src 会得到 0 个片源
            url = (src.get("src") or src.get("data-src") or src.get("data-url") or "").strip()
            if url.startswith("//"):
                url = "https:" + url
            elif url.startswith("/"):
                url = urljoin(base_url or _state["base"], url)
            if url:
                size = src.get("size", "")
                sources.append({"quality": f"{size}P" if size else "默认", "url": url})
    if not sources:
        m = re.search(r"const source = '(.+)'", html)
        if m:
            sources.append({"quality": "默认", "url": m.group(1)})
    # 高质量在前
    sources.sort(key=lambda s: int(re.sub(r"\D", "", s["quality"]) or 0), reverse=True)

    artist_el = soup.select_one("#video-artist-name, .video-artist-name")
    artist = artist_el.get_text(" ", strip=True) if artist_el else ""
    artist_link = artist_el.get("href", "") if artist_el else ""
    if artist_link.startswith("/"):
        artist_link = urljoin(base_url or _state["base"], artist_link)
    # 站点把真头像叠在占位图上：外层 #video-user-avatar 是 1x1 的 artist_avatar_default.jpg，
    # 后面那个 <img style="position:absolute"> 才是真的，所以先在这块里挑非默认图的。
    artist_avatar = ""
    avatar_el = soup.select_one("#video-user-avatar")
    if avatar_el is not None:
        block = avatar_el.find_parent("div") or avatar_el.parent
        cands = []
        if block is not None:
            cands = [im.get("src", "") for im in block.select("img")]
        if avatar_el.get("src"):
            cands.insert(0, avatar_el.get("src", ""))
        real = [c for c in cands if c and "artist_avatar_default" not in c]
        artist_avatar = real[0] if real else (avatar_el.get("src", "") or "")
    # 类型：详情页正文 .video-details-wrapper 里有本片的类型胶囊（侧栏那 10 个是导航，不能当成本片类型）。
    # 注意第一个 a[href*=genre] 往往是「制作组名 + genre=」的搜索链接（search?query=...&genre=...），
    # 那是作者入口不是类型 —— 必须挑不带 query= 的纯类型链接。
    genre_el = None
    for el in soup.select('div.video-details-wrapper a[href*="genre="]'):
        if "query=" not in (el.get("href") or ""):
            genre_el = el
            break
    genre = _genre_label(genre_el.get_text(" ", strip=True)) if genre_el else ""

    # 评价：按钮文本形如 "thumb_up 99% (1924)"
    like_pct = like_count = ""
    like_btn = soup.select_one("#video-like-btn")
    if like_btn is not None:
        raw = like_btn.get_text(" ", strip=True)
        mp = re.search(r"(\d+(?:\.\d+)?)\s*%", raw)
        mc = re.search(r"\(([\d,]+)\)", raw)
        like_pct = f"{mp.group(1)}%" if mp else ""
        like_count = mc.group(1).replace(",", "") if mc else ""

    comments_count = 0
    cc = soup.select_one("#tab-comments-count")
    if cc is not None:
        digits = re.sub(r"\D", "", cc.get_text(" ", strip=True))
        comments_count = int(digits) if digits else 0

    # 订阅表单：<form id="video-subscribe-form" action=".../subscribe">，里面藏着 _token、
    # subscribe-user-id（当前登录用户）、subscribe-artist-id（作者）、subscribe-status（1=已订阅）。
    # 没登录时整块不存在 —— 前端就不显示「订阅」按钮。
    sub_artist_id = sub_user_id = ""
    subscribed = False
    sub_form = soup.select_one("#video-subscribe-form")
    if sub_form is not None:
        def _hidden(name: str) -> str:
            el = sub_form.select_one(f'input[name="{name}"]')
            return (el.get("value") or "") if el is not None else ""
        sub_user_id = _hidden("subscribe-user-id")
        sub_artist_id = _hidden("subscribe-artist-id")
        subscribed = _hidden("subscribe-status") == "1"
    if not sub_artist_id:
        # 镜像去掉了订阅表单，改从页面里的 /user/<uid> 链接拿作者 uid；
        # 订阅状态改成读本机那张订阅表。
        sub_artist_id = _artist_uid_from_html(html)
        if sub_artist_id:
            subscribed = sub_artist_id in _sub_ids()

    playlist: list[dict[str, Any]] = []
    playlist_title, playlist_id = "", ""
    pl = soup.select_one("#playlist-scroll") or soup.select_one(".video-playlist-wrapper")
    if pl:
        playlist_title, playlist_id = _playlist_info(soup)
        playlist = parse_cards(pl, CARD_SEL, 120)
        playlist = _expand_playlist(html, playlist, base_url)
    related = parse_cards(html, "#related-tabcontent div[class^=horizontal-card], "
                                "#related-tabcontent div.horizontal-card, "
                                "#related-tabcontent div.video-item-container, "
                                "#related-tabcontent div.home-rows-videos-div", 40)
    if not related:
        # 兜底：related 区所有卡片都长一样（.home-rows-videos-div > a[href*=watch]），选择器集合漏了就按链接扫
        related = parse_cards(html, "#related-tabcontent a[href*='watch?v='] div", 40)

    cover = player.get("poster", "") if player else ""
    if not cover:
        og = soup.select_one('meta[property="og:image"]')
        cover = og.get("content", "") if og else ""
    if cover.startswith("//"):
        cover = "https:" + cover

    return Video(
        code=code, title=title, chinese_title=chinese, cover=cover, introduction=intro,
        upload_time=upload_time, views=views, tags=tags, tag_items=tag_items, sources=sources, artist=artist,
        artist_avatar=artist_avatar, artist_link=artist_link, genre=genre,
        like_pct=like_pct, like_count=like_count, comments_count=comments_count,
        playlist=playlist, related=related, playlist_title=playlist_title, playlist_id=playlist_id,
        artist_id=sub_artist_id, subscribed=subscribed, sub_user_id=sub_user_id,
    )


def _parse_comment(node) -> dict[str, Any]:
    """一条顶层评论：头像 / 用户名 / 时间 / 正文 / 赞数 / 回复数。"""
    cid = node.get("data-comment-id") or ""
    img = node.select_one("img.img-circle")
    avatar = img.get("src", "") if img else ""
    heads = node.select(".comment-index-text")
    user = when = text = ""
    if heads:
        a = heads[0].select_one("a")
        if a is not None:
            span = a.select_one("span")
            if span is not None:
                when = span.get_text(" ", strip=True)
                span.extract()
            user = a.get_text(" ", strip=True)
    if len(heads) > 1:
        text = heads[1].get_text(" ", strip=True)
    likes = 0
    el = node.select_one('input[name="comment-likes-count"]')
    if el is not None:
        digits = re.sub(r"\D", "", el.get("value") or "")
        likes = int(digits) if digits else 0
    liked = False
    el = node.select_one('input[name="like-comment-status"]')
    if el is not None:
        liked = (el.get("value") or "") == "1"
    replies = 0
    btn = node.select_one(".load-replies-btn")
    if btn is not None:
        m = re.search(r"(\d+)\s*[則则]?\s*回[覆复]", btn.get_text(" ", strip=True))
        replies = int(m.group(1)) if m else 0
    return {"id": cid, "user": user, "avatar": avatar, "time": when, "text": text,
            "likes": likes, "liked": liked, "replies": replies}


def _parse_comments(html: str) -> list[dict[str, Any]]:
    soup = BeautifulSoup(html, "lxml")
    return [_parse_comment(b) for b in soup.select("div.comment-item-block") if b.get("data-comment-id")]


def _parse_replies(html: str) -> list[dict[str, Any]]:
    """一条评论下面的回复。

    站点只用一个 #reply-start-<cid> 包住**整串**回复：里面每条回复各是一个
    div.report-btn-wrapper，紧跟其后那个没 class 的 div 装的是赞/踩工具条。
    所以按 wrapper 数，不是按 #reply-start- 数（早先只取到第一条就是栽在这）。
    """
    soup = BeautifulSoup(html, "lxml")
    out: list[dict[str, Any]] = []
    for w in soup.select("div.report-btn-wrapper"):
        img = w.select_one("img.img-circle")
        avatar = img.get("src", "") if img else ""
        heads = w.select(".comment-index-text")
        user = when = text = ""
        if heads:
            a = heads[0].select_one("a")
            if a is not None:
                span = a.select_one("span")
                if span is not None:
                    when = span.get_text(" ", strip=True)
                    span.extract()
                user = a.get_text(" ", strip=True)
        if len(heads) > 1:
            text = heads[1].get_text(" ", strip=True)
        mark = w.select_one(".report-btn")
        rid = (mark.get("data-reportable-id") if mark is not None else "") or ""
        likes = 0
        liked = False
        tools = w.find_next_sibling("div")
        if tools is not None:
            el = tools.select_one('input[name="comment-likes-count"]')
            if el is not None:
                digits = re.sub(r"\D", "", el.get("value") or "")
                likes = int(digits) if digits else 0
            el = tools.select_one('input[name="like-comment-status"]')
            if el is not None:
                liked = (el.get("value") or "") == "1"
        if not rid:
            rid = f"r{len(out)}"
        out.append({"id": rid, "user": user, "avatar": avatar, "time": when,
                    "text": text, "likes": likes, "liked": liked})
    return out


def _comment_form_fields(code: str) -> tuple[dict[str, str], str]:
    """评论表单的隐藏字段（_token / comment-user-id / comment-type / comment-foreign-id）+ 提交地址。"""
    raw = _get_ajax(urljoin(_state["base"], f"loadComment?id={code}&type=video&content=comment-tabcontent"))
    data = json.loads(raw)
    soup = BeautifulSoup(data.get("comments") or "", "lxml")
    form = soup.select_one("form#comment-create-form")
    fields: dict[str, str] = {}
    action = urljoin(_state["base"], "createComment")
    if form is not None:
        action = form.get("action") or action
        for inp in form.select('input[type="hidden"]'):
            name = inp.get("name")
            if name:
                fields[name] = inp.get("value", "")
    return fields, action


# ── 标签目录：站点 /search 表单里 242 个 checkbox，value 是繁体原词、span 是简体显示名 ──
_tag_cache: dict[str, Any] = {"groups": [], "alias": {}, "labels": {}, "at": 0.0}
TAG_TTL = 6 * 3600
TAG_CATALOG_CACHE_FILE = DATA_DIR / "tag_catalog_cache.json"
_tag_catalog_lock = threading.Lock()


def _split_tags_group(modal) -> list[dict[str, Any]]:
    """把「内容标签」弹窗按 h5 小标题切成若干组。"""
    groups: list[dict[str, Any]] = []
    cur: Optional[dict[str, Any]] = None
    for node in modal.descendants:
        if getattr(node, "name", None) == "h5":
            title = node.get_text(" ", strip=True)
            if title and title != "广泛配对":
                cur = {"title": title, "tags": []}
                groups.append(cur)
                continue
        if getattr(node, "name", None) == "input" and node.get("name") == "tags[]":
            if cur is None:
                continue
            label_el = node.find_parent("label")
            span = label_el.select_one("span.checkmark") if label_el else None
            value = (node.get("value") or "").strip()
            label = span.get_text(" ", strip=True) if span else value
            if value:
                cur["tags"].append({"value": value, "label": label or value})
    return [g for g in groups if g["tags"]]


def load_tag_catalog() -> tuple[list[dict[str, Any]], dict[str, str]]:
    """拉取并解析标签目录；结果内存+磁盘缓存 6 小时。返回 (groups, alias)。"""
    now = time.time()
    base = _state["base"] if is_hanime() else BASES[0]
    if _tag_cache["groups"] and now - _tag_cache["at"] < TAG_TTL:
        return _tag_cache["groups"], _tag_cache["alias"]
    with _tag_catalog_lock:
        # 等锁期间可能刚被另一个请求拉好了
        now = time.time()
        if _tag_cache["groups"] and now - _tag_cache["at"] < TAG_TTL:
            return _tag_cache["groups"], _tag_cache["alias"]
        disk: Optional[dict[str, Any]] = None
        try:
            raw = json.loads(TAG_CATALOG_CACHE_FILE.read_text("utf-8"))
            if (isinstance(raw, dict) and raw.get("groups")
                    and str(raw.get("base") or "") == base):
                disk = raw
                disk_at = float(raw.get("at") or 0)
                if now - disk_at < TAG_TTL:
                    _tag_cache.update({"groups": raw.get("groups") or [],
                                       "alias": raw.get("alias") or {},
                                       "labels": raw.get("labels") or {}, "at": disk_at})
                    return _tag_cache["groups"], _tag_cache["alias"]
        except Exception:
            disk = None
        try:
            html = _get_text(urljoin(base, "search"))
            soup = BeautifulSoup(html, "lxml")
            form = None
            for cand in soup.select("form"):
                if (cand.get("action") or "").endswith("/search"):
                    form = cand
                    break
            groups: list[dict[str, Any]] = []
            alias: dict[str, str] = {}
            labels: dict[str, str] = {}
            if form is not None:
                for modal in form.select("div.modal"):
                    if modal.select('input[name="tags[]"]'):
                        groups = _split_tags_group(modal)
                        break
            for g in groups:
                for t in g["tags"]:
                    alias[t["value"]] = t["value"]
                    alias[t["label"]] = t["value"]
                    alias[t["label"].replace(" ", "")] = t["value"]
                    labels[t["value"]] = t["label"]
            if not groups:
                raise RuntimeError("站点标签目录为空")
            _tag_cache.update({"groups": groups, "alias": alias, "labels": labels, "at": now})
            try:
                tmp = TAG_CATALOG_CACHE_FILE.with_suffix(".tmp")
                tmp.write_text(json.dumps({"base": base, "at": now, "groups": groups,
                                           "alias": alias, "labels": labels},
                                          ensure_ascii=False), "utf-8")
                os.replace(tmp, TAG_CATALOG_CACHE_FILE)
            except Exception:
                pass
            return groups, alias
        except Exception:
            # 站点暂时不通时，过期但同站点的目录仍可作为回退，至少不把标签合集拖成整页失败
            if disk:
                _tag_cache.update({"groups": disk.get("groups") or [],
                                   "alias": disk.get("alias") or {},
                                   "labels": disk.get("labels") or {},
                                   "at": now - TAG_TTL + 300})
                return _tag_cache["groups"], _tag_cache["alias"]
            raise


def is_hanime() -> bool:
    return "hanime" in _state["base"]


def _on_mirror() -> bool:
    """当前用的是 hanime19 直连镜像：阉割版，没有登录区（订阅/收藏/评论/点赞全不可用）。"""
    return "hanime19.net" in _state["base"]


def _artist_uid_from_html(html: str) -> str:
    """镜像没有订阅表单，作者 uid 只能从详情页里 /user/<uid> 的链接抠（取出现最多的那个）。"""
    counts: dict[str, int] = {}
    for m in re.finditer(r"/user/(\d+)", html or ""):
        counts[m.group(1)] = counts.get(m.group(1), 0) + 1
    if not counts:
        return ""
    return max(counts, key=counts.get)


def _loc() -> dict[str, Any]:
    if "local" not in _state:
        _state["local"] = _local_default()
    return _state["local"]


LOC_OWNER_DEFAULT = "本机记录"


def _owner_name() -> str:
    """本机记录的显示名；没设过就是默认那四个字。"""
    own = _loc().get("owner")
    name = str(own.get("name") or "").strip() if isinstance(own, dict) else ""
    return (name or LOC_OWNER_DEFAULT)[:40]


def _owner_set(name: str) -> str:
    """保存显示名（清空 = 回默认），返回最终生效的那个。"""
    name = re.sub(r"[\x00-\x1f\x7f]", "", str(name or "")).strip()[:40]
    _loc()["owner"] = {"name": name, "at": time.time()}
    save_state()
    return _owner_name()


def _owner_slug() -> str:
    """把显示名压成能当文件名的一段（Windows 不让用的字符换成下划线）。"""
    raw = re.sub(r'[\\/:*?"<>|\r\n\t]+', "_", _owner_name()).strip(" ._")
    return (raw or "han1me-records")[:40]


def _sub_ids() -> set[str]:
    return {str(it.get("uid")) for it in _loc()["subs"] if it.get("uid")}


def _sub_add(uid: str, name: str, avatar: str) -> None:
    """记一位订阅的作者；已经订过就只更新名字/头像。"""
    uid = str(uid or "").strip()
    if not uid:
        return
    for it in _loc()["subs"]:
        if str(it.get("uid")) == uid:
            it["name"] = name or it.get("name") or uid
            it["avatar"] = avatar or it.get("avatar") or ""
            it["at"] = time.time()
            return
    _loc()["subs"].insert(0, {"uid": uid, "name": name or uid, "avatar": avatar or "",
                              "at": time.time()})


def _sub_del(uid: str) -> None:
    uid = str(uid or "").strip()
    _loc()["subs"] = [it for it in _loc()["subs"] if str(it.get("uid")) != uid]


def _have(kind: str, code: str) -> bool:
    """code 是否在本机某张表里（saves / likes / dislikes 存的都是纯 code）。"""
    return any(str(it.get("code") if isinstance(it, dict) else it) == code
               for it in _loc().get(kind) or [])


def _lib_remember(v: "Video") -> None:
    """看过的片子存一份快照，本机收藏/历史才能直接画卡片。"""
    if not v.code:
        return
    _loc()["lib"][v.code] = {
        "title": v.title or "", "cover": v.cover or "", "duration": "",
        "views": v.views or "", "artist": v.artist or "", "genre": v.genre or "",
        "at": time.time(),
    }


_TIME_UNITS = {"分鐘前": 1 / 60, "小時前": 1.0, "天前": 24.0, "週前": 168.0,
               "個月前": 720.0, "年前": 8760.0}


def _ago_hours(text: str) -> float:
    """把卡片角标里「8小时前 / 3周前 / 2个月前」翻成小时数，用来排新旧。"""
    m = re.search(r"(\d+)\s*(分鐘|小時|天|週|個月|年)前", text or "")
    if not m:
        return 1e9
    return int(m.group(1)) * _TIME_UNITS.get(m.group(2) + "前", 1e9)


def _snap_from_html(code: str, html: str) -> dict[str, Any]:
    """从详情页里只抠卡片要用的那几个字段（补封面时用，不解析片源，快很多）。"""
    soup = BeautifulSoup(html, "lxml")
    og = soup.select_one('meta[property="og:image"]')
    cover = og.get("content", "") if og else ""
    if cover.startswith("//"):
        cover = "https:" + cover
    title_el = soup.select_one("#shareBtn-title")
    if title_el is not None:
        title = title_el.get_text(" ", strip=True)
    else:
        meta = soup.select_one('meta[property="og:title"]')
        title = re.sub(r"\s*-\s*H動漫.*$", "", meta.get("content", "")) if meta else ""
        title = re.sub(r"\s*-\s*Hanime1\.me.*$", "", title).strip()
    artist_el = soup.select_one("#video-artist-name, .video-artist-name")
    artist = artist_el.get_text(" ", strip=True) if artist_el else ""
    genre_el = None
    for el in soup.select('div.video-details-wrapper a[href*="genre="]'):
        if "query=" not in (el.get("href") or ""):
            genre_el = el
            break
    meta_text = " ".join(x.get_text(" ", strip=True) for x in soup.select(".video-details-wrapper"))
    vm = re.search(r"(?:觀看次數|观看次数|播放次數)[：:]\s*([\d,\.]+[萬万]?次?)", meta_text)
    return {"title": title or f"视频 {code}", "cover": cover, "duration": "",
            "views": vm.group(1) if vm else "",
            "artist": artist,
            "genre": _genre_label(genre_el.get_text(" ", strip=True)) if genre_el else "",
            "at": 0.0}


def _card_for(code: str) -> dict[str, Any]:
    """把本机存的 code 还原成一张卡片（找不到快照就只给标题占位）。"""
    snap = (_loc()["lib"] or {}).get(code) or {}
    return {"code": code, "title": snap.get("title") or f"视频 {code}",
            "cover": snap.get("cover") or "", "duration": snap.get("duration") or "",
            "views": snap.get("views") or "", "subtitle": snap.get("artist") or "",
            "genre": snap.get("genre") or "",
            "missing": not snap.get("cover") and not snap.get("no_mirror"),
            "no_mirror": bool(snap.get("no_mirror")),
            "favorite": code in _state["favorites"]}


def resolve_tag(text: str) -> str:
    """把用户输入的标签（简体/繁体/显示名）归一成站点用的 value。"""
    t = (text or "").strip().lstrip("#").strip()
    if not t:
        return ""
    try:
        _, alias = load_tag_catalog()
    except Exception:
        return t
    return alias.get(t) or alias.get(t.replace(" ", "")) or t


def tag_label(value: str) -> str:
    return _tag_cache["labels"].get(value, value)


# ── API ────────────────────────────────────────────────────────────────────
@app.get("/", response_class=HTMLResponse)
def index():
    # 不缓存 HTML：改完前端一重开窗口就是新版，否则 Edge 会拿旧页面继续跑
    return FileResponse(
        STATIC_DIR / "index.html",
        headers={"Cache-Control": "no-store, must-revalidate"},
    )


@app.get("/favicon.ico")
def favicon():
    # 浏览器和 --app 窗口会直接请求根路径的 favicon.ico，缺了就显示默认地球图标
    p = STATIC_DIR / "favicon.ico"
    if not p.is_file():
        raise HTTPException(404, "no favicon")
    return FileResponse(p, media_type="image/x-icon")



@app.get("/api/img")
async def proxy_image(request: Request, url: str = Query(...)):
    if not url.startswith("http"):
        raise HTTPException(400, "需要图片地址")
    key = re.sub(r"[^a-zA-Z0-9]+", "_", url)[-120:]
    ext = (url.split("?")[0].rsplit(".", 1)[-1] or "jpg")[:4].lower()
    if ext not in ("jpg", "jpeg", "png", "webp", "gif"):
        ext = "jpg"
    path = IMG_DIR / f"{key}.{ext}"
    if not path.exists() or path.stat().st_size == 0 or not _looks_like_image(path):
        if _IMG_FAIL_UNTIL.get(str(path), 0.0) > time.monotonic():
            raise HTTPException(502, "图片暂时拉取失败")
        try:
            if not await _fetch_image_watch(url, path, request):
                return Response(status_code=499)
        except Exception as exc:
            _IMG_FAIL_UNTIL[str(path)] = time.monotonic() + 15.0
            if len(_IMG_FAIL_UNTIL) > 2000:
                now = time.monotonic()
                for k in [k for k, until in _IMG_FAIL_UNTIL.items() if until <= now]:
                    _IMG_FAIL_UNTIL.pop(k, None)
            raise HTTPException(502, f"图片拉取失败：{exc}")
        _IMG_FAIL_UNTIL.pop(str(path), None)
    return FileResponse(path, media_type=f"image/{'jpeg' if ext == 'jpg' else ext}",
                        headers={"Cache-Control": "public, max-age=86400, immutable"})


@app.get("/api/version")
def get_version():
    """这份程序是哪一版、装在哪、数据目录在哪 —— 更新脚本和你自己都用得上。"""
    return {"ver": APP_VER, "dir": str(APP_DIR), "data_dir": str(DATA_DIR)}


@app.get("/api/settings")
def get_settings():
    return {
        "ver": APP_VER,
        "base": _state["base"],
        "bases": BASES,
        "locked": _state["base_locked"],
        "proxy": _state["proxy"],
        "proxy_ok": _proxy_alive_url(_state["proxy"]) if _state["proxy"] else None,
        "cookies": bool(_state["cookies"]),
        "favorites": len(_state["favorites"]),
        "appearance": dict(_state["appearance"]),
        "custom_sites": _state.get("custom_sites", []),
        "dl_conc": int(_state.get("dl_conc") or 3),
        "ui_fs": int(_state.get("ui_fs") or 100),
        "bg": _bg_meta(),
    }


def _bg_meta() -> dict[str, Any]:
    """背景图信息：优先自定义那张，没有就报内置那张（没有内置才算空）。"""
    if BG_FILE.exists():
        try:
            meta = json.loads(BG_META.read_text("utf-8")) if BG_META.exists() else {}
        except Exception:
            meta = {}
        return {"size": BG_FILE.stat().st_size, "type": meta.get("type", "image/jpeg"),
                "at": meta.get("at", 0), "ver": meta.get("ver", 0)}
    if BG_DEFAULT.exists():
        st = BG_DEFAULT.stat()
        return {"size": st.st_size, "type": "image/jpeg",
                "at": int(st.st_mtime), "ver": int(st.st_mtime), "builtin": True}
    return {}


def _write_settings() -> None:
    try:
        (DATA_DIR / "settings.json").write_text(
            json.dumps({"base": _state["base"], "locked": _state["base_locked"],
                        "proxy": _state["proxy"],
                        "appearance": _state["appearance"],
                        "dl_conc": int(_state.get("dl_conc") or 3),
                        "ui_fs": int(_state.get("ui_fs") or 100),
                        "custom_sites": _state.get("custom_sites", [])}, ensure_ascii=False), "utf-8")
    except Exception:
        pass


@app.post("/api/settings")
async def update_settings(body: dict[str, Any]):
    changed = False
    if isinstance(body.get("add_site"), str):
        u = body["add_site"].strip()
        m = re.match(r"^(https?)://[^/:?#]+/?$", u, re.I)
        if not m:
            raise HTTPException(400, "站点地址要是 http(s)://host 形式")
        hm = re.match(r"^(https?)://([^/:?#]+)", u, re.I)
        u = f"{m.group(1).lower()}://{hm.group(2).lower()}/"
        cs = [x for x in _state.get("custom_sites", []) if x != u]
        if len(cs) >= 10:
            raise HTTPException(400, "自定义站点最多 10 个")
        cs.append(u)
        _state["custom_sites"] = cs
        changed = True
    if isinstance(body.get("del_site"), str):
        u = body["del_site"]
        cs = [x for x in _state.get("custom_sites", []) if x != u]
        if len(cs) != len(_state.get("custom_sites", [])):
            _state["custom_sites"] = cs
            if _state.get("base") == u:
                _state["base"] = BASES[0]
            changed = True
    if body.get("base") and body["base"] not in BASES and body["base"] in _state.get("custom_sites", []):
        _state["base"] = body["base"]
        changed = True
    if body.get("base") in BASES:
        _state["base"] = body["base"]
        _state["base_locked"] = True
    if body.get("proxy") is not None:
        _state["proxy"] = _normalize_proxy(str(body["proxy"]))
    if "theme" in body or "dim" in body:
        app = _state["appearance"]
        if body.get("theme") in ("dark", "light", "photo"):
            app["theme"] = body["theme"]
        if body.get("dim") is not None:
            try:
                app["dim"] = max(0, min(100, int(body["dim"])))
            except Exception:
                pass
    if body.get("ui_fs") is not None:
        try:
            _state["ui_fs"] = max(80, min(160, int(round(float(body["ui_fs"])))))
        except Exception:
            pass
    if body.get("dl_conc") is not None:
        try:
            _state["dl_conc"] = max(1, min(8, int(body["dl_conc"])))
        except Exception:
            pass
        # 立刻按新并发数补 / 收 worker
        try:
            _dl_start_worker()
        except Exception:
            pass
    if (changed or body.get("base") in BASES or body.get("proxy") is not None
            or "theme" in body or "dim" in body or "dl_conc" in body
            or "ui_fs" in body):
        _write_settings()
    if "cookies" in body:
        _state["cookies"] = str(body["cookies"]).strip()
        (DATA_DIR / "cookies.txt").write_text(_state["cookies"], "utf-8")
    return get_settings()


@app.get("/api/background")
def get_background():
    if BG_FILE.exists():
        try:
            meta = json.loads(BG_META.read_text("utf-8")) if BG_META.exists() else {}
        except Exception:
            meta = {}
        return FileResponse(BG_FILE, media_type=meta.get("type", "image/jpeg"),
                            headers={"Cache-Control": "no-cache"})
    if BG_DEFAULT.exists():
        return FileResponse(BG_DEFAULT, media_type="image/jpeg",
                            headers={"Cache-Control": "no-cache"})
    raise HTTPException(404, "还没有设置背景图")


@app.post("/api/background")
async def set_background(body: dict[str, Any]):
    data = str(body.get("data") or "")
    if not data.startswith("data:"):
        raise HTTPException(400, "要传 data: URL")
    head, _, b64 = data.partition(",")
    if ";base64" not in head:
        raise HTTPException(400, "只收 base64 编码的图片")
    mime = head[5:].split(";")[0] or "image/jpeg"
    if not mime.startswith("image/"):
        raise HTTPException(400, f"不是图片：{mime}")
    try:
        raw = base64.b64decode(b64, validate=False)
    except Exception:
        raise HTTPException(400, "图片数据解不开")
    if len(raw) < 512:
        raise HTTPException(400, "图片太小了")
    if len(raw) > 24 * 1024 * 1024:
        raise HTTPException(413, "图片超过 24 MB，换张小点的")
    BG_FILE.write_bytes(raw)
    ver = int(time.time())
    BG_META.write_text(json.dumps({"type": mime, "at": ver, "ver": ver}), "utf-8")
    return {"ok": True, "bg": _bg_meta()}


@app.post("/api/background/clear")
async def clear_background():
    for p in (BG_FILE, BG_META):
        try:
            p.unlink()
        except Exception:
            pass
    if _state["appearance"]["theme"] == "photo":
        _state["appearance"]["theme"] = "dark"
        _write_settings()
    return {"ok": True, "bg": _bg_meta()}


# ── 账号：借可见 Edge 窗口过 hCaptcha，再从 CDP 把 cookie 抓回来 ───────────────
# 站点登录页内嵌 hCaptcha（data-sitekey=5959a57c-...），纯 API 登录必被拦 302「請先勾選我是人類」。
# 所以走「真人浏览器登录 + CDP 取 cookie」：hanime1_session 这一个 cookie 就是登录态。
LOGIN_PROFILE = DATA_DIR / "_loginprof"
_login: dict[str, Any] = {"port": 9333, "proc": None}


def _edge_exe() -> str:
    for p in (r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
              r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"):
        if Path(p).exists():
            return p
    return ""


def _focus_window(marker: str = "hanime") -> bool:
    """兜底：把标题含 marker 的窗口还原并提到前台（窗口最小化到任务栏时用）。

    注意：这里只能按标题匹配，会连带用户自己开着的站点窗口；正常路径用 _focus_login_page(port)，
    它通过 CDP 只操作我们自己的登录窗口实例。
    """
    import ctypes
    from ctypes import wintypes

    user32 = ctypes.windll.user32
    hits: list[int] = []
    enum_proc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def each(hwnd, _lparam):
        n = user32.GetWindowTextLengthW(hwnd)
        if n:
            buf = ctypes.create_unicode_buffer(n + 1)
            user32.GetWindowTextW(hwnd, buf, n + 1)
            if marker.lower() in buf.value.lower():
                hits.append(hwnd)
        return True

    try:
        user32.EnumWindows(enum_proc(each), 0)
    except Exception:
        return False
    for hwnd in hits:
        try:
            user32.ShowWindow(hwnd, 9)            # SW_RESTORE
            user32.MoveWindow(hwnd, 160, 90, 1120, 900, True)
            user32.BringWindowToTop(hwnd)
            user32.SetForegroundWindow(hwnd)
        except Exception:
            continue
    return bool(hits)


def _focus_login_page(port: int) -> bool:
    """用 CDP 把我们自己的登录窗口还原、置前、摆到屏幕中间（不碰用户的其它浏览器窗口）。

    从后台进程起的 Edge 经常是最小化状态，甚至窗口坐标是 -21333（屏幕外），
    用户点了「打开登录窗口」却什么都看不到；Browser.setWindowBounds 能把它拉回来。
    """
    import http.client

    import websocket

    try:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request("GET", "/json/list")
        targets = json.loads(conn.getresponse().read().decode("utf-8", "replace") or "[]")
        conn.close()
    except Exception:
        return False
    page = None
    for t in targets:
        if t.get("type") == "page" and any(
                h in (t.get("url") or "") for h in ("hanime1",
                                                    "accounts.google.com")):
            page = t
            break
    if not page:
        return False
    try:
        ws = websocket.create_connection(page["webSocketDebuggerUrl"], timeout=8,
                                         suppress_origin=True)
    except Exception:
        return False
    try:
        def rpc(i: int, method: str, params: dict) -> dict:
            ws.settimeout(8)
            ws.send(json.dumps({"id": i, "method": method, "params": params}))
            while True:
                msg = json.loads(ws.recv())
                if msg.get("id") == i:
                    return msg.get("result", {})

        rpc(1, "Page.bringToFront", {})
        win = rpc(2, "Browser.getWindowForTarget", {"targetId": page["id"]})
        wid = win.get("windowId")
        if wid:
            rpc(3, "Browser.setWindowBounds", {
                "windowId": wid,
                "bounds": {"left": 160, "top": 90, "width": 1120, "height": 900,
                           "windowState": "normal"}})
            rpc(4, "Page.bringToFront", {})
        return True
    except Exception:
        return False
    finally:
        try:
            ws.close()
        except Exception:
            pass


def _cdp_browser_ws(port: int) -> str:
    import http.client

    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request("GET", "/json/version")
    raw = conn.getresponse().read().decode("utf-8", "replace")
    conn.close()
    return json.loads(raw).get("webSocketDebuggerUrl", "")


def _cdp_cookies(port: int) -> list[dict[str, Any]]:
    """从浏览器级 CDP 会话里取全部 cookie（Storage.getCookies）。"""
    import websocket

    ws_url = _cdp_browser_ws(port)
    if not ws_url:
        raise RuntimeError("连不上登录窗口")
    ws = websocket.create_connection(ws_url, timeout=8,
                                     origin="http://127.0.0.1",
                                     suppress_origin=True)
    try:
        ws.send(json.dumps({"id": 1, "method": "Storage.getCookies", "params": {}}))
        while True:
            msg = json.loads(ws.recv())
            if msg.get("id") == 1:
                if "error" in msg:
                    raise RuntimeError(str(msg["error"]))
                return msg.get("result", {}).get("cookies", [])
    finally:
        ws.close()


def _cdp_page_eval(port: int, hosts: tuple[str, ...], expr: str) -> Any:
    """在登录窗口里某个站点页面执行 JS（不跳转、不动用户的页面，只读 DOM）。"""
    import http.client

    import websocket

    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request("GET", "/json")
    targets = json.loads(conn.getresponse().read().decode("utf-8", "replace") or "[]")
    conn.close()
    for t in targets:
        if t.get("type") != "page":
            continue
        if not any(h in (t.get("url") or "") for h in hosts):
            continue
        ws = websocket.create_connection(t["webSocketDebuggerUrl"], timeout=8,
                                         suppress_origin=True)
        try:
            ws.send(json.dumps({"id": 1, "method": "Runtime.evaluate",
                                "params": {"expression": expr, "returnByValue": True}}))
            while True:
                msg = json.loads(ws.recv())
                if msg.get("id") == 1:
                    return msg.get("result", {}).get("result", {}).get("value")
        finally:
            ws.close()
    return None


def _cdp_navigate(port: int, url: str) -> bool:
    """让登录窗口里的站点页跳到指定地址（窗口已开着时用）。"""
    import http.client

    import websocket

    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request("GET", "/json/list")
    targets = json.loads(conn.getresponse().read().decode("utf-8", "replace") or "[]")
    conn.close()
    for t in targets:
        if t.get("type") != "page":
            continue
        if not any(h in (t.get("url") or "") for h in ("hanime1.me",
                                                       "hanime1.com",
                                                       "accounts.google.com")):
            continue
        ws = websocket.create_connection(t["webSocketDebuggerUrl"], timeout=10,
                                         suppress_origin=True)
        try:
            ws.send(json.dumps({"id": 1, "method": "Page.navigate",
                                "params": {"url": url}}))
            while True:
                msg = json.loads(ws.recv())
                if msg.get("id") == 1:
                    time.sleep(1.2)
                    return True
        except Exception:
            return False
        finally:
            ws.close()
    return False


def _login_window_state(port: int) -> dict[str, Any]:
    """登录窗口里的站点是否已经登录（读导航 user-modal-trigger 的 href）。"""
    href = _cdp_page_eval(port, ("hanime1.me", "hanime1.com"),
                          "(() => { const a = document.querySelector('#user-modal-trigger');"
                          " return a ? a.getAttribute('href') : ''; })()")
    name = _cdp_page_eval(port, ("hanime1.me", "hanime1.com"),
                          "(() => { const n = document.querySelector('#user-modal-name');"
                          " return n ? n.textContent.trim() : ''; })()")
    return {"href": href or "", "name": name or "",
            "logged_in": bool(href) and "/login" not in href}


def _cookie_domain_ok(domain: str) -> bool:
    d = (domain or "").lstrip(".")
    return any(s in d for s in ("hanime1", "hembed"))


def _store_cookies(cookies: list[dict[str, Any]]) -> dict[str, Any]:
    """只留站点自己的 cookie，按 name=value 拼成请求头，写 data/cookies.txt。"""
    picked: dict[str, str] = {}
    for c in cookies:
        if not _cookie_domain_ok(c.get("domain", "")):
            continue
        name = c.get("name", "")
        if not name:
            continue
        picked[name] = c.get("value", "")
    if not picked:
        return {"ok": False, "saved": 0, "names": [],
                "error": "窗口里还没登录成功：没有找到站点 Cookie"}
    header = "; ".join(f"{k}={v}" for k, v in picked.items())
    _state["cookies"] = header
    (DATA_DIR / "cookies.txt").write_text(header, "utf-8")
    return {"ok": bool(picked.get("hanime1_session")), "saved": len(picked),
            "names": sorted(picked), "has_session": bool(picked.get("hanime1_session"))}


@app.post("/api/login/open")
def login_open(body: dict[str, Any] | None = None):
    """开一个可见 Edge 窗口到登录页；用户在里面自己登录（含 hCaptcha / Google）。"""
    exe = _edge_exe()
    if not exe:
        raise HTTPException(500, "找不到 msedge.exe")
    url = (body or {}).get("url") or urljoin(_state["base"], "login")
    port = int((body or {}).get("port") or _login["port"])
    proc = _login.get("proc")
    alive = bool(proc and proc.poll() is None)
    if not alive:
        try:
            _cdp_browser_ws(port)
            alive = True  # 服务重启过，但登录窗口还开着
        except Exception:
            alive = False
    if not alive:
        LOGIN_PROFILE.mkdir(exist_ok=True)
        args = [exe,
                f"--remote-debugging-port={port}",
                f"--user-data-dir={LOGIN_PROFILE}",
                "--remote-allow-origins=*",
                "--no-first-run", "--no-default-browser-check",
                "--window-size=1120,900", "--window-position=160,90",
                "--new-window", url]
        if _state["proxy"]:
            args.insert(1, f"--proxy-server={_state['proxy']}")
        _login["proc"] = subprocess.Popen(args, stdout=subprocess.DEVNULL,
                                         stderr=subprocess.DEVNULL,
                                         creationflags=_NO_WIN)
        _login["port"] = port
        for _ in range(20):
            time.sleep(0.5)
            if _focus_login_page(port) or _focus_window("hanime"):
                break
        return {"opened": True, "url": url, "port": port, "exe": exe}
    _focus_login_page(port)   # 窗口被最小化/挪到屏幕外时，用户点一下就能拉回前台
    _cdp_navigate(port, url)  # 已经在的窗口也带到这次要去的地址（例如 Google 登入）
    return {"opened": False, "url": url, "port": port, "reason": "窗口已开，直接在里面登录"}


@app.post("/api/login/cookies")
def login_cookies():
    """把登录窗口里的 cookie 抓回来（用户点「我已登录」时调用）。"""
    port = int(_login["port"])
    try:
        cookies = _cdp_cookies(port)
    except Exception as exc:
        raise HTTPException(502, f"读不到登录窗口（端口 {port}）：{exc}。若窗口已关，点「打开登录窗口」重开")
    window = _login_window_state(port)
    if not window["logged_in"]:
        # 窗口里还没登录成功：不覆盖已有 Cookie，只把窗口状态报回去
        return {"ok": False, "saved": 0,
                "names": sorted({c.get("name", "") for c in cookies if _cookie_domain_ok(c.get("domain", ""))} - {""}),
                "window_state": window,
                "hint": "登录窗口里的站点还显示未登录：请在窗口里完成登录（含 hCaptcha 勾选）后再点一次"}
    result = _store_cookies(cookies)
    result["window_state"] = window
    result["account"] = _account_info(_get_text(urljoin(_state["base"], _home_path(_state["base"]))))
    result["ok"] = bool(result["account"].get("logged_in"))
    if not result["ok"]:
        result["hint"] = "窗口显示已登录，但用抓到的 Cookie 请求首页仍未识别，可能是站点换了 Cookie 名；可改用手动粘贴"
    return result


@app.get("/api/login/status")
def login_status():
    """登录窗口是否开着、窗口里的站点是否已经登录（供前端轮询提示）。"""
    port = int(_login["port"])
    try:
        _cdp_browser_ws(port)
    except Exception:
        return {"window": False, "logged_in": False, "name": "", "href": ""}
    try:
        state = _login_window_state(port)
    except Exception as exc:
        return {"window": True, "logged_in": False, "error": str(exc)[:120]}
    state["window"] = True
    return state


def _parse_cookie_text(text: str) -> dict[str, str]:
    """解析 Cookie：同时吃「name=value; name2=value2」和 Netscape cookies.txt 两种格式。

    Netscape 格式（浏览器插件 / curl -c 导出的）每行 7 列用 \t 分隔，第 6 列是名称、第 7 列是值，
    HttpOnly 的项行首带 `#HttpOnly_` 前缀 —— 前缀不是注释，不能当注释丢掉。
    """
    pairs: dict[str, str] = {}
    for raw in str(text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#HttpOnly_"):
            line = line[len("#HttpOnly_"):]
        elif line.startswith("#"):
            continue
        fields = line.split("\t")
        if len(fields) >= 7:
            name, value = fields[5].strip(), fields[6].strip()
            if name:
                pairs[name] = value
            continue
        for part in line.split(";"):
            part = part.strip()
            if "=" not in part:
                continue
            k, v = part.split("=", 1)
            k = k.strip()
            if k:
                pairs[k] = v.strip()
    return pairs


def _save_cookies(pairs: dict[str, str]) -> dict[str, Any]:
    header = "; ".join(f"{k}={v}" for k, v in pairs.items())
    _state["cookies"] = header
    (DATA_DIR / "cookies.txt").write_text(header, "utf-8")
    return {"ok": True, "saved": len(pairs), "names": sorted(pairs), "has_session": True}


@app.post("/api/login/cookie")
def login_cookie_text(body: dict[str, Any]):
    """导入 Cookie：直接粘贴（F12 复制的 `name=value` 串），或整份 Netscape cookies.txt 内容。"""
    text = str(body.get("cookie") or "").strip()
    if not text:
        raise HTTPException(400, "cookie 为空")
    pairs = _parse_cookie_text(text)
    if "hanime1_session" not in pairs:
        return {"ok": False, "saved": len(pairs), "names": sorted(pairs),
                "error": f"没找到 hanime1_session（解析到 {len(pairs)} 项：{', '.join(sorted(pairs)) or '空'}）"}
    result = _save_cookies(pairs)
    try:
        account = _account_info(_get_text(urljoin(_state["base"], _home_path(_state["base"]))))
    except Exception as exc:
        account = {"logged_in": None, "note": f"写入成功，但验证时读首页失败：{exc}"}
    result["account"] = account
    result["ok"] = account.get("logged_in") is not False
    if account.get("logged_in") is False:
        result["hint"] = "Cookie 已存，但站点仍显示未登录：可能已过期，重新登录一次或换一份 Cookie"
    return result


@app.post("/api/login/cookie-file")
def login_cookie_file(body: dict[str, Any]):
    """从本地文件导入 Cookie（浏览器插件导出的 hanime1.me_cookies.txt 之类）。"""
    path = str(body.get("path") or "").strip().strip('"')
    if not path:
        raise HTTPException(400, "path 为空")
    p = Path(path)
    if not p.is_absolute():
        p = DATA_DIR / p
    if not p.exists():
        raise HTTPException(404, f"文件不存在：{p}")
    try:
        text = p.read_text("utf-8", errors="replace")
    except Exception as exc:
        raise HTTPException(400, f"读不了这个文件：{exc}")
    pairs = _parse_cookie_text(text)
    if "hanime1_session" not in pairs:
        return {"ok": False, "saved": len(pairs), "names": sorted(pairs),
                "error": f"{p.name} 里没找到 hanime1_session（解析到 {len(pairs)} 项）"}
    result = _save_cookies(pairs)
    try:
        account = _account_info(_get_text(urljoin(_state["base"], _home_path(_state["base"]))))
    except Exception as exc:
        account = {"logged_in": None, "note": f"写入成功，但验证时读首页失败：{exc}"}
    result["account"] = account
    result["ok"] = account.get("logged_in") is not False
    result["file"] = str(p)
    return result


@app.post("/api/logout")
def logout():
    _state["cookies"] = ""
    (DATA_DIR / "cookies.txt").write_text("", "utf-8")
    return {"ok": True}


def _account_info(html: str) -> dict[str, Any]:
    """首页导航里的 user-modal 区块就是登录态：未登录时 href 指向 /login。"""
    from urllib.parse import urlparse as _up

    soup = BeautifulSoup(html, "lxml")
    trigger = soup.select_one("#user-modal-trigger")
    if trigger is None:
        return {"logged_in": None, "name": "", "id": "", "avatar": "", "note": "页面结构变化，未取到用户区"}
    href = trigger.get("href", "")
    img = trigger.select_one("img")
    avatar = img.get("src", "") if img else ""
    if "/login" in href:
        return {"logged_in": False, "name": "", "id": "", "avatar": avatar,
                "login_url": urljoin(_state["base"], "login")}
    m = re.search(r"/user/(\d+)", href)
    name_el = soup.select_one("#user-modal-name")
    return {"logged_in": True, "name": name_el.get_text(strip=True) if name_el else "",
            "id": m.group(1) if m else "", "avatar": avatar, "home": href,
            "host": _up(href).netloc}


_ACC_TTL = 45.0
_acc_cache: dict[str, Any] = {"key": "", "at": 0.0, "d": None}


def _acc_local_counts() -> dict[str, Any]:
    return {"subs": len(_loc()["subs"]), "favorites": len(_state["favorites"]),
            "saves": len(_loc()["saves"]), "playlists": len(_loc()["playlists"]),
            "history": len(_state["history"]),
            "likes": len(_loc()["likes"]),
            "owner": _owner_name()}


def _acc_window_open() -> bool:
    """登录窗口还开着吗（连一下它的调试口，连不上再看进程）。这一步有 5 秒超时，别每次都做。"""
    try:
        _cdp_browser_ws(int(_login["port"]))
        return True
    except Exception:
        return bool(_login.get("proc") and _login["proc"].poll() is None)


@app.get("/api/account")
async def account(refresh: int = 0):
    """当前账号。

    以前不管什么站点都先 `await fetch("")` 抓一遍首页，只为了看 #user-modal-trigger
    的 href —— 实测稳定 2.37 秒，账号页每点一次就要转这么久。
    镜像站（hanime19）根本没有登录区，登录态恒为 False，这一趟抓取纯白等，直接跳过；
    真站点那条照抓，但结果缓存 45 秒（缓存键带 cookie 摘要，登录 / 退出后自动失效）。
    `?refresh=1` 可以强制重抓。
    """
    mirror = _on_mirror()
    has_cookie = bool(_state["cookies"])
    if mirror:
        # 镜像没有账号体系：不抓站，秒回
        return {"logged_in": False, "mirror": True, "name": "", "id": "", "avatar": "",
                "has_cookie": has_cookie, "window": False,
                "local": _acc_local_counts()}

    key = f"{_state['base']}|{len(_state['cookies'] or '')}|{hashlib.md5((_state['cookies'] or '').encode('utf-8')).hexdigest()[:12]}"
    now = time.time()
    if not refresh and _acc_cache["d"] is not None and _acc_cache["key"] == key \
            and now - _acc_cache["at"] < _ACC_TTL:
        return dict(_acc_cache["d"])

    try:
        html = await fetch("")
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(502, f"读取账号失败：{exc}")
    info = _account_info(html)
    info["has_cookie"] = has_cookie
    info["window"] = await asyncio.to_thread(_acc_window_open)
    info["cached_at"] = now
    _acc_cache.update({"key": key, "at": now, "d": dict(info)})
    return info


SITE_HOSTS = ("hanime1.me", "hanime1.com")


def _site_page_ws(port: int, hosts: tuple[str, ...] = SITE_HOSTS):
    """连到登录窗口里某个站点页面的 CDP 会话（之后可以发鼠标事件、读 DOM）。"""
    import http.client

    import websocket

    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    conn.request("GET", "/json/list")
    infos = json.loads(conn.getresponse().read().decode("utf-8", "replace") or "[]")
    conn.close()
    for t in infos:
        if t.get("type") != "page":
            continue
        if any(h in (t.get("url") or "") for h in hosts):
            return websocket.create_connection(t["webSocketDebuggerUrl"], timeout=20,
                                               suppress_origin=True)
    return None


class _Cdp:
    """极简 CDP 客户端：call / eval，支持 attach 到子目标（hCaptcha 在 OOPIF 里）。

    hCaptcha 的勾选框位于跨进程 iframe（newassets.hcaptcha.com），主页面里既看不见它的 DOM，
    往页面坐标系发鼠标事件也点不中；必须 Target.attachToTarget 进那个 frame 自己的会话，
    在它内部读 #checkbox 坐标、发鼠标事件，token 才会落到主页面的 h-captcha-response 上。
    """

    def __init__(self, ws):
        self.ws = ws
        self.n = 0

    def _pump(self, msg) -> None:
        pass

    def call(self, method: str, session: str | None = None, timeout: float = 25.0, **params):
        self.n += 1
        msg: dict[str, Any] = {"id": self.n, "method": method, "params": params}
        if session:
            msg["sessionId"] = session
        self.ws.send(json.dumps(msg))
        deadline = time.time() + timeout
        while time.time() < deadline:
            self.ws.settimeout(max(0.25, deadline - time.time()))
            try:
                got = json.loads(self.ws.recv())
            except Exception:
                continue
            self._pump(got)
            if got.get("id") == self.n:
                if "error" in got:
                    raise RuntimeError(f"{method}: {got['error']}")
                return got.get("result", {})
        raise TimeoutError(f"{method} 超时")

    def eval(self, expr: str, session: str | None = None):
        r = self.call("Runtime.evaluate", session=session, expression=expr,
                      returnByValue=True, awaitPromise=True)
        return r.get("result", {}).get("value")

    def attach_frame(self, match: str) -> str | None:
        """在页面的子 target 里找一个 url 含 match 的 iframe，返回它的 sessionId。"""
        infos = self.call("Target.getTargets", filter=[{}]).get("targetInfos", [])
        for t in infos:
            if t.get("type") != "iframe":
                continue
            if match not in (t.get("url") or ""):
                continue
            r = self.call("Target.attachToTarget", targetId=t["targetId"], flatten=True)
            sid = r.get("sessionId")
            if sid:
                self.call("Runtime.enable", session=sid)
                return sid
        return None

    def wait_frame(self, match: str, seconds: float = 20.0) -> str | None:
        for _ in range(int(seconds / 0.5)):
            sid = self.attach_frame(match)
            if sid:
                return sid
            time.sleep(0.5)
        return None

    def close(self) -> None:
        try:
            self.ws.close()
        except Exception:
            pass


@app.post("/api/login/auto")
def login_auto(body: dict[str, Any]):
    """自动登录：在登录窗口里替用户点 hCaptcha「我是真实访客」勾选框、填表、提交。

    勾选框本身（checkbox 型 hCaptcha）不需要人点图片，程序用真实鼠标事件点它站点是认的；
    点完 hCaptcha 会自己算出 token 填进隐藏域，这时再提交表单，就绕过了「請先勾選我是人類」。
    """
    email = str(body.get("email") or "").strip()
    password = str(body.get("password") or "")
    if not email or not password:
        raise HTTPException(400, "邮箱和密码都要填")
    port = int(_login["port"])
    steps: list[str] = []
    if not _login_window_alive(port):
        login_open({"url": urljoin(_state["base"], "login"), "port": port})
        steps.append("打开登录窗口")
        for _ in range(30):
            time.sleep(0.5)
            if _login_window_alive(port):
                break
    ws = None
    for _ in range(20):
        try:
            ws = _site_page_ws(port)
        except Exception:
            ws = None
        if ws:
            break
        time.sleep(0.5)
    if not ws:
        raise HTTPException(502, "登录窗口里没有站点页面，点「打开登录窗口」后再试")
    cdp = _Cdp(ws)
    try:
        cdp.call("Page.enable")
        url = cdp.eval("location.href") or ""
        if "/login" not in url:
            cdp.call("Page.navigate", url=urljoin(_state["base"], "login"))
            steps.append("导航到登录页")
            for _ in range(40):
                time.sleep(0.5)
                if "/login" in (cdp.eval("location.href") or ""):
                    break
        steps.append(f"页面就绪：{cdp.eval('location.href')}")

        def token() -> str:
            return cdp.eval("(() => { const el = document.querySelector('[name=\"h-captcha-response\"]');"
                            " return el ? el.value : ''; })()") or ""

        def challenge_open() -> bool:
            """hCaptcha 判定可疑时会直接把勾选框换成图片挑战（frame=challenge）。

            这时勾选框点击永远不会产生 token：要么让用户自己在窗口里拖拼块/点环形，
            要么用别的登录方式。早点识别出来，别让用户干等。
            """
            try:
                infos = cdp.call("Target.getTargets", filter=[{}]).get("targetInfos", [])
            except Exception:
                return False
            return any(t.get("type") == "iframe" and "frame=challenge" in (t.get("url") or "")
                       for t in infos)

        if not token():
            cap_sid = cdp.wait_frame("frame=checkbox", 15)
            if not cap_sid:
                raise HTTPException(502, "登录页上找不到 hCaptcha 勾选框，可能站点改了验证方式")
            rect = cdp.eval(
                "(() => { const c = document.querySelector('#checkbox'); if (!c) return null;"
                " const r = c.getBoundingClientRect();"
                " return {x: r.x, y: r.y, w: r.width, h: r.height}; })()", cap_sid)
            if not rect:
                raise HTTPException(502, "hCaptcha 里没有勾选框节点")
            cx, cy = rect["x"] + rect["w"] / 2, rect["y"] + rect["h"] / 2
            cdp.call("Input.dispatchMouseEvent", session=cap_sid, type="mouseMoved", x=cx, y=cy)
            time.sleep(0.15)
            cdp.call("Input.dispatchMouseEvent", session=cap_sid, type="mousePressed", x=cx, y=cy,
                     button="left", buttons=1, clickCount=1)
            time.sleep(0.1)
            cdp.call("Input.dispatchMouseEvent", session=cap_sid, type="mouseReleased", x=cx, y=cy,
                     button="left", buttons=0, clickCount=1)
            steps.append("已点「我是真实访客」勾选框")
            got = ""
            for i in range(60):
                time.sleep(0.5)
                got = token()
                if got:
                    steps.append(f"hCaptcha 通过（{i * 0.5:.1f}s）")
                    break
                if i == 4 and challenge_open():
                    steps.append("hCaptcha 拒绝直接放行，弹出了图片挑战")
                    return {"ok": False, "steps": steps, "challenge": True,
                            "hint": "这台机器的浏览器环境被 hCaptcha 判为可疑，它把勾选框换成了图片题"
                                    "（拖拼块 / 点环形）。程序过不了图片题：请在已经打开的登录窗口里手动完成，"
                                    "或者点窗口里的「Google 登入」用谷歌账号进；成功后再回来点「我已登录，抓取 Cookie」。"}
                if i % 10 == 9:
                    aria = cdp.eval("(() => { const c=document.querySelector('#checkbox');"
                                    " return c ? c.getAttribute('aria-checked') : 'gone'; })()",
                                    cap_sid)
                    steps.append(f"{i * 0.5:.0f}s 等待中，aria-checked={aria}")
            if not got:
                raise HTTPException(502, "hCaptcha 没有放行：站点可能弹了图片点选验证，"
                                         "请直接在登录窗口里完成验证")
        else:
            steps.append("hCaptcha 已有 token，跳过点击")

        fill_js = (
            "(() => { const set = (sel, v) => { const el = document.querySelector(sel);"
            " if (!el) return false; el.value = v;"
            " el.dispatchEvent(new Event('input', {bubbles: true}));"
            " el.dispatchEvent(new Event('change', {bubbles: true})); return true; };"
            " set('input[name=email]', " + json.dumps(email) + ");"
            " set('input[name=password]', " + json.dumps(password) + "); return true; })()"
        )
        cdp.eval(fill_js)
        steps.append("已填入邮箱与密码")
        clicked = cdp.eval("(() => { const f = document.querySelector('form'); if (!f) return 'noform';"
                           " const b = f.querySelector('button, input[type=submit]');"
                           " if (!b) return 'nobtn'; b.click(); return 'ok'; })()")
        steps.append(f"提交表单：{clicked}")
        moved = False
        for i in range(24):
            time.sleep(1.0)
            now = cdp.eval("location.href") or ""
            if "/login" not in now:
                moved = True
                steps.append(f"提交成功，已跳转：{now}")
                break
        if not moved:
            err = cdp.eval("(() => { const e = document.querySelector('.alert, .text-danger,"
                           " .error, [class*=alert]'); return e ? e.innerText.trim().slice(0, 160) : ''; })()")
            return {"ok": False, "steps": steps,
                    "hint": f"提交后仍停在登录页，站点提示：{err or '（无提示，可能是密码错或验证又过期）'}"}
    finally:
        cdp.close()

    result = _store_cookies(_cdp_cookies(port))
    result["steps"] = steps
    result["account"] = _account_info(_get_text(urljoin(_state["base"], _home_path(_state["base"]))))
    result["ok"] = bool(result["account"].get("logged_in"))
    if not result["ok"]:
        result["hint"] = "提交跳转成功，但首页仍未识别登录态；请在窗口里确认头像已变，再抓一次 Cookie"
    return result


def _login_window_alive(port: int) -> bool:
    proc = _login.get("proc")
    if proc and proc.poll() is None:
        return True
    try:
        _cdp_browser_ws(port)
        return True
    except Exception:
        return False


@app.post("/api/login/close")
def login_close():
    proc = _login.get("proc")
    if proc and proc.poll() is None:
        proc.terminate()
    _login["proc"] = None
    return {"closed": True}


# ── 网络诊断 ────────────────────────────────────────────────────────────────
# 除了「通不通」，还要回答「现在网好不好」：记下 DNS / 握手 / 首字节 / 总耗时，
# 按首字节时间给个档位（非常好 <0.3s、良好 <0.8s、一般 <1.8s、较差 <3.5s）。
_NET_LEVELS = ((0.30, "excellent", "非常好"), (0.80, "good", "良好"),
               (1.80, "fair", "一般"), (3.50, "poor", "较差"))
_PROBE_FMT = ("%{http_code}|%{time_namelookup}|%{time_connect}|%{time_appconnect}"
              "|%{time_starttransfer}|%{time_total}|%{size_download}")


def _net_level(ttfb: float) -> tuple[str, str]:
    for edge, key, label in _NET_LEVELS:
        if ttfb <= edge:
            return key, label
    return "bad", "很差"


def _curl_probe(url: str, proxy: bool, kind: str, timeout: int = 10,
                first_byte_only: bool = False) -> dict[str, Any]:
    """单条线路探测：返回状态码、各阶段耗时、字节数；任何异常都收进 error 不抛。"""
    out: dict[str, Any] = {"target": url, "kind": kind,
                           "mode": "proxy" if proxy else "direct",
                           "ok": False, "status": 0, "size": 0, "error": "",
                           "dns_ms": 0, "connect_ms": 0, "ttfb_ms": 0, "total_ms": 0,
                           "blocked": False, "reached": False}
    tmp = DATA_DIR / f"_probe_{os.getpid()}_{abs(hash((url, proxy))) % 1000000}.bin"
    try:
        args = _page_args(url, proxy)
        extra = ["-o", str(tmp), "-w", _PROBE_FMT]
        if first_byte_only:
            extra = ["-r", "0-0"] + extra
        r = _curl(args[:-1] + extra + [args[-1]], timeout)
        raw = r.stdout.decode("utf-8", "replace").strip()
        body = b""
        try:
            body = tmp.read_bytes()[:4000]
        except Exception:
            pass
        parts = (raw.split("|") + [""] * 7)[:7]
        try:
            code = int(parts[0] or 0)
        except Exception:
            code = 0
        out["status"] = code
        out["dns_ms"] = int(float(parts[1] or 0) * 1000)
        out["connect_ms"] = int(float(parts[2] or 0) * 1000)
        out["ttfb_ms"] = int(float(parts[4] or 0) * 1000)
        out["total_ms"] = int(float(parts[5] or 0) * 1000)
        try:
            out["size"] = int(float(parts[6] or 0))
        except Exception:
            out["size"] = len(body)
        out["blocked"] = b"Attention Required" in body
        out["reached"] = code > 0
        if r.returncode != 0:
            out["error"] = (r.stderr.decode("utf-8", "replace").strip().splitlines() or [""])[-1][:110]
        elif out["blocked"]:
            out["status"] = 403
        # 页面要 200 且真有内容；CDN 只要拿得到 HTTP 响应就算通（根路径 403 是它本来就不让列目录）
        if kind == "cdn":
            out["ok"] = out["reached"] and not out["blocked"]
        else:
            out["ok"] = r.returncode == 0 and code == 200 and not out["blocked"] and out["size"] > 200
    except Exception as exc:
        out["error"] = f"{type(exc).__name__}: {exc}"[:110]
    finally:
        try:
            tmp.unlink()
        except Exception:
            pass
    return out


@app.get("/api/net-test")
async def net_test():
    """诊断：站点各线路 + 视频 CDN 一起并发探一遍，返回通不通、网好不好。"""
    jobs: list[tuple[str, bool, str]] = []
    for target in [_state["base"]] + [b for b in BASES if b != _state["base"]]:
        for use_proxy in (True, False):
            if use_proxy and not _state["proxy"]:
                continue
            # 根路径不一定是首页：hanime19 镜像的 / 直接 500，真内容在 /enter，
            # 按 root 探会把它判成「连不上」，其实站点好用。
            hp = _home_path(target)
            url = target.rstrip("/") + ("/" + hp if hp else "/")
            jobs.append((url, use_proxy, "page"))
    for use_proxy in (True, False):
        if use_proxy and not _state["proxy"]:
            continue
        jobs.append(("https://vdownload.hembed.com/", use_proxy, "cdn"))

    checks = list(await asyncio.gather(*[
        asyncio.to_thread(_curl_probe, url, proxy, kind) for url, proxy, kind in jobs]))

    pages = [c for c in checks if c["kind"] == "page"]
    usable = [c for c in pages if c["ok"]]
    best = min(usable, key=lambda c: c["ttfb_ms"]) if usable else None
    level, label = _net_level(best["ttfb_ms"] / 1000) if best else ("bad", "连不上")
    return {
        "proxy": _state["proxy"], "base": _state["base"],
        "at": datetime.now().strftime("%H:%M:%S"),
        "ok": bool(usable), "level": level, "label": label,
        "best": best, "checks": checks,
        "cdn_ok": any(c["kind"] == "cdn" and c["ok"] for c in checks),
    }


def _dl_badge_maps() -> tuple[dict[str, set[str]], dict[str, set[str]]]:
    import unicodedata
    by_code: dict[str, set[str]] = {}
    by_title: dict[str, set[str]] = {}
    for d in _state.get("downloads", []):
        if str(d.get("status") or "") != "done" or d.get("exists") is False:
            continue
        q = str(d.get("quality") or "").lower()
        if not q:
            m = re.search(r"(2160p|1080p|720p|480p|4k)", str(d.get("name") or d.get("title") or ""), re.I)
            q = m.group(1).lower() if m else ""
        code = str(d.get("code") or "")
        if code:
            by_code.setdefault(code, set()).add(q)
        t = re.sub(r"[^0-9a-z\u4e00-\u9fff\u3040-\u30ff]+", "",
                   unicodedata.normalize("NFKC", str(d.get("title") or d.get("name") or "")).lower())
        if len(t) >= 6:
            by_title.setdefault(t, set()).add(q)
    return by_code, by_title


def _attach_dl_badges(items: list[dict[str, Any]]) -> None:
    import unicodedata
    by_code, by_title = _dl_badge_maps()
    for it in items or []:
        if not isinstance(it, dict):
            continue
        qs = by_code.get(str(it.get("code") or ""), set())
        if not qs:
            t = re.sub(r"[^0-9a-z\u4e00-\u9fff\u3040-\u30ff]+", "",
                       unicodedata.normalize("NFKC", str(it.get("title") or "")).lower())
            qs = by_title.get(t, set())
        it["dl"] = sorted(qs)


_HOME_CACHE: dict[str, Any] = {"at": 0.0, "data": None}


@app.get("/api/home")
async def home():
    import time, copy
    now = time.time()
    # 站点首页经常要几十秒；5 分钟内直接回内存缓存，并把最新的已下载角标重新算一遍
    if _HOME_CACHE["data"] and now - _HOME_CACHE["at"] < 300:
        hit = copy.deepcopy(_HOME_CACHE["data"])
        for s in hit.get("sections") or []:
            _attach_dl_badges(s.get("items") or [])
        return hit
    try:
        html = await fetch("")
        sections = parse_home(html)
        soup = BeautifulSoup(html, "lxml")
        banner = soup.select_one("#home-banner-wrapper")
        banner_data = None
        if banner:
            prev = banner.find_previous_sibling()
            imgs = prev.select("img") if prev else []
            banner_data = {
                "title": imgs[0].get("alt", "") if imgs else "",
                "cover": (imgs[1] if len(imgs) > 1 else imgs[0]).get("src", "") if imgs else "",
            }
        out = {"sections": sections, "banner": banner_data, "base": _state["base"]}
        for s in sections:
            _attach_dl_badges(s.get("items") or [])
        _HOME_CACHE["data"] = out
        _HOME_CACHE["at"] = now
        return out
    except Exception:
        if _HOME_CACHE["data"]:
            hit = copy.deepcopy(_HOME_CACHE["data"])
            for s in hit.get("sections") or []:
                _attach_dl_badges(s.get("items") or [])
            return hit
        raise


_SEARCH_HTML_TTL = 20.0
_search_html_cache: dict[str, tuple[float, str]] = {}


async def _search_html(params: dict[str, Any]) -> str:
    """搜索页 HTML 短缓存：同一组条件 20 秒内直接复用，返回前仍重新解析并刷新已下载角标。"""
    key = json.dumps([_state["base"], params], sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    now = time.time()
    hit = _search_html_cache.get(key)
    if hit is not None and now - hit[0] < _SEARCH_HTML_TTL:
        return hit[1]
    html = await fetch("search", params=params, timeout=15, hedge=True)
    _search_html_cache[key] = (time.time(), html)
    if len(_search_html_cache) > 64:
        for old_key in sorted(_search_html_cache, key=lambda k: _search_html_cache[k][0])[:len(_search_html_cache) - 48]:
            _search_html_cache.pop(old_key, None)
    return html


@app.get("/api/search")
async def search(q: str = "", page: int = 1, genre: str = "", sort: str = "",
                 date: str = "", duration: str = "", broad: bool = False,
                 stype: str = Query("", alias="type"),
                 tags: list[str] = Query(default=[])):
    """搜索：q 是关键词，tags 是站点标签（可多个，站点语义是「同时包含全部标签」）。
    stype=artist 时按原站「搜寻作者」查：返回 artists（作者名/头像/作品数），不解析影片卡片。"""
    if stype == "artist":
        ap: dict[str, Any] = {"page": page, "type": "artist"}
        if q:
            ap["query"] = q
        html = await _search_html(ap)
        return {"items": [], "artists": parse_artists(html), "page": page,
                "maxPage": parse_artist_max_page(html, page), "query": q,
                "tags": [], "labels": [], "type": "artist"}
    picked: list[str] = []
    for raw in tags:
        for part in str(raw).replace("，", ",").split(","):
            v = resolve_tag(part)
            if v and v not in picked:
                picked.append(v)
    # 关键词恰好是站点标签（简体/繁体/显示名都能命中）时，直接按标签语义查，精度更高
    if q and not picked and is_hanime():
        try:
            _, alias = load_tag_catalog()
        except Exception:
            alias = {}
        hit = alias.get(q.strip().lstrip("#"))
        if hit:
            picked = [hit]
            q = ""
    params: dict[str, Any] = {"page": page}
    if q:
        params["query"] = q
    if picked and is_hanime():
        params["tags[]"] = picked
    elif picked and not q:
        # 非 hanime 站点没有 tags[] 参数，退化成关键词
        params["query"] = " ".join(tag_label(t) for t in picked)
    if genre:
        params["genre"] = genre
    if sort:
        params["sort"] = sort
    if date:
        params["date"] = date
    if duration:
        params["duration"] = duration
    if broad and picked:
        params["broad"] = "on"
    html = await _search_html(params)
    items = parse_cards(html, CARD_SEL, 120)
    _attach_dl_badges(items)
    return {"items": items, "page": page, "maxPage": parse_max_page(html, page), "query": q,
            "tags": picked, "labels": [tag_label(t) for t in picked]}


@app.get("/api/tags")
async def tags_catalog():
    """站点标签总表（带分组），用于前端标签面板与简繁归一。"""
    groups, alias = await asyncio.to_thread(load_tag_catalog)
    return {"groups": groups, "alias": alias, "base": _state["base"]}


@app.get("/api/genres")
async def genres_catalog():
    """影片类型：value 是站点 genre 原词（繁体），label 是简体显示名。"""
    return {"items": [{"value": v, "label": cn} for v, cn in GENRES], "base": _state["base"]}


@app.get("/api/video/{code}")
async def video(code: str):
    html = await fetch("watch", params={"v": code})
    # 顺手把同一份 HTML 灌进详情缓存：详情页紧接着要请求 /api/actions，
    # 复用这份就不用为 CSRF token 再抓一遍几百 KB 的页面（实测省 1.2~2.5 秒）
    if _state["cookies"]:
        try:
            _detail_remember(code, html)
        except Exception:
            pass
    v = parse_video(html, code, urljoin(_state["base"], f"watch?v={code}"))
    if v.artist_id and v.artist_id in _sub_ids():
        # 已订阅的作者顺手刷新名字/头像，订阅页顶部那排作者卡才不会只剩一个 uid
        _sub_add(v.artist_id, v.artist, v.artist_avatar)
    _lib_remember(v)
    hist = [h for h in _state["history"] if h.get("code") != code]
    hist.insert(0, {"code": code, "title": v.title, "at": time.time()})
    _state["history"] = hist[:500]
    save_state()
    data = v.pub()
    # 原始页面地址：前端「站内原页」和分享按钮用它，不再写死 hanime1.me。
    # 优先用页面自己声明的 canonical —— 镜像会把旧片 302 到别的域名，
    # 用设置里的 base 拼出来的地址点开还会再跳一次，用户看到的域名跟程序里显示的对不上。
    data["site_url"] = _canonical_url(html) or urljoin(_state["base"], f"watch?v={code}")
    # 打开详情页时就把第一档的直链地址问好（后台跑，不拖这句话的返回）：
    # 等用户点播放时直接命中，省掉那一次 HEAD 往返（约 0.9 秒白等）。
    try:
        _warm_media(data.get("sources") or [])
    except Exception:
        pass
    if _on_mirror():
        data["local"] = True
        data["subscribed"] = bool(v.artist_id) and v.artist_id in _sub_ids()
        data["liked"] = _have("likes", code)
        data["disliked"] = _have("dislikes", code)
        data["saved"] = _have("saves", code)
    return data


@app.post("/api/subscribe")
async def subscribe(body: dict[str, Any]):
    """订阅 / 取消订阅作者。站点是普通表单 POST：/subscribe 带 _token + 三个 hidden 字段。"""
    code = str(body.get("code") or "").strip()
    want = bool(body.get("on"))
    if not code:
        raise HTTPException(400, "缺少 code")
    if _on_mirror():
        # 镜像没有订阅接口，订阅表落在本机：详情页照样能点，订阅页照样能看更新
        try:
            html = await fetch("watch", params={"v": code})
            v = parse_video(html, code, urljoin(_state["base"], f"watch?v={code}"))
        except Exception as exc:
            raise HTTPException(502, f"抓不到影片页面：{exc}")
        uid = v.artist_id or _artist_uid_from_html(html)
        if not uid:
            raise HTTPException(400, "这个页面上找不到作者，没法订阅")
        if want:
            _sub_add(uid, v.artist, v.artist_avatar)
        else:
            _sub_del(uid)
        save_state()
        return {"ok": True, "subscribed": want, "artist": uid, "name": v.artist,
                "local": True, "hint": "镜像没有登录区，订阅记在本机"}
    if not _state["cookies"]:
        raise HTTPException(401, "还没有登录，先在侧栏「登录账号」")
    page_url = urljoin(_state["base"], f"watch?v={code}")
    # 站点这条路经常 curl 35/28 抽风，抓页面重试三次（fetch 自己换过路线，这里再兜一层）
    html = ""
    last_err: Exception | None = None
    for attempt in range(3):
        try:
            html = await fetch("watch", params={"v": code})
            if html and "video-subscribe-form" in html:
                break
        except Exception as e:  # noqa: BLE001
            last_err = e
        html = ""
        await asyncio.sleep(1.5)
    if not html:
        raise HTTPException(502, f"抓不到影片页面：{last_err or '三次都失败'}")
    soup = BeautifulSoup(html, "html.parser")
    form = soup.select_one("#video-subscribe-form")
    if form is None:
        raise HTTPException(400, "页面上没有订阅表单（Cookie 可能已失效）")

    def _hidden(name: str) -> str:
        el = form.select_one(f'input[name="{name}"]')
        return (el.get("value") or "") if el is not None else ""

    token = _hidden("_token") or _csrf(html)
    user_id = _hidden("subscribe-user-id")
    artist_id = _hidden("subscribe-artist-id")
    if not (token and artist_id):
        raise HTTPException(400, "订阅表单里缺 _token / subscribe-artist-id")
    # 实测语义（2026-12）：subscribe-status=0 → 订阅，=1 → 取消；已经是目标状态再发会被站点
    # 回 {"message":"Server Error"}，所以先读当前状态、相同就短路。
    cur_el = form.select_one('input[name="subscribe-status"]')
    cur = ((cur_el.get("value") if cur_el is not None else "") or "") == "1"
    if cur == want:
        return {"ok": True, "subscribed": cur, "artist": artist_id, "raw": "(已经是目标状态)"}
    action = urljoin(_state["base"], form.get("action") or "subscribe")
    data = {"_token": token, "subscribe-user-id": user_id,
            "subscribe-artist-id": artist_id,
            "subscribe-status": "0" if want else "1"}
    raw = _post_form(action, data, referer=page_url)
    # 站点不回明确状态，重新读一次页面确认按钮状态（同样重试，拿不到就当成功）
    now = None
    for attempt in range(3):
        try:
            html2 = await fetch("watch", params={"v": code})
            f2 = BeautifulSoup(html2, "html.parser").select_one("#video-subscribe-form")
            if f2 is not None:
                el = f2.select_one('input[name="subscribe-status"]')
                now = ((el.get("value") if el is not None else "") == "1")
                break
        except Exception:  # noqa: BLE001
            pass
        await asyncio.sleep(1.5)
    return {"ok": (now == want) if now is not None else True,
            "subscribed": now if now is not None else want,
            "artist": artist_id, "raw": (raw or "")[:300]}


@app.get("/api/comments/{code}")
async def comments(code: str):
    """评论区首页：原站点击「评论」tab 时打 /loadComment。"""
    url = urljoin(_state["base"], f"loadComment?id={code}&type=video&content=comment-tabcontent")
    try:
        raw = await asyncio.to_thread(_get_ajax, url)
        data = json.loads(raw)
    except Exception as exc:
        raise HTTPException(502, f"读取评论失败：{exc}")
    items = _parse_comments(data.get("comments") or "")
    return {"code": code, "logged_in": bool(_state["cookies"]), "items": items}


@app.get("/api/comments/{code}/replies/{cid}")
async def comment_replies(code: str, cid: str):
    url = urljoin(_state["base"], f"loadReplies?id={cid}")
    try:
        raw = await asyncio.to_thread(_get_ajax, url)
        data = json.loads(raw)
    except Exception as exc:
        raise HTTPException(502, f"读取回复失败：{exc}")
    return {"comment_id": data.get("comment_id") or cid, "items": _parse_replies(data.get("replies") or "")}


@app.post("/api/comments/{code}")
async def create_comment(code: str, body: dict[str, Any] | None = None):
    """发一条公开评论（走账号 Cookie + CSRF token）。"""
    if _on_mirror():
        raise HTTPException(400, "直连镜像上没有登录区，点赞/收藏要用主站：侧栏「站点」切回 hanime1.me")
    if not _state["cookies"]:
        raise HTTPException(400, "需要先登录")
    text = ((body or {}).get("text") or "").strip()
    if not text:
        raise HTTPException(400, "评论不能为空")
    try:
        fields, action = await asyncio.to_thread(_comment_form_fields, code)
        fields = dict(fields)
        fields["comment-text"] = text
        raw = await asyncio.to_thread(_post_form, action, fields, urljoin(_state["base"], f"watch?v={code}"))
        data = json.loads(raw)
    except Exception as exc:
        raise HTTPException(502, f"发表评论失败：{exc}")
    item = None
    html = data.get("single_video_comment") or ""
    if html:
        soup = BeautifulSoup(html, "lxml")
        node = soup.select_one("div.comment-item-block") or soup
        item = _parse_comment(node) if node.get("data-comment-id") else None
    return {"ok": True, "code": code, "item": item}


@app.post("/api/comments/{code}/reply/{cid}")
async def reply_comment(code: str, cid: str, body: dict[str, Any] | None = None):
    if _on_mirror():
        raise HTTPException(400, "直连镜像上没有登录区，点赞/收藏要用主站：侧栏「站点」切回 hanime1.me")
    if not _state["cookies"]:
        raise HTTPException(400, "需要先登录")
    text = ((body or {}).get("text") or "").strip()
    if not text:
        raise HTTPException(400, "回复不能为空")
    try:
        fields, _ = await asyncio.to_thread(_comment_form_fields, code)
        data = {"_token": fields.get("_token", ""), "reply-comment-id": cid, "reply-comment-text": text}
        raw = await asyncio.to_thread(_post_form, urljoin(_state["base"], "replyComment"), data,
                                      urljoin(_state["base"], f"watch?v={code}"))
        res = json.loads(raw)
    except Exception as exc:
        raise HTTPException(502, f"回复失败：{exc}")
    html = res.get("single_video_comment") or ""
    return {"ok": True, "cid": cid, "items": _parse_replies(html) if html else [],
            "comment_id": res.get("comment_id") or cid}


@app.post("/api/comments/{code}/like/{cid}")
async def like_comment(code: str, cid: str, positive: bool = True, kind: str = "comment"):
    """评论的赞/踩：同向再点一次即取消，站点按 is_positive 处理。

    回复和评论走同一个 commentLike 接口，但 foreign_type 得分开填（reply / comment），
    不然点回复的赞会被站点当成给整条评论点赞。
    """
    if _on_mirror():
        raise HTTPException(400, "直连镜像上没有登录区，点赞/收藏要用主站：侧栏「站点」切回 hanime1.me")
    if not _state["cookies"]:
        raise HTTPException(400, "需要先登录")
    ftype = "reply" if kind == "reply" else "comment"
    try:
        fields, _ = await asyncio.to_thread(_comment_form_fields, code)
        data = {"_token": fields.get("_token", ""), "foreign_type": ftype, "foreign_id": cid,
                "is_positive": "1" if positive else "0"}
        raw = await asyncio.to_thread(_post_form, urljoin(_state["base"], "commentLike"), data,
                                      urljoin(_state["base"], f"watch?v={code}"))
        res = json.loads(raw)
    except Exception as exc:
        raise HTTPException(502, f"评论投票失败：{exc}")
    btn = res.get("comment_like_btn") or ""

    def num(name: str) -> int:
        m = re.search(r'name="' + name + r'"[^>]*value="(\d*)"', btn)
        return int(m.group(1)) if m and m.group(1) else 0

    liked = bool(re.search(r'name="like-comment-status"[^>]*value="1"', btn))
    return {"ok": True, "cid": cid, "likes": num("comment-likes-count"), "liked": liked}


@app.get("/api/history")
def history():
    return _state["history"]


# ── 账号云端数据：收藏 / 稍后观看 / 播放清单 / 观看纪录 ──────────────────────
# 站点把这些都挂在 user/<uid>/<kind> 下面，每页 120 张卡；播放清单是 playlist?list=<id>。
_UID = {"uid": "", "at": 0.0}


def _site_login_uid() -> str:
    """取当前登录账号的 uid；顺带缓存 5 分钟，避免每次翻页都抓首页。"""
    now = time.time()
    if _UID["uid"] and now - _UID["at"] < 300:
        return _UID["uid"]
    html = _get_text(urljoin(_state["base"], _home_path(_state["base"])))
    info = _account_info(html)
    if info.get("logged_in") and info.get("id"):
        _UID.update({"uid": str(info["id"]), "at": now})
    return _UID["uid"]


MY_KINDS = {
    "likes": "赞好的影片",
    "saves": "稍后观看",
    "histories": "观看纪录",
    "playlists": "播放清单",
    "uploaded": "上传的影片",
}


def _parse_playlist_cards(html: str) -> list[dict[str, Any]]:
    """播放清单列表：卡片链到 playlist?list=<id>，角标写「N 部影片」。"""
    soup = BeautifulSoup(html, "lxml")
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for node in soup.select("div.video-item-container"):
        a = node.select_one('a[href*="playlist?list="]')
        if a is None:
            continue
        m = re.search(r"[?&]list=(\d+)", a.get("href", ""))
        if not m:
            continue
        lid = m.group(1)
        if lid in seen:
            continue
        seen.add(lid)
        img = node.select_one("img.main-thumb") or node.select_one("img")
        cover = (img.get("src") or img.get("data-src") or "") if img else ""
        if cover.startswith("//"):
            cover = "https:" + cover
        title_el = node.select_one("div.title")
        title = (title_el.get_text(" ", strip=True) if title_el else "") or (node.get("title") or "")
        stat = node.select_one("div.stat-item")
        count = stat.get_text(" ", strip=True) if stat else ""
        num = re.search(r"(\d+)", count)
        out.append({"id": lid, "title": title or f"清单 {lid}", "cover": cover,
                    "count": int(num.group(1)) if num else 0, "stat": count})
    return out


def _parse_playlist_items(html: str) -> dict[str, Any]:
    """清单内页：h1 是清单名，影片卡带 ?list=<id>，删除靠 deletePlaylistItem(<itemId>)。"""
    soup = BeautifulSoup(html, "lxml")
    title_el = soup.select_one("h1")
    title = title_el.get_text(" ", strip=True) if title_el else ""
    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    for node in soup.select("div.playlist-video-card, div.video-item-container, div.horizontal-card"):
        a = None
        for cand in node.select('a[href*="watch?v="]'):
            a = cand
            break
        if a is None:
            continue
        m = re.search(r"[?&]v=(\d+)", a.get("href", ""))
        if not m or m.group(1) in seen:
            continue
        code = m.group(1)
        seen.add(code)
        img = node.select_one("img.main-thumb") or node.select_one("img")
        cover = (img.get("src") or img.get("data-src") or "") if img else ""
        title_el2 = node.select_one("h4.video-title, div.title")
        if title_el2 is not None:
            t_el = title_el2
        else:
            t_el = a
        stats = [re.sub(r"^thumb_up\s*", "", x.get_text(" ", strip=True)) for x in node.select("div.stat-item")]
        dur = node.select_one("div.duration")
        author = node.select_one("div.meta-author a")
        wrapper = node.find_parent("div", id=re.compile(r"^playlist-item-"))
        item_id = ""
        if wrapper is not None:
            im = re.search(r"playlist-item-(\d+)", wrapper.get("id", ""))
            item_id = im.group(1) if im else ""
        items.append({"code": code, "title": (t_el.get_text(" ", strip=True) if t_el else "").strip(),
                      "cover": cover, "duration": dur.get_text(strip=True) if dur else "",
                      "views": " · ".join(s for s in stats if s),
                      "subtitle": author.get_text(" ", strip=True) if author else "",
                      "favorite": code in _state["favorites"], "item_id": item_id})
    return {"id": "", "title": title, "items": items}


def _post_form(url: str, data: dict[str, Any], referer: str = "") -> str:
    """站点写操作统一入口：带 Cookie + XSRF + 表单编码，走代理（失败换路线重试）。"""
    from urllib.parse import urlencode

    body = urlencode({k: ("" if v is None else v) for k, v in data.items()})
    args = ["-A", UA, "-H", "Accept: application/json, text/javascript, */*; q=0.01",
            "-H", "Accept-Language: zh-CN,zh;q=0.9,en;q=0.8",
            "-H", "Content-Type: application/x-www-form-urlencoded; charset=UTF-8",
            "-H", "X-Requested-With: XMLHttpRequest",
            "-H", "Origin: " + _state["base"].rstrip("/")]
    if _state["cookies"]:
        args += ["-H", f"Cookie: {_state['cookies']}"]
    args += ["-H", f"Referer: {referer or _state['base']}"]
    host = _host(url)
    direct = _route.get(host, False)
    order = [direct, not direct]
    if not _state["proxy"]:
        order = [True, True]
    last = ""
    for attempt, no_proxy in enumerate(order):
        extra = [] if no_proxy else (["-x", _state["proxy"]] if _state["proxy"] else [])
        r = _curl(args + extra + ["--connect-timeout", "20", "-X", "POST", "--data-binary", body, url], 60)
        if r.returncode == 0:
            if attempt:
                _route[host] = no_proxy
            return r.stdout.decode("utf-8", "replace")
        last = f"curl {r.returncode}: {r.stderr.decode('utf-8', 'replace')[:140]}"
    raise RuntimeError(last)


def _csrf(html: str) -> str:
    m = re.search(r'name="csrf-token"\s+content="([^"]+)"', html) or \
        re.search(r'name="_token"\s+value="([^"]+)"', html)
    return m.group(1) if m else ""


def _local_playlist_cards(only_synced: bool = False) -> list[dict[str, Any]]:
    out = []
    for p in _loc().get("playlists") or []:
        if only_synced and not str(p.get("tag_coll_id") or ""):
            continue
        codes = p.get("items") or []
        out.append({"id": str(p.get("id")), "title": p.get("title") or "清单",
                    "cover": (_card_for(codes[0] if codes else "").get("cover") or ""),
                    "count": len(codes), "stat": f"{len(codes)} 部影片",
                    "local": True, "tag_coll_id": str(p.get("tag_coll_id") or "")})
    return out


@app.get("/api/me/{kind}")
async def me_list(kind: str, page: int = 1, sort: str = ""):
    """账号在站点的数据：likes / saves / histories / playlists（需要登录 Cookie）。"""
    if kind not in MY_KINDS:
        raise HTTPException(404, f"未知类型：{kind}")
    if kind == "playlists":
        try:
            _sync_linked_tag_coll_playlists()
        except Exception as exc:
            _say(f"标签合集同步清单失败：{exc}")
    if _on_mirror():
        # 镜像上没有账号，这几张表全部用本机记录顶上（页面上都标了「本机记录」）
        if kind == "likes":
            codes = sorted(_state["favorites"])
        elif kind == "saves":
            codes = [str(x) for x in _loc()["saves"]]
        elif kind == "histories":
            codes = [str(h.get("code")) for h in _state["history"] if h.get("code")]
        elif kind == "playlists":
            items = _local_playlist_cards(False)
            return {"kind": kind, "title": MY_KINDS[kind], "items": items, "page": page,
                    "maxPage": 1, "logged_in": True, "local": True, "uid": "local"}
        else:
            codes = []
        seen: set[str] = set()
        cards = []
        for c in codes:
            if not c or c in seen:
                continue
            seen.add(c)
            cards.append(_card_for(c))
        return {"kind": kind, "title": MY_KINDS[kind], "items": cards, "page": page,
                "maxPage": 1, "logged_in": True, "local": True, "uid": "local"}
    local_pl = _local_playlist_cards(True) if kind == "playlists" else []
    if not _state["cookies"]:
        if local_pl:
            return {"kind": kind, "title": MY_KINDS[kind], "items": local_pl, "page": page,
                    "maxPage": 1, "logged_in": True, "local": True, "uid": "local"}
        return {"kind": kind, "title": MY_KINDS[kind], "items": [], "page": page, "maxPage": 1,
                "logged_in": False, "hint": "还没有导入 Cookie，先在「账号」页登录或导入 cookies.txt"}
    uid = await asyncio.to_thread(_site_login_uid)
    if not uid:
        return {"kind": kind, "title": MY_KINDS[kind], "items": [], "page": page, "maxPage": 1,
                "logged_in": False, "hint": "Cookie 可能已过期：站点没识别出登录态"}
    url = urljoin(_state["base"], f"user/{uid}/{kind}")
    qs = {"page": page}
    if sort:
        qs["sort"] = sort
    from urllib.parse import urlencode

    try:
        html = await asyncio.to_thread(_get_text, url + "?" + urlencode(qs))
    except Exception as exc:
        raise HTTPException(502, f"读取{MY_KINDS[kind]}失败：{exc}")
    if kind == "playlists":
        items = _parse_playlist_cards(html)
        have = {str(x.get("id")) for x in local_pl}
        items = local_pl + [x for x in items if str(x.get("id")) not in have]
        return {"kind": kind, "title": MY_KINDS[kind], "items": items, "page": page,
                "maxPage": parse_max_page(html, page), "logged_in": True, "uid": uid,
                "local": bool(local_pl)}
    items = parse_cards(html, CARD_SEL, 240)
    return {"kind": kind, "title": MY_KINDS[kind], "items": items, "page": page,
            "maxPage": parse_max_page(html, page), "logged_in": True, "uid": uid}


SUBS_CARD_SEL = "div.content-padding-new div[class^=video-item-container]"


def parse_subscription_artists(html: str) -> list[dict[str, str]]:
    """订阅页顶部那排作者卡：data-user-id + 头像 + 名字（同名作者不去重，按 uid 去）。"""
    soup = BeautifulSoup(html, "lxml")
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for card in soup.select("div.subscriptions-nav div.subscriptions-artist-card"):
        uid = (card.get("data-user-id") or "").strip()
        if not uid or uid in seen:
            continue
        imgs = card.select("img")
        avatar = ""
        if len(imgs) > 1:
            avatar = imgs[1].get("src", "") or ""
        elif imgs:
            avatar = imgs[0].get("src", "") or ""
        name_el = card.select_one("div.card-mobile-title")
        name = name_el.get_text(" ", strip=True) if name_el else ""
        if not name:
            continue
        seen.add(uid)
        out.append({"uid": uid, "name": name, "avatar": avatar})
    return out


# 订阅页每次点都要把 7 个作者的 uploaded 页各抓一遍（curl 一轮 0.6~2 秒），
# 慢得让人以为卡死了。这里加一层缓存：
#   · 60 秒内算新鲜，直接命中，2 毫秒返回；
#   · 过期后在 30 分钟内仍然先把旧的给你（页面立刻出来），同时后台悄悄刷一次；
#   · 缓存同时写进 data/subs-cache.json，重启程序后第一次点也不慢。
# 想看最新的就带 refresh=1（前端那个「刷新」按钮就走它）。
_SUBS_TTL = 60
_SUBS_STALE = 1800.0
_SUBS_FILE = DATA_DIR / "subs-cache.json"
_subs_cache: dict[str, tuple[float, dict[str, Any]]] = {}
_subs_busy: set[str] = set()


def _subs_cache_load() -> None:
    """开机把上次的缓存读回来（最多 8 条，文件很小）。"""
    try:
        raw = json.loads(_SUBS_FILE.read_text("utf-8"))
    except Exception:
        return
    if not isinstance(raw, dict):
        return
    now = time.time()
    for k, v in list(raw.items())[:8]:
        if not isinstance(v, list) or len(v) != 2:
            continue
        try:
            at, data = float(v[0]), v[1]
        except Exception:
            continue
        if isinstance(data, dict) and now - at < _SUBS_STALE:
            _subs_cache[str(k)] = (at, data)


def _subs_cache_save() -> None:
    """只留最近 8 条、30 分钟内用得到的，别把 data 目录养胖。"""
    now = time.time()
    keep = {k: [v[0], v[1]] for k, v in
            sorted(_subs_cache.items(), key=lambda kv: kv[1][0], reverse=True)[:8]
            if now - v[0] < _SUBS_STALE}
    try:
        _SUBS_FILE.write_text(json.dumps(keep, ensure_ascii=False), "utf-8")
    except OSError:
        pass


async def _subs_warm(key: str, page: int, artist_id: str) -> None:
    """后台悄悄刷一遍，失败就当没这回事（下次点还是给旧的）。"""
    if key in _subs_busy:
        return
    _subs_busy.add(key)
    try:
        data = await _subs_build(page, artist_id)
        if isinstance(data, dict) and data.get("items") is not None:
            _subs_cache[key] = (time.time(), data)
            _subs_cache_save()
    except Exception:
        pass
    finally:
        _subs_busy.discard(key)


@app.get("/api/subscriptions")
async def subscriptions(page: int = 1, artist_id: str = "", refresh: int = 0):
    """我在站点的订阅更新：顶部作者条 + 视频流。artist_id 给了就只看那一个作者。

    走缓存：60 秒内直接给旧的（返回里 cached=True 带 age），过期了先把旧页给你再后台刷新，
    refresh=1 才真的等这一次抓完。
    """
    _subs_cache_boot()
    page = max(1, int(page or 1))
    artist_id = re.sub(r"\D", "", artist_id or "")
    key = f"{page}|{artist_id}"
    now = time.time()
    hit = _subs_cache.get(key)
    if hit and not refresh:
        age = now - hit[0]
        if age < _SUBS_TTL:
            return dict(hit[1], cached=True, age=round(age, 1), stale=False)
        if age < _SUBS_STALE:
            # 旧页立刻给出去；后台抓得到就补上（已经在抓就不用再开一个）
            if key not in _subs_busy:
                asyncio.create_task(_subs_warm(key, page, artist_id))
            return dict(hit[1], cached=True, age=round(age, 1), stale=True)
    data = await _subs_build(page, artist_id)
    if isinstance(data, dict) and data.get("items") is not None:
        _subs_cache[key] = (time.time(), data)
        _subs_cache_save()
    return dict(data, cached=False, age=0.0, stale=False)


_sub_subs_loaded = False


def _subs_cache_boot() -> None:
    global _sub_subs_loaded
    if _sub_subs_loaded:
        return
    _sub_subs_loaded = True
    _subs_cache_load()


async def _subs_build(page: int, artist_id: str) -> dict[str, Any]:
    """真去抓一遍订阅（7 个作者就是 7 次页面请求，慢的就是这里）。"""
    empty = {"kind": "subscriptions", "title": "订阅", "items": [], "artists": [],
             "page": page, "maxPage": 1, "artist_id": artist_id, "logged_in": False}
    if _on_mirror():
        subs = _loc()["subs"]
        if not subs:
            return dict(empty, logged_in=True, local=True,
                        hint="还没订阅作者：在影片页点「订阅」，订阅表存在本机（镜像没有登录区）")
        want = [s for s in subs if not artist_id or str(s.get("uid")) == artist_id]
        if not want:
            return dict(empty, logged_in=True, local=True, hint="这个作者不在你的订阅表里")

        async def one(it: dict[str, Any]) -> list[dict[str, Any]]:
            uid = str(it.get("uid") or "")
            try:
                html = await asyncio.to_thread(
                    _get_text, urljoin(_state["base"], f"user/{uid}/uploaded"))
            except Exception:
                return []
            cards = parse_cards(html, "div.video-item-container", 60)
            for c in cards:
                c["artist_uid"] = uid
                c["artist"] = it.get("name") or ""
                c["ago"] = _ago_hours((c.get("subtitle") or "").split("•")[-1])
                c["favorite"] = c["code"] in _state["favorites"]
            return cards

        parts = await asyncio.gather(*[one(it) for it in want])
        merged = [c for lst in parts for c in lst]
        merged.sort(key=lambda c: c.get("ago", 1e9))
        for c in merged:
            c.pop("ago", None)
        artists = [] if artist_id else [{"uid": str(s.get("uid")),
                                         "name": s.get("name") or str(s.get("uid")),
                                         "avatar": s.get("avatar") or ""} for s in subs]
        return {"kind": "subscriptions", "title": "订阅", "items": merged,
                "artists": artists, "page": page, "maxPage": 1,
                "artist_id": artist_id, "logged_in": True, "local": True, "uid": "local"}
    if not _state["cookies"]:
        return dict(empty, hint="订阅要看登录状态，先在「账号」页登录或导入 cookies.txt")
    uid = await asyncio.to_thread(_site_login_uid)
    if not uid:
        return dict(empty, hint="Cookie 可能已过期：站点没认出登录态")
    from urllib.parse import urlencode

    qs = {"page": page}
    if artist_id:
        qs["artist_id"] = artist_id
    url = urljoin(_state["base"], "subscriptions") + "?" + urlencode(qs)
    try:
        html = await asyncio.to_thread(_get_text, url)
    except Exception as exc:
        raise HTTPException(502, f"读取订阅失败：{exc}")
    items = parse_cards(html, SUBS_CARD_SEL, 120)
    artists = [] if artist_id else parse_subscription_artists(html)
    return {"kind": "subscriptions", "title": "订阅", "items": items, "artists": artists,
            "page": page, "maxPage": parse_max_page(html, page),
            "artist_id": artist_id, "logged_in": True, "uid": uid}


@app.get("/api/playlist/{list_id}")
async def playlist_items(list_id: str, sort: str = ""):
    """清单内页：影片列表 + 每项的 item_id（移除要用）。"""
    if not _on_mirror():
        try:
            _sync_linked_tag_coll_playlists()
        except Exception as exc:
            _say(f"标签合集同步清单失败：{exc}")
    if _on_mirror() or any(str(p.get("tag_coll_id") or "") and str(p.get("id")) == str(list_id)
                           for p in _loc()["playlists"]):
        for p in _loc()["playlists"]:
            if str(p.get("id")) == str(list_id):
                if not _on_mirror() and not str(p.get("tag_coll_id") or ""):
                    continue
                items = [_card_for(str(c)) for c in p.get("items") or [] if c]
                return {"id": str(list_id), "title": p.get("title") or "清单",
                        "items": items, "maxPage": 1, "local": True,
                        "description": p.get("description") or "",
                        "tag_coll_id": str(p.get("tag_coll_id") or "")}
        raise HTTPException(404, "本机没有这个清单")
    if not re.fullmatch(r"\d+", list_id or ""):
        raise HTTPException(400, "清单 id 需要是数字")
    url = urljoin(_state["base"], "playlist")
    from urllib.parse import urlencode

    qs = {"list": list_id}
    if sort:
        qs["sort"] = sort
    try:
        html = await asyncio.to_thread(_get_text, url + "?" + urlencode(qs))
    except Exception as exc:
        raise HTTPException(502, f"读取清单失败：{exc}")
    data = _parse_playlist_items(html)
    data["id"] = list_id
    data["maxPage"] = parse_max_page(html, 1)
    return data


# ── 详情页解析结果短缓存 ────────────────────────────────────────────────
# /api/actions、/api/save、/api/like 三个接口都要 CSRF token 和 uid，各自去抓一遍
# 600KB 的 watch 页太慢（实测每次 1.2~2.5 秒），这里共用一份解析结果。
_DETAIL_TTL = 60.0
_DETAIL: dict[str, tuple[float, str, dict[str, Any]]] = {}


def _parse_detail(html: str) -> dict[str, Any]:
    """从详情页 HTML 里抠出写操作要用的东西：token、uid、清单勾选、赞踩状态。"""
    soup = BeautifulSoup(html, "lxml")
    uid = ""
    for name in ("playlist-user-id", "like-user-id"):
        el = soup.select_one(f'input[name="{name}"]')
        if el and el.get("value"):
            uid = el.get("value")
            break
    lists: list[dict[str, Any]] = []
    modal = soup.select_one("#playlistModal")
    if modal is not None:
        for cb in modal.select("input.playlist-checkbox"):
            lab = cb.find_parent("label")
            lists.append({"id": cb.get("id") or "",
                          "title": (lab.get_text(" ", strip=True) if lab else ""),
                          "checked": cb.has_attr("checked")})
    like_fields: dict[str, str] = {}
    for name in ("like-user-id", "like-status", "unlike-status", "likes-count", "unlikes-count"):
        el = soup.select_one(f'input[name="{name}"]')
        like_fields[name] = el.get("value", "") if el else ""
    return {"token": _csrf(html), "uid": uid, "playlists": lists,
            "liked": like_fields.get("like-status") == "1",
            "disliked": like_fields.get("unlike-status") == "1",
            "like_fields": like_fields}


def _detail_remember(code: str, html: str) -> dict[str, Any]:
    """解析并塞进缓存，顺手返回。"""
    info = _parse_detail(html)
    _DETAIL[code] = (time.time() + _DETAIL_TTL, str(hash(_state["cookies"])), info)
    return info


def _detail_info(code: str) -> dict[str, Any]:
    """抓一次详情页，把 token / uid / 清单勾选 / 赞踩状态一起解析出来；60 秒内复用。

    缓存按 cookie 指纹分桶：重新登录过就不会读到上一个人的清单。
    /api/video 抓到的那份 HTML 会先灌进来，所以刚进详情页时这里通常直接命中。
    """
    now = time.time()
    fp = str(hash(_state["cookies"]))
    hit = _DETAIL.get(code)
    if hit and hit[0] > now and hit[1] == fp:
        return hit[2]
    return _detail_remember(code, _get_text(urljoin(_state["base"], f"watch?v={code}")))


def _detail_forget(code: str) -> None:
    _DETAIL.pop(code, None)


@app.get("/api/actions/{code}")
async def video_actions_state(code: str, fresh: bool = False):
    """详情页的操作面板：是否已赞/已踩、清单勾选状态（60 秒内复用上次解析）。"""
    if _on_mirror():
        # 镜像没有赞/存接口，这里给本机版：赞、稍后观看、清单都存在 data/local.json
        lists = [{"id": "save", "title": "稍后观看", "checked": _have("saves", code)}]
        for p in _loc()["playlists"]:
            lists.append({"id": str(p.get("id")), "title": p.get("title") or "清单",
                          "checked": any(str(c) == code for c in p.get("items") or [])})
        return {"logged_in": True, "code": code, "playlists": lists, "local": True,
                "liked": _have("likes", code), "disliked": _have("dislikes", code)}
    if not _state["cookies"]:
        return {"logged_in": False, "code": code, "playlists": []}
    if fresh:
        _detail_forget(code)
    try:
        info = await asyncio.to_thread(_detail_info, code)
    except Exception as exc:
        raise HTTPException(502, f"读取详情失败：{exc}")
    return {"logged_in": True, "code": code, "playlists": info["playlists"],
            "liked": info["liked"], "disliked": info["disliked"]}


@app.post("/api/like/{code}")
async def like_video(code: str, positive: bool = True):
    """点赞/踩。站点要求把当前计数一起回传，所以先读页面再提交。"""
    if _on_mirror():
        kind = "likes" if positive else "dislikes"
        other = "dislikes" if positive else "likes"
        was = _have(kind, code)
        arr = _loc().setdefault(kind, [])
        arr[:] = [x for x in arr if str(x) != code]
        if not was:
            arr.append(code)
            _loc()[other] = [x for x in _loc().get(other) or [] if str(x) != code]
        save_state()
        return {"ok": True, "code": code, "positive": bool(positive),
                "liked": _have("likes", code), "disliked": _have("dislikes", code),
                "local": True, "raw_head": "(本机记录，镜像站没有点赞接口)"}
    if not _state["cookies"]:
        raise HTTPException(400, "需要先登录")
    try:
        info = await asyncio.to_thread(_detail_info, code)
    except Exception as exc:
        raise HTTPException(502, f"读取详情失败：{exc}")
    token = info["token"]
    if not token:
        raise HTTPException(502, "没拿到 CSRF token，页面结构可能变了")

    def val(name: str) -> str:
        return info["like_fields"].get(name, "")

    uid = val("like-user-id")
    if not uid:
        raise HTTPException(400, "Cookie 里没有有效的登录态")
    data = {"_token": token, "like-user-id": uid, "like-foreign-id": code,
            "like-is-positive": "1" if positive else "0",
            "like-status": val("like-status"), "unlike-status": val("unlike-status"),
            "likes-count": val("likes-count"), "unlikes-count": val("unlikes-count")}
    text = await asyncio.to_thread(_post_form, urljoin(_state["base"], "like"), data,
                                   urljoin(_state["base"], f"watch?v={code}"))
    m = re.search(r'"likeBtn":"(.*)","csrf_token"', text, re.S)
    btn_html = ""
    try:
        btn_html = json.loads(text).get("likeBtn", "")
    except Exception:
        btn_html = m.group(1).replace('\\"', '"') if m else ""

    def ret(name: str) -> str:
        mm = re.search(r'name="' + name + r'"[^>]*value="(\d*)"', btn_html)
        return mm.group(1) if mm else ""

    liked_now = ret("like-status") == "1"
    disliked_now = ret("unlike-status") == "1"
    info["liked"], info["disliked"] = liked_now, disliked_now
    info["like_fields"]["like-status"] = "1" if liked_now else "0"
    info["like_fields"]["unlike-status"] = "1" if disliked_now else "0"
    # 站点语义是「同向再点一次即取消」，所以不能用请求参数当下标，必须看返回的表单状态
    return {"ok": True, "code": code, "liked": liked_now, "disliked": disliked_now,
            "positive": bool(positive), "raw_head": text[:200]}


@app.post("/api/save/{code}")
async def save_to_list(code: str, list_id: str = Query("save"), checked: bool = True):
    """把影片存进某个清单（list_id="save" 即「稍后观看」）。

    token / uid 走 60 秒缓存，省掉每次重抓详情页那一两秒。
    """
    if _on_mirror():
        # 「save」= 稍后观看；其它 id = 本机清单
        if list_id == "save":
            arr = _loc().setdefault("saves", [])
            arr[:] = [x for x in arr if str(x) != code]
            if checked:
                arr.append(code)
            save_state()
            return {"ok": True, "code": code, "list": "save", "checked": checked,
                    "local": True, "raw_head": "(本机记录)"}
        for p in _loc()["playlists"]:
            if str(p.get("id")) != str(list_id):
                continue
            cid = str(p.get("tag_coll_id") or "")
            coll = next((c for c in _tag_colls() if str(c.get("id")) == cid), None) if cid else None
            if coll is not None:
                # 标签联动清单也能单独增删影片：只改「这一个清单」的覆盖项，
                # 不改视频标签、不改合集本身，更不碰下载库和文件。
                excluded = [str(x) for x in (p.get("excluded_codes") or []) if str(x) and str(x) != code]
                extras = [str(x) for x in (p.get("extra_codes") or []) if str(x) and str(x) != code]
                if checked:
                    extras.insert(0, code)
                else:
                    excluded.append(code)
                p["extra_codes"] = extras
                p["excluded_codes"] = excluded
                _tag_coll_playlist_sync(coll, create=False)
                if not checked:
                    p["items"] = [c for c in (p.get("items") or []) if str(c) != code]
                elif code not in (p.get("items") or []):
                    p.setdefault("items", []).insert(0, code)
                p["at"] = time.time()
                save_state()
                return {"ok": True, "code": code, "list": list_id, "checked": checked,
                        "local": True, "raw_head": "(本机清单)"}
            items = [str(c) for c in p.get("items") or []]
            items = [c for c in items if c != code]
            if checked:
                items.insert(0, code)
            p["items"] = items
            save_state()
            return {"ok": True, "code": code, "list": list_id, "checked": checked,
                    "local": True, "raw_head": "(本机清单)"}
        raise HTTPException(404, "本机没有这个清单")
    if not _state["cookies"]:
        raise HTTPException(400, "需要先登录")
    try:
        info = await asyncio.to_thread(_detail_info, code)
    except Exception as exc:
        raise HTTPException(502, f"读取详情失败：{exc}")
    token = info["token"]
    if not token:
        raise HTTPException(502, "没拿到 CSRF token")
    uid = info["uid"] or await asyncio.to_thread(_site_login_uid)
    data = {"_token": token, "playlist-video-id": code, "input_id": list_id,
            "user_id": uid, "video_id": code, "is_checked": "true" if checked else "false"}
    text = await asyncio.to_thread(_post_form, urljoin(_state["base"], "save"), data,
                                   urljoin(_state["base"], f"watch?v={code}"))
    ok = '"saveBtn"' in text
    if ok:
        # 缓存里的勾选状态同步改掉，下一次 /api/actions 才不会把界面上刚点的那个又翻回去
        for p in info["playlists"]:
            if p.get("id") == list_id:
                p["checked"] = bool(checked)
                break
        else:
            _detail_forget(code)
    else:
        _detail_forget(code)
    return {"ok": ok, "code": code, "list": list_id, "checked": checked, "raw_head": text[:200]}


@app.post("/api/playlist/{list_id}/rename")
async def playlist_rename(list_id: str, body: dict[str, Any]):
    """给清单（合集）改名。

    本机记录（镜像模式）直接改 data/local.json 里的 title；
    站点模式顺带去站点提交一次 editPlaylist，成功与否都不影响本机那份。
    """
    title = re.sub(r"[\x00-\x1f\x7f]", "", str(body.get("title") or "")).strip()
    title = re.sub(r"\s+", " ", title)[:80]
    if not title:
        raise HTTPException(400, "名字不能为空")
    lid = str(list_id or "").strip()
    if not lid:
        raise HTTPException(400, "缺少清单 id")
    loc = _loc()
    hit = next((p for p in (loc.get("playlists") or []) if str(p.get("id")) == lid), None)
    if _on_mirror() or (hit and hit.get("tag_coll_id")):
        if not hit:
            raise HTTPException(404, "本机没有这个清单")
        old = str(hit.get("title") or "")
        hit["title"] = title
        hit["at"] = time.time()
        cid = str(hit.get("tag_coll_id") or "")
        if cid:
            data = _tag_colls()
            for c in data:
                if str(c.get("id")) == cid:
                    c["name"] = title[:60]
                    break
            _save_tag_colls(data)
        save_state()
        return {"ok": True, "id": lid, "title": title, "old": old, "local": True}
    if not _state["cookies"]:
        raise HTTPException(400, "站点模式的清单改名需要先登录")
    referer = urljoin(_state["base"], f"playlist?list={lid}")
    try:
        html = await asyncio.to_thread(_get_text, referer)
    except Exception as exc:
        raise HTTPException(502, f"读取清单失败：{exc}")
    token = _csrf(html)
    if not token:
        raise HTTPException(502, "没拿到 CSRF token")
    desc = ""
    if hit:
        desc = str(hit.get("description") or "")
    data = {"_token": token, "edit-playlist-id": lid, "playlist-title": title}
    if desc:
        data["playlist-description"] = desc[:300]
    text = await asyncio.to_thread(
        _post_form, urljoin(_state["base"], "editPlaylist"), data, referer)
    lowered = (text or "").lower()
    ok = "error" not in lowered[:160] or title.lower() in lowered
    if hit:
        hit["title"] = title
        hit["at"] = time.time()
        save_state()
    return {"ok": ok, "id": lid, "title": title, "local": False, "raw_head": (text or "")[:200]}


@app.post("/api/playlist/{list_id}/remove-item")
async def playlist_remove_item(list_id: str, body: dict[str, Any]):
    """把一部影片移出这个清单：只改清单成员，不删下载记录、本地文件、标签或合集。"""
    lid = str(list_id or "").strip()
    code = str(body.get("code") or "").strip()
    if not lid:
        raise HTTPException(400, "缺少清单 id")
    if not code:
        raise HTTPException(400, "缺少影片 id")
    loc = _loc()
    hit = next((p for p in (loc.get("playlists") or []) if str(p.get("id")) == lid), None)
    if hit is None:
        if _on_mirror() or not _state["cookies"]:
            raise HTTPException(404, "本机没有这个清单")
        # 非镜像的站点账号清单仍走原来的站点 save=false，不动任何本地文件。
        return await save_to_list(code, list_id=lid, checked=False)
    title = str(hit.get("title") or "清单")
    was_member = any(str(c) == code for c in (hit.get("items") or []))
    cid = str(hit.get("tag_coll_id") or "")
    coll = next((c for c in _tag_colls() if str(c.get("id")) == cid), None) if cid else None
    if coll is not None:
        excluded = [str(x) for x in (hit.get("excluded_codes") or []) if str(x)]
        if code not in excluded:
            excluded.append(code)
        hit["excluded_codes"] = excluded
        hit["extra_codes"] = [str(x) for x in (hit.get("extra_codes") or [])
                              if str(x) and str(x) != code]
        _tag_coll_playlist_sync(coll, create=False)
    old = [str(c) for c in (hit.get("items") or [])]
    new = [c for c in old if c != code]
    if new != old:
        hit["items"] = new
    hit["at"] = time.time()
    save_state()
    return {"ok": True, "id": lid, "title": title, "code": code, "removed": was_member,
            "count": len(hit.get("items") or []), "local": True, "files_kept": True}


@app.post("/api/playlist/{list_id}/delete")
async def playlist_delete(list_id: str):
    """删清单本身。里面的影片、下载记录和磁盘文件一律保留。

    标签联动清单只解除与标签合集的绑定并删除清单；原标签合集仍留在合集页。
    """
    lid = str(list_id or "").strip()
    if not lid:
        raise HTTPException(400, "缺少清单 id")
    if lid == "save":
        raise HTTPException(400, "「稍后观看」不是可删除的自建清单")
    loc = _loc()
    pls = loc.get("playlists") or []
    hit = next((p for p in pls if str(p.get("id")) == lid), None)
    if hit is None:
        if _on_mirror():
            raise HTTPException(404, "本机没有这个清单")
        if not _state["cookies"]:
            raise HTTPException(400, "站点账号里的清单需要在原站点删除")
        # 远端站点没有可靠的删除接口，绝不拿改名/编辑接口假装删除。
        raise HTTPException(400, "站点账号里的清单请在原站点删除；本机清单可直接删")
    title = str(hit.get("title") or "清单")
    cid = str(hit.get("tag_coll_id") or "")
    if cid:
        data = _tag_colls()
        changed = False
        for c in data:
            if str(c.get("id")) == cid and str(c.get("playlist_id") or "") == lid:
                c.pop("playlist_id", None)
                changed = True
        if changed:
            _save_tag_colls(data)
    loc["playlists"] = [p for p in pls if str(p.get("id")) != lid]
    save_state()
    return {"ok": True, "id": lid, "title": title, "local": True, "files_kept": True,
            "tag_collection_kept": bool(cid)}


@app.post("/api/create-playlist")
async def create_playlist(payload: dict):
    """以某部影片为起点新建清单（站点 createPlaylist）。"""
    if _on_mirror():
        code = str(payload.get("code") or "").strip()
        title = re.sub(r"[\x00-\x1f\x7f]", "", str(payload.get("title") or "")).strip()
        title = re.sub(r"\s+", " ", title)[:80]
        desc = str(payload.get("description") or "").strip()
        if not title:
            raise HTTPException(400, "先给片单起个名字")
        have_ids = {str(p.get("id")) for p in _loc()["playlists"]}
        base_ms = int(time.time() * 1000)
        lid = "L" + str(base_ms)[-10:]
        while lid in have_ids:  # 同一毫秒连点两次也别撞 id
            base_ms += 1
            lid = "L" + str(base_ms)[-10:]
        _loc()["playlists"].append({"id": lid, "title": title, "description": desc[:300],
                                    "items": [code] if code else [], "at": time.time()})
        save_state()
        return {"ok": True, "code": code, "title": title, "id": lid, "local": True,
                "raw_head": "(本机清单)"}
    if not _state["cookies"]:
        raise HTTPException(400, "需要先登录")
    code = str(payload.get("code") or "").strip()
    title = (payload.get("title") or "").strip()
    desc = (payload.get("description") or "").strip()
    if not code:
        raise HTTPException(400, "站点模式要先从影片详情页的「＋ 新建片单」建（站点要求清单里先有一部影片）；镜像模式可直接新建空清单")
    if not title:
        raise HTTPException(400, "先给片单起个名字")
    if len(title) > 80:
        title = title[:80]
    referer = urljoin(_state["base"], f"watch?v={code}")
    try:
        html = await asyncio.to_thread(_get_text, referer)
    except Exception as exc:
        raise HTTPException(502, f"读取详情失败：{exc}")
    token = _csrf(html)
    if not token:
        raise HTTPException(502, "没拿到 CSRF token")
    data = {"_token": token, "create-playlist-video-id": code, "playlist-title": title}
    if desc:
        data["playlist-description"] = desc[:300]
    text = await asyncio.to_thread(_post_form, urljoin(_state["base"], "createPlaylist"), data, referer)
    lid = ""
    for pat in (r'"(?:list|listId|playlist[_-]?id)"\s*:\s*"?(\d+)', r"playlist\?list=(\d+)"):
        m = re.search(pat, text)
        if m:
            lid = m.group(1)
            break
    lowered = text[:400].lower()
    ok = bool(lid) or ('"error"' not in lowered and "error" not in lowered[:120])
    if ok and not lid:
        try:
            uid = await asyncio.to_thread(_site_login_uid)
            if uid:
                pl_html = await asyncio.to_thread(_get_text, urljoin(_state["base"], f"user/{uid}/playlists"))
                for item in _parse_playlist_cards(pl_html):
                    if (item.get("title") or "").strip() == title:
                        lid = str(item.get("id") or "")
                        break
        except Exception:
            pass
    return {"ok": ok, "code": code, "title": title, "id": lid, "raw_head": text[:300]}


@app.post("/api/local/fill")
async def local_fill(body: dict[str, Any]):
    """给本机记录补封面：镜像上这些 code 是老收藏/历史，没有快照时按 code 抓一次详情页。"""
    codes = [str(c) for c in (body.get("codes") or []) if str(c).strip()]
    codes = [c for c in dict.fromkeys(codes)][:60]
    if not codes:
        return {"ok": True, "filled": 0, "left": 0}
    # 上一轮网络抽风写下的 no_mirror 先摘掉：这次补抓是一次「重新问一遍」，
    # 不能让上一次的失败结论挡住这一轮。
    for c in codes:
        ent = (_loc()["lib"] or {}).get(c)
        if isinstance(ent, dict):
            ent.pop("no_mirror", None)
    sem = asyncio.Semaphore(4)

    async def one(code: str) -> bool:
        async with sem:
            try:
                html = await fetch("watch", params={"v": code}, rescue=False)
                snap = _snap_from_html(code, html)
            except Exception:
                return False
            if not snap.get("cover"):
                return False
            snap["at"] = time.time()
            snap.pop("no_mirror", None)
            _loc()["lib"][code] = snap
            return True

    got = await asyncio.gather(*[one(c) for c in codes])
    save_state()
    # 抓不到的分两种：镜像上根本没这部（404/连接被断），或者这轮网络抽风。
    # 标记一下让前端能说「这几部镜像上没有」，下次进页面不会又催一遍。
    failed = [c for c, g in zip(codes, got) if not g]
    for c in failed:
        ent = _loc()["lib"].setdefault(c, {"title": f"视频 {c}", "at": 0.0})
        ent["no_mirror"] = True
    save_state()
    left = sum(1 for c in codes if not ((_loc()["lib"] or {}).get(c) or {}).get("cover"))
    return {"ok": True, "filled": sum(1 for g in got if g), "left": left,
            "failed": failed, "local": True}


# ── 本机记录：导出 / 导入 ────────────────────────────────────────────────
# 镜像站 hanime19 没有登录区，收藏 / 稍后观看 / 赞 / 订阅 / 清单 / 历史 全在 data 里。
# 换机器、重装、挪数据目录时把这几张表塞进一个 json 就能搬过去。
LOCAL_KIND = "han1me-local-records"
LOCAL_VER = 1
EXPORT_DIR = DATA_DIR / "exports"


def _user_downloads() -> Path:
    """系统的「下载」文件夹。WebView2 那套 blob 下载被 pywebview 掐掉了，
    所以「直接下载 json」改成后端自己往这里写 —— 落点用户找得到。"""
    if sys.platform == "win32":
        try:
            import winreg

            with winreg.OpenKey(
                winreg.HKEY_CURRENT_USER,
                r"Software\Microsoft\Windows\CurrentVersion\Explorer\Shell Folders",
            ) as key:
                raw = winreg.QueryValueEx(key, "{374DE290-123F-4565-9164-39C4925E467B}")[0]
            if raw:
                return Path(os.path.expandvars(raw))
        except Exception:
            pass
    home = Path.home()
    for name in ("Downloads", "下载"):
        cand = home / name
        if cand.is_dir():
            return cand
    return home / "Downloads"


def _export_target(to: str) -> Path:
    """to=downloads → 系统下载文件夹；其它 → data/exports。顺手建目录。"""
    out = _user_downloads() if to == "downloads" else EXPORT_DIR
    try:
        out.mkdir(parents=True, exist_ok=True)
    except OSError:
        out = EXPORT_DIR
        out.mkdir(parents=True, exist_ok=True)
    return out


def _local_dump() -> dict[str, Any]:
    """把本机那几张表打成一份可搬的 json。"""
    loc = _loc()
    lib = loc.get("lib") or {}
    data = {
        "favorites": sorted(_state["favorites"]),
        "history": list(_state["history"]),
        "subs": list(loc["subs"]),
        "saves": list(loc["saves"]),
        "likes": list(loc["likes"]),
        "dislikes": list(loc["dislikes"]),
        "playlists": list(loc["playlists"]),
        "lib": dict(lib),
        "owner": dict(loc.get("owner") or {}),
    }
    return {
        "kind": LOCAL_KIND,
        "version": LOCAL_VER,
        "app": "Han1meViewer PC",
        "exported_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "owner_name": _owner_name(),
        "counts": {"favorites": len(data["favorites"]), "history": len(data["history"]),
                   "subs": len(data["subs"]), "saves": len(data["saves"]),
                   "likes": len(data["likes"]), "dislikes": len(data["dislikes"]),
                   "playlists": len(data["playlists"]), "lib": len(data["lib"])},
        "data": data,
    }


def _codes_of(v: Any) -> list[str]:
    """saves / likes 这些表既可能是纯 code 也可能是 {"code": ...}，统一取 code。"""
    out: list[str] = []
    for it in v if isinstance(v, list) else []:
        c = str(it.get("code") if isinstance(it, dict) else it or "").strip()
        if c:
            out.append(c)
    return out


def _local_load(data: dict[str, Any], mode: str) -> dict[str, int]:
    """把导出的 data 块并进本机。mode=merge 只加不删；mode=replace 直接顶替。"""
    loc = _loc()
    replace = mode == "replace"

    fav_in = _codes_of(data.get("favorites"))
    _state["favorites"] = set(fav_in) if replace else (_state["favorites"] | set(fav_in))

    for k in ("saves", "likes", "dislikes"):
        got = _codes_of(data.get(k))
        if replace:
            loc[k] = list(dict.fromkeys(got))
        else:
            loc[k] = list(dict.fromkeys(_codes_of(loc.get(k)) + got))

    subs_in = [s for s in (data.get("subs") or []) if isinstance(s, dict) and str(s.get("uid") or "").strip()]
    if replace:
        seen_u: set[str] = set()
        fresh: list[dict[str, Any]] = []
        for s in subs_in:
            uid = str(s.get("uid"))
            if uid in seen_u:
                continue
            seen_u.add(uid)
            fresh.append({"uid": uid, "name": s.get("name") or uid,
                          "avatar": s.get("avatar") or "", "at": float(s.get("at") or 0)})
        loc["subs"] = fresh
    else:
        for s in subs_in:
            uid = str(s.get("uid"))
            keep_at = next((it.get("at") for it in loc["subs"] if str(it.get("uid")) == uid), None)
            _sub_add(uid, s.get("name") or "", s.get("avatar") or "")
            if keep_at:
                for it in loc["subs"]:
                    if str(it.get("uid")) == uid:
                        it["at"] = keep_at

    hist_in = [h for h in (data.get("history") or []) if isinstance(h, dict) and h.get("code")]
    if replace:
        _state["history"] = hist_in[:500]
    else:
        merged: dict[str, dict[str, Any]] = {}
        for h in list(_state["history"]) + hist_in:
            c = str(h.get("code") or "")
            if not c:
                continue
            old = merged.get(c)
            if not old or float(h.get("at") or 0) > float(old.get("at") or 0):
                merged[c] = h
        _state["history"] = sorted(merged.values(),
                                   key=lambda h: float(h.get("at") or 0), reverse=True)[:500]

    pl_in = [p for p in (data.get("playlists") or []) if isinstance(p, dict) and p.get("id")]
    if replace:
        loc["playlists"] = [dict(p) for p in pl_in]
    else:
        by_id = {str(p.get("id")): p for p in loc["playlists"] if p.get("id")}
        for p in pl_in:
            pid = str(p.get("id"))
            cur = by_id.get(pid)
            if cur is None:
                by_id[pid] = dict(p)
                continue
            items = [str(c) for c in (cur.get("items") or [])]
            for c in p.get("items") or []:
                if str(c) and str(c) not in items:
                    items.append(str(c))
            cur["items"] = items
            cur["title"] = cur.get("title") or p.get("title") or "清单"  # 清单本身以本机为准
        loc["playlists"] = list(by_id.values())

    lib_in = data.get("lib") if isinstance(data.get("lib"), dict) else {}
    lib = loc.setdefault("lib", {})
    if replace:
        loc["lib"] = {str(k): v for k, v in lib_in.items() if isinstance(v, dict)}
    else:
        for k, v in lib_in.items():
            if not isinstance(v, dict):
                continue
            old = lib.get(str(k))
            if not old or float(v.get("at") or 0) >= float(old.get("at") or 0):
                lib[str(k)] = v

    own_in = data.get("owner") if isinstance(data.get("owner"), dict) else {}
    own_name = re.sub(r"[\x00-\x1f\x7f]", "", str(own_in.get("name") or "")).strip()[:40]
    own_at = float(own_in.get("at") or 0)
    cur = loc.get("owner") if isinstance(loc.get("owner"), dict) else {}
    if own_name and (replace or not str(cur.get("name") or "").strip()
                     or own_at >= float(cur.get("at") or 0)):
        loc["owner"] = {"name": own_name, "at": own_at or time.time()}

    save_state()
    return {"favorites": len(_state["favorites"]), "history": len(_state["history"]),
            "subs": len(loc["subs"]), "saves": len(loc["saves"]),
            "likes": len(loc["likes"]), "dislikes": len(loc["dislikes"]),
            "playlists": len(loc["playlists"]), "lib": len(loc["lib"])}


# ── 清单（合集）分享：打成一份能发给别人的文件 ────────────────────────────
# 分享的只是清单本身，不碰收藏 / 历史 / 订阅 / 赞踩。
# 里面每部影片连封面快照（_loc()["lib"]）一起带走，对面导进来就能直接画出来，
# 不用为了看一眼封面去抓一遍站点。
PLAY_KIND = "han1me-playlist-share"
PLAY_VER = 1


def _pl_share_ids(raw: str) -> list[str]:
    """`ids=a,b,c` 拆成列表；空 = 全部清单。"""
    return [x.strip() for x in str(raw or "").split(",") if x.strip()]


def _pl_new_id(taken: set[str]) -> str:
    """给导入的清单发一个新 id：跟 create-playlist 的格式一样，撞了就往后退一格。"""
    base = int(time.time() * 1000)
    for i in range(1000):
        lid = "L" + str(base + i)[-10:]
        if lid not in taken:
            return lid
    return "L" + str(base)[-10:]


def _pl_share_dump(ids: list[str]) -> dict[str, Any]:
    """把选中的清单 + 它们里面影片的快照打成一个 dict。"""
    loc = _loc()
    lib_all = loc.get("lib") or {}
    picked: list[dict[str, Any]] = []
    codes: list[str] = []
    for p in loc.get("playlists") or []:
        pid = str(p.get("id") or "")
        if not pid:
            continue
        if ids and pid not in ids:
            continue
        items: list[str] = []
        for c in p.get("items") or []:
            c = str(c or "").strip()
            if c and c not in items:
                items.append(c)
        picked.append({"src_id": pid,
                       "title": str(p.get("title") or "清单")[:80],
                       "description": str(p.get("description") or "")[:300],
                       "at": float(p.get("at") or 0),
                       "items": items})
        for c in items:
            if c not in codes:
                codes.append(c)
    lib: dict[str, Any] = {}
    for c in codes:
        snap = lib_all.get(c)
        if isinstance(snap, dict):
            lib[c] = {k: v for k, v in snap.items() if k in
                      ("title", "cover", "duration", "views", "artist", "genre", "at")}
        else:
            # 连快照都没有的，给个占位标题，对面展开也知道是哪个 code
            lib[c] = {"title": f"视频 {c}", "at": 0.0, "no_mirror": True}
    return {"kind": PLAY_KIND, "version": PLAY_VER, "app": "Han1meViewer PC",
            "exported_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "owner_name": _owner_name(),
            "counts": {"playlists": len(picked), "videos": len(codes), "lib": len(lib)},
            "playlists": picked, "lib": lib}


def _pl_share_load(raw: dict[str, Any], mode: str) -> dict[str, Any]:
    """把别人分享的清单并进本机。

    mode=merge（默认）：id 对得上（同一份分享再次导入）或名字一模一样的，往里面加片子；
                        其余都当新清单加进来。
    mode=new：全都当新清单加进来，本机原有一概不动。
    """
    src = raw.get("playlists") if isinstance(raw.get("playlists"), list) else []
    lib_in = raw.get("lib") if isinstance(raw.get("lib"), dict) else {}
    who = str(raw.get("owner_name") or "").strip()[:40]
    when = str(raw.get("exported_at") or "").strip()[:40]
    loc = _loc()
    pls = loc.setdefault("playlists", [])
    if not isinstance(pls, list):
        pls = []
        loc["playlists"] = pls
    taken = {str(p.get("id")) for p in pls if p.get("id")}
    added = 0
    merged = 0
    new_ids: list[str] = []
    for p in src:
        if not isinstance(p, dict):
            continue
        title = re.sub(r"\s+", " ", str(p.get("title") or "").strip())[:80] or "清单"
        desc = str(p.get("description") or "")[:300]
        src_id = str(p.get("src_id") or "").strip()
        items: list[str] = []
        for c in p.get("items") or []:
            c = str(c.get("code") if isinstance(c, dict) else c or "").strip()
            if c and c not in items:
                items.append(c)
        hit = None
        if mode != "new":
            # ① 同一份分享再导一次：src_id 和 shared_by 都对得上
            hit = next((q for q in pls if str(q.get("src_id") or "") == src_id
                        and src_id and str(q.get("shared_by") or "") == who), None)
            # ② 名字一模一样（本机自己建的也行，往里面加片子）
            if hit is None:
                hit = next((q for q in pls if str(q.get("title") or "") == title), None)
        if hit is not None:
            cur = [str(c) for c in (hit.get("items") or [])]
            got = 0
            for c in items:
                if c not in cur:
                    cur.append(c)
                    got += 1
            if got or not hit.get("items"):
                hit["items"] = cur
                hit["at"] = time.time()
            if not str(hit.get("title") or "").strip():
                hit["title"] = title
            merged += 1
            new_ids.append(str(hit.get("id")))
            continue
        lid = _pl_new_id(taken)
        taken.add(lid)
        pls.append({"id": lid, "title": title, "description": desc, "items": items,
                    "at": time.time(), "src_id": src_id, "shared_by": who,
                    "shared_at": when})
        added += 1
        new_ids.append(lid)
    lib = loc.setdefault("lib", {})
    lib_added = 0
    for k, v in lib_in.items():
        if not isinstance(v, dict):
            continue
        old = lib.get(str(k))
        if not old:
            lib[str(k)] = v
            lib_added += 1
        elif float(v.get("at") or 0) >= float(old.get("at") or 0):
            lib[str(k)] = v
    save_state()
    return {"ok": True, "mode": mode, "added": added, "merged": merged,
            "lib_added": lib_added, "ids": new_ids, "shared_by": who,
            "counts": {"playlists": len(pls), "lib": len(lib)}}


@app.get("/api/playlist/share/export")
def playlist_share_export(ids: str = "", to: str = ""):
    """导出清单分享文件。ids=a,b（空 = 全部）；to=file 写进 data/exports，
    to=downloads 写进系统「下载」文件夹，其它情况直接把 json 吐给前端。"""
    picked = _pl_share_ids(ids)
    dump = _pl_share_dump(picked)
    if not dump["playlists"]:
        raise HTTPException(400, "没有可分享的清单")
    if to not in ("file", "downloads"):
        return dump
    out = _export_target(to)
    n = dump["counts"]["playlists"]
    p = out / (f"{_owner_slug()}-清单-{n}个-"
               f"{datetime.now().strftime('%Y%m%d-%H%M%S')}.json")
    p.write_text(json.dumps(dump, ensure_ascii=False, indent=2), "utf-8")
    if to == "file":
        try:
            olds = sorted(out.glob("*.json"), key=lambda q: q.stat().st_mtime)
            for q in olds[:-8]:
                q.unlink(missing_ok=True)
        except OSError:
            pass
    return {"ok": True, "path": str(p), "dir": str(out), "name": p.name,
            "size": p.stat().st_size, "counts": dump["counts"],
            "owner": _owner_name(), "where": "downloads" if to == "downloads" else "data"}


@app.post("/api/playlist/share/import")
def playlist_share_import(body: dict[str, Any]):
    """导入别人分享的清单文件。body: {mode: merge|new, payload|text|path}。"""
    mode = "new" if str(body.get("mode") or "") == "new" else "merge"
    raw: Any = body.get("payload")
    if raw is None and body.get("text"):
        try:
            raw = json.loads(str(body.get("text")))
        except Exception as exc:
            raise HTTPException(400, f"这份文件不是合法 json：{exc}")
    if raw is None and body.get("path"):
        p = Path(str(body.get("path")))
        if not p.is_file():
            raise HTTPException(400, "找不到这个文件：" + str(p))
        try:
            raw = json.loads(p.read_text("utf-8"))
        except Exception as exc:
            raise HTTPException(400, f"读这个文件失败：{exc}")
    if not isinstance(raw, dict):
        raise HTTPException(400, "内容要是一个 json 对象")
    kind = str(raw.get("kind") or "")
    if kind == LOCAL_KIND:
        # 顺手支持「整份本机记录」里挑出清单来导（别人可能把完整备份发过来了）
        data = raw.get("data") if isinstance(raw.get("data"), dict) else {}
        raw = {"kind": PLAY_KIND, "owner_name": raw.get("owner_name") or "",
               "exported_at": raw.get("exported_at") or "",
               "playlists": [dict(p, src_id=p.get("id")) for p in (data.get("playlists") or [])
                             if isinstance(p, dict)],
               "lib": data.get("lib") if isinstance(data.get("lib"), dict) else {}}
    elif kind and kind != PLAY_KIND:
        raise HTTPException(400, f"这不是清单分享文件（kind={kind}）")
    if not raw.get("playlists"):
        raise HTTPException(400, "文件里没有清单")
    try:
        return _pl_share_load(raw, mode)
    except Exception as exc:
        raise HTTPException(500, f"导入失败：{exc}")


@app.get("/api/local/export")
def local_export(to: str = ""):
    """导出本机记录。默认直接吐 json 给前端；to=file 写进 data/exports；
    to=downloads 写进系统的「下载」文件夹（这个窗口里 blob 下载会被 WebView2 掐掉，
    所以「直接下载 json」走这条路，落点用户找得到）。"""
    dump = _local_dump()
    if to not in ("file", "downloads"):
        return dump
    out = _export_target(to)
    # 文件名前半段就是用户给这堆记录起的名字（侧栏左上角显示的同一个）
    p = out / (f"{_owner_slug()}-{datetime.now().strftime('%Y%m%d-%H%M%S')}.json")
    p.write_text(json.dumps(dump, ensure_ascii=False, indent=2), "utf-8")
    if to == "file":
        # 只留最近 8 份：点一次写一份，攒多了会把 data 目录堆满。
        # 下载文件夹是用户自己的地方，不替他删。
        try:
            olds = sorted(out.glob("*.json"), key=lambda q: q.stat().st_mtime)
            for q in olds[:-8]:
                q.unlink(missing_ok=True)
        except OSError:
            pass
    return {"ok": True, "path": str(p), "dir": str(out), "name": p.name,
            "size": p.stat().st_size, "counts": dump["counts"],
            "owner": _owner_name(), "where": "downloads" if to == "downloads" else "data"}


@app.post("/api/local/import")
def local_import(body: dict[str, Any]):
    """导入一份导出文件。body: {mode: merge|replace, payload|text|path}。"""
    mode = "replace" if str(body.get("mode") or "") == "replace" else "merge"
    raw: Any = body.get("payload")
    if raw is None and body.get("text"):
        try:
            raw = json.loads(str(body.get("text")))
        except Exception as exc:
            raise HTTPException(400, f"这份文件不是合法 json：{exc}")
    if raw is None and body.get("path"):
        p = Path(str(body.get("path")))
        if not p.is_file():
            raise HTTPException(400, "找不到这个文件：" + str(p))
        try:
            raw = json.loads(p.read_text("utf-8"))
        except Exception as exc:
            raise HTTPException(400, f"读这个文件失败：{exc}")
    if not isinstance(raw, dict):
        raise HTTPException(400, "内容要是一个 json 对象")
    data = raw.get("data") if isinstance(raw.get("data"), dict) else raw
    kind = str(raw.get("kind") or "")
    if kind and kind != LOCAL_KIND:
        raise HTTPException(400, f"这不是本程序导出的记录文件（kind={kind}）")
    keys = ("favorites", "history", "subs", "saves", "likes", "dislikes", "playlists", "lib", "owner")
    if not any(k in data for k in keys):
        raise HTTPException(400, "文件里没有能认出来的记录字段")
    want = str(body.get("parts") or "")
    if want:
        keep = {k.strip() for k in want.split(",") if k.strip()}
        data = {k: v for k, v in data.items() if k in keep}
    try:
        total = _local_load(data, mode)
    except Exception as exc:
        raise HTTPException(500, f"导入失败：{exc}")
    save_state()
    return {"ok": True, "mode": mode, "total": total,
            "counts": _local_dump()["counts"]}


@app.get("/api/local/stats")
def local_stats():
    """本机记录有多少条（账号页那栏显示用）。"""
    loc = _loc()
    return {"counts": _local_dump()["counts"],
            "export_dir": str(EXPORT_DIR),
            "owner": _owner_name(),
            "mirror": _on_mirror()}


@app.post("/api/local/owner")
def local_owner(body: dict[str, Any]):
    """给本机记录改个名字：侧栏左上角显示它，导出的 json 和文件名也跟着它。"""
    return {"ok": True, "owner": _owner_set(body.get("name") or "")}


@app.get("/api/favorites")
def favorites():
    return sorted(_state["favorites"])


@app.post("/api/favorite/{code}")
def toggle_favorite(code: str):
    if code in _state["favorites"]:
        _state["favorites"].discard(code)
        result = False
    else:
        _state["favorites"].add(code)
        result = True
    save_state()
    return {"code": code, "favorite": result}


# ── 媒体代理：mp4 直链 + Range 支持 ─────────────────────────────────────────
# 播放代理的「地址 → (最终直链, 总长, 记下来的时间)」缓存。
# 播放器一拖动就是一次新的 Range 请求，每次都重新 HEAD + 走一遍 302 + TLS 握手要 4 秒，
# 不缓存的话表现出「一拖就卡死」；缓存住后一次播放只探一次。
_media_cache: dict[str, tuple[str, int, float]] = {}
_MUX_CACHE: dict = {}
_MEDIA_TTL = 300.0

# 播放代理的分段参数。CDN 对单条连接压得极狠 —— 实测单连接 58~136 KB/s
# （1MB 要 17 秒，2MB 要 22 秒），1080p 实时播放要 600 KB/s，一条流根本喂不动，
# 浏览器就一直「缓冲中…」。所以把要的区间切成段、用二十条 curl 并行拉、
# 再按段序吐给播放器：对浏览器来说仍然是一条普通的 mp4 流（Range / 拖动照旧）。
# 实测二十条并行合计 1.0~2.3 MB/s，是单连接的十几倍。
_SEG_SIZE = 2 * 1024 * 1024
# 开头这一小截决定「多久能出画面」：播放器要先读 moov（这条片子正好在文件头，
# 268KB）才肯解码。以前是一整条 256KB 的段单连接拉，实测 5~6 秒。现在对同一份
# 512KB 前段量过 2/4/8/12/16 段并行：12 段各 43KB 最快（0.96 秒），16 段太碎反而
# 退化到 1.06 秒，8 段 1.13 秒。所以定 12 段。
_HEAD_N = 12
_HEAD_SIZE = 43 * 1024
_SEG_N = 20               # 并行 curl 数：CDN 单连接 ~200KB/s，20 条才够 1080p
_SEG_WINDOW = 32          # 同时在飞的段数上限
_SEG_TIMEOUT = 90         # 单次 Range 尝试的上限；不够的尾巴用新连接续取
_SEG_ATTEMPTS = 4         # 同一段最多试几次，不能把没取全的数据交给播放器


class _SegStop(Exception):
    """播放器不要了：读线程拿它跳出循环，别把 curl 拖到 --max-time。"""


class _SegError:
    """分段重试后仍不完整：带着原因交给消费端断开，绝不能悄悄拼进视频流。"""

    __slots__ = ("reason",)

    def __init__(self, reason: str) -> None:
        self.reason = reason


def _seg_reader(final: str, base_args: list[str], a: int, b: int, q,
                stop=None, live=None) -> None:
    """把闭区间 [a, b] 一个字节不少地塞进队列。

    浏览器缓冲够了就会暂停读取 HTTP 响应，这是正常背压，不是断线。旧版用
    「消费端 12 秒没来取」判断断线，把已经开工的未来分片掐断，队列里只剩
    半段；之后播到那里就会缺字节、卡住甚至报错。现在每个分片最多 2MB，
    队列不收容量上限，浏览器停读时让在飞的段自然拉完，只有真正关闭播放器
    （stop）才提前收手。每段数量有限，所以内存也有上限。

    网络中断或 Range 只回了一半时，只续取缺掉的后半段；重试用完仍不完整
    就回 _SegError，让 HTTP 流明确失败（由播放器重新请求），绝不跳段。
    """
    proc = None
    need = b - a + 1
    got = 0
    last_err = ""
    try:
        for _attempt in range(_SEG_ATTEMPTS):
            if stop is not None and stop.is_set():
                return
            ra = a + got
            proc = _spawn_curl_stream(
                ["-fsS", "--connect-timeout", "10", "--max-time", str(_SEG_TIMEOUT),
                 "--speed-limit", "1024", "--speed-time", "20", "-r", f"{ra}-{b}"]
                + base_args + [final], _SEG_TIMEOUT + 15)
            if live is not None:
                live.append(proc)
            rd = getattr(proc.stdout, "read1", None) or proc.stdout.read
            try:
                while got < need:
                    if stop is not None and stop.is_set():
                        raise _SegStop()
                    chunk = rd(64 * 1024)
                    if not chunk:
                        break
                    # 只收这一段范围内的字节；多出来的部分绝不能倒进下一段。
                    take = min(len(chunk), need - got)
                    if take:
                        q.put(chunk[:take])
                        got += take
                    if take < len(chunk):
                        break
            finally:
                if proc is not None:
                    try:
                        proc.stdout.close()
                    except Exception:
                        pass
                    try:
                        proc.kill()
                    except Exception:
                        pass
                    if live is not None:
                        try:
                            live.remove(proc)
                        except ValueError:
                            pass
                    proc = None
            if got >= need:
                break
            last_err = f"本次只收到 {got}/{need} 字节"
        if stop is not None and stop.is_set():
            return
        if got == need:
            q.put(None)
        else:
            q.put(_SegError(f"分片 {a}-{b} 重试 {_SEG_ATTEMPTS} 次仍不完整（{last_err or '无数据'}）"))
    except _SegStop:
        pass
    except Exception as exc:
        try:
            q.put(_SegError(f"分片 {a}-{b} 拉取异常：{type(exc).__name__}"))
        except Exception:
            pass
    finally:
        if proc is not None:
            try:
                proc.stdout.close()
            except Exception:
                pass
            try:
                proc.kill()
            except Exception:
                pass
            if live is not None:
                try:
                    live.remove(proc)
                except ValueError:
                    pass


def _resolve_media(url: str, referer: str = "") -> tuple[str, int]:
    """问到视频真正的地址和总长度（带缓存）。

    两道坑都在这里堵：
    1. **必须带 Referer**：镜像 CDN 没看到 Referer 时根本不给 mp4，只回那 143 字节的
       `#EXTM3U / player.centercdn.top/tip.ts` 占位清单（既没有 Content-Length，
       也没有 Accept-Ranges），拿它当视频长度就会把整个播放代理搞坏。
    2. **302 那一跳自己也带 `Content-Length: 0`**，只认第一个头就会拿成 0 →
       浏览器没有长度就没法定位，表现就是一格一格缓冲、播不动。
       所以把整串头里的 Content-Length 全取出来，取最后那个真正大的（>100KB）。
    顺便把 `%{url_effective}` 记下来：以后再拉就直接走 CDN，省掉 302 往返。
    """
    now = time.time()
    hit = _media_cache.get(url)
    if hit and now - hit[2] < _MEDIA_TTL and hit[1] > 0:
        return hit[0], hit[1]
    host = _host(url)
    # 播放也不能默认走代理：代理那条 TLS 常被重置，探长度白等好几秒
    route = _route.get(host, True)
    ref = referer or _state["base"] or ""
    for np in (route, not route):
        args = ["-A", UA]
        if ref:
            args += ["-H", f"Referer: {ref}"]
        args += ["-I", "-L", "-w", "\n%{url_effective}"]
        args += ([] if not _state["proxy"] or np else ["-x", _state["proxy"]])
        r = _curl(args + [url], 40)
        out = r.stdout.decode("utf-8", "replace")
        vals = [int(v) for v in re.findall(r"(?i)content-length:\s*(\d+)", out)]
        big = [v for v in vals if v > 100000]
        if r.returncode != 0 or not big:
            continue
        final = out.strip().splitlines()[-1].strip()
        if not final.startswith("http"):
            final = url
        _route[host] = np
        _route[_host(final)] = np
        _media_cache[url] = (final, big[-1], now)
        return final, big[-1]
    return url, 0


def _remote_size(url: str, referer: str = "") -> int:
    return _resolve_media(url, referer)[1]


def _warm_media(sources: list) -> None:
    """后台把前两档的最终地址与总长问到缓存里，失败就算了。"""
    ref = _state["base"] or ""

    def run() -> None:
        for s in sources[:2]:
            u = str((s or {}).get("url") or "")
            if not u.startswith("http"):
                continue
            try:
                _resolve_media(u, ref)
            except Exception:
                pass

    try:
        loop = asyncio.get_running_loop()
        loop.run_in_executor(None, run)
    except RuntimeError:
        pass


def _probe_code(url: str, use_proxy: bool, rng: str) -> int:
    r = _curl(["-A", UA, "-o", "NUL", "-w", "%{http_code}", "-r", rng]
              + ([] if not _state["proxy"] or use_proxy else ["-x", _state["proxy"]]) + [url], 40)
    try:
        return int(r.stdout.decode().strip() or 0)
    except Exception:
        return 0


@app.get("/api/media")
async def media(request: Request, url: str = Query(...), referer: str = Query("")):
    """把 mp4 直链转给浏览器：CDN 只认代理路线，浏览器直连拿不到。支持 Range 以便拖动。

    两个坑都踩过：
    1. **不带 Referer 时 CDN 不给 mp4**，只回 143 字节的占位 m3u8，浏览器拿它当
       video/mp4 解就会一直「缓冲中」，中间的播放按钮也不消失。所以这里无条件带 Referer。
    2. 万一直链真的只回了占位清单，边发边认：第一批字节是 `#EXTM3U` 就把流断掉，
       别把垃圾当视频喂给播放器。为了这个去 `await` 读头 64 字节并不划算——
       CDN 头一慢，播放器连 loadedmetadata 都拿不到，画面就一直「缓冲中」。
    """
    if not url.startswith("http"):
        raise HTTPException(400, "需要视频地址")
    ref = referer or _state["base"] or ""
    # 一次问齐「最终地址 + 总长」：热的时候 0 秒，冷的也就一次往返（HEAD -L，约 0.9 秒），
    # 而总长是必须的——没有它就没法按 206 分段并发拉，播放器只能吊在一条 200KB/s 的连接上。
    # 真正的浪费在下面那句「等头 64 字节」，已经去掉了。
    final, total = await asyncio.to_thread(_resolve_media, url, ref)
    host = _host(final)
    use_proxy = _route.get(host, False)
    rng = request.headers.get("range", "")
    m = re.match(r"bytes=(\d+)-(\d*)", rng)
    start, end = 0, None
    if m:
        start = int(m.group(1))
        end = int(m.group(2)) if m.group(2) else (total - 1 if total else None)
    args = ["-A", UA]
    if ref:
        args += ["-H", f"Referer: {ref}"]
    if _state["proxy"] and not use_proxy:
        args += ["-x", _state["proxy"]]
    base_args = list(args)
    if m:
        args += ["-r", f"{start}-{'' if end is None else end}"]
    args += [final]
    proc = _spawn_curl_stream(["-sSL", "--max-time", "1800",
                               "--speed-limit", "2048", "--speed-time", "45"] + args, 1800)

    # 原来这里 await 读 64 字节才肯回响应头：CDN 头一慢，播放器就一直空等
    # 连 loadedmetadata 都拿不到。改成不等，边发边认——真拿到占位清单就把流断掉。
    first = b""
    headers = {"Accept-Ranges": "bytes", "Cache-Control": "no-store"}
    if total:
        if m:
            headers["Content-Range"] = f"bytes {start}-{end if end is not None else total - 1}/{total}"
        headers["Content-Length"] = str((end - start + 1) if m and end is not None else (total - start))
    elif m:
        # 拿不到总长时别撒谎说自己支持 Range：不报 Content-Range、也不报长度，
        # 让浏览器按「整段流」处理，至少能从头播起来。
        headers = {"Cache-Control": "no-store"}

    def stream():
        try:
            if first:
                yield first
            # read1 有多少给多少：read(n) 会攒满 n 字节才返回，进程一卡就长时间没数据，
            # 播放器那边就是「缓冲中」一格一格地抽。
            rd = getattr(proc.stdout, "read1", None) or proc.stdout.read
            sniffed = bool(first)
            while True:
                chunk = rd(64 * 1024)
                if not chunk:
                    break
                if not sniffed:
                    sniffed = True
                    # 头一次不等了，占位清单只能在这里认：真碰上就把流断掉，
                    # 别让播放器拿 143 字节的 m3u8 当 mp4 干等。
                    if chunk.lstrip().startswith(b"#EXTM3U"):
                        break
                yield chunk
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            try:
                proc.stdout.close()
            except Exception:
                pass
            try:
                proc.kill()
            except Exception:
                pass

    # 需要的字节数够切两段以上，就走多连接并行；否则（探不到总长、或只取一小段）
    # 还是老的单条流，别为几 KB 去开一堆进程。
    stop_at = (end if end is not None else (total - 1)) if total else None
    if total and stop_at is not None and (stop_at - start + 1) >= _SEG_SIZE * 2:
        try:
            proc.kill()
        except Exception:
            pass
        try:
            proc.stdout.close()
        except Exception:
            pass

        def seg_stream():
            spans = []
            a = start
            # 开头先切几小段（并行拉，出画面快），之后按 2MB 一段铺开
            for _ in range(_HEAD_N):
                if a > stop_at:
                    break
                b = min(a + _HEAD_SIZE - 1, stop_at)
                spans.append((a, b))
                a = b + 1
            # 紧接着再给一小段 512KB：moov 解析完还差一点点才能出第一帧，
            # 这一截用小段让画面早点亮，后面才放大到 2MB。
            for _ in range(4):
                if a > stop_at:
                    break
                b = min(a + 512 * 1024 - 1, stop_at)
                spans.append((a, b))
                a = b + 1
            while a <= stop_at:
                b = min(a + _SEG_SIZE - 1, stop_at)
                spans.append((a, b))
                a = b + 1
            # 每段有限（最多 2MB），不收容量上限：消费端停读时让在飞的段自然存完，
            # 不再用“12 秒没消费”把正常暂停的浏览器误判成断线。
            qs = [queue.Queue() for _ in spans]
            ex = ThreadPoolExecutor(max_workers=_SEG_N, thread_name_prefix="seg")
            cur = 0
            stop = threading.Event()
            live: list = []

            def launch() -> None:
                nonlocal cur
                while cur < len(spans) and cur < idxs[0] + _SEG_WINDOW:
                    sa, sb = spans[cur]
                    ex.submit(_seg_reader, final, base_args, sa, sb, qs[cur], stop, live)
                    cur += 1

            idxs = [0]
            try:
                launch()
                for i in range(len(spans)):
                    idxs[0] = i
                    launch()
                    q = qs[i]
                    while True:
                        chunk = q.get()
                        if chunk is None:
                            break
                        if isinstance(chunk, _SegError):
                            raise RuntimeError(chunk.reason)
                        yield chunk
                    qs[i] = None
            except (BrokenPipeError, ConnectionResetError, OSError, GeneratorExit):
                pass
            finally:
                # 浏览器不再读了：先广播停，再把还在拉的 curl 全掐掉，
                # 别让它们各自挂到 --max-time 变成一堆僵尸进程。
                stop.set()
                for p in list(live):
                    try:
                        p.kill()
                    except Exception:
                        pass
                live.clear()
                ex.shutdown(wait=False)

        return StreamingResponse(seg_stream(), status_code=206 if m else 200,
                                 media_type="video/mp4", headers=headers)

    return StreamingResponse(stream(), status_code=206 if m else 200,
                             media_type="video/mp4", headers=headers)


# ── HLS 边播边下 ───────────────────────────────────────────────────────────


# ── 自定义站点：yt-dlp 片单 / 解析 / 混流 / 弹幕 / 评论 ──

def _bili_video_title(url: str) -> str:
    """从 B 站公开 view API 取原视频标题，供外链下载命名。

    yt-dlp 在部分网络环境下会读不到 B 站标题，之前直接落成
    ``www.bilibili.com-时间戳``；这里单独走公开接口，短线先还原 BV，
    多 P 时把分 P 名一起带上，避免同标题互相覆盖。
    """
    u = str(url or "").strip()
    try:
        host = (urlparse(u).hostname or "").lower()
    except Exception:
        host = ""
    if any(host == d or host.endswith("." + d) for d in ("b23.tv", "bili2233.cn")):
        r = _curl(["-A", UA, "-H", "Referer: https://www.bilibili.com/",
                   "--max-time", "15", "-o", os.devnull, "-w", "%{url_effective}", u],
                  timeout=20)
        if r.returncode == 0 and r.stdout:
            u = r.stdout.decode("utf-8", "replace").strip() or u
    m = re.search(r"BV[0-9A-Za-z]{10}", u)
    param = ""
    if m:
        param = "bvid=" + m.group(0)
    else:
        ma = re.search(r"/video/av(\d+)", u, re.I)
        if ma:
            param = "aid=" + ma.group(1)
    if not param:
        return ""
    try:
        pnum = int((parse_qs(urlparse(u).query).get("p") or ["1"])[0])
    except Exception:
        pnum = 1
    buv = "buvid3=" + uuid.uuid4().hex.upper() + "infoc"
    hdr = ["-A", UA, "-H", "Referer: https://www.bilibili.com/",
           "-H", "Accept: application/json", "-b", buv]
    api = f"https://api.bilibili.com/x/web-interface/view?{param}"
    routes = [[]]
    if _state.get("proxy"):
        routes.append(["-x", _state["proxy"]])
    for extra in routes:
        try:
            r = _curl(["--max-time", "15"] + hdr + extra + [api], timeout=20)
            if r.returncode != 0 or not r.stdout:
                continue
            d = json.loads(r.stdout.decode("utf-8", "replace"))
            if d.get("code") != 0:
                continue
            data = d.get("data") or {}
            title = str(data.get("title") or "").strip()
            pages = data.get("pages") or []
            if title and len(pages) > 1:
                pg = next((x for x in pages if int(x.get("page") or 0) == pnum), None)
                part = str((pg or {}).get("part") or "").strip()
                if part and part != title:
                    title = f"{title} - {part}"
            title = _safe_name(title, 120)
            if title:
                return title
        except Exception:
            continue
    return ""


def _webpage_title(url: str, referer: str = "") -> str:
    """yt-dlp 拿不到标题时，再直接从网页 og:title / <title> 捞一次。"""
    try:
        raw = _curl_bytes(url, timeout=20, referer=referer or url)
        s = raw.decode("utf-8", "replace")
    except Exception:
        return ""
    title = ""
    m = (re.search(r"""<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)""", s, re.I)
         or re.search(r"""<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']""", s, re.I))
    if m:
        title = m.group(1)
    if not title:
        m = re.search(r"<title[^>]*>(.*?)</title>", s, re.S | re.I)
        if m:
            title = m.group(1)
    title = html_module.unescape(re.sub(r"<[^>]+>", " ", title or ""))
    title = re.sub(
        r"(?:\s*[_|\-–—]\s*(?:哔哩哔哩|bilibili(?:\.com)?|YouTube|腾讯视频|爱奇艺|优酷)\s*)+$",
        "", title, flags=re.I)
    return _clean_title(title)


def _bili_video_info(url: str) -> tuple[str, dict[str, Any]]:
    """取 B 站 view API 的 data；失败抛错，交给调用方区分「不是合集」和「没查到」。"""
    m = re.search(r"bilibili\.com/video/(BV[0-9A-Za-z]+)", url or "", re.I)
    if not m:
        return "", {}
    buv = "buvid3=" + uuid.uuid4().hex.upper() + "infoc"
    hdr = ["-H", f"User-Agent: {UA}", "-H", "Referer: https://www.bilibili.com/",
           "-H", "Accept: application/json"]
    r = _curl(["-sSL", "--compressed", "--max-time", "20", "-b", buv,
               f"https://api.bilibili.com/x/web-interface/view?bvid={m.group(1)}"] + hdr, timeout=25)
    raw = json.loads(r.stdout.decode("utf-8", "replace"))
    if raw.get("code") not in (0, None):
        raise RuntimeError(f"B站 view code={raw.get('code')} {str(raw.get('message') or '')[:80]}")
    return m.group(1), (raw.get("data") or {})


def _bili_season_payload(bv: str, data: dict[str, Any]) -> dict[str, Any]:
    """把 view API 的「合集 / 多 P 视频」整理成统一分集结构。

    B 站有两种常见形态：
    1. ugc_season（合集，可能跨多个 BV，sections 里是 episodes）；
    2. 一个 BV 下多个 pages（分 P 视频，比如 16 个展台片段）。
    以前只认第一种，第二种列表是空的；第一种又只把 uploader 带回接口，丢了合集名。
    """
    ug = data.get("ugc_season") or {}
    eps: list[dict[str, Any]] = []
    for sec in (ug.get("sections") or []):
        eps += (sec.get("episodes") or [])
    owner = str((data.get("owner") or {}).get("name") or "")
    pic = str(data.get("pic") or "")
    if eps:
        title = str(ug.get("title") or data.get("title") or "").strip()
        pid = str(ug.get("id") or "").strip()
        entries: list[dict[str, Any]] = []
        for i, ep in enumerate(eps, 1):
            ebv = str(ep.get("bvid") or bv)
            ep_title = str(ep.get("title") or "").strip()
            ep_page = ep.get("page") or {}
            # 合集里每一个视频自己还可能带多个分 P：ugc_season 的 episodes[i].pages
            # 才是完整分 P 列表；ep.page 只是默认播的那一个。以前只认 ep.page，
            # 结果合集里「一个视频再带 P1 / P2 / …」的后续分 P 全被漏掉。
            pages = ep.get("pages") or ([ep_page] if ep_page else [])
            if not pages:
                pages = [{}]
            thumb = (ep.get("arc") or {}).get("pic") or pic
            ep_uploader = str(((ep.get("arc") or {}).get("author") or {}).get("name") or owner)
            multi_page = len(pages) > 1
            for j, pg in enumerate(pages, 1):
                pno = int(pg.get("page") or (j if multi_page else ep_page.get("page") or 1))
                part = str(pg.get("part") or "").strip()
                u = f"https://www.bilibili.com/video/{ebv}"
                if pno > 1:
                    u += "?p=" + str(pno)
                if multi_page:
                    # P 号、分 P 名放前面：标题太长时文件名按 120 字截断，放末尾会把
                    # 分 P 信息截没，导致同一视频的多个分 P 互相覆盖。
                    if part and part != ep_title:
                        # 分 P 名本身已经写了 P1 / P2-by… 就不再叠一层「P1 · P1-by」。
                        has_pno = re.match(rf"(?i)^p\s*0*{pno}(?!\d)", part)
                        etitle = f"{part}｜{ep_title}" if has_pno else f"P{pno} · {part}｜{ep_title}"
                    else:
                        etitle = f"P{pno}｜{ep_title}"
                else:
                    etitle = ep_title or part or f"第{i}集"
                entries.append({
                    "webpage_url": u, "id": ebv,
                    "title": etitle.strip(),
                    "duration": pg.get("duration") or 0,
                    "thumbnail": thumb,
                    "album": title,
                    "uploader": ep_uploader,
                    "playlist_id": pid,
                    "playlist_title": title,
                })
        return {"bvid": bv, "album": title, "playlist_id": pid, "entries": entries, "uploader": owner}
    pages = data.get("pages") or []
    if len(pages) > 1:
        album = str(data.get("title") or "").strip()
        entries = []
        for i, pg in enumerate(pages, 1):
            pno = int(pg.get("page") or i)
            part = str(pg.get("part") or "").strip()
            etitle = f"P{pno} {part}".strip() if part else f"P{pno} 第{pno}集"
            entries.append({
                "webpage_url": f"https://www.bilibili.com/video/{bv}?p={pno}", "id": bv,
                "title": etitle,
                "duration": pg.get("duration") or 0,
                "thumbnail": pic, "album": album, "uploader": owner,
                "playlist_id": bv, "playlist_title": album,
            })
        return {"bvid": bv, "album": album, "playlist_id": bv, "entries": entries, "uploader": owner}
    return {"bvid": bv, "album": "", "playlist_id": "", "entries": [], "uploader": owner}


def _bili_season_info(url: str) -> dict[str, Any]:
    """公开 view API 取合集/多 P 元数据；网络或接口失败会抛异常。"""
    bv, data = _bili_video_info(url)
    if not bv or not data:
        return {"bvid": "", "album": "", "playlist_id": "", "entries": [], "uploader": ""}
    return _bili_season_payload(bv, data)


def _bili_season_entries(url: str) -> list[dict[str, Any]]:
    """yt-dlp 把 B 站单集页当单条时，从 view API 把所属合集或分 P 展开成分集。"""
    try:
        return list(_bili_season_info(url).get("entries") or [])
    except Exception:
        return []


@app.get("/api/site-list")
async def api_site_list(url: str = ""):
    url = (url or "").strip()
    if not url.startswith(("http://", "https://")):
        raise HTTPException(400, "要一个 http(s) 地址")
    m = re.match(r"https?://space\.bilibili\.com/(\d+)", url, re.I)
    if m:
        uid = m.group(1)
        jar = os.path.join(tempfile.gettempdir(), f"_bili_{uid}.txt")
        hdr = ["-H", f"User-Agent: {UA}", "-H", "Referer: https://www.bilibili.com/",
               "-H", "Accept: application/json"]
        # 先访问空间页拿 cookie（绕 412 风控）
        _curl(["-sSL", "--max-time", "20", "-c", jar,
               f"https://space.bilibili.com/{uid}/"] + hdr, timeout=25)
        buv = "buvid3=" + uuid.uuid4().hex.upper() + "infoc"
        r = _curl(["-sSL", "--compressed", "--max-time", "25",
                   "-b", jar, "-b", buv,
                   f"https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=&page=1"]
                  + hdr, timeout=30)
        # UP 名：走公开 API（空间页是 SPA，<title> 里没有名字可刮）
        card = _curl(["-sSL", "--compressed", "--max-time", "15", "-b", jar,
                      f"https://api.bilibili.com/x/web-interface/card?mid={uid}"] + hdr, timeout=20)
        try:
            cj = json.loads(card.stdout.decode("utf-8", "replace"))
            name = str(((cj.get("data") or {}).get("card") or {}).get("name") or "")
        except Exception:
            name = ""
        if not name:
            raise HTTPException(502, "B站把未登录的空间访问风控了，拿不到 UP 主名字：在设置里贴上 B 站 Cookie（SESSDATA）可解除，或直接贴视频页地址")
        q = urllib.parse.quote(name)
        r = _curl(["-sSL", "--compressed", "--max-time", "25",
                   "-b", jar, "-b", buv,
                   f"https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword={q}&page=1"]
                  + hdr, timeout=30)
        try:
            data = json.loads(r.stdout.decode("utf-8", "replace"))
        except Exception:
            raise HTTPException(502, "B站搜索返回异常：" + r.stdout.decode("utf-8", "replace")[:200])
        if data.get("code") != 0:
            raise HTTPException(502, f"B站搜索失败 code={data.get('code')}: {str(data.get('message'))[:120]}")
        out = []
        for it in (data.get("data") or {}).get("result") or []:
            if str(it.get("mid")) != uid:
                continue
            dur = it.get("duration") or ""
            secs = 0
            parts = str(dur).split(":")
            try:
                secs = sum(int(x) * 60 ** i for i, x in enumerate(reversed(parts)))
            except Exception:
                secs = 0
            out.append({"title": re.sub(r"<[^>]+>", "", it.get("title") or ""),
                        "id": it.get("bvid") or "",
                        "url": f"https://www.bilibili.com/video/{it.get('bvid')}/",
                        "duration": secs,
                        "thumbnail": ("https:" + it["pic"]) if str(it.get("pic", "")).startswith("//") else (it.get("pic") or ""),
                        "album": name, "uploader": name})
        return out

    exe = _ytdlp()
    proxy = _state.get("proxy") if _host(url) not in _route or _route.get(_host(url), False) is False else ""
    # 国内站（bilibili/b23）不走代理；youtube 等走代理
    use_proxy = _state.get("proxy") if not re.search(r"bilibili|b23\.tv", url, re.I) else ""
    cmd = [exe, "--flat-playlist", "-J", "--playlist-items", "1-500",
           "--socket-timeout", "40", "--no-warnings", "--encoding", "utf-8"]
    if use_proxy:
        cmd += ["--proxy", use_proxy]
    cmd.append(url)
    try:
        p = await asyncio.create_subprocess_exec(*cmd, stdout=asyncio.subprocess.PIPE,
                                                 stderr=asyncio.subprocess.PIPE,
                                                 creationflags=_NO_WIN, env=_ytdlp_env())
        out, err = await asyncio.wait_for(p.communicate(), timeout=120)
    except asyncio.TimeoutError:
        raise HTTPException(502, "yt-dlp 列片单超时（120s）")
    if p.returncode != 0:
        raise HTTPException(502, err.decode("utf-8", "replace")[-200:])
    try:
        data = json.loads(out.decode("utf-8", "replace"))
    except Exception:
        raise HTTPException(502, "yt-dlp 返回不是 JSON")
    entries = data.get("entries") or []
    bili_list = _is_bili_url(url)
    # B 站单视频页：yt-dlp 有时把多 P 当成「播放列表」返回，却把每条的标题丢成
    # 空串；合集页又可能直接当单条。统一优先用 view API 的规范分集（合集 / 多 P），
    # 这样列表里的标题、P 号、合集名都一致，下载落盘也能按合集名归进子目录。
    if bili_list and re.search(r"bilibili\.com/video/(BV[0-9A-Za-z]+)", url, re.I):
        canon = await asyncio.to_thread(_bili_season_entries, url)
        if canon:
            entries = canon
    items = []
    for e in entries:
        u = e.get("webpage_url") or e.get("original_url") or e.get("url") or ""
        if not u.startswith(("http://", "https://")) and bili_list:
            eid = str(e.get("id") or "")
            if eid:
                u = "https://www.bilibili.com/video/" + eid
        # 合集名优先用条目自带的（_bili_season_payload 展开的合集 / 多 P），
        # yt-dlp 的 B 站列表常常没有 playlist_title，这时退回顶层 title。
        album = str(e.get("album") or data.get("playlist_title") or "").strip()
        if not album and bili_list:
            album = str(data.get("title") or "").strip()
        uploader = str(e.get("uploader") or data.get("uploader") or "").strip()
        pid = str(e.get("playlist_id") or "").strip()
        ptitle = str(e.get("playlist_title") or album or "").strip()
        items.append({"title": e.get("title") or "", "id": e.get("id") or "", "url": u,
                      "duration": e.get("duration") or 0,
                      "thumbnail": e.get("thumbnails")[-1]["url"] if e.get("thumbnails") else (e.get("thumbnail") or ""),
                      "album": album, "uploader": uploader,
                      **({"playlist_id": pid} if pid else {}),
                      **({"playlist_title": ptitle} if ptitle else {})})
    return items


@app.get("/api/resolve")
async def api_resolve(url: str = ""):
    url = (url or "").strip()
    if not url.startswith(("http://", "https://")):
        raise HTTPException(400, "要一个 http(s) 地址")
    exe = _ytdlp()
    use_proxy = _state.get("proxy") if not re.search(r"bilibili|b23\.tv", url, re.I) else ""
    cmd = [exe, "-J", "--no-playlist", "--no-warnings", "--socket-timeout", "40",
           "--encoding", "utf-8"]
    if use_proxy:
        cmd += ["--proxy", use_proxy]
    cmd.append(url)
    try:
        p = await asyncio.create_subprocess_exec(*cmd, stdout=asyncio.subprocess.PIPE,
                                                 stderr=asyncio.subprocess.PIPE,
                                                 creationflags=_NO_WIN, env=_ytdlp_env())
        out, err = await asyncio.wait_for(p.communicate(), timeout=120)
    except asyncio.TimeoutError:
        raise HTTPException(502, "yt-dlp 解析超时（120s）")
    if p.returncode != 0:
        raise HTTPException(502, err.decode("utf-8", "replace")[-200:])
    try:
        d = json.loads(out.decode("utf-8", "replace"))
    except Exception:
        raise HTTPException(502, "yt-dlp 返回不是 JSON")
    fmts = []
    auds = []
    for f in d.get("formats") or []:
        vc = f.get("vcodec")
        ac = f.get("acodec") or ""
        fs = f.get("filesize") or f.get("filesize_approx") or 0
        if vc and vc != "none":
            fmts.append({"url": f.get("url") or "", "ext": f.get("ext") or "",
                         "height": f.get("height") or 0, "vcodec": vc,
                         "acodec": ac, "filesize": fs,
                         "abr": f.get("abr") or 0})
        elif ac and ac != "none":
            auds.append({"url": f.get("url") or "", "ext": f.get("ext") or "",
                         "height": 0, "vcodec": "none",
                         "acodec": ac, "filesize": fs,
                         "abr": f.get("abr") or 0})
    fmts.sort(key=lambda x: x["height"], reverse=True)
    fmts = fmts[:6]
    auds.sort(key=lambda x: (x.get("abr") or 0), reverse=True)
    fmts.extend(auds[:2])
    ret = {"title": d.get("title") or "", "duration": d.get("duration") or 0,
           "thumbnail": d.get("thumbnail") or "", "uploader": d.get("uploader") or "",
           "formats": fmts, "cid": "", "aid": ""}
    if "bilibili" in url.lower():
        page_url = url if url.rstrip("/").endswith(url.split("/")[-1]) else url
        page = _curl_bytes(f"{url.rstrip('/')}/", no_proxy=True, timeout=30, referer="https://www.bilibili.com/")
        html = page.decode("utf-8", "replace") if page else ""
        cm = re.search(r'"cid":(\d+)', html) or re.search(r"cid=(\d+)", html)
        am = re.search(r'"aid":(\d+)', html) or re.search(r"\bav(\d+)", html)
        ret["cid"] = cm.group(1) if cm else ""
        ret["aid"] = am.group(1) if am else ""
    return ret


@app.get("/api/stream-mux")
async def api_stream_mux(request: Request, v: str = "", a: str = "", ref: str = "", br: int = 2_000_000):
    v = (v or "").strip()
    if not v.startswith("http"):
        raise HTTPException(400, "要视频流地址")
    ff = _ffmpeg()
    if not ff or not os.path.isfile(ff):
        raise HTTPException(500, "找不到 ffmpeg")
    ua_hdr = f"User-Agent: {UA}"
    ref_hdr = f"Referer: {ref or 'https://www.bilibili.com/'}"
    head = lambda u: _curl(["-sSLI", "--max-time", "20", "-H", ua_hdr, "-H", ref_hdr, u], timeout=25).stdout.decode("utf-8", "replace")
    def clen(h):
        mm = re.findall(r"[Cc]ontent-[Ll]ength:\s*(\d+)", h)
        vals = [int(x) for x in mm if int(x) > 1024]
        return max(vals) if vals else 0
    vh, ah = head(v), (head(a) if a else "")
    vsize, asize = clen(vh), clen(ah) if a else 0
    est = vsize + asize
    rng = request.headers.get("range") or ""
    start = 0
    if rng:
        rm = re.match(r"bytes=(\d+)-", rng)
        if rm:
            start = int(rm.group(1))
    io_hdrs = ["-user_agent", UA, "-referer", ref or "https://www.bilibili.com/"]
    args = [ff, "-hide_banner", "-loglevel", "error"]
    if start > 0 and br > 0:
        args += ["-ss", f"{start / br:.3f}"]
    args += io_hdrs + ["-i", v]
    if a:
        if start > 0 and br > 0:
            args += ["-ss", f"{start / br:.3f}"]
        args += io_hdrs + ["-i", a]
    args += ["-c", "copy", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"]
    # WebView2/Chromium 媒体栈要求准确 Content-Length，fMP4 管道流给不出 → 先落盘临时文件
    # （29MB 实测 ~2s），再用 FileResponse 回（天然支持 Range 精确 seek）。落完自动清理旧缓存。
    key2 = hashlib.sha1(f"{v}|{a}".encode("utf-8")).hexdigest()[:16]
    tmp_path = Path(tempfile.gettempdir()) / f"hv_mux_{key2}.mp4"
    _MUX_CACHE[key2] = time.time()
    for k, ts in list(_MUX_CACHE.items()):
        if time.time() - ts > 1800:
            _MUX_CACHE.pop(k, None)
            try:
                (Path(tempfile.gettempdir()) / f"hv_mux_{k}.mp4").unlink(missing_ok=True)
            except Exception:
                pass
    if not tmp_path.exists() or tmp_path.stat().st_size < 1024:
        tmp_path.unlink(missing_ok=True)
        proc = subprocess.Popen(args, stdout=open(tmp_path, "wb"), stderr=subprocess.DEVNULL,
                                creationflags=_NO_WIN)
        try:
            await asyncio.to_thread(proc.wait, 300)
        except Exception:
            proc.kill()
        if proc.returncode != 0 or tmp_path.stat().st_size < 1024:
            raise HTTPException(502, "ffmpeg 混流失败")
    if rng:
        total = tmp_path.stat().st_size
        end = total - 1 if not re.match(r"bytes=\d+-(\d+)", rng) else int(re.match(r"bytes=\d+-(\d+)", rng).group(1))
        return FileResponse(tmp_path, media_type="video/mp4",
                            headers={"Accept-Ranges": "bytes",
                                     "Content-Range": f"bytes {start}-{min(end, total - 1)}/{total}"})
    return FileResponse(tmp_path, media_type="video/mp4", headers={"Accept-Ranges": "bytes"})


@app.get("/api/danmaku")
async def api_danmaku(cid: str = ""):
    cid = (cid or "").strip()
    if not cid.isdigit():
        raise HTTPException(400, "要 cid")
    r = _curl(["-sSL", "--compressed", "--max-time", "20",
               "-H", f"User-Agent: {UA}", "-H", "Referer: https://www.bilibili.com/",
               f"https://api.bilibili.com/x/v1/dm/list.so?oid={cid}"], timeout=25)
    xml = r.stdout.decode("utf-8", "replace")
    out = []
    for m in re.finditer(r'<d p="([^"]+)"[^>]*>([^<]*)</d>', xml):
        parts = (m.group(1) or "").split(",")
        if len(parts) < 4:
            continue
        try:
            t = float(parts[0]); mode = int(parts[1]); color_i = int(parts[3])
        except Exception:
            continue
        out.append({"t": t, "text": m.group(2), "mode": mode,
                    "color": f"#{color_i & 0xFFFFFF:06x}"})
    out.sort(key=lambda x: x["t"])
    return out[:3000]


@app.get("/api/bili-comments")
async def api_bili_comments(oid: str = ""):
    oid = (oid or "").strip()
    if not oid.isdigit():
        raise HTTPException(400, "要 aid")
    hdr = ["-H", f"User-Agent: {UA}", "-H", "Referer: https://www.bilibili.com/"]
    def call(px):
        cmd = ["-sSL", "--compressed", "--max-time", "20"]
        if px:
            cmd += ["-x", px]
        cmd += hdr + [f"https://api.bilibili.com/x/v2/reply?type=1&oid={oid}&sort=1&pn=1"]
        return _curl(cmd, timeout=25).stdout.decode("utf-8", "replace")
    raw = call("")  # 先直连
    try:
        data = json.loads(raw)
        if data.get("code") != 0:
            raise ValueError()
    except Exception:
        raw = call(_state.get("proxy") or "")  # 救援走代理
        try:
            data = json.loads(raw)
        except Exception:
            raise HTTPException(502, "评论接口返回异常")
    if data.get("code") != 0:
        raise HTTPException(502, f"评论失败 code={data.get('code')}")
    out = []
    for rp in (data.get("data") or {}).get("replies") or []:
        out.append({"name": (rp.get("member") or {}).get("uname") or "",
                    "like": rp.get("like") or 0,
                    "ctime": rp.get("ctime") or 0,
                    "text": (rp.get("content") or {}).get("message") or ""})
        if len(out) >= 20:
            break
    return out
@app.post("/api/proxy-video")
async def proxy_video(body: dict[str, Any]):
    """生成本地 m3u8 清单：分片按需通过 /api/hls/... 拉取，边播边下。"""
    url = body.get("url", "")
    if not url.startswith("http") or ".m3u8" not in url.lower():
        raise HTTPException(400, "需要 m3u8 地址")
    key = re.sub(r"[^a-zA-Z0-9]+", "_", url)[-80:]
    folder = DATA_DIR / "cache" / key
    folder.mkdir(parents=True, exist_ok=True)
    text = (await asyncio.to_thread(_curl_bytes, url)).decode("utf-8", "replace")
    lines = [l.strip() for l in text.splitlines() if l.strip()]
    segs = [l for l in lines if not l.startswith("#")]
    if not segs:
        raise HTTPException(502, "m3u8 无分片")
    mapping = {}
    for seg in segs:
        name = seg.split("/")[-1].split("?")[0] or "seg.ts"
        mapping[name] = urljoin(url.rsplit("/", 1)[0] + "/", seg)
    (folder / "mapping.json").write_text(json.dumps(mapping, ensure_ascii=False), "utf-8")
    skip_head = {"#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-MEDIA-SEQUENCE:0",
                 "#EXT-X-TARGETDURATION:11", "#EXT-X-ALLOW-CACHE:YES", "#EXT-X-ENDLIST"}
    out = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:11", "#EXT-X-MEDIA-SEQUENCE:0"]
    for line in lines:
        if line in skip_head:
            continue
        if line.startswith("#"):
            out.append(line)
        elif line in segs:
            out.append(line.split("/")[-1].split("?")[0] or "seg.ts")
    out.append("#EXT-X-ENDLIST")
    (folder / "index.m3u8").write_text("\n".join(out) + "\n", "utf-8")
    return {"sources": [{"quality": "HLS", "url": f"/api/hls/{key}/index.m3u8"}]}


@app.get("/api/hls/{key}/{name}")
async def hls_file(key: str, name: str):
    folder = DATA_DIR / "cache" / key
    p = folder / name
    if not p.is_file() or p.stat().st_size < 100:
        mapping_path = folder / "mapping.json"
        if name == "index.m3u8" or not mapping_path.exists():
            raise HTTPException(404, "文件不存在")
        mapping = json.loads(mapping_path.read_text("utf-8"))
        remote = mapping.get(name)
        if not remote:
            raise HTTPException(404, "分片不存在")
        data = await asyncio.to_thread(_curl_bytes, remote)
        p.write_bytes(data)
    return FileResponse(p, media_type="application/vnd.apple.mpegurl"
                       if name.endswith(".m3u8") else "video/mp2t")


# ── 下载 ───────────────────────────────────────────────────────────────────


def _probe(url: str, referer: str = "") -> tuple[int, bool]:
    """一次 HEAD 同时拿到文件大小和 CDN 认不认 Range。

    以前是 _remote_size + _supports_ranges 两次 HEAD，镜像的 302 链路每次要
    十几秒，光开跑前的探测就白白等二十多秒；合并成一次，还能顺便记住线路。
    """
    ref = referer or _state["base"] or ""
    host = _host(url)
    # 视频 CDN 走代理那条经常 TLS 握手就被重置（curl 35），默认先直连
    route = _route.get(host, True)
    for np in (route, not route):
        # 并行探路：镜像链路常先给我方一个超时空档，等满 12s 太浪费，2s 就够探活
        args = ["-A", UA, "-I", "-L", "--connect-timeout", "6", "--max-time", "14"]
        if ref:
            args += ["-H", f"Referer: {ref}"]
        if _state["proxy"] and not np:
            args += ["-x", _state["proxy"]]
        try:
            r = _curl(args + [url], 40)
        except Exception:
            continue
        text = r.stdout.decode("utf-8", "replace")
        sizes = re.findall(r"(?i)content-length:\s*(\d+)", text)
        size = int(sizes[-1]) if sizes else 0
        low = text.lower()
        ranges = "accept-ranges: bytes" in low or "content-range:" in low
        if not size:
            # HEAD 被 CDN 掐了（302 那跳只回 Content-Length: 0 是常事）。
            # 改要 1 个字节：真能下的话响应里带 Content-Range: bytes 0-0/总长。
            got, tot = _range_head(url, ref, np)
            size = size or tot
            ranges = ranges or got
        if size or ranges:
            _route[host] = np
            return size, ranges
    return 0, False


def _range_head(url: str, ref: str, direct: bool) -> tuple[bool, int]:
    """要 1 个字节，从 Content-Range 里读出总长。

    比 HEAD 稳：Cloudflare 对 HEAD 常常只回 302 那跳的 Content-Length: 0，
    而 GET 带 Range 一定会有 Content-Range: bytes 0-0/<总长>。
    """
    args = ["-A", UA, "--connect-timeout", "6", "--max-time", "14",
            "-r", "0-0", "-o", os.devnull, "-D", "-"]
    if ref:
        args += ["-H", f"Referer: {ref}"]
    if _state["proxy"] and not direct:
        args += ["-x", _state["proxy"]]
    try:
        r = _curl(args + [url], 40)
    except Exception:
        return False, 0
    text = r.stdout.decode("utf-8", "replace")
    m = re.search(r"(?i)content-range:\s*bytes\s+0-0/(\d+)", text)
    if m:
        return True, int(m.group(1))
    return "accept-ranges: bytes" in text.lower(), 0


def _supports_ranges(url: str) -> bool:
    """兼容旧调用：只要 Range 能力。"""
    return _probe(url)[1]


_DL_PARTS = 6          # 保底分段数（小文件）
_DL_PARTS_MAX = 24     # 上限：单连接被 CDN 掐在 ~150 KB/s，只有多开才能上去
_DL_PART_MIN = 4 << 20  # 小于 4 MB 的文件不分段


def _parts_for(total: int) -> int:
    """按体积定分段数：每段大约 10 MB，夹在 6~24 之间。

    CDN 对单条连接限速在 150 KB/s 上下（实测 314 MB 的片子：1 条 150 KB/s、
    6 条 900 KB/s、24 条 4 MB/s），所以文件越大越要拆细，小文件拆太细只是
    多花握手时间。
    """
    n = total // (10 << 20)
    return max(_DL_PARTS, min(_DL_PARTS_MAX, n))
# 每块多大：CDN 给每条连接只在前几十秒满速，之后一路掉到 100 KB/s。
# 所以不能「一条连接拉十几 MB」，要把文件切成 4 MB 的小块、下完立刻换新连接，
# 这样每条连接都在快的那一段里，尾部也不会被一条慢连接拖住。
_DL_CHUNK = 4 << 20
# 分段下载的临时件：xxx.mp4.p0 / xxx.mp4.p0.tmp / xxx.mp4.join —— 列表里不该出现
_PART_RE = re.compile(r"(?:\.(?:p\d+(?:\.tmp)?|join|part|ytdl)|-Frag\d+)$", re.I)
# 记录里的 kind 落到分片上时是 p0~p5 / join / part / ytdl：这些不是视频，整理目录时别改名
_PART_KIND_RE = re.compile(r"^(?:p\d+|join|part|ytdl)$", re.I)


def _curl_span(url: str, start: int, end: int, out: Path, tries: int = 3,
               referer: str = "", key: str = "") -> None:
    """下 [start, end] 这一段（含端点），失败重试，最后仍失败就抛。"""
    ref = referer or _state["base"] or ""
    host = _host(url)
    last = ""
    for attempt in range(tries):
        why = _stop_why(key)
        if why:
            raise _DlStop(why)
        # 视频 CDN 直连比走代理快一个数量级（代理那条 TLS 握手还常常被重置），
        # 以前这里无条件 -x，6 条分段全塞进代理，实测只剩 71 KB/s。
        # 未知主机默认直连（np=True 表示直连），失败下一轮自动换代理。
        np = _route.get(host, True)
        if attempt % 2:
            np = not np
        # 一块只有 4 MB，健康连接几秒就拉完；20 秒还在 512 KB/s 以下说明这条
        # 连接已经被 CDN 挂住了，立刻丢掉重开一条（等 60 秒会让整部片子停在那里）。
        args = ["-A", UA, "--connect-timeout", "10", "--speed-limit", "65536",
                "--speed-time", "20", "-r", f"{start}-{end}"]
        if attempt:
            args += ["--retry", "0"]
        if ref:
            args += ["-H", f"Referer: {ref}"]
        if _state["proxy"] and not np:
            args += ["-x", _state["proxy"]]
        want = end - start + 1
        # 断点续传：这一段上次已经拉全了就直接跳过（暂停后再继续靠这个省流量）
        have = out.stat().st_size if out.exists() else 0
        if have > want:
            # 分片比它该有的大：上一次 curl 的那一跳被 CDN 忽略了 Range，从 0 开始
            # 把整部片子灌进了这个 4 MB 的块里（实测一块 494 MB）。这种分片拼进
            # 成品就是 3.9 GB 的坏文件，必须删掉重拉，不能当「已下好」跳过。
            out.unlink(missing_ok=True)
            have = 0
        if have >= want:
            return
        if have > 0:
            # 暂停时留下的半截分片：从断点接着拉，别从头再来
            args = [a for a in args]
            args[args.index("-r") + 1] = f"{start + have}-{end}"
            tmp = out.with_suffix(out.suffix + ".tmp")
            tmp.unlink(missing_ok=True)
            r = _curl_k(args + ["--max-filesize", str(want - have + 1),
                                "-o", str(tmp), url], 1800, key)
            got = tmp.stat().st_size if tmp.exists() else 0
            if got > (want - have):
                # 服务器不认 Range：把整个文件回了回来。拼进去就是垃圾，当失败
                tmp.unlink(missing_ok=True)
                last = f"这段要 {want - have} 字节，回回来 {got} 字节（不支持 Range）"
                continue
            if r.returncode == 0 and (want - have) - 1 <= got <= (want - have):
                with out.open("ab") as fh, tmp.open("rb") as src:
                    shutil.copyfileobj(src, fh, 1024 * 1024)
                tmp.unlink(missing_ok=True)
                _route[host] = np
                return
            tmp.unlink(missing_ok=True)
            why = _stop_why(key)
            if why:
                raise _DlStop(why)
            last = f"curl {r.returncode} {r.stderr.decode('utf-8', 'replace')[:120]}"
            continue
        out.unlink(missing_ok=True)
        # --max-filesize：不问 Range 的服务器会从 0 开始灌整部片子。以前没有这道闸，
        # curl 会老老实实写完 1 GB 才退出（分片涨到 911 MB，进度 min(total, …) 早已
        # 假满 100%，界面看着就是「100% 卡住」）。带上它 curl 几秒内就 (63) 退出。
        r = _curl_k(args + ["--max-filesize", str(want + 1), "-o", str(out), url], 1800, key)
        got = out.stat().st_size if out.exists() else 0
        if got > want:
            # 服务器不认 Range：回了个整文件（以前就是这样拼出 1.6 GB 的假 4K）
            out.unlink(missing_ok=True)
            last = f"这段要 {want} 字节，回回来 {got} 字节（不支持 Range）"
            continue
        if (r.returncode == 0 and out.exists()
                and want - 1 <= out.stat().st_size <= want):
            _route[host] = np
            return
        why = _stop_why(key)
        if why:
            raise _DlStop(why)
        last = f"curl {r.returncode} {r.stderr.decode('utf-8', 'replace')[:120]}"
    raise RuntimeError(f"分段 {start}-{end} 失败 {last}")


def _part_files(path: Path) -> list[Path]:
    """这条任务已经落在盘上的分片（含续传用的 .tmp）。

    不能写 `path.parent.glob(path.name + ".p*")`：片名里一带方括号
    （`[Reinamation] …`、`[ドールハウス] …`），glob 就把方括号当成字符类，
    一条也匹配不上 —— 实测 94 个分片、258 MB 全堆在盘上却算成「已下 0 字节」，
    进度条永远是 0，下完了也清不掉。这里用前缀字符串比对，绕开 glob 元字符。
    """
    pre = path.name + ".p"
    try:
        return sorted((q for q in path.parent.iterdir()
                       if q.name.startswith(pre) and q.is_file()),
                      key=lambda q: q.name)
    except OSError:
        return []


def _chunk_jobs(path: Path, total: int, workers: int) -> list[tuple[int, int, Path]]:
    """把整个文件切成若干小块，返回 [(起点, 终点, 分片路径)]。

    块大到「一条连接要拉几分钟」就会被 CDN 限速磨掉（实测最后 20% 只有
    100 KB/s），所以按「每个工人 3 块」定块大小，块数远多于连接数。
    """
    per = max(1 << 20, min(_DL_CHUNK, -(-total // max(1, workers * 3))))
    # 尾段（最后 1/8）切得更细：只剩几块时并发会掉到个位数，那几条连接又被 CDN
    # 限到 100 KB/s，实测最后 15 MB 要磨 40 秒。切细了尾段也一直有几十块在排队。
    tail = total - total // 8
    tail_per = max(1 << 20, per // 4)
    jobs: list[tuple[int, int, Path]] = []
    start = 0
    i = 0
    while start < total:
        step = tail_per if start >= tail else per
        end = min(total - 1, start + step - 1)
        jobs.append((start, end, path.with_suffix(path.suffix + f".p{i}")))
        start = end + 1
        i += 1
    return jobs


def _curl_parts(url: str, path: Path, total: int, parts: int, referer: str = "",
                key: str = "") -> None:
    """小块并发拉，最后按序拼成一个文件。

    每块一条 curl：新连接会让 CDN 重新给一段满速，所以比「24 条连接各拉
    十几 MB」快得多，收尾也不会被最慢那条拖成 100 KB/s。某一块挂了只重试
    那一块，不会让整部片子从头再来。

    暂停 / 取消时掐掉线程里的 curl，已下的分片留着（暂停）或删掉（取消）。
    """
    jobs = _chunk_jobs(path, total, max(1, parts))
    for _s, _e, _out in jobs:
        _part_cap[str(_out)] = _e - _s + 1
    lock = threading.Lock()
    pending: list[tuple[int, int, Path, int]] = [(s, e, out, 2) for s, e, out in jobs]
    err: list[BaseException] = []
    stop_at = {"why": ""}

    def worker():
        while True:
            with lock:
                if stop_at["why"] or err:
                    return
                if not pending:
                    return
                start, end, out, left = pending.pop(0)
            why = _stop_why(key)
            if why:
                with lock:
                    stop_at["why"] = why
                    err.append(_DlStop(why))
                return
            try:
                _curl_span(url, start, end, out, referer=referer, key=key)
            except _DlStop as exc:
                with lock:
                    stop_at["why"] = stop_at["why"] or exc.why
                    err.append(exc)
                return
            except Exception as exc:
                if left > 1:
                    time.sleep(0.6)  # 换一条新连接之前喘口气，别一路打在挂死的段上
                    with lock:  # 把这块塞回队尾再试一次，别让整部片子重下
                        pending.append((start, end, out, left - 1))
                else:
                    with lock:
                        err.append(exc)
                    return

    ths = [threading.Thread(target=worker, daemon=True)
           for _ in range(max(1, min(parts, len(jobs))))]
    for t in ths:
        t.start()
    while any(t.is_alive() for t in ths):
        if _stop_why(key):
            _dl_kill(key)
        for t in ths:
            t.join(0.4)
    stops = [e for e in err if isinstance(e, _DlStop)]
    if stops:
        # 暂停：分片留着下次接着拉；取消：清场
        if stops[0].why == "cancelled":
            for p in _part_files(path):
                p.unlink(missing_ok=True)
        raise _DlStop(stops[0].why)
    if err:
        raise err[0]
    for s, e, out in jobs:
        got = out.stat().st_size if out.exists() else 0
        if got != e - s + 1:
            # 长度不对的块自己删掉重拉一次（CDN 偶尔忽略 Range 灌整片，或者
            # 上一次被限速掐断）。别因为一块就把几十块的分片全扔了。
            out.unlink(missing_ok=True)
            try:
                _curl_span(url, s, e, out, 3, referer, key)
            except _DlStop:
                raise
            except Exception as exc:
                last_bad = f"{out.name} 应为 {e - s + 1} 字节：{exc}"
                for p in _part_files(path):
                    p.unlink(missing_ok=True)
                raise RuntimeError(f"分段长度不对：{last_bad}")
    tmp_final = path.with_suffix(path.suffix + ".join")
    _merging.add(str(path))
    try:
        with tmp_final.open("wb") as fh:
            for _s, _e, out in jobs:
                with out.open("rb") as src:
                    shutil.copyfileobj(src, fh, 1024 * 1024)
        tmp_final.replace(path)
        for p in _part_files(path):
            p.unlink(missing_ok=True)
    finally:
        _merging.discard(str(path))
        for _s, _e, out in jobs:
            _part_cap.pop(str(out), None)


def _parts_written(path: Path) -> int:
    """已落盘的分段字节数（续传时新数据先写进 .pN.tmp，也算在内）。

    每片按 _part_cap 里记的应有长度封顶。CDN 不理 Range 的那一跳会把整片都
    灌进当前分片，分片总和能比总长大好几倍；不封顶的话 min(total, ...) 立刻
    夹到 100%，界面显示「100% 卡住」而实际才拉到七成。
    """
    n = 0
    for q in _part_files(path):
        try:
            got = q.stat().st_size
        except OSError:
            continue
        cap = _part_cap.get(str(q))
        n += min(got, cap) if cap else got
    return n


def _video_ok(path: Path, expect: int = 0) -> bool | None:
    """这个文件完整吗：True 正常、False 坏了、None 判断不了。

    两道判据：
    1. 字节数对不上就是残档 —— CDN 会在传到 80% 处彻底停住，而 moov atom 在文件头上，
       所以 ffprobe 照样能读出时长，光靠「读得出时长」会把 42% 的半成品当成功。
    2. 读一遍时长，`moov atom not found` / 空时长就是坏的。
    """
    if not path.is_file():
        return None
    try:
        size = path.stat().st_size
    except OSError:
        return None
    if expect and size < expect - max(4096, expect // 200):
        return False
    exe = _ffprobe()
    if not exe:
        return None
    try:
        r = subprocess.run(
            [exe, "-v", "error", "-show_entries", "format=duration",
             "-of", "default=nw=1:nk=1", str(path)],
            capture_output=True, timeout=180, creationflags=_NO_WIN)
    except Exception:
        return None
    err = (r.stderr or b"").decode("utf-8", "replace")
    if "moov atom not found" in err or "Invalid data found" in err:
        return False
    txt = (r.stdout or b"").decode("utf-8", "replace").strip()
    try:
        return float(txt) > 0.5
    except ValueError:
        return False if r.returncode != 0 else None


async def _download_mp4(url: str, path: Path, referer: str = "", key: str = "") -> None:
    """普通 mp4：能分段就多连接切块一起拉（CDN 单连接限速，切块能快几十倍）。"""
    key = key or str(path)
    total, ranges = await asyncio.to_thread(_probe, url, referer)
    if _stop_why(key):
        raise _DlStop(_stop_why(key))
    if not total and not _stop_why(key):
        # 探测偶尔被 CDN 掐（302 那跳只回 Content-Length: 0）。没有总长就只能
        # 单连接拉，实测只有 100~250 KB/s，所以这里再补一次，别一上来就慢。
        await asyncio.sleep(0.8)
        total, ranges = await asyncio.to_thread(_probe, url, referer)
    if total:
        _progress[str(path)] = {"total": total, "written": 0, "status": "downloading"}
    if total >= _DL_PART_MIN and ranges:
        parts = _parts_for(total)
        task = asyncio.create_task(
            asyncio.to_thread(_curl_parts, url, path, total, parts, referer, key))
        try:
            while True:
                done, _ = await asyncio.wait({task}, timeout=1.0)
                prog = _progress.get(str(path))
                if prog is not None and prog.get("status") == "downloading":
                    prog["written"] = min(total, _parts_written(path))
                if done:
                    task.result()
                    break
        except _DlStop:
            if not task.done():
                task.cancel()
            raise
        except Exception as exc:
            # 分段挂了先把没拉完的那几段接着拉（分片还在，能省一大截流量），
            # 还不行才退回单连接续传 —— 直接退回单连接会从头再来，300 MB 白下。
            note = f"分段失败改单连接：{exc}"
            for _retry in range(2):
                if _stop_why(key):
                    raise _DlStop(_stop_why(key))
                try:
                    await asyncio.to_thread(
                        _curl_parts, url, path, total, parts, referer, key)
                    break
                except _DlStop:
                    raise
                except Exception as exc2:
                    note = f"分段失败改单连接：{exc2}"
            else:
                # 走到这里说明分段重试也没成、退回单连接也没成：直接判失败，
                # 不能留个 downloading 让按钮一直转圈。
                for p in _part_files(path):
                    p.unlink(missing_ok=True)
                raise RuntimeError(note)
        else:
            # total 留探测到的真实总长（expect），别用实际大小盖掉 —— 落幕校验要靠它认残档
            size = max(1, path.stat().st_size if path.exists() else 1)
            _progress[str(path)] = {"total": max(total, size), "written": size,
                                    "status": "done", "expect": total}
            return
        finally:
            if not task.done():
                task.cancel()
    task = asyncio.create_task(asyncio.to_thread(_curl_to_file, url, path, 4, referer, key))
    try:
        while True:
            done, _ = await asyncio.wait({task}, timeout=1.0)
            size = path.stat().st_size if path.exists() else 0
            prog = _progress.get(str(path))
            if prog is not None and prog.get("status") == "downloading":
                prog["written"] = size
                if total and size > total:
                    prog["total"] = size
            if done:
                task.result()
                break
    finally:
        if not task.done():
            task.cancel()
    size = max(1, path.stat().st_size if path.exists() else 1)
    _progress[str(path)] = {"total": max(total, size), "written": size,
                            "status": "done", "expect": total}


def _hls_parse_attrs(s: str) -> dict[str, str]:
    """解析 m3u8 属性列表（KEY=VALUE,VALUE="带逗号"）。"""
    out: dict[str, str] = {}
    for m in re.finditer(r'([A-Za-z0-9-]+)\s*=\s*(?:"([^"]*)"|([^,]*))', s or ""):
        out[m.group(1).upper()] = (m.group(2) if m.group(2) is not None else (m.group(3) or "")).strip()
    return out


def _hls_key_info(line: str) -> Optional[dict[str, Any]]:
    """解析一行 #EXT-X-KEY。只支持不加密与 AES-128，其余明确报错。"""
    attrs = _hls_parse_attrs(line.split(":", 1)[1] if ":" in line else "")
    method = (attrs.get("METHOD") or "NONE").upper()
    if method == "NONE":
        return None
    if method != "AES-128":
        raise RuntimeError(f"m3u8 使用了暂不支持的加密方式 METHOD={method}")
    iv = None
    if attrs.get("IV"):
        h = attrs["IV"].strip()
        if h.lower().startswith("0x"):
            h = h[2:]
        try:
            iv = int(h, 16).to_bytes(16, "big")
        except (ValueError, OverflowError):
            raise RuntimeError("m3u8 的 IV 格式无效")
    return {"method": "AES-128", "uri": attrs.get("URI") or "", "iv": iv}


def _hls_media_segments(text: str, base: str) -> list[dict[str, Any]]:
    """按出现顺序收集分片，并记下每个分片生效的密钥/IV 和媒体序号。"""
    segs: list[dict[str, Any]] = []
    seq = 0
    cur: Optional[dict[str, Any]] = None
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#EXT-X-MEDIA-SEQUENCE:"):
            try:
                seq = max(0, int(line.split(":", 1)[1].strip()))
            except ValueError:
                pass
            continue
        if line.startswith("#EXT-X-KEY:"):
            cur = _hls_key_info(line)
            continue
        if line.startswith("#"):
            continue
        k = None
        if cur is not None:
            # 没写 IV 时按 HLS 规范用本分片的媒体序号（128 位大端）当 IV
            k = {"uri": cur["uri"], "iv": cur["iv"] if cur["iv"] is not None else seq.to_bytes(16, "big")}
        segs.append({"url": urljoin(base, line), "seq": seq, "key": k})
        seq += 1
    return segs


def _aes128_cbc_decrypt(data: bytes, key: bytes, iv: bytes) -> bytes:
    """AES-128-CBC 解密：优先用便携包自带的 pycryptodome，没有时退回 cryptography。"""
    try:
        from Crypto.Cipher import AES
        return AES.new(key, AES.MODE_CBC, iv).decrypt(data)
    except ImportError:
        pass
    try:
        from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
    except ImportError:
        raise RuntimeError("缺少 AES 解密组件（pycryptodome 或 cryptography），无法解密这个 HLS 流")
    dec = Cipher(algorithms.AES(key), modes.CBC(iv)).decryptor()
    return dec.update(data) + dec.finalize()


def _hls_decrypt_segment(data: bytes, key: bytes, iv: bytes, idx: int) -> bytes:
    """解密一个 AES-128-CBC 分片并去掉 PKCS#7 填充。失败就报错，绝不把密文当成品写盘。"""
    if not data:
        raise RuntimeError(f"第 {idx + 1} 个分片是空的")
    if len(data) % 16:
        raise RuntimeError(f"第 {idx + 1} 个分片不是 AES-128 加密数据（长度 {len(data)} 不是 16 的倍数）")
    raw = _aes128_cbc_decrypt(data, key, iv)
    pad = raw[-1] if raw else 0
    if pad < 1 or pad > 16 or raw[-pad:] != bytes([pad]) * pad:
        raise RuntimeError(f"第 {idx + 1} 个分片解密失败（密钥或 IV 不匹配）")
    out = raw[:-pad]
    if not out:
        raise RuntimeError(f"第 {idx + 1} 个分片解密后为空")
    return out


async def _download_hls(url: str, path: Path, referer: str = "", key: str = "") -> None:
    """m3u8 全部分片 8 路并发、按序拼接为单个 .ts（MPEG-TS 可直接拼接）。

    v527：支持 #EXT-X-KEY METHOD=AES-128。分片下载后先解密再去填充，最后按序拼成 TS；
    未写明 IV 时按规范用该分片的媒体序号。密钥拉取失败 / 填充不对会直接抛错标失败，
    不会再把一段解不开的密文当成功成品交给转封装。
    """
    key = key or str(path)
    text = (await asyncio.to_thread(_curl_bytes, url, None, 200, referer)).decode("utf-8", "replace")
    base = url.rsplit("/", 1)[0] + "/"
    segs = _hls_media_segments(text, base)
    if not segs:
        raise RuntimeError("m3u8 中没有分片")
    keys: dict[str, bytes] = {}
    for seg in segs:
        k = seg.get("key")
        if not k:
            continue
        ku = urljoin(base, str(k.get("uri") or ""))
        if not ku.startswith(("http://", "https://")):
            raise RuntimeError("m3u8 的 AES-128 密钥地址无效")
        k["key_url"] = ku
        if ku in keys:
            continue
        last = ""
        for attempt in range(3):
            try:
                kb = await asyncio.to_thread(_curl_bytes, ku, None, 60, referer)
                if len(kb) == 16:
                    keys[ku] = kb
                    break
                last = f"密钥长度 {len(kb)} 字节（应为 16）"
            except Exception as exc:
                last = str(exc)
            if attempt < 2:
                await asyncio.sleep(0.8)
        else:
            raise RuntimeError(f"m3u8 解密密钥获取失败：{last[:120]}")
    sem = asyncio.Semaphore(8)
    lock = asyncio.Lock()
    pending: dict[int, bytes] = {}
    write_index = 0
    _progress[str(path)] = {"total": len(segs), "written": 0, "status": "downloading"}
    f = path.open("wb")

    async def bounded(idx: int, seg: dict[str, Any]) -> None:
        nonlocal write_index
        async with sem:
            why = _stop_why(key)
            if why:
                raise _DlStop(why)
            data = b""
            for attempt in range(3):
                try:
                    data = await asyncio.to_thread(_curl_bytes, str(seg["url"]), None, 200, referer)
                    break
                except Exception:
                    if attempt == 2:
                        raise
                    await asyncio.sleep(1)
            k = seg.get("key")
            if k:
                data = await asyncio.to_thread(
                    _hls_decrypt_segment, data, keys[k["key_url"]], k["iv"], idx)
        async with lock:
            pending[idx] = data
            while write_index in pending:
                _data = pending.pop(write_index)
                if _data.lstrip()[:7] == b"#EXTM3U":
                    raise RuntimeError("m3u8 placeholder instead of video segment")
                f.write(_data)
                write_index += 1
            f.flush()
            prog = _progress.get(str(path))
            if prog is not None:
                prog["written"] = write_index

    try:
        await asyncio.gather(*(bounded(i, s) for i, s in enumerate(segs)))
        prog = _progress.get(str(path))
        if prog is not None:
            prog["status"] = "done"
    finally:
        f.close()


# 下载队列：整条链路只有一个 worker，批量提交时不会几十个视频同时抢带宽
_dl_queue: "asyncio.Queue[tuple[str, Path]]" = asyncio.Queue()
_dl_worker: "asyncio.Task | None" = None
# 每种下载器要的东西不一样（网页要 referer、m3u8 要清晰度），按 path 存一份任务说明
_dl_jobs: dict[str, dict[str, Any]] = {}


_WHO_TAIL_RE = re.compile(r"\s*[•·]\s*.*$")


def _who_only(text: str) -> str:
    """从下载记录的 author 里剥掉卡片角标的「• 41分鐘前」尾巴。

    入队时前端直接把卡片副标题（`作者 • 12小時前`）当 author 存进来了，
    下载页和本地播放页会把整串显示出来，繁体时间单位就漏在界面上。
    只取「•」前面那截作者名，剩下的时间单位交给 _cn() 转简体。
    """
    s = _WHO_TAIL_RE.sub("", str(text or "")).strip()
    return _cn(s) if s else ""


def _safe_name(text: str, limit: int = 120) -> str:
    """只清掉 Windows 不允许的字符，作者名/标题里的空格、假名、汉字都原样保留。"""
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f]+', " ", text or "")
    s = re.sub(r"\s+", " ", s).strip(" .")
    return s[:limit].strip(" .") or ""


_SEQ_PATTERNS = [
    r"\s*[＃#]\s*[0-9０-９]+\s*",
    r"\s*第\s*[0-9０-９一二三四五六七八九十百零两]+\s*[集話话季期章回部]\s*",
    r"\s*[\(（]\s*[0-9]+\s*[\)）]\s*$",
    r"\s*[-–—]\s*(?:EP?\.?|Part|Vol\.?)\s*[0-9]+\s*$",
    r"\s+[0-9０-９]{1,3}\s*$",  # 「… 理由 1 / 2 / 3」这种结尾裸序号，同系列归一个文件夹
]


def _series_dir(title: str) -> str:
    """「… ＃2」「… 第3集」这类序号去掉，得到这一系列共用的目录名。"""
    s = str(title or "")
    for pat in _SEQ_PATTERNS:
        s = re.sub(pat, " ", s, flags=re.IGNORECASE)
    s = re.sub(r"\s+", " ", s).strip(" .-_")
    return s


# 这些类型是「一集一集」的系列片，文件夹要按系列名归；其余（MMD / 3D / 2.5D / AI生成 …）
# 是单支作品，作者才是归属，按作者名归。
_SERIES_GENRES = ("里番", "裏番", "泡面番", "泡麵番", "番剧", "番劇")


def _folder_for(title: str, author: str, genre: str) -> str:
    """二级文件夹名：系列片用系列名，单支作品用作者名。"""
    g = genre or ""
    series = _safe_name(_series_dir(title), 90)
    # 卡片副标题是「作者 · 时长前 / 19小时前」，尾巴上的时间不能进目录名
    who = _safe_name(_who_only(author), 60)
    if any(k in g for k in _SERIES_GENRES):
        return series or who or "未归类"
    return who or series or "未归类"


def _qkey(quality: str) -> str:
    """清晰度比较键：2160P / 2160p / 1080P60 都各自算一档，空串单独算一档。

    去重以前只看 code，同一部片下过 2160P 之后想补 480P 会被直接挡掉
    （后端回 duplicate，前端按钮也不变），现在两个人一起看。
    """
    q = re.sub(r"[^0-9a-z]", "", str(quality or "").lower())
    return q


def _dl_path(title: str, quality: str, is_hls: bool, author: str = "", genre: str = "", album: str = "", site: str = "") -> Path:
    """三级目录：data/downloads/<视频类型>/<系列名或作者名>/<标题>_<清晰度>.mp4

    系列片（里番 / 泡面番）用「去掉序号后的视频名」当文件夹，同系列的第 1、2 集落一起；
    单支作品（MMD / 3D / 2.5D / AI生成 …）一个作者一个文件夹，用作者名。
    外链（site 非空）统一按来源网站归到大文件夹：单视频直接放 <类型>/<网站>/，
    真正的合集才在下面再套一层 <合集名>/。
    """
    name = _safe_name(title or "video") or "video"
    if quality:
        name += f"_{quality.replace('P', 'p')}"
    name += ".ts" if is_hls else ".mp4"
    kind = _safe_name(genre, 40) or "未分类"
    if site:
        base = DATA_DIR / "downloads" / kind / _safe_name(site, 40)
        _al = _safe_name(album, 80)
        if _al:
            base = base / _al
        return base / name
    folder = _safe_name(album, 80) if album else _folder_for(title, author, genre)
    return DATA_DIR / "downloads" / kind / folder / name


def _pl_group_key(rec: dict) -> str:
    """同一条网页播放清单的稳定分组键。"""
    pid = str(rec.get("playlist_id") or "").strip()
    if pid:
        return "p:" + pid
    title = str(rec.get("playlist_title") or "").strip()
    return ("t:" + title) if title else ""


def _pl_generic_name(name: str) -> bool:
    """旧版外链留下的「视频 408954」这类无语义文件夹名，不当成用户命名。"""
    return bool(re.fullmatch(r"视频[\s_\-]*\d+", str(name or "").strip()))


def _dl_enqueue(url: str, title: str, quality: str = "", code: str = "", cover: str = "",
                author: str = "", genre: str = "", mode: str = "curl",
                referer: str = "", force: bool = False,
                             tags: list[str] | None = None, album: str = "",
                             playlist_id: str = "", playlist_title: str = "",
                             resume_path: str = "") -> tuple[Path, bool]:
    """登记一条下载任务并塞进队列。

    去重：同一部片（同名文件已存在 / 已在排队或下载中 / 记录里同 code 已有完成文件）
    直接跳过并返回 (path, False)，前端据此提示「已在下载库，跳过」。
    force=True 用于「继续下载」：跳过所有去重，直接重新排队。
    """
    # yt-dlp 交出来的容器统一是 mp4，别因为源地址带 .m3u8 就落成 .ts
    as_hls = ".m3u8" in url.lower() and mode != "ytdlp"
    album = _safe_name(album, 80)
    playlist_id = re.sub(r"[^0-9A-Za-z_-]", "", str(playlist_id or ""))[:40]
    playlist_title = _safe_name(str(playlist_title or ""), 80)
    group_title = ""
    _pl_kinds: dict[str, int] = {}
    if playlist_id or playlist_title:
        # 同一个网页播放清单固定用一个文件夹；用户改过清单文件夹名就继续沿用它。
        # 同清单里各集统一用已有组的类型，避免跨类型时被页面拆成两个合集。
        for old in _state["downloads"]:
            if playlist_id:
                same = str(old.get("playlist_id") or "") == playlist_id
            else:
                same = str(old.get("playlist_title") or "") == playlist_title
            if not same:
                continue
            if not group_title:
                gt = _safe_name(str(old.get("group_title") or old.get("playlist_title") or ""), 80)
                if gt:
                    group_title = gt
            _okind = _genre_label(str(old.get("genre") or ""))
            if _okind and _okind != LINK_GENRE:
                _pl_kinds[_okind] = _pl_kinds.get(_okind, 0) + 1
        if not group_title and playlist_title:
            group_title = playlist_title
        if group_title:
            album = group_title
    _gz = _genre_label(genre)
    if not _gz and _is_bili_url(url):
        _gz = LINK_GENRE
    if _pl_kinds and _gz != LINK_GENRE and not _is_bili_url(url):
        _gz = max(_pl_kinds, key=_pl_kinds.get)
    _site = "bilibili" if _gz == LINK_GENRE and _is_bili_url(url) else ""
    path = _dl_path(title, quality, as_hls, author, _gz, album, site=_site)
    # v504：续传时沿用原记录路径。用户可能改过合集/文件夹名（比如「傲娇好色」），
    # 如果重新按标题算规范路径，会和旧记录变成两条同 code 的任务：旧的停在改名文件夹，
    # 新的在规范文件夹重下一遍。只要旧路径仍在当前 data\downloads 里就继续用它。
    if resume_path:
        try:
            _rp = Path(resume_path)
            if _in_current_dl_root(_rp) and _rp.name:
                path = _rp
        except OSError:
            pass
    path.parent.mkdir(parents=True, exist_ok=True)
    prog = _progress.get(str(path))
    # 之前失败留下的占位（几十~几百字节的 m3u8）不算「已下载」，删掉重下
    if path.exists() and (path.stat().st_size <= 1024 or _is_playlist(path)):
        path.unlink(missing_ok=True)
    # 记录里已经有同一条路径（文件已被手工删掉/下载失败留下）就别再塞新记录
    same = [x for x in _state["downloads"] if x.get("path") == str(path)]
    if len(same) > 1:
        _state["downloads"] = [x for x in _state["downloads"] if x.get("path") != str(path)]
        _state["downloads"].insert(0, same[0])
    if not force:
        if path.exists() or (prog and prog.get("status") in ("queued", "downloading")):
            _r = next((x for x in _state["downloads"] if x.get("path") == str(path)), None)
            if _r is not None and (playlist_id or playlist_title):
                _changed = False
                for _k, _v in (("playlist_id", playlist_id), ("playlist_title", playlist_title),
                               ("group_title", group_title)):
                    if _v and not _r.get(_k):
                        _r[_k] = _v
                        _changed = True
                if _changed:
                    save_state()
            _auto_tag_colls_for(str(path), (_r or {}).get("tags") or tags or [])
            _dup_st = (prog or {}).get("status")
            if path.exists() and _dup_st in (None, "done"):
                _auto_collect_download(str(path))
            return path, False
        # 记录里同 code **同清晰度**已有能播的文件才算重复。
        # 别的清晰度下过不挡：同一部片可以同时留 2160P 和 480P（用户会按场合挑）。
        if code:
            qk = _qkey(quality)
            for d in _state["downloads"]:
                old = Path(d["path"])
                if d.get("code") != code:
                    continue
                if _qkey(d.get("quality")) != qk:
                    continue
                # 同一部片已经在排队/下载中（哪怕清晰度不同、落盘名字不同）就别再排一份，
                # 否则文件还在写的时候 old.exists() 是 False，会漏过去多下一份
                op = _progress.get(str(old)) or {}
                if op.get("status") in ("queued", "downloading"):
                    if playlist_id or playlist_title:
                        _changed = False
                        for _k, _v in (("playlist_id", playlist_id), ("playlist_title", playlist_title),
                                       ("group_title", group_title)):
                            if _v and not d.get(_k):
                                d[_k] = _v
                                _changed = True
                        if _changed:
                            save_state()
                    _auto_tag_colls_for(str(old), d.get("tags") or tags or [])
                    return old, False
                if old.exists():
                    if old.stat().st_size <= 1024 or _is_playlist(old):
                        old.unlink(missing_ok=True)
                        _state["downloads"].remove(d)
                        continue
                    if _video_ok(old) is False:
                        # 上一次下的是残档：删掉记录让这次重下，别让坏文件挡住
                        old.unlink(missing_ok=True)
                        _progress.pop(str(old), None)
                        _state["downloads"].remove(d)
                        continue
                    if playlist_id or playlist_title:
                        _changed = False
                        for _k, _v in (("playlist_id", playlist_id), ("playlist_title", playlist_title),
                                       ("group_title", group_title)):
                            if _v and not d.get(_k):
                                d[_k] = _v
                                _changed = True
                        if _changed:
                            save_state()
                    _auto_tag_colls_for(str(old), d.get("tags") or tags or [])
                    _auto_collect_download(str(old))
                    return old, False
    _dl_pause.discard(str(path))
    _dl_cancel.discard(str(path))
    _dl_jobs[str(path)] = {"mode": mode, "referer": referer, "title": title,
                           "url": url, "quality": quality, "code": code}
    _progress[str(path)] = {"total": 0, "written": 0, "status": "queued"}
    rec = next((x for x in _state["downloads"] if x.get("path") == str(path)), None)
    if rec is not None:
        # 继续下载：沿用原记录，只把状态和来源刷一下
        rec.update({"status": "queued", "src": url, "kind": "hls" if as_hls else "mp4",
                    "mode": mode, "referer": referer})
        if _gz:
            rec["genre"] = _gz
        if tags:
            rec["tags"] = list(dict.fromkeys(str(t) for t in tags if str(t).strip()))
            rec.setdefault("tags_orig", list(rec["tags"]))
        if album:
            rec["subalbum"] = album
        if playlist_id:
            rec["playlist_id"] = playlist_id
        if playlist_title:
            rec["playlist_title"] = playlist_title
        if group_title:
            rec["group_title"] = group_title
    else:
        rec = {"name": path.name, "path": str(path), "status": "queued",
               "kind": "hls" if as_hls else "mp4",
               "code": code, "quality": quality, "cover": cover,
               "author": _who_only(author) or path.parent.name,
               "genre": _gz, "src": url,
               "mode": mode, "referer": referer,
               "title": title or path.stem,
               "tags": list(dict.fromkeys(str(t) for t in (tags or []) if str(t).strip())),
               "tags_orig": list(dict.fromkeys(str(t) for t in (tags or []) if str(t).strip())),
               **({"playlist_id": playlist_id} if playlist_id else {}),
               **({"playlist_title": playlist_title} if playlist_title else {}),
               **({"group_title": group_title} if group_title else {}),
               **({"subalbum": album} if album else {})}
        _state["downloads"].insert(0, rec)
    # 下载时按这条视频的所有标签自动建标签合集，并让它凭标签自动进入这些合集
    _auto_tag_colls_for(str(path), (rec or {}).get("tags") or tags or [])
    save_state()
    _dl_queue.put_nowait((url, path))
    _dl_start_worker()
    return path, True


def _ffmpeg() -> str | None:
    """找一个能用的 ffmpeg：环境变量 HAN1ME_FFMPEG > 包内 tools/ > PATH > C:\ffmpeg\bin。"""
    packed = APP_DIR / "tools" / "ffmpeg.exe"
    if packed.is_file():
        return str(packed)
    got = shutil.which("ffmpeg")
    if got:
        return got
    for cand in (APP_DIR / "tools" / "ffmpeg.exe",
                 Path(r"C:\ffmpeg\bin\ffmpeg.exe")):
        if cand.is_file():
            return str(cand)
    return None


def _ffprobe() -> str | None:
    """ffprobe 跟 ffmpeg 一对：包内 tools/ 优先，其次 PATH，再按 ffmpeg 同目录猜。"""
    packed = APP_DIR / "tools" / "ffprobe.exe"
    if packed.is_file():
        return str(packed)
    got = shutil.which("ffprobe")
    if got:
        return got
    exe = _ffmpeg()
    if exe:
        guess = Path(exe).with_name("ffprobe.exe")
        if guess.is_file():
            return str(guess)
        if "ffmpeg" in Path(exe).name:
            swapped = Path(str(exe).replace("ffmpeg", "ffprobe"))
            if swapped.is_file():
                return str(swapped)
    return None


def _ytdlp() -> str | None:
    """找一个能用的 yt-dlp：包内 tools/ 优先，其次 PATH，最后开发机那几份。"""
    packed = APP_DIR / "tools" / "yt-dlp.exe"
    if packed.is_file():
        return str(packed)
    got = shutil.which("yt-dlp")
    if got:
        return got
    for cand in (APP_DIR.parent / "_hsex" / "bin" / "yt-dlp.exe",
                 APP_DIR / "yt-dlp.exe"):
        if cand.is_file():
            return str(cand)
    return None


# yt-dlp 的进度行。HLS 原生下载器不报 total_bytes（打出来是 NA），所以额外要
# 估算总长和分片序号/总数：分片计数是准的，拿它当进度比字节估算稳得多。
_YTDLP_PROG = ("dl|%(progress.downloaded_bytes)s|%(progress.total_bytes)s"
               "|%(progress.total_bytes_estimate)s|%(progress.fragment_index)s"
               "|%(progress.fragment_count)s")


def _ytdlp_env() -> dict:
    """yt-dlp 是 python 打包的，给它的 stderr 也锁成 UTF-8，不然 Windows 报错会变乱码。"""
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    return env


def _as_int(value) -> int:
    try:
        return max(0, int(float(value)))
    except Exception:
        return 0


def _container_of(path: Path) -> str:
    """看真容器名（扩展名不可信：yt-dlp 有时把 TS 直接叫 .mp4）。"""
    probe = _ffprobe()
    if not probe:
        return ""
    try:
        r = subprocess.run(
            [probe, "-v", "error", "-show_entries", "format=format_name",
             "-of", "default=nw=1:nk=1", str(path)],
            capture_output=True, timeout=60, creationflags=_NO_WIN)
        return r.stdout.decode("utf-8", "replace").strip().lower()
    except Exception:
        return ""


def _container_label(fmt: str) -> str:
    """ffprobe 的 format_name（可能是 `mov,mp4,m4a,3gp,3g2,mj2` 这种一长串）→ 给人看的短名。"""
    f = (fmt or "").lower()
    if not f:
        return ""
    if "mpegts" in f:
        return "MPEG-TS"
    if "webm" in f and "matroska" not in f:
        return "WEBM"
    if "matroska" in f:
        return "MKV"
    if "mp4" in f or f.startswith("mov"):
        return "MP4"
    if "flv" in f:
        return "FLV"
    if "avi" in f:
        return "AVI"
    return f.split(",")[0].upper()


_VID_EXT = (".mp4", ".mkv", ".webm", ".flv", ".mov", ".m4v")
_AUD_EXT = (".m4a", ".aac", ".opus", ".mp3", ".ogg", ".wav")


def _has_audio(path: Path) -> bool:
    """这个文件里有没有音轨（bilibili 的 DASH 视频流是没有的）。"""
    exe = _ffprobe()
    if not exe:
        return True  # 判断不了就当有，别乱合
    try:
        r = subprocess.run([exe, "-v", "error", "-select_streams", "a",
                            "-show_entries", "stream=index", "-of", "csv=p=0", str(path)],
                           capture_output=True, timeout=60, creationflags=_NO_WIN)
        return bool((r.stdout or b"").strip())
    except Exception:
        return True


def _join_streams(files: list[Path], dest: Path) -> Path:
    """yt-dlp 分成「视频轨 + 音频轨」两个文件时，自己用 ffmpeg 合回去。

    优先拿已经是单文件的那个；都不行就把最大视频轨和最大音频轨合成。
    """
    vids = [p for p in files if p.suffix.lower() in _VID_EXT]
    auds = [p for p in files if p.suffix.lower() in _AUD_EXT]
    cand = max(vids or files, key=lambda p: p.stat().st_size)
    if _has_audio(cand) or not auds:
        return cand
    exe = _ffmpeg()
    if not exe:
        return cand
    aud = max(auds, key=lambda p: p.stat().st_size)
    tmp = dest.with_name(dest.stem + ".joined.mp4")
    try:
        r = subprocess.run(
            [exe, "-y", "-loglevel", "error", "-i", str(cand), "-i", str(aud),
             "-c", "copy", "-movflags", "+faststart", str(tmp)],
            capture_output=True, timeout=3600, creationflags=_NO_WIN)
        if r.returncode == 0 and tmp.is_file() and tmp.stat().st_size > 1024 \
                and _has_audio(tmp):
            _say(f"音视频已合并：{dest.name}")
            return tmp
        _say(f"合成失败 {dest.name}: {r.stderr[:160]!r}")
        tmp.unlink(missing_ok=True)
    except Exception as exc:
        _say(f"合成异常 {dest.name}: {exc!r}")
        tmp.unlink(missing_ok=True)
    return cand


def _drop_sidecars(folder: Path, base: str, keep: Path) -> None:
    """删掉 yt-dlp 剩下的分轨、缩略图原图、json 之类，只留最终那个文件。"""
    keep_has_audio = _has_audio(keep) if keep.is_file() else False
    for p in folder.glob(base + ".*"):
        if p == keep or not p.is_file():
            continue
        if not keep_has_audio and p.suffix.lower() in _AUD_EXT:
            continue          # 成品还是无声的：音频轨留着，别把唯一的音源删了
        if p.suffix.lower() in _VID_EXT + _AUD_EXT + (".part", ".ytdl"):
            try:
                p.unlink()
            except OSError:
                pass


def _to_mp4(src: Path, dest: Path) -> Path:
    """把 yt-dlp 落下来的任意容器原流转成 .mp4（不重编码）。

    浏览器 <video> 放不了 MPEG-TS，哪怕文件已经叫 .mp4 也得按真容器判断。
    转完还要再验一次真容器：以前只认 returncode，一旦转封装悄悄失败（或
    `tmp.replace(dest)` 没落地），盘上就留下一个「叫 .mp4 的 TS」——
    ffprobe 读得出时长，于是被当成下好了，可点开就是黑的、播不了。
    """
    exe = _ffmpeg()
    kind = _container_of(src) if exe else ""
    if src == dest and "mp4" in kind and "mpegts" not in kind:
        return src
    if exe:
        tmp = src.with_name(src.stem + ".remux.mp4")
        # 先按普通转封装来；TS 里的 AAC 有时要 aac_adtstoasc 才能进 MP4，
        # 所以失败了再来一趟带这个 bitstream filter 的。
        tries = [
            [exe, "-y", "-loglevel", "error", "-i", str(src), "-c", "copy",
             "-movflags", "+faststart", str(tmp)],
            [exe, "-y", "-loglevel", "error", "-i", str(src), "-c", "copy",
             "-bsf:a", "aac_adtstoasc", "-movflags", "+faststart", str(tmp)],
        ]
        for cmd in tries:
            try:
                tmp.unlink(missing_ok=True)
                r = subprocess.run(cmd, capture_output=True, timeout=3600,
                                   creationflags=_NO_WIN)
                if r.returncode != 0 or not tmp.is_file() or tmp.stat().st_size <= 1024:
                    _say(f"转 MP4 失败 {src.name}: {r.stderr[:160]!r}")
                    continue
                if "mpegts" in _container_of(tmp):
                    _say(f"转出来的还是 TS {src.name}，再试一次")
                    continue
                if src != dest:
                    src.unlink(missing_ok=True)
                tmp.replace(dest)
                return dest
            except Exception as exc:
                _say(f"转 MP4 异常 {src.name}: {exc!r}")
        tmp.unlink(missing_ok=True)
    if src != dest:
        try:
            src.replace(dest)
        except OSError:
            return src
    return dest


async def _download_ytdlp(url: str, path: Path, referer: str = "",
                          extra=None, key: str = "") -> Path:
    """调 yt-dlp 下任意站点（1700+ 个提取器），进度从 --progress-template 读。"""
    if "v.hersav.me" in url:
        await asyncio.to_thread(_hersav_download, path, url, referer, key)
        return path
    exe = _ytdlp()
    if not exe:
        raise RuntimeError("没找到 yt-dlp.exe（便携包里的 tools\\yt-dlp.exe）")
    key = key or str(path)
    stem = str(path.with_suffix(""))
    # bilibili / youtube 这类站是「音视频分离」的：只有 ffmpeg 在位才能合成一个文件，
    # 否则 yt-dlp 会落下 <名字>.f100026.mp4（无声）+ <名字>.f30280.m4a（纯音频）两个。
    ff = _ffmpeg()
    cmd = [exe, "--no-playlist", "--newline", "--no-part", "--no-mtime",
           "--retries", "10", "--fragment-retries", "30",
           "--concurrent-fragments", "8",
           "-f", "bv*+ba/b",
           "--merge-output-format", "mp4",
           "--ffmpeg-location", str(Path(ff).parent) if ff else str(Path(exe).parent),
           "--encoding", "utf-8", "--no-colors",
           "--progress-template", _YTDLP_PROG,
           "-o", stem + ".%(ext)s"]
    if referer:
        cmd += ["--referer", referer]
        parts = referer.split("/")
        if len(parts) >= 3:
            cmd += ["--add-header", "Origin:" + "/".join(parts[:3])]
    host = ""
    try:
        host = urlparse(url).hostname or ""
    except Exception:
        pass
    # 国内站（B站等）直连更快也更稳：走代理反而会被 CDN 拒绝
    cn_host = host and (host.endswith("bilibili.com") or host.endswith("b23.tv")
                        or host.endswith("bilivideo.com") or host.endswith("hdslb.com"))
    # hl365 这类自建播放器的加密 HLS 分发域名都是国内 *.cn（op./as./qw. 前缀），
    # 经 7897 代理会被 CDN 拒绝或时通时断（实测 7 集里 5 集失败），直连全通。
    # 只放行「国内 .cn 的 m3u8 直链」，国外需要代理的站行为不变。
    is_cn_m3u8 = (host or "").endswith(".cn") and url.lower().split("?")[0].endswith(".m3u8")
    if _state["proxy"] and not cn_host and not is_cn_m3u8:
        cmd += ["--proxy", _state["proxy"]]
    cmd += list(extra or []) + [url]
    proc = await asyncio.create_subprocess_exec(
        *cmd, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT, creationflags=_NO_WIN,
        env=_ytdlp_env())
    _dl_procs.setdefault(key, set()).add(proc)
    tail: list[str] = []
    prog = _progress.get(str(path))
    stopped = ""
    try:
        while True:
            why = _stop_why(key)
            if why and not stopped:
                stopped = why
                _dl_kill(key)
                # 子进程被一起杀了管道也就关了；这里还是不指望 EOF，直接跳出去
                break
            try:
                raw = await asyncio.wait_for(proc.stdout.readline(), timeout=1.5)
            except asyncio.TimeoutError:
                continue
            if not raw:
                break
            line = raw.decode("utf-8", "replace").strip()
            if not line:
                continue
            if line.startswith("dl|"):
                bits = line.split("|")
                if len(bits) >= 3 and prog is not None:
                    got, total = _as_int(bits[1]), _as_int(bits[2])
                    fi = _as_int(bits[4]) if len(bits) > 4 else 0
                    fc = _as_int(bits[5]) if len(bits) > 5 else 0
                    if got:
                        prog["written"] = got
                    if total:
                        prog["total"] = total
                    # HLS 原生下载器不报 total_bytes（NA），只能靠分片计数。分片号是
                    # 准的，直接用；字节数只用来算速度，别拿估算总长当分母（会跳）。
                    if fc and fi <= fc:
                        prog["frag_done"] = fi
                        prog["frag_total"] = fc
                continue
            tail.append(line)
            if len(tail) > 40:
                tail.pop(0)
        try:
            rc = await asyncio.wait_for(proc.wait(), timeout=8)
        except asyncio.TimeoutError:
            # 管道上还有别的持有者时 wait 可能不返回，别让 worker 一直吊着
            rc = -1
    finally:
        _dl_procs.get(key, set()).discard(proc)
    if stopped:
        raise _DlStop(stopped)
    if rc != 0:
        why = " / ".join([x for x in tail if x][-6:])[:300]
        raise RuntimeError(f"yt-dlp 退出 {rc}：{why or '没有输出'}")
    folder = path.parent
    base = Path(stem).name
    got_files = [p for p in folder.glob(base + ".*")
                 if p.is_file() and p.suffix.lower() not in (".part", ".ytdl")
                 and p.stat().st_size > 0]
    if not got_files:
        raise RuntimeError("yt-dlp 跑完了但没看到输出文件")
    src = await asyncio.to_thread(_join_streams, got_files, path)
    out = await asyncio.to_thread(_to_mp4, src, path)
    await asyncio.to_thread(_drop_sidecars, folder, base, out)
    return out


_SURRIT_UUID = re.compile(
    r"c\\*\.surrit\\*\.com\\*/"
    r"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})", re.I)

def _b36(n: int) -> str:
    chars = "0123456789abcdefghijklmnopqrstuvwxyz"
    out = ""
    while True:
        n, r = divmod(n, 36)
        out = chars[r] + out
        if not n:
            return out


def _missav_packed_uuid(html: str) -> str:
    """新页面把 m3u8 塞进 packer 混淆块，明文正则认不出来；这里解块拿 uuid。

    块形如 eval(function(p,a,c,k,e,d){...}('...',N,N,'k1|k2|...'.split('|'),0,{})
    按 base36 token 还原后就是 source='https://c.surrit.com/<uuid>/playlist.m3u8'。
    """
    text = (html or "").replace("\\'", "'")
    try:
        pat = re.compile(
            r"return p\}.*?\('((?:[^'\\]|\\.)*)',\s*(\d+),\s*(\d+),\s*'([^']*)'\.split", re.S)
        m = pat.search(text)
        if not m:
            return ""
        packed, base, count, keys = m.group(1), int(m.group(2)), int(m.group(3)), m.group(4).split("|")
        table = {}
        for i in range(count - 1, -1, -1):
            table[_b36(i)] = keys[i] if i < len(keys) else _b36(i)
        out = packed
        for token in sorted(table, key=len, reverse=True):
            value = table[token]
            if value and value != token:
                out = re.sub(r"(?<![A-Za-z0-9_$])" + re.escape(token)
                             + r"(?![A-Za-z0-9_$])", value, out)
        hit = re.search(r"surrit\.com/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}"
                        r"-[0-9a-f]{4}-[0-9a-f]{12})", out, re.I)
        return hit.group(1) if hit else ""
    except Exception:
        return ""



def _is_missav(url: str) -> bool:
    return "missav." in (url or "").lower()


def _is_missav321(url: str) -> bool:
    """missav321.net 是另一套站：页面 fetch /private-test/<番号>/play 才给真源。"""
    try:
        host = (urlparse(url).hostname or "").lower()
    except Exception:
        return False
    return host == "missav321.net" or host.endswith(".missav321.net")


def _missav321_source(url: str) -> tuple[str, str]:
    """抓 /private-test/<番号>/play 的 playlist，挑一个真能出 #EXTM3U 的 m3u8。

    页面里的 packer 混淆块解出来的 surrit uuid 是废的（直连 403、jmpres 跳图片），
    浏览器实际播的是这个接口吐的 vckeepw / hersav 等地址。标题从页面 <title> 取。
    """
    try:
        parts = urlparse(url)
    except Exception:
        raise RuntimeError("链接格式不对")
    host = parts.netloc or "www.missav321.net"
    base = "https://" + host
    code = parts.path.strip("/").split("/")[-1]
    if not code:
        raise RuntimeError("链接里没有番号")

    def grab(target: str, extra=None) -> str:
        args = ["-A", UA, "-e", url, "--max-time", "25"]
        if extra:
            args += extra
        r = _curl(args + [target], 45)
        return r.stdout.decode("utf-8", "replace")

    # 标题：页面 <title> 形如「AVOP-069 100人x中出上原亚衣 - MissAV | 免费高清AV在线看」
    html = grab(url)
    title = ""
    m = re.search(r"<title>([^<]*)</title>", html, re.I)
    if m:
        title = re.sub(r"\s*[-|]\s*MissAV.*$", "", m.group(1), flags=re.I)
    title = title or code
    title = re.sub(r"[\\/:*?\"<>|!%^&()\[\];,]", " ", title)
    title = re.sub(r"\s+", " ", title).strip(" .-")[:90]

    # 真源：play 接口的 playlist
    api = base + "/private-test/" + quote(code, safe="") + "/play"
    body = grab(api, ["-H", "Accept: application/json"])
    cands = []
    try:
        data = json.loads(body)
        for x in (data.get("playlist") or []):
            u = x.get("url", "")
            if u and ("m3u8" in u.lower() or x.get("urlType") == "m3u8"):
                cands.append(u)
    except Exception:
        pass
    if not cands:
        cands = re.findall(r'"url"\s*:\s*"(https?://[^"]+\.m3u8[^"]*)"', body)
    if not cands:
        raise RuntimeError("play 接口没吐出 m3u8（页面改版或番号不存在）")

    # 先验证再挑：hersav 那个 yt-dlp 取不到；跳 tip9527.jpg 的是诱饵
    fallback = ""
    # hersav 是浏览器里真正能播的源（.jpeg 分片），优先它；其余地址大多跳诱饵图片。
    for u in cands:
        if "hersav" in u.lower():
            return u, title or code
    for u in cands:
        if not fallback:
            fallback = u
        txt = grab(u)
        if "#EXTM3U" in txt and "tip9527" not in txt and "piccdn" not in txt:
            return u, title or code
    if fallback:
        return fallback, title or code
    return cands[0], title or code



def _surrit_pick_variant(master_url: str, page_url: str = "https://missav.live/") -> str:
    """surrit 的 master 里最高码率那档经常是空播单或诱饵 HTML。

    逐档读一遍子 m3u8：只认开头 #EXTM3U 且至少有 1 个非注释行的真播单，
    按 master 里的 BANDWIDTH 从高到低挑第一个能用的。全挂了就原样返回 master
    （让 yt-dlp 自己报错，至少错误信息保留）。
    """
    def grab(target: str) -> str:
        for use_proxy in (True, False):
            args = ["-A", UA, "-e", page_url, "--max-time", "25"]
            if use_proxy and _state["proxy"]:
                args += ["-x", _state["proxy"]]
            r = _curl(args + [target], 45)
            txt = r.stdout.decode("utf-8", "replace")
            if txt:
                return txt
        return ""

    try:
        body = grab(master_url)
    except Exception:
        return master_url
    if not body or not body.lstrip().startswith("#EXTM3U"):
        return master_url
    variants: list[tuple[int, str]] = []
    bw = 0
    base = master_url.rsplit("/", 1)[0] + "/"
    for line in body.splitlines():
        line = line.strip()
        if line.startswith("#EXT-X-STREAM-INF"):
            m = re.search(r"BANDWIDTH=(\d+)", line, re.I)
            bw = int(m.group(1)) if m else 0
        elif line and not line.startswith("#"):
            url = line if line.lower().startswith("http") else base + line
            variants.append((bw, url))
            bw = 0
    variants.sort(key=lambda x: x[0], reverse=True)
    for _bw, url in variants:
        try:
            txt = grab(url)
        except Exception:
            continue
        if not txt.lstrip().startswith("#EXTM3U"):
            continue
        if any(x.strip() and not x.startswith("#") for x in txt.splitlines()):
            return url
    return master_url


def _missav_source(url: str) -> tuple[str, str]:
    """missav 详情页被 Cloudflare 拦，先借 microlink 拿渲染后的 DOM 再取 uuid。

    返回 (playlist.m3u8, 标题)。microlink 不通时退 r.jina.ai 的 markdown 版。
    """
    def grab(target: str) -> str:
        for use_proxy in (True, False):
            args = ["-A", UA, "--max-time", "90"]
            if use_proxy and _state["proxy"]:
                args += ["-x", _state["proxy"]]
            r = _curl(args + [target], 120)
            body = r.stdout.decode("utf-8", "replace")
            if r.returncode == 0 and len(body) > 400:
                return body
        return ""

    esc = quote(url, safe="")
    html = grab("https://api.microlink.io/?url=" + esc
                + "&meta=false&data.html.selector=body&data.html.type=html")
    hit = _SURRIT_UUID.search(html or "")
    # 新页面把 m3u8 藏在 packer 混淆块里，明文正则认不出来。
    # 必须在 microlink 的 HTML 上先解一次：jina 返回的是 markdown，
    # 里面没有混淆块，若等 html 被 jina 覆盖再解就什么也拿不到了。
    packed_id = _missav_packed_uuid(html or "")
    if not hit and not packed_id:
        jina_html = grab("https://r.jina.ai/" + url)
        hit = _SURRIT_UUID.search(jina_html or "")
        if not hit:
            packed_id = _missav_packed_uuid(jina_html or "")
        if hit or packed_id:
            html = jina_html  # 只有确实从 jina 拿到源才覆盖，否则保住 microlink 的标题
    if not hit and packed_id:
        class _PackedHit:
            def group(self, n):
                return packed_id
        hit = _PackedHit()
    if not hit:
        raise RuntimeError("没找到视频 uuid（页面被拦、不是详情页，或番号不存在）")
    flat = (html or "").replace("\\n", " ").replace('\\"', '"').replace("\\/", "/")
    title = ""
    m = re.search(r"<h1[^>]*>(.*?)</h1>", flat, re.S | re.I)
    if m:
        title = m.group(1)
    if not title:
        m = re.search(r"<title>([^<]*)</title>", flat, re.I)
        if m:
            title = m.group(1)
    title = re.sub(r"<[^>]+>", " ", title or "")
    for a, b in (("&amp;", "&"), ("&quot;", '"'), ("&#0?39;", "'"),
                 ("&lt;", "<"), ("&gt;", ">")):
        title = re.sub(a, b, title)
    title = re.sub(r"\s*-\s*missav.*$", "", title, flags=re.I)
    title = re.sub(r"[\\/:*?\"<>|!%^&()\[\];,]", " ", title)
    title = re.sub(r"\s+", " ", title).strip(" .-")[:90]
    src = "https://c.surrit.com/" + hit.group(1) + "/playlist.m3u8"
    src = _surrit_pick_variant(src, url)
    return src, title or "missav"


async def _ytdlp_meta(url: str, referer: str = "") -> tuple[str, str]:
    """问 yt-dlp 要「标题 + 封面地址」（拿不到就空着，标题退域名+时间戳）。"""
    exe = _ytdlp()
    if not exe:
        return "", ""
    cmd = [exe, "--no-playlist", "--skip-download", "--no-warnings",
           "--encoding", "utf-8", "--no-colors",
           "--print", "%(title)s", "--print", "%(thumbnail)s",
           "--socket-timeout", "20"]
    if referer:
        cmd += ["--referer", referer]
    if _state["proxy"]:
        cmd += ["--proxy", _state["proxy"]]
    cmd += [url]
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, creationflags=_NO_WIN,
            env=_ytdlp_env())
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=120)
    except Exception:
        return "", ""
    lines = [x.strip() for x in (out or b"").decode("utf-8", "replace").splitlines()]
    title = lines[0][:160] if lines else ""
    thumb = ""
    for line in lines[1:]:
        if line.startswith("http"):
            thumb = line
            break
    return title, thumb


def _remux_ts(path: Path) -> Path | None:
    """把 HLS 拼出来的 .ts 原流转封装成 .mp4（不重编码，几秒完成）。

    浏览器 <video> 放不了 MPEG-TS，转成 MP4 才能就地播放/拖动进度。
    """
    exe = _ffmpeg()
    if not exe or path.suffix.lower() != ".ts":
        return None
    out = path.with_suffix(".mp4")
    try:
        r = subprocess.run(
            [exe, "-y", "-loglevel", "error", "-i", str(path), "-c", "copy",
             "-bsf:a", "aac_adtstoasc", "-movflags", "+faststart", str(out)],
            capture_output=True, timeout=1800)
        if r.returncode == 0 and out.is_file() and out.stat().st_size > 65536:
            try:
                path.unlink()
            except OSError:
                pass
            return out
        _say(f"转封装失败 {path.name}: {r.stderr[:160]!r}")
    except Exception as exc:
        _say(f"转封装异常 {path.name}: {exc!r}")
    try:
        if out.is_file():
            out.unlink()
    except OSError:
        pass
    return None


# 并发下载：worker 常驻一批，真正「同时在跑几条」由 _state["dl_conc"] 卡住，
# 所以在设置里改数字立刻生效（不用重启，也不用重建队列）。
_DL_MAX_CONC = 8
_dl_pool: dict[str, Any] = {"active": 0, "workers": []}


def _dl_start_worker() -> None:
    global _dl_worker
    workers = _dl_pool["workers"]
    for w in list(workers):
        if w.done():
            try:
                workers.remove(w)
            except ValueError:
                pass
    while len(workers) < _DL_MAX_CONC:
        workers.append(asyncio.create_task(_dl_worker_loop()))
    _dl_worker = workers[0] if workers else None


async def _dl_worker_loop() -> None:
    while True:
        url, path = await _dl_queue.get()
        job = _dl_jobs.get(str(path)) or {}
        key = str(path)
        # 先排队等一个空闲名额：同时在下的条数由设置里的 dl_conc 决定。
        # 等的时候被取消 / 暂停就直接放行，下面那两个分支各自收拾干净。
        while _dl_pool["active"] >= max(1, int(_state.get("dl_conc") or 3)):
            if _stop_why(key) in ("cancelled", "paused"):
                break
            await asyncio.sleep(0.4)
        _dl_pool["active"] += 1
        try:
            why0 = _stop_why(key)
            if why0 == "cancelled":
                _drop_after_kill(path)
                _progress.pop(key, None)
                _dl_jobs.pop(key, None)
                _state["downloads"] = [x for x in _state["downloads"]
                                       if x.get("path") != key]
                save_state()
                continue
            if why0 == "paused":
                # 还在排队就被暂停了：状态已经是 paused，别再起下载
                continue
            _progress[key] = {"total": 0, "written": 0, "status": "downloading",
                              "started": time.time()}
            is_hls = ".m3u8" in url.lower()
            if job.get("mode") == "ytdlp":
                # 万能下载器：hsex / missav / bilibili / youtube … 全交给 yt-dlp
                out = await _download_ytdlp(url, path, str(job.get("referer") or ""), key=key)
                if out != path:
                    moved = _progress.pop(str(path), None)
                    if moved:
                        _progress[str(out)] = moved
                    for rec in _state["downloads"]:
                        if rec.get("path") == str(path):
                            rec["path"] = str(out)
                            rec["name"] = out.name
                            break
                    path = out
                    key = str(out)
                    save_state()
                try:
                    size = max(1, path.stat().st_size)
                except OSError:
                    size = max(1, int((_progress.get(str(path)) or {}).get("written") or 1))
                _progress[str(path)] = {"total": size, "written": size,
                                        "status": "done"}
                _auto_collect_download(str(path))
                continue
            ref = str(job.get("referer") or "")
            await (_download_hls(url, path, ref, key) if is_hls
                   else _download_mp4(url, path, ref, key))
            if not is_hls:
                # 层幕校验：字节数对上 + 读得出时长，两条都过才算下完。
                # CDN 常在 80% 处直接停住，moov 在文件头所以时长照样读得出来，
                # 只靠 _video_ok 会把 42% 的半成品留在库里当成功。
                pg = _progress.get(key) or {}
                want = int(pg.get("expect") or 0)
                if not want:
                    got0 = int(pg.get("written") or 0)
                    tot0 = int(pg.get("total") or 0)
                    want = tot0 if tot0 > got0 * 2 else 0
                okv = await asyncio.to_thread(_video_ok, path, want)
                if okv is False:
                    try:
                        got = path.stat().st_size if path.exists() else 0
                    except OSError:
                        got = 0
                    try:
                        if path.exists():
                            path.unlink()
                    except OSError:
                        pass
                    if want and got < want - max(4096, want // 200):
                        msg = (f"只下到 {got / 1048576:.1f} MB / {want / 1048576:.1f} MB，"
                               "源在中间就断了，已经删掉，重下或换个清晰度")
                    else:
                        msg = "下回来的文件不完整（读不出时长），已经删掉，重下试试"
                    _progress[key] = {"total": 0, "written": 0, "status": "failed",
                                      "error": msg}
                    _say(f"文件不完整 {path.name}（{got}/{want}）")
                    continue
            # 下完了：分片已经拼成成品，临时件别再留在盘上（一部片 40+ 个
            # .pN 文件堆在目录里，看着像没下完，还白占几百 MB）。
            # 注意只能清分片，不能连成品一起删。
            _drop_parts_only(path)
            _drop_junk_loose(path)
            if not is_hls:
                # 直链也有给 TS 的（服务器回 video/mp2t，或者干脆叫 .mp4）。
                # 字节数对、时长也读得出来，但 <video> 放不了 MPEG-TS ——
                # 用户看到的就是「已完成却播不了」。这里按真容器判一次，
                # 是 TS 就地转封装（不重编码、不重下）。
                _kind = await asyncio.to_thread(_container_of, path)
                if "mpegts" in _kind:
                    _say(f"这条直链给的是 TS，转成 MP4：{path.name}")
                    path = await asyncio.to_thread(_to_mp4, path, path)
                    key = str(path)
                    save_state()
            if is_hls:
                # HLS 拼出来的是 MPEG-TS，转成 MP4 才能在应用里直接播/拖进度
                out = await asyncio.to_thread(_remux_ts, path)
                if out:
                    old = _progress.pop(str(path), None)
                    if old:
                        _progress[str(out)] = old
                    for d in _state["downloads"]:
                        if d.get("path") == str(path):
                            d["path"] = str(out)
                            d["name"] = out.name
                            break
                    path = out
                    key = str(out)
                    save_state()
            _auto_collect_download(str(path))
        except _DlStop as stop:
            # 暂停 / 取消：不算失败，别写 error、别删已经下好的分片
            if stop.why == "cancelled":
                _drop_after_kill(path)
                _progress.pop(key, None)
                _state["downloads"] = [x for x in _state["downloads"]
                                       if x.get("path") != key]
                save_state()
                _say(f"已取消 {path.name}")
            else:
                prog = _progress.get(key) or {}
                _progress[key] = {"total": prog.get("total", 0),
                                  "written": prog.get("written", 0),
                                  "status": "paused",
                                  "started": prog.get("started")}
                _say(f"已暂停 {path.name}")
        except Exception as exc:
            # 直链票据过期：同一条链永远是 410 / 143 字节占位，重试一百次也一样。
            # 这里用记录里的 code 换一条新链，把已经下好的分片接上重来一次。
            code0 = str(job.get("code") or "")
            if (code0 and not job.get("refreshed")
                    and (_src_expired(url) or "410" in str(exc) or "只回了" in str(exc))):
                job["refreshed"] = True
                fresh = await asyncio.to_thread(
                    _refresh_src, code0, str(job.get("quality") or ""))
                if fresh and str(fresh.get("url") or "").startswith("http"):
                    d = _dl_find(key)
                    if d is not None:
                        d["src"] = str(fresh.get("url"))
                        if str(fresh.get("quality") or ""):
                            d["quality"] = str(fresh.get("quality"))
                        save_state()
                    pg = _progress.get(key) or {}
                    _progress.pop(key, None)
                    _dl_pause.discard(key)
                    _dl_cancel.discard(key)
                    if _dl_resume_one(key):
                        _say(f"直链过期，换新链接着下：{path.name}")
                        continue
                    _progress[key] = {"total": pg.get("total", 0),
                                      "written": pg.get("written", 0), "status": "queued"}
            _say(f"下载失败 {path.name}: {exc!r}")
            _progress[key] = {"total": 0, "written": 0, "status": "failed",
                              "error": str(exc)[:200]}
            try:
                if path.exists():
                    path.unlink()
            except OSError:
                pass
        finally:
            _dl_pool["active"] = max(0, int(_dl_pool["active"]) - 1)
            _dl_kill(key)
            _dl_procs.pop(key, None)
            _dl_pause.discard(key)
            _dl_cancel.discard(key)
            _dl_jobs.pop(key, None)
            _dl_jobs.pop(str(path), None)
            _dl_queue.task_done()


@app.post("/api/download")
async def download(body: dict[str, Any]):
    url = body.get("url", "")
    if not url.startswith("http"):
        raise HTTPException(400, "无效地址")
    cover = str(body.get("cover") or "").strip()
    if not cover and _is_bili_url(url):
        # 列表里的原始封面优先由前端直接带回；没带时从原视频页补，绝不拿本地帧去搜同名片。
        try:
            cover = await _page_image(url) or ""
        except Exception:
            cover = ""
    path, enqueued = _dl_enqueue(url, body.get("title", "video"), body.get("quality", ""),
                                 str(body.get("code") or ""), cover,
                                 str(body.get("author") or ""), str(body.get("genre") or ""),
                                 mode=str(body.get("mode") or "curl"),
                                 referer=str(body.get("referer") or ""),
                                 tags=body.get("tags") if isinstance(body.get("tags"), list) else None,
                                 album=str(body.get("album") or ""),
                                 playlist_id=str(body.get("playlist_id") or body.get("playlistId") or ""),
                                 playlist_title=str(body.get("playlist_title") or body.get("playlistTitle") or ""))
    return {"ok": True, "path": str(path), "enqueued": enqueued,
            "duplicate": not enqueued}


def _pick_source(sources: list[dict[str, str]], want: str) -> dict[str, str] | None:
    """按清晰度挑片源；want 为空取最高，对不上取「最接近」的一档。

    parse_video 已按分辨率降序，所以 sources[0] 就是最高。
    指定了 want 却没有这一档时，宁可给相邻的一档（比如要 480P 只有 720P/2160P 就给 720P），
    也别悄悄塞一份 2160P 下去——批量的几十部片子里常有缺档的。
    """
    if not sources:
        return None
    want = re.sub(r"\D", "", want or "")
    if want:
        for s in sources:
            if re.sub(r"\D", "", s.get("quality", "")) == want:
                return s
        try:
            w = int(want)
        except ValueError:
            return sources[0]
        best: dict[str, str] | None = None
        best_d = None
        for s in sources:
            q = re.sub(r"\D", "", s.get("quality", ""))
            if not q:
                continue
            try:
                d = abs(int(q) - w)
            except ValueError:
                continue
            # 距离相同时偏向更高的一档（降序列表里先遇到的即更高）
            if best_d is None or d < best_d:
                best, best_d = s, d
        if best is not None:
            return best
    return sources[0]


LINK_GENRE = "链接下载"

# yt-dlp 自带提取器覆盖的主站：这些站交给 yt-dlp（它们自己有签名 / 音视频分离逻辑，
# 从页面里抠出来的多半是预览片段）。别的站 yt-dlp 只会走 generic，认不出播放器。
_YTDLP_SITES = ("bilibili.com", "b23.tv", "youtube.com", "youtu.be", "vimeo.com",
                "twitter.com", "x.com", "xvideos.com", "pornhub.com", "hsex.men",
                "hanime1.me", "hanime19.net", "hanime.tv")


_MEDIA_EXT = (".mp4", ".m3u8", ".webm", ".mkv", ".flv", ".ts", ".mov", ".m4v")


def _is_direct_media(url: str) -> bool:
    """粘过来的本身就是媒体直链（不是要解析的网页）：跳过抠源，直接下。"""
    try:
        path = urlparse(url).path.lower()
    except Exception:
        path = url.lower()
    return path.endswith(_MEDIA_EXT)


def _known_site(url: str) -> bool:
    host = _host(url).lower()
    return any(site in host for site in _YTDLP_SITES)


_MEDIA_RE = re.compile(
    r"""https?://[^\s"'<>\\]{6,}?\.(?:mp4|m3u8)(?:\?[^\s"'<>\\]*)?""", re.I)
# 页面里一堆缩略图预览、广告位也是 .mp4，按路径词排掉
_MEDIA_SKIP = ("preview", "/tmb/", "thumbnail", "thumb/", "trailer", "sample",
               "banner", "/ad/", "ads.", "placeholder", "poster")


def _clean_title(raw: str) -> str:
    """把网页标题洗成能当文件名的样子。"""
    t = re.sub(r"<[^>]+>", " ", raw or "")
    for a, b in (("&amp;", "&"), ("&quot;", '"'), ("&#0?39;", "'"),
                 ("&lt;", "<"), ("&gt;", ">"), ("&nbsp;", " ")):
        t = re.sub(a, b, t)
    t = re.sub(r'[\\/:*?"<>|!%^&()\[\];,]', ' ', t)
    t = re.sub(r"\s+", " ", t).strip(" .-")
    return t[:90]


def _scrape_source(url: str) -> tuple[str, str, str]:
    """从页面 HTML 里抠 mp4 / m3u8 直链，返回 (直链, 标题, 封面)。

    yt-dlp 的 generic 提取器对「自己写播放器」的站会直接 Unsupported URL，
    这类页面的正文里其实就写着完整直链（<video src> / JS 变量里），
    抓下来按大小探一下就知道是不是正片，比等 yt-dlp 支持快得多。
    """
    html = _get_text(url, 60)
    title = ""
    m = (re.search(r"""<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)""", html, re.I)
         or re.search(r"""<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']""", html, re.I))
    if m:
        title = m.group(1)
    if not title:
        m = re.search(r"<h1[^>]*>(.*?)</h1>", html, re.S | re.I)
        if m:
            title = m.group(1)
    thumb = ""
    m = (re.search(r"""<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)""", html, re.I)
         or re.search(r"""<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']""", html, re.I))
    if m:
        thumb = m.group(1)
    cands: list[str] = []
    for raw in _MEDIA_RE.findall(html or ""):
        u = raw.replace("\\/", "/").replace("&amp;", "&").strip()
        low = u.lower()
        if any(bad in low for bad in _MEDIA_SKIP):
            continue
        if u not in cands:
            cands.append(u)
    if not cands:
        raise RuntimeError("页面里没有 mp4/m3u8 直链")
    for u in cands[:6]:
        size, _ranges = _probe(u)
        if size >= (1 << 20):
            _say(f"页面直链 {size / 1048576:.1f} MB：{u[:90]}")
            return u, _clean_title(title), thumb
    raise RuntimeError(f"页面里的 {len(cands)} 个直链都不是正片（最大的也就几 MB）")


def _streamit_m3u8_try(u: str, page_url: str) -> bool:
    """探一条 m3u8 是不是真 playlist（GET 前若干字节，HEAD 常被 CDN 掐）。"""
    for use_proxy in (False, True):
        if use_proxy and not _state["proxy"]:
            continue
        args = ["-A", UA, "-sS", "-L", "--max-time", "16",
                "-H", f"Referer: {page_url}"]
        if use_proxy:
            args += ["-x", _state["proxy"]]
        try:
            r = _curl(args + [u], 26)
            body = r.stdout.decode("utf-8", "replace")
        except Exception:
            continue
        head = body.lstrip()
        if head.startswith("#EXTM3U") and len(body) > 200:
            return True
    return False


def _streamit_source(url: str) -> tuple[str, str, str] | None:
    """Streamit 自建播放器页（huangguo04 等）：正片藏在 /api/video/stream 里。

    页面里几十个 <video> 全是 preview.mp4（缩略预览），yt-dlp 只走 generic
    解不出正片。真实源是 fetchStream() 打的 AJAX 接口，返回 playlist[]，
    逐条探一下挑第一条能用的 m3u8 交回给 yt-dlp（它带 referer+proxy 能下）。
    不是 Streamit 页或取不到就返回 None，走原来的兜底流程。
    """
    try:
        html = _get_text(url, 60)
    except Exception:
        return None
    if "StreamitVideoPlyr" not in html and "__STREAMIT_ME_QUERY__" not in html:
        return None
    uid = ""
    m = (re.search(r'videoUid\s*=\s*["\']([^"\']+)', html)
         or re.search(r'__STREAMIT_ME_QUERY__\s*=\s*\{[^}]*["\']videoUid["\']\s*:\s*["\']([^"\']+)', html))
    if m:
        uid = m.group(1).strip()
    if not uid:
        return None
    api = ""
    m = re.search(r'streamApi\s*=\s*["\']([^"\']+)', html)
    if m:
        api = m.group(1).strip()
    if not api:
        api = "/asian/zh-CN/api/video/stream"
    api_url = urljoin(url, api)
    api_url += ("&" if "?" in api_url else "?") + "video_uid=" + quote(uid)

    title = ""
    m = (re.search(r"""<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)""", html, re.I)
         or re.search(r"""<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']""", html, re.I))
    if m:
        title = m.group(1)
    poster = ""
    m = (re.search(r"""<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)""", html, re.I)
         or re.search(r"""<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']""", html, re.I))
    if m:
        poster = m.group(1)

    info = None
    for getter in (lambda: json.loads(_get_ajax(api_url, 30)),):
        try:
            info = getter()
            break
        except Exception:
            pass
    if info is None:
        # _get_ajax 依赖站点挂 X-Requested-With；有的 Streamit 站不认，裸 GET 再试
        try:
            body = _get_text(api_url, 30)
            info = json.loads(body)
        except Exception:
            return None
    pl = info.get("playlist") or []
    if not pl:
        return None
    if not poster:
        poster = str(info.get("poster") or "")
    for item in pl:
        u = str((item or {}).get("url") or "").strip()
        if ".m3u8" not in u.lower():
            continue
        if _streamit_m3u8_try(u, url):
            _say(f"Streamit 取到正片 {u[:90]}")
            return u, _clean_title(title), poster
    return None




def _scrape_dplayer_sources(url: str) -> list[tuple[str, str, str]]:
    """DPlayer 自建播放器页（hl365 等）：从 data-config 的 video 里取正片 m3u8。

    这类站 yt-dlp 只走 generic → Unsupported URL；正片藏在 data-config JSON 的
    video.url（或 video.urls[]），且是 AES-128 加密 HLS，必须交给 yt-dlp 解密。
    这里只负责把每集正片地址 / 标题 / 封面抠出来，一页多集全部返回。
    """
    page = _get_text(url, 60)
    soup = BeautifulSoup(page, "html.parser")
    out: list[tuple[str, str, str]] = []
    seen: set[str] = set()
    for d in soup.select(".dplayer"):
        raw = d.get("data-config") or ""
        if not raw:
            continue
        try:
            cfg = json.loads(raw)
        except Exception:
            continue
        v = cfg.get("video") or {}
        u = str(v.get("url") or "").strip()
        if not u or ".m3u8" not in u.lower():
            for line in (v.get("urls") or []):
                cand = str(line.get("url") or "").strip()
                if cand and ".m3u8" in cand.lower():
                    u = cand
                    break
        if not u or u in seen:
            continue
        # 排掉广告位：video_ads_url / pre_ads / post_ads 都不在 video.url 里，
        # 但有些站把广告塞进 video.urls[]，按配置里的广告地址比对一次。
        ads = {str(cfg.get(k) or "") for k in
               ("video_ads_url", "video_ads_url_h", "backend_video_ads_url",
                "backend_video_ads_url_h")}
        if u in ads:
            continue
        seen.add(u)
        # hl365 的 data-video_title 是 1001 / 2002 这类内部代号，不是片名。
        # 真正的分集标题是播放器前面最近的那个「NO.1 xxx」小标题；取不到才退回属性。
        t = ""
        for _h in d.find_all_previous(["h1", "h2", "h3", "h4", "h5", "h6"]):
            _ht = _clean_title(_h.get_text(" ", strip=True))
            if not _ht:
                continue
            if re.match(r"^NO\.?\s*\d+(?:\s|$)", _ht, re.I):
                t = _ht
            break
        if not t:
            t = str(d.get("data-video_title") or "").strip()
        pic = str(v.get("pic") or "").strip()
        out.append((u, _clean_title(t), pic))
    return out


@app.post("/api/download-link")
async def download_link(body: dict[str, Any]):
    """通用下载：粘任意片子链接（或 missav 番号）就交给 yt-dlp。

    hanime 站内的片走 /api/download（自己拼 m3u8 更快）；这里专治其它站：
    hsex.men、missav、bilibili、youtube … yt-dlp 认识就能下。
    """
    raw = str(body.get("url") or "").strip()
    if not raw:
        raise HTTPException(400, "先粘一个链接进来")
    if not raw.lower().startswith("http"):
        guess = re.sub(r"[^A-Za-z0-9/\-]", "", raw).strip("/")
        if not guess:
            raise HTTPException(400, "链接格式不对")
        if "/" not in guess and re.fullmatch(r"[a-zA-Z]{2,6}-?\d{2,5}", guess):
            guess = "cn/" + guess.lower()
        raw = "https://missav.live/" + guess
    title = str(body.get("title") or "").strip()
    referer = str(body.get("referer") or "").strip()
    cover = str(body.get("cover") or "").strip()
    target = raw
    scraped = False
    skip_meta = False
    srcs: list[tuple[str, str, str]] = []  # DPlayer 多集：(m3u8, 标题, 封面)
    if _is_missav321(raw):
        try:
            target, got = await asyncio.to_thread(_missav321_source, raw)
            referer = referer or raw
            title = title or got
            skip_meta = True  # 标题已从页面拿到，别再拿 m3u8 当网页去问封面
        except Exception as exc:
            raise HTTPException(502, "取源失败：" + str(exc))
    elif _is_missav(raw):
        try:
            target, got = await asyncio.to_thread(_missav_source, raw)
            referer = referer or "https://missav.live/"
            title = title or got
        except Exception as exc:
            raise HTTPException(502, "取源失败：" + str(exc))
    elif _is_direct_media(raw):
        # 本身就是 mp4 / m3u8 直链：不用抓页面，直接排队
        pass
    elif not _known_site(raw):
        # Streamit 自建播放器（huangguo04 等）：正片走 /api/video/stream 接口，
        # 页面里只有 preview 预览，yt-dlp generic 解不出——先把真 m3u8 抠出来。
        try:
            _su, _st, _spic = await asyncio.to_thread(_streamit_source, raw)
            if _su:
                target, title, cover = _su, title or _st, cover or _spic
                referer = referer or raw
                skip_meta = True
        except Exception as exc:
            _say(f"Streamit 取源失败 {raw[:60]}：{exc}")
        # DPlayer 自建播放器（hl365 等）：data-config 里是加密 HLS，
        # 抠出来交给 yt-dlp 解密，常规 _scrape_source 的正则碰不到它。
        try:
            srcs = await asyncio.to_thread(_scrape_dplayer_sources, raw)
        except Exception:
            srcs = []
        if not srcs:
            # yt-dlp 只走 generic 的站：先从页面里抠它自己的直链，抠不到再退 yt-dlp
            try:
                got_url, got_title, got_thumb = await asyncio.to_thread(_scrape_source, raw)
                target, scraped = got_url, True
                title = title or got_title
                cover = cover or got_thumb
                referer = referer or raw
            except Exception as exc:
                _say(f"页面直链没找到 {raw[:70]}：{exc}")
                if not _ytdlp():
                    raise HTTPException(502, "取源失败：" + str(exc)
                                        + "；包里也没有 yt-dlp.exe（tools\\yt-dlp.exe）")
    if not srcs and not scraped and not _is_direct_media(raw) and not _ytdlp():
        raise HTTPException(500, "包里没有 yt-dlp.exe，先把它放进 tools\\")
    bili_meta_target = (not srcs and not scraped and not _is_direct_media(raw)
                        and not skip_meta and _is_bili_url(target))
    if bili_meta_target and (not title or not cover):
        # B 站 view API 偶尔风控，原视频页的 og:image / og:title 仍可直接拿到；
        # 图片对应这个 BV 本身，不使用任何同名搜索。
        try:
            pg_img, pg_title = await asyncio.to_thread(_page_meta_sync, target)
            title = title or pg_title
            cover = cover or pg_img
        except Exception as exc:
            _say(f"B站原页封面获取失败 {raw[:70]}：{exc}")
    if bili_meta_target and not title:
        try:
            title = await asyncio.to_thread(_bili_video_title, target)
        except Exception as exc:
            _say(f"B站标题获取失败 {raw[:70]}：{exc}")
    if not srcs and not scraped and not _is_direct_media(raw) and not skip_meta and (not title or not cover):
        m_title, m_thumb = await _ytdlp_meta(target, referer)
        title = title or m_title
        cover = cover or m_thumb
    if (not srcs and not scraped and not _is_direct_media(raw) and not skip_meta
            and not title):
        try:
            title = await asyncio.to_thread(_webpage_title, target, referer or raw)
        except Exception as exc:
            _say(f"网页标题获取失败 {raw[:70]}：{exc}")
    who = _host(raw) or "link"
    if srcs:
        # DPlayer 多集：每集一条 ytdlp 任务；标题用页面自带的 001/002/... 后缀防去重合并
        if not _ytdlp():
            raise HTTPException(500, "加密 HLS 需要 yt-dlp.exe 解密，包里没有 tools\\yt-dlp.exe")
        referer = referer or raw
        paths, fresh_cnt, skipped = [], 0, []
        for u, t, pic in srcs:
            p, fresh = _dl_enqueue(u, t or title, "", "",
                                   cover or pic, who, LINK_GENRE,
                                   mode="ytdlp", referer=referer)
            paths.append(p)
            if fresh:
                fresh_cnt += 1
            else:
                skipped.append(t or title)
        return {"ok": True, "path": str(paths[0]), "enqueued": fresh_cnt > 0,
                "duplicate": fresh_cnt == 0, "title": title or srcs[0][1],
                "count": len(paths), "enqueued_count": fresh_cnt,
                "skipped": skipped}
    if not title:
        title = who + "-" + time.strftime("%Y%m%d-%H%M%S")
    direct = _is_direct_media(raw)
    path, fresh = _dl_enqueue(target, title, "", "", cover, who, LINK_GENRE,
                              mode="curl" if (scraped or direct) else "ytdlp",
                              referer=referer)
    return {"ok": True, "path": str(path), "enqueued": fresh,
            "duplicate": not fresh, "title": title}


@app.post("/api/download/batch")
async def download_batch(body: dict[str, Any]):
    """批量下载：给一串 code，逐个解析详情页取片源，全部丢进同一个队列。"""
    codes = [str(c).strip() for c in (body.get("codes") or []) if str(c).strip()]
    if not codes:
        raise HTTPException(400, "没有选中任何影片")
    quality = str(body.get("quality") or "")
    album = _safe_name(body.get("album") or "", 80)
    titles = {}
    for it in (body.get("items") or []):
        c = str(it.get("code") or "").strip()
        if c:
            titles[c] = str(it.get("title") or "")
    sem = asyncio.Semaphore(3)

    async def one(code: str) -> dict[str, Any]:
        async with sem:
            last = ""
            for attempt in range(2):
                try:
                    html = await fetch("watch", params={"v": code}, rescue=False, timeout=20, hedge=True)
                    v = parse_video(html, code, urljoin(_state["base"], f"watch?v={code}"))
                    src = _pick_source(v.sources, quality)
                    if not src:
                        return {"code": code, "ok": False, "reason": "这个片子没有可下载的片源"}
                    title = v.title or titles.get(code) or code
                    path, enq = _dl_enqueue(src["url"], title, src.get("quality", ""), code,
                                            v.cover or "", v.artist or "", v.genre or "",
                                            tags=v.tags or None, album=album,
                                            playlist_id=v.playlist_id, playlist_title=v.playlist_title)
                    if not enq:
                        return {"code": code, "ok": True, "duplicate": True,
                                "title": title, "path": str(path)}
                    return {"code": code, "ok": True, "duplicate": False, "title": title,
                            "quality": src.get("quality", ""), "path": str(path)}
                except Exception as exc:
                    last = str(exc)[:140]
                    await asyncio.sleep(0.8 * (attempt + 1))
            return {"code": code, "ok": False, "reason": last}

    results = await asyncio.gather(*(one(c) for c in codes))
    queued = [r for r in results if r.get("ok") and not r.get("duplicate")]
    dupes = [r for r in results if r.get("duplicate")]
    failed = [{"code": r["code"], "reason": r.get("reason", "")} for r in results if not r.get("ok")]
    return {"ok": True, "count": len(queued), "queued": queued,
            "duplicates": [{"code": r["code"], "title": r.get("title", ""), "path": r.get("path", "")}
                           for r in dupes],
            "failed": failed}


# 这些图床返回的是加密/混淆数据（不是真图片），浏览器 <img> 一律裂图；
# 下载页拿到这种封面时改成本地视频抽帧图，保证「下载完就有封面」。
# 新图床出现裂图时把域名加进来即可。
_BAD_COVER_HOSTS = {"pic.vojggi.cn", "pic.biacea.cn"}

# 下载页每次点排序/视图/勾选都会重读 /api/downloads，而这个接口要遍历上千个文件，
# 点一下卡好几秒。短缓存：连点直接复用，下载中有活跃任务时更快失效；任何写请求立刻清掉。
_DL_API_CACHE: dict[str, Any] = {"at": 0.0, "data": None}


@app.middleware("http")
async def _dl_cache_bust(request, call_next):
    if request.method != "GET":
        _DL_API_CACHE["data"] = None
    return await call_next(request)


@app.get("/api/downloads")
async def downloads():
    if not _boot_done[0]:
        _boot_done[0] = True
        _boot_resume()
    t0 = time.time()
    busy = any(v.get("status") in ("downloading", "queued") for v in _progress.values())
    if _DL_API_CACHE["data"] is not None and t0 - _DL_API_CACHE["at"] < (0.3 if busy else 1.2):
        return _DL_API_CACHE["data"]
    keep = []
    waiting = 0  # 排队中的序号，让用户知道还要等几个
    seen = set()
    now = time.time()
    _cov_changed = False
    # 采样表跟着 _progress 走：任务结束/记录消失就丢掉
    for key in list(_dl_meter):
        if key not in _progress or _progress[key].get("status") in ("failed", "paused"):
            _dl_meter.pop(key, None)
    for d in reversed(_state["downloads"]):
        p = Path(d["path"])
        exists = p.exists()
        prog = _progress.get(d["path"])
        if not exists and not prog:
            # 记录说在下、成品没有、内存里也没进度：多半是上次被强杀留下的。
            # 盘上还有分片就当成「已中断」，别把记录连同分片一起丢掉。
            if str(d.get("src") or "").startswith("http") and _junk_files(p):
                prog = {"total": 0, "written": _parts_written(p),
                        "status": "paused", "started": 0}
                _progress[d["path"]] = prog
                if d["path"] not in _interrupted:
                    _interrupted.append(d["path"])
            else:
                continue  # 文件已被删除：不再显示僵尸记录
        if not exists and prog and prog.get("status") == "done" and _junk_files(p):
            # 分片还在 = 上次拼到一半被打断，接着下就能拼上；别标失败让用户重下
            prog = {**prog, "status": "paused", "written": _parts_written(p)}
            if d["path"] not in _interrupted:
                _interrupted.append(d["path"])
        elif not exists and prog and prog.get("status") == "done":
            # 记录说下完了、盘上就是没有成品：分片没拼上（见 _part_files 的
            # 方括号坑），或者被杀毒软件吃掉了。继续报 done 会让详情页那个
            # 按钮永远钉在「✓ 已下载」，用户点也点不动。改报失败让他能重下。
            prog = {**prog, "status": "failed",
                    "error": "成品文件不见了（分片没拼上），点重下再来一次"}
        if str(p) in seen:
            continue  # 同一条路径重复登记过：只显示一条
        if _PART_KIND_RE.match(str(d.get("kind") or "")):
            continue  # 历史遗留的分片记录：不是视频，别在页面上当片子列
        seen.add(str(p))
        d["name"] = p.name
        d["title"] = d.get("title") or Path(d.get("name", "")).stem
        d["genre"] = _genre_label(d.get("genre", ""))
        # 外链（B 站等）下载一开始没带类型时，别让合集卡片显示「未分类」，按链接下载归类
        if not d["genre"] and str(d.get("src") or "").startswith(("http://", "https://")):
            d["genre"] = LINK_GENRE
        d["author"] = _who_only(d.get("author")) or "未归类"
        # 文件夹名现在是视频名（系列名），页面按它分组；作者只当小标签
        root_dir = DATA_DIR / "downloads"
        d.pop("subfolder", None)
        d["folder"] = p.parent.name if p.parent != root_dir else ""
        # 嵌套在「链接下载/<网站>/<合集>/」里的文件，顶层合集归到网站名下，
        # 做成「合集里的合集」：下载页只显示一个 bilibili 合集，里面包含各子合集。
        try:
            rel = p.relative_to(root_dir)
            if len(rel.parts) >= 4 and rel.parts[0] == "链接下载":
                if d["folder"] != rel.parts[1]:
                    d["subfolder"] = d["folder"]
                d["folder"] = rel.parts[1]
        except ValueError:
            pass
        # B 站外链按来源网站归到同一个合集，原文件夹降为子合集方块，
        # 这样同一个站点的不同作者合集都收在「链接下载 / bilibili」下面。
        # 只认原始页面来源（或 B 站自己的播放地址）；不能拿任意 src 的主机名当站点：
        # 链接下载的 src 常是 m3u8 播放 CDN（例如 op.orwebn.cn），会把 hl365.com 错套成 op。
        if d["genre"] == LINK_GENRE and (_is_bili_url(str(d.get("referer") or ""))
                                           or _is_bili_url(str(d.get("src") or ""))):
            _host = "bilibili"
            if d["folder"] != _host:
                if d["folder"]:
                    d["subfolder"] = d["folder"]
                d["folder"] = _host
        # 分段下载时成品文件还是 0，大小要看进度里的 written（分片累加）
        d["size"] = p.stat().st_size if exists else 0
        if prog is not None and prog.get("status") in ("downloading", "paused"):
            d["size"] = max(d["size"], prog.get("written", 0) or 0)
        d["exists"] = exists
        # 成品已经在盘上、记录也是 done：上次失败/上次拼接留下的 error、stage
        # 是过期状态。不清掉的话接口会同时给出 done 和「下载失败…」，
        # 页面标题栏和日志都会显示成没下完。
        if exists and (prog is None or prog.get("status") == "done"):
            d.pop("error", None)
            d.pop("stage", None)
        # 坏图床的封面（加密数据）换成从本地视频抽的一帧，保证有封面。
        # v526：只有真正「下完了」的成品才发抽帧地址。下载中的半截文件 ffmpeg
        # 解不出画面，只会抽到那张 582B 的统一灰占位图，还被 max-age=604800
        # 缓存七天 —— 这就是 v525 之后新下载封面全是灰块的根因。
        # 下载中的记录：坏图床 / 空封面先回空串走前端占位；下完之后 mtime 变了，
        # 带 v= 版本号的抽帧地址也跟着变，浏览器自然会重新来拿真图。
        _cov = str(d.get("cover") or "")
        if _cov.startswith("http"):
            try:
                _chost = (urlparse(_cov).hostname or "").lower()
            except Exception:
                _chost = ""
            _bad = _chost in _BAD_COVER_HOSTS or _chost in _IMG_MASQ_HOSTS
        else:
            _bad = False
        _settled = exists and (prog is None or prog.get("status") == "done")
        if not _settled and (_bad or not _cov):
            # 还在下载 / 还没落盘：没有可抽帧的文件，坏图床和空封面都先回空串
            # 走前端占位，别塞给 <img> 去撞 502 / 裂图；下完后下一轮自动换抽帧图。
            d["cover"] = ""
        if exists:
            if _settled and (_cov.startswith("/api/local-thumb?") or _bad or not _cov):
                # 下完了：统一改成「当前真实路径 + 文件版本」的抽帧地址。
                # 旧路径 404、坏图床、空封面全在这一个口子收口；v= 取 mtime，
                # 文件没变地址就不变（不反复落盘），下完那一刻 v 变 -> 强制刷新。
                _at = "8"
                if _cov.startswith("/api/local-thumb?"):
                    try:
                        _at = (parse_qs(urlparse(_cov).query).get("at") or ["8"])[0]
                    except Exception:
                        _at = "8"
                _new = "/api/local-thumb?path=" + quote(str(p)) + "&at=" + _at
                try:
                    _new += "&v=" + f"{p.stat().st_mtime_ns & 0xFFFFFFFFFFFF:x}"
                except OSError:
                    pass
                if d.get("cover") != _new:
                    # 封面已按磁盘真实位置重写，顺手落盘，重启后也不再拿旧路径去碰 404
                    _cov_changed = True
                    d["cover"] = _new
        # 排序用：文件最后写入时间；还没落盘（刚排队）就用开跑时间
        try:
            d["at"] = p.stat().st_mtime if exists else 0.0
        except OSError:
            d["at"] = 0.0
        if not d["at"]:
            d["at"] = float((prog or {}).get("started") or d.get("started") or now)
        d["speed"] = 0
        d["eta"] = None
        d["written"] = 0
        d["total"] = 0
        # 分片进度是给「没有总字节数」的 HLS 用的；同一份记录会被反复加工，
        # 上一轮的 frag 不清掉，切回按字节算的时候会残留一个过期的「片段 x/y」。
        d.pop("frag", None)
        d["started"] = None
        if d["path"] in _resumed:
            if prog is not None and prog.get("status") == "done":
                _resumed.discard(d["path"])
            else:
                d["resumed"] = True
        if prog is not None:
            if prog["status"] == "done":
                d["status"] = "done"
                d["queue"] = 0
                _resumed.discard(d["path"])
                d.pop("resumed", None)
                # 这一轮已经下完了：上一次失败留下的 error 文案必须清掉，
                # 否则接口里 done 和「下载失败…」同时存在，页面/日志都会看晕。
                d.pop("error", None)
                d.pop("stage", None)
            elif prog["status"] == "failed":
                _resumed.discard(d["path"])
                d["status"] = "failed"
                d["error"] = prog.get("error", "")
                d["queue"] = 0
            elif prog["status"] == "queued":
                waiting += 1
                d["status"] = "queued"
                d["queue"] = waiting
            elif prog["status"] == "paused":
                d["status"] = "paused"
                d["queue"] = 0
            elif prog["total"]:
                d["status"] = f"downloading {prog['written']}/{prog['total']}"
                d["queue"] = 0
            else:
                d["status"] = "downloading"
                d["queue"] = 0
            d["pct"] = round(100.0 * prog.get("written", 0) / prog.get("total", 1), 1) \
                if prog.get("total") else 0
            # HLS 走 yt-dlp 时没有 total_bytes，用分片序号算进度：2100 片下到第 300 片
            # 就是 14.3%，比「一直 0% + 转圈」有用得多。
            ft = int(prog.get("frag_total") or 0)
            if ft and not prog.get("total"):
                d["pct"] = round(100.0 * min(ft, int(prog.get("frag_done") or 0)) / ft, 1)
                d["frag"] = [int(prog.get("frag_done") or 0), ft]
            d["written"] = prog.get("written", 0)
            d["total"] = prog.get("total", 0)
            # 分片全下完、正在拼成品：进度是满的但活还没干完，单独标一个阶段，
            # 免得界面显示「100% · 连接中」看起来像卡死
            if prog["status"] == "downloading" and d["path"] in _merging:
                d["stage"] = "merge"
            d["started"] = prog.get("started")
            if prog["status"] == "downloading":
                written, total = d["written"], d["total"]
                m = _dl_meter.get(d["path"])
                if m is None:
                    _dl_meter[d["path"]] = {"written": float(written), "at": now, "rate": 0.0}
                    rate = 0.0
                else:
                    dt = now - m["at"]
                    if dt >= 0.4:
                        inst = max(0.0, (written - m["written"]) / dt)
                        m["rate"] = inst if m.get("rate", 0) <= 0 else 0.5 * m["rate"] + 0.5 * inst
                        m["written"] = float(written)
                        m["at"] = now
                    rate = m.get("rate", 0.0)
                d["speed"] = round(rate, 1)
                d["eta"] = round((total - written) / rate, 1) if (total and rate > 1024) else None
        else:
            d["status"] = "done" if exists else d.get("status", "done")
            d["queue"] = 0
            d["pct"] = 100 if exists else 0
        keep.append(d)
    keep.reverse()  # 记录里最新的排前面
    _progress_save()
    # 目录里有、记录里没有的文件（旧下载 / 手动放进来的）也列出来，别让页面空着
    folder = DATA_DIR / "downloads"
    if folder.is_dir():
        extra = []
        # 已经有记录的片子：同一个片子另一个名字的残留文件（老版本落的、手改名剩下的）
        # 不要再单独列一张卡，否则页面上会出现两张一模一样的封面
        have = {_name_key(d.get("name") or d.get("path") or "") for d in keep}
        have.discard("")
        # 登记成「本地文件夹合集」的目录里，散文件由合集自己带出来，别在这儿再列一份
        coll_roots = []
        for info in _local_colls().values():
            try:
                coll_roots.append(Path(str(info.get("dir") or "")))
            except Exception:
                continue
        for p in folder.rglob("*"):
            if not p.is_file() or str(p) in seen or p.name.startswith("_"):
                continue
            if any(rd and rd in p.parents for rd in coll_roots):
                continue
            if _name_key(p.name) in have:
                continue
            # yt-dlp 音视频分离时的纯音频轨（.f30280.m4a）不是一部片，别当视频列出来
            if p.suffix.lower() in (".m4a", ".aac", ".opus", ".mp3", ".ogg",
                                    ".part", ".ytdl", ".vtt", ".srt", ".json"):
                continue
            # 分段下载的临时件（xxx.mp4.p0 / .join / .tmp）也不是片子
            if _PART_RE.search(p.name):
                continue
            extra.append((p.stat().st_mtime, p))
        for _, p in sorted(extra, reverse=True):
            rel = p.parent.relative_to(folder)
            parts = rel.parts
            kind = parts[0] if len(parts) >= 2 else ""
            keep.append({"name": p.name, "path": str(p), "title": p.stem,
                         "status": "done", "kind": p.suffix.lstrip(".").lower(),
                         "code": "", "quality": "",
                         # 目录里捡到的文件没有站点封面，直接给本地抽帧地址
                         "cover": "/api/local-thumb?path=" + quote(str(p)) + "&at=8",
                         "genre": kind or "",
                         # 文件夹现在放的是视频名，不能再当作者用；作者只从下载记录里取
                         "author": "", "folder": parts[-1] if len(parts) >= 2 else "",
                         "tags": [],
                         "size": p.stat().st_size, "exists": True, "queue": 0, "pct": 100,
                         "at": p.stat().st_mtime})
    _state["downloads"] = keep
    if _cov_changed:
        # 封面已按磁盘真实位置重写，顺手落盘，重启后也不再拿旧路径去碰 404
        try:
            save_state()
        except Exception:
            pass
    # 老下载没有类型：有 code 的挂个后台任务去详情页抓一次，页面 1.6 秒自刷就能看到
    for d in keep:
        if d.get("code") and not d.get("genre"):
            asyncio.create_task(_dl_fetch_genre(str(d["code"])))
    # 登记过的本地文件夹合集：跟下载合集并排显示，能改封面 / 改名 / 整组连播
    local_colls = []
    for lk, info in _local_colls().items():
        its = _local_coll_items(info)
        if its:
            local_colls.append({"key": lk, "dir": info.get("dir") or "",
                                "deep": bool(info.get("deep")),
                                "at": info.get("at") or 0, "items": its})
    res = {"items": keep, "queue": waiting, "covers": _group_covers(),
           "local_colls": local_colls,
           "conc": int(_state.get("dl_conc") or 3)}
    _DL_API_CACHE.update({"at": t0, "data": res})
    return res


_dl_genre_tried: set[str] = set()
_dl_genre_sem = asyncio.Semaphore(2)


# 镜像的直链带票据：`?token=...&expires=1796826947` 或 `?secure=xxx==,1796925662`。
# 票据一过期，同一条链再敲就是 410 Gone（带 Referer）或 143 字节占位列表（不带 Referer），
# 所以续传 / 批量重试之前必须先看一眼票据，过期的先用 code 换新链。
_EXP_PATS = (re.compile(r"[?&]expires=(\d{10})"),
             re.compile(r"[?&]secure=[^&,]*, *(\d{10})"))


def _src_expired(src: str, skew: int = 120) -> bool:
    """直链里的票据时间戳已过期（留 skew 秒余量）→ 再拿它重试只会白等一次失败。"""
    src = str(src or "")
    if not src:
        return True
    ts: list[int] = []
    for pat in _EXP_PATS:
        ts += [int(m) for m in pat.findall(src)]
    if not ts:
        return False
    return max(ts) <= time.time() + skew


def _refresh_src(code: str, quality: str = "") -> dict[str, str] | None:
    """用 code 重新问一次详情页，换一条新的片源。

    镜像的 src 几小时就过期，继续下载、批量下载、硬盘上躺着的旧记录
    全是拿旧链重试 —— 结果就是「410 Gone / 只回 538 字节就断流」。
    """
    code = str(code or "").strip()
    if not code:
        return None
    try:
        url = urljoin(_state["base"], f"watch?v={code}")
        v = parse_video(_get_text(url), code, url)
    except Exception as exc:
        _say(f"刷新直链失败 {code}: {exc!r}")
        return None
    src = _pick_source(v.sources or [], quality)
    if not src or not str(src.get("url") or "").startswith("http"):
        _say(f"刷新直链 {code}: 详情页没有可用片源")
        return None
    return src


def _dl_prep_src(raw: str) -> bool:
    """续传之前把过期直链换成新的（阻塞，放线程里跑）。返回是否真的换了。"""
    d = _dl_find(raw)
    if d is None:
        return False
    src = str(d.get("src") or "")
    if src.startswith("http") and not _src_expired(src):
        return False
    fresh = _refresh_src(str(d.get("code") or ""), str(d.get("quality") or ""))
    if not fresh:
        return False
    d["src"] = str(fresh.get("url") or src)
    if str(fresh.get("quality") or ""):
        d["quality"] = str(fresh.get("quality") or "")
    save_state()
    _say(f"换上新鲜直链：{Path(str(d.get('path') or raw)).name}")
    return True


def _dl_find(raw: str) -> dict[str, Any] | None:
    """按 path 找下载记录（也认 Windows 反斜杠/大小写差异）。"""
    if not raw:
        return None
    for d in _state["downloads"]:
        if d.get("path") == raw:
            return d
    low = raw.replace("/", "\\").lower()
    for d in _state["downloads"]:
        if str(d.get("path", "")).replace("/", "\\").lower() == low:
            return d
    return None


def _dl_pause_one(raw: str) -> bool:
    """暂停一条：标记 + 掐掉手上的 curl / yt-dlp，已下的分片留着。"""
    d = _dl_find(raw)
    key = str((d or {}).get("path") or raw)
    prog = _progress.get(key)
    if not prog or prog.get("status") not in ("queued", "downloading"):
        return False
    _dl_pause.add(key)
    _dl_cancel.discard(key)
    if prog.get("status") == "queued":
        # 还没轮到它：状态直接改暂停，worker 拿到这一项时会跳过（队列项还在，只能这样标）
        _progress[key] = {"total": prog.get("total", 0), "written": prog.get("written", 0),
                          "status": "paused", "started": prog.get("started")}
        _dl_jobs.pop(key, None)
    else:
        _dl_kill(key)
    return True


def _dl_resume_one(raw: str) -> bool:
    """继续一条：拿记录里的源地址重新排队（已下的分片 / 半截文件接着用）。"""
    d = _dl_find(raw)
    if d is None:
        return False
    key = str(d.get("path") or raw)
    prog = _progress.get(key)
    if prog and prog.get("status") in ("queued", "downloading", "done"):
        return False
    src = str(d.get("src") or "")
    if not src.startswith("http"):
        return False
    if _src_expired(src):
        # 旧票据已死：先问一次新链再排（同步抓详情页，页面缓存命中时不到 1 秒）
        fresh = _refresh_src(str(d.get("code") or ""), str(d.get("quality") or ""))
        if fresh:
            src = str(fresh.get("url") or src)
            d["src"] = src
            if str(fresh.get("quality") or ""):
                d["quality"] = str(fresh.get("quality") or "")
            save_state()
        else:
            _say(f"直链过期且换不到新链：{Path(key).name}")
            return False
    _dl_pause.discard(key)
    _dl_cancel.discard(key)
    _dl_enqueue(src, str(d.get("title") or Path(key).stem),
                str(d.get("quality") or ""), str(d.get("code") or ""),
                str(d.get("cover") or ""), str(d.get("author") or ""),
                str(d.get("genre") or ""), mode=str(d.get("mode") or "curl"),
                 referer=str(d.get("referer") or ""), force=True, resume_path=key)
    return True


def _sweep_orphan_parts() -> int:
    """把「没有任何任务认领」的分片扫掉。

    分片名是 `成品名.pN`，但成品下完后会被整理目录改名（去掉 `[作者]` 前缀、
    补 `_1080p`），改完就再也对不上 —— 实测拼好的片子旁边还留着 6 个 3.6 MB 的
    `.p13`~`.p20`，每部几百 MB 白占。

    判据不看名字配不配得上，只看「还有没有任务在用它」：在下的、暂停的、
    已中断待续传的都算认领，其余一条不留。
    """
    root = DATA_DIR / "downloads"
    if not root.is_dir():
        return 0
    active: list[str] = []
    for k, v in _progress.items():
        if isinstance(v, dict) and v.get("status") in ("queued", "downloading", "paused"):
            active.append(k + ".")
    # 成品还没落盘的记录也算认领：进程被强杀、进度文件丢了的那一条，
    # 分片要留着给这一轮续传，不能当孤儿扫掉。成品已经在的就不再留。
    for d in list(_state.get("downloads") or []):
        k = str(d.get("path") or "")
        if not k:
            continue
        try:
            if Path(k).is_file():
                continue
        except OSError:
            continue
        active.append(k + ".")
    n = 0
    for f in root.rglob("*"):
        if not f.is_file() or not _PART_RE.search(f.name):
            continue
        if any(str(f).lower().startswith(a.lower()) for a in active):
            continue
        try:
            f.unlink()
            n += 1
        except OSError:
            pass
    if n:
        _say(f"扫掉 {n} 个没人认领的分片")
    return n


def _boot_resume() -> None:
    """上次被强杀时还在下的任务：这次开机自动接着下。

    分片还留在盘上，`_curl_span` 发现某块已经有字节就从断点接着拉，
    所以不会从头再来；走一遍 `_dl_resume_one` 而不是自己塞队列，
    是为了复用它对 src / mode / referer 的取法。
    """
    keys = list(_interrupted)
    _interrupted.clear()
    _sweep_orphan_parts()
    for k in keys:
        p = Path(k)
        try:
            # 成品已经在盘上、大小也像个片子：上一次其实下完了，只是进度没落盘。
            # 这时候再续传会把整部片重下一遍（实测 87 MB 白下），改成清残留收尾。
            if p.is_file() and p.stat().st_size > 1024:
                _drop_parts_only(p)
                _progress[k] = {"total": p.stat().st_size,
                                "written": p.stat().st_size, "status": "done"}
                _say(f"上次已经下完，清掉残留分片：{p.name}")
                continue
            if _dl_resume_one(k):
                _resumed.add(k)
                _say(f"接着上次没下完的：{p.name}")
        except Exception as exc:
            _say(f"续传失败 {p.name}: {exc!r}")
        time.sleep(0.05)


def _hersav_download(dest: Path, m3u8: str, referer: str, key: str = "") -> None:
    """hersav.me 只认 Chrome 的 TLS 指纹，普通 curl/httpx 会被 RST；分片是 .jpeg 装的 TS。

    按序流式写盘；线程复用会话；每完成一片把片号写进 .idx，崩了能接着下。
    """
    import threading
    import base64
    from urllib.parse import urljoin

    ua = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
          "(KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0")
    hdrs = {"User-Agent": ua, "Referer": referer or "https://www.missav321.net/"}

    def stopped():
        k = (key or "").lower()
        return bool(key in _dl_cancel or k in _dl_cancel)

    # curl_cffi 只在这条链路上需要；缺了它别的功能照常可用，
    # 所以放在函数里导入，而不是模块顶层。
    from curl_cffi import requests as _cffi

    sess = _cffi.Session(impersonate="chrome")
    sess.headers.update(hdrs)
    r = sess.get(m3u8, timeout=30)
    r.raise_for_status()
    body = r.content
    if body[:5] != b"#EXTM":
        try:
            body = base64.b64decode(body)
        except Exception:
            pass
    if body[:7] != b"#EXTM3U":
        raise RuntimeError("hersav 清单不是 m3u8")
    lines = [x.strip() for x in body.decode("utf-8", "replace").splitlines() if x.strip()]
    names = [x for x in lines if x and not x.startswith("#")]
    if not names:
        raise RuntimeError("hersav 清单里没有分片")
    segs = [urljoin(m3u8, x) for x in names]
    total = len(segs)

    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + ".part")
    idx = dest.with_name(dest.name + ".part.idx")

    # 断点：.idx 里记的是「tmp 里已经按序写完多少片」
    resume = 0
    if tmp.exists() and idx.exists():
        try:
            resume = max(0, min(total, int(idx.read_text("ascii").strip())))
        except Exception:
            resume = 0
    if resume >= total:
        if tmp.exists():
            tmp.replace(dest)
        return
    if resume == 0 and tmp.exists():
        tmp.unlink(missing_ok=True)

    prog = _progress.get(key)
    if prog is not None:
        prog["frag_total"] = total
        prog["frag_done"] = resume

    local = threading.local()

    def get_session():
        sn = getattr(local, "s", None)
        if sn is None:
            sn = _ss.Session(impersonate="chrome")
            sn.headers.update(hdrs)
            local.s = sn
        return sn

    _ss = _cffi

    def fetch(i):
        if stopped():
            raise _DlStop("cancelled")
        sn = get_session()
        last = None
        for _ in range(4):
            if stopped():
                raise _DlStop("cancelled")
            try:
                rr = sn.get(segs[i], timeout=45)
                rr.raise_for_status()
                return i, rr.content
            except Exception as e:
                last = e
        raise RuntimeError(f"hersav 第 {i}/{total} 片下载失败：{last}")

    nworker = 32
    inflight = {}
    done = resume
    next_submit = resume
    next_write = resume
    ex = ThreadPoolExecutor(max_workers=nworker)
    try:
        mode = "ab" if resume else "wb"
        with tmp.open(mode) as fp:
            while next_submit < min(resume + nworker, total):
                inflight[next_submit] = ex.submit(fetch, next_submit)
                next_submit += 1
            while next_write < total:
                if stopped():
                    raise _DlStop("cancelled")
                f = inflight.pop(next_write)
                try:
                    i, data = f.result()
                except _DlStop:
                    raise
                except Exception as e:
                    raise RuntimeError(f"hersav 第 {next_write}/{total} 片失败：{e}")
                fp.write(data)
                fp.flush()
                del data
                next_write += 1
                done += 1
                idx.write_text(str(done), "ascii")
                if prog is not None:
                    prog["frag_done"] = done
                if next_submit < total:
                    inflight[next_submit] = ex.submit(fetch, next_submit)
                    next_submit += 1
        tmp.replace(dest)
        idx.unlink(missing_ok=True)
    finally:
        for f in inflight.values():
            f.cancel()
        ex.shutdown(wait=False, cancel_futures=True)


def _dl_cancel_one(raw: str) -> bool:
    """取消一条：掐进程 + 清分片 + 记录一并删掉（不留失败条目）。"""
    d = _dl_find(raw)
    key = str((d or {}).get("path") or raw)
    prog = _progress.get(key)
    was = bool(prog and prog.get("status") in ("queued", "downloading", "paused"))
    _dl_cancel.add(key)
    _dl_pause.discard(key)
    _dl_kill(key)
    if not was:
        # 已完成 / 失败 / 队列里没它的：直接当删除处理
        _progress.pop(key, None)
        _dl_jobs.pop(key, None)
        _drop_after_kill(Path(key))
        _state["downloads"] = [x for x in _state["downloads"] if x.get("path") != key]
        save_state()
        return True
    if prog and prog.get("status") == "downloading":
        # 在下的：记录立刻撤掉，界面上马上消失；_dl_cancel 标记留着，
        # worker 收到 _DlStop 还会再清一遍分片（那边是幂等的）。
        _progress.pop(key, None)
        _drop_after_kill(Path(key))
        _state["downloads"] = [x for x in _state["downloads"] if x.get("path") != key]
        save_state()
        _say(f"已取消 {Path(key).name}")
    elif prog and prog.get("status") == "queued":
        # 还在排队：记录立刻撤掉，但 cancelled 标记要留着 ——
        # 队列里那个 (url, path) 元组迟早会被 worker 拿走，标记撤了它就当成
        # 新任务重新开下（实测分片又长回来）。让 worker 走 cancelled 分支收场。
        _progress.pop(key, None)
        _dl_jobs.pop(key, None)
        _drop_after_kill(Path(key))
        _state["downloads"] = [x for x in _state["downloads"] if x.get("path") != key]
        save_state()
    elif prog and prog.get("status") == "paused":
        # 暂停中的没有线程在跑，_DlStop 永远不会来：这里直接收场
        _progress.pop(key, None)
        _dl_jobs.pop(key, None)
        _dl_cancel.discard(key)
        _drop_after_kill(Path(key))
        _state["downloads"] = [x for x in _state["downloads"] if x.get("path") != key]
        save_state()
        _say(f"已取消 {Path(key).name}")
    return True


def _dl_busy_paths() -> list[str]:
    return [k for k, v in _progress.items()
            if v.get("status") in ("queued", "downloading", "paused")]


@app.post("/api/downloads/pause")
async def downloads_pause(body: dict[str, Any]):
    raw = str(body.get("path") or "")
    ok = _dl_pause_one(raw)
    return {"ok": ok, "status": "paused" if ok else ""}


@app.post("/api/downloads/resume")
async def downloads_resume(body: dict[str, Any]):
    raw = str(body.get("path") or "")
    ok = _dl_resume_one(raw)
    return {"ok": ok}


@app.post("/api/downloads/cancel")
async def downloads_cancel(body: dict[str, Any]):
    raw = str(body.get("path") or "")
    ok = _dl_cancel_one(raw)
    return {"ok": ok}


@app.post("/api/downloads/pause-all")
async def downloads_pause_all():
    n = 0
    for key in _dl_busy_paths():
        if _dl_pause_one(key):
            n += 1
    return {"ok": True, "count": n}


@app.post("/api/downloads/resume-all")
async def downloads_resume_all():
    n = 0
    for key in _dl_busy_paths():
        if _dl_resume_one(key):
            n += 1
    return {"ok": True, "count": n}


@app.post("/api/downloads/cancel-all")
async def downloads_cancel_all():
    n = 0
    for key in _dl_busy_paths():
        if _dl_cancel_one(key):
            n += 1
    return {"ok": True, "count": n}


async def _dl_fetch_genre(code: str) -> None:
    """按 code 去详情页抓「影片类型」补进下载记录（每部只试一次，失败不重试）。

    详情页正文里其实没有类型标签（侧栏那 10 个是站点导航，不能拿来当这部片的类型），
    所以详情页取不到时退一步：拿标题去搜一次，挑标题最像的那张卡片，读它右下角的类型。
    """
    if not code or code in _dl_genre_tried:
        return
    _dl_genre_tried.add(code)
    rec0 = next((d for d in _state["downloads"] if d.get("code") == code), None)
    title = str((rec0 or {}).get("title") or "")
    label = ""
    async with _dl_genre_sem:
        try:
            html = await fetch("watch", params={"v": code}, rescue=False)
            v = parse_video(html, code, urljoin(_state["base"], f"watch?v={code}"))
            label = _genre_label(v.genre or "")
        except Exception:
            pass
    if not label and title:
        q = _search_keyword(title)
        if q:
            try:
                async with _dl_genre_sem:
                    html2 = await fetch("search", params={"query": q}, rescue=False)
                cards = parse_cards(html2, CARD_SEL, 24)
            except Exception:
                cards = []
            best, score = _best_match(cards, title)
            if best and score >= 0.34:
                label = _genre_label(best.get("genre") or "")
    if not label:
        return
    hit = False
    for d in _state["downloads"]:
        if d.get("code") == code and not d.get("genre"):
            d["genre"] = label
            hit = True
    if hit:
        save_state()


# 抓页面要跑 curl 子进程（阻塞），用一把锁避免补封面时同时开一堆
_page_lock = threading.Lock()
_OG_RE = re.compile(
    r'<meta[^>]+(?:property|name)=["\'](?:og:image|og:image:secure_url|twitter:image)["\'][^>]*>',
    re.I)
_OG_CONTENT_RE = re.compile(r'content=["\']([^"\']+)["\']', re.I)
_JSON_PIC_RE = re.compile(r'"pic"\s*:\s*"((?:https?:)?//[^"]{8,300})"')
_HTML_TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.I | re.S)
_OG_TITLE_RE = re.compile(
    r'<meta[^>]+(?:property|name)=["\'](?:og:title|twitter:title)["\'][^>]*>', re.I)
# 链接下载一开始没抓到标题时，用的是「域名-年月日-时分秒」这种机器名
_AUTO_TITLE_RE = re.compile(
    r"^[A-Za-z0-9._\-]+\.(?:com|net|org|cn|cc|tv|cfd|io|me|xyz|top|site|vip)-\d{8}-\d{6}$")


def _page_meta_sync(url: str, timeout: int = 25, independent: bool = False) -> tuple[str, str]:
    """抓一次页面，捞封面图和标题。返回 (封面, 标题)，取不到的填空串。

    yt-dlp 对 B 站这类页面经常取不到（要登录、要 referer、改版），但页面本身
    的 `og:image` / `og:title` 一直在。
    """
    if not url or not url.startswith("http"):
        return "", ""
    try:
        # _get_text 走 curl 子进程，是阻塞的；同一时刻只放一个进去，别把线路打满。
        # v512 批量恢复旧 B 站封面时由独立小并发池调用，每个 curl 互不等待；
        # 不开这个参数时保持原来的全局限流，不影响详情页和下载等日常抓取。
        if independent:
            html = _get_text(url, timeout=timeout)
        else:
            with _page_lock:
                html = _get_text(url, timeout=timeout)
    except Exception:
        return "", ""
    img = ""
    for tag in _OG_RE.findall(html[:200000]):
        m = _OG_CONTENT_RE.search(tag)
        if m:
            src = m.group(1).strip()
            if src.startswith("//"):
                img = "https:" + src
                break
            if src.startswith("http"):
                img = src
                break
    if not img:
        m = _JSON_PIC_RE.search(html[:400000])
        if m:
            src = m.group(1).strip()
            img = ("https:" + src) if src.startswith("//") else src
    title = ""
    m = _OG_TITLE_RE.search(html[:200000])
    if m:
        c = _OG_CONTENT_RE.search(m.group(0))
        if c:
            title = c.group(1).strip()
    if not title:
        m = _HTML_TITLE_RE.search(html[:200000])
        if m:
            title = re.sub(r"\s+", " ", m.group(1)).strip()
    if title:
        # B 站标题后面常挂着「_哔哩哔哩_bilibili」这种后缀，剪掉
        title = re.split(r"[_|｜]\s*(?:哔哩哔哩|bilibili|YouTube)", title)[0].strip()
        title = html_module.unescape(title)[:120]
    return img, title


async def _page_image(url: str) -> str:
    """async 外壳：真正的抓取是阻塞的 curl，扔线程池，别卡住事件循环。"""
    try:
        img, _t = await asyncio.to_thread(_page_meta_sync, url)
        return img
    except Exception:
        return ""


def _title_is_auto(title: str) -> bool:
    """是不是「域名-年月日-时分秒」这种没抓到标题时的机器名。"""
    return bool(_AUTO_TITLE_RE.match(str(title or "").strip()))


@app.post("/api/downloads/cover")
async def downloads_cover(body: dict[str, Any]):
    """给没有封面的下载补一张：拿文件名去站点搜一次，挑标题最像的那张图。"""
    raw = str(body.get("path") or "")
    target = next((d for d in _state["downloads"] if d.get("path") == raw), None)
    if target is None:
        raise HTTPException(404, "没有这条下载")
    if target.get("cover"):
        return {"ok": True, "cover": target["cover"], "code": target.get("code", "")}
    src = str(target.get("src") or "")
    if src.startswith("http") and "hanime" not in src:
        try:
            _t, thumb = await _ytdlp_meta(src, str(target.get("referer") or ""))
        except Exception:
            thumb = ""
        if not thumb:
            thumb, page_title = await asyncio.to_thread(_page_meta_sync, src)
            if page_title and _title_is_auto(target.get("title")):
                target["title"] = page_title
                _t = _t or page_title
        if thumb:
            target["cover"] = thumb
            if _t and (not target.get("title") or _title_is_auto(target.get("title"))):
                target["title"] = _t
            save_state()
            return {"ok": True, "cover": thumb, "code": target.get("code", ""),
                    "title": target.get("title", "")}
        return {"ok": False, "reason": "这条链接的页面里也没有封面图（内容可能下架了）；"
                                       "可以点「🖼 选图」自己挑一张"}
    if target.get("genre") == "链接下载":
        shot, page_title = await asyncio.to_thread(_page_meta_sync, src)
        if page_title and _title_is_auto(target.get("title")):
            target["title"] = page_title
        if shot:
            target["cover"] = shot
            save_state()
            return {"ok": True, "cover": shot, "code": target.get("code", ""),
                    "title": target.get("title", "")}
        return {"ok": False,
                "reason": "这条是早期下载的，当时没记住链接，封面补不回来；"
                          "可以点「🖼 选图」自己挑一张，或者把这个文件删掉重新用链接下载一次"}
    title = str(target.get("title") or Path(raw).stem)
    q = _search_keyword(title)
    if not q:
        return {"ok": False, "reason": "标题太短，搜不出东西"}
    try:
        html = await fetch("search", params={"query": q}, rescue=False)
        cards = parse_cards(html, CARD_SEL, 24)
    except Exception as exc:
        return {"ok": False, "reason": str(exc)[:120]}
    best, score = _best_match(cards, title)
    if not best or score < 0.34 or not best.get("cover"):
        return {"ok": False, "reason": f"没找到足够像的（最高 {score:.2f}）"}
    target["cover"] = best["cover"]
    target["code"] = target.get("code") or best.get("code", "")
    if best.get("genre"):
        target["genre"] = target.get("genre") or _genre_label(best["genre"])
    if best.get("title"):
        target["title"] = best["title"]
    if not target.get("author") or target.get("author") == "未归类":
        who = _who_only(best.get("subtitle")) or str(best.get("subtitle") or "").split("·")[0].strip()
        if who:
            target["author"] = who
    save_state()
    return {"ok": True, "cover": best["cover"], "code": target["code"],
            "author": target.get("author", ""),
            "title": target.get("title", ""), "score": round(score, 2)}


_NAME_PREFIX_RE = re.compile(r"^\s*\[[^\]]{1,60}\]\s*")
_NAME_QUALITY_RE = re.compile(r"_\d{3,4}p$", re.I)
_NAME_COPY_RE = re.compile(r"\s*\(\d{1,2}\)$")


def _name_key(name: str) -> str:
    """把文件名压成「这是哪部片」的比较键。

    同一部片在不同次下载里落的名字会不一样：带不带 `[作者]` 前缀、
    带不带 `_1080p`、撞名后加的 ` (2)`。压掉这三样才能认出它们是同一个东西。
    """
    stem = Path(str(name or "")).stem
    prev = None
    while prev != stem:            # 可能同时带前缀和序号，循环到压不动为止
        prev = stem
        stem = _NAME_PREFIX_RE.sub("", stem)
        stem = _NAME_COPY_RE.sub("", stem)
    stem = _NAME_QUALITY_RE.sub("", stem)
    return re.sub(r"\s+", " ", stem).strip().lower()


def _in_current_dl_root(p: Path) -> bool:
    """文件必须位于当前 DATA_DIR 的 downloads 根目录内。

    隔离测试会用 HAN1ME_PC_DATA 指向临时数据目录；如果里面残留或复制了指向真实
    下载目录的记录，整理/去重绝不能去动当前下载根目录之外的文件（v503 事故教训）。
    """
    try:
        return p.resolve().is_relative_to((DATA_DIR / "downloads").resolve())
    except (OSError, ValueError):
        return False


def _dedupe_downloads(verbose: bool = False) -> int:
    """同 code、同字节数的记录是同一部片子的两份拷贝，只留一份。

    分段下载的年月里同一部片被排进队列两次，会落成 `X.mp4` 和 `X_480p.mp4` 两个文件，
    页面上就是两张一模一样的卡（封面、标题全一样）。留下的那一份优先带片源（能续传）
    和清晰度（卡上能显示 480P 角标），另一份文件连同记录一起清掉。
    """
    by_code: dict[str, list[dict[str, Any]]] = {}
    for d in _state["downloads"]:
        if _PART_KIND_RE.match(str(d.get("kind") or "")) or _PART_RE.search(str(d.get("name") or "")):
            continue
        # 正在排队/下载/暂停的别碰：这会儿删文件就是在删用户还没下完的东西
        st = (_progress.get(str(d.get("path") or "")) or {}).get("status")
        if st in ("queued", "downloading", "paused"):
            continue
        # 有 code 的按 code 归，没 code 的按去掉清晰度后缀的文件名归
        # （同一个片子两份拷贝文件名会差一个 _480p）
        c = str(d.get("code") or "").strip()
        if not c:
            c = "t:" + _name_key(d.get("name") or d.get("path") or "")
        if c in ("t:", ""):
            continue
        by_code.setdefault(c, []).append(d)
    drop: list[dict[str, Any]] = []
    for group in by_code.values():
        if len(group) < 2:
            continue
        seen: dict[tuple[int, str], dict[str, Any]] = {}
        for d in sorted(group, key=lambda x: (0 if x.get("src") else 1,
                                              0 if x.get("quality") else 1,
                                              float(x.get("at") or 0))):
            p = Path(str(d.get("path") or ""))
            if not _in_current_dl_root(p):
                continue
            try:
                if not p.is_file():
                    continue
                size = p.stat().st_size
            except OSError:
                continue
            key = (size, p.suffix.lower())
            if key in seen:
                drop.append(d)
            else:
                seen[key] = d
    # 第二轮：同一部片、同一个清晰度，却是两个不同的文件大小。
    # 那多半是「下到一半的文件被当成成品留了下来」，留大的那份（小的就是截断的残档）。
    solid: list[tuple[str, int, dict[str, Any]]] = []
    for d in _state["downloads"]:
        if d in drop:
            continue
        if _PART_KIND_RE.match(str(d.get("kind") or "")) or _PART_RE.search(str(d.get("name") or "")):
            continue
        st = (_progress.get(str(d.get("path") or "")) or {}).get("status")
        if st in ("queued", "downloading", "paused"):
            continue
        q = re.sub(r"\D", "", str(d.get("quality") or ""))
        key = str(d.get("code") or "t:" + _name_key(d.get("name") or d.get("path") or ""))
        if key in ("", "t:"):
            continue
        fp = Path(str(d.get("path") or ""))
        if not _in_current_dl_root(fp):
            continue
        size = fp.stat().st_size if fp.is_file() else 0
        if not size:
            continue
        solid.append((f"{key}|{q}", size, d))
    groups: dict[str, list[tuple[int, dict[str, Any]]]] = {}
    for gk, size, d in solid:
        groups.setdefault(gk, []).append((size, d))
    for lst in groups.values():
        if len(lst) < 2:
            continue
        lst.sort(key=lambda x: -x[0])          # 大的在前
        for _, d in lst[1:]:
            drop.append(d)

    if not drop:
        return 0
    gone = {str(d.get("path")) for d in drop}
    for d in drop:
        p = Path(str(d.get("path") or ""))
        if not _in_current_dl_root(p):
            continue
        # 还有别的记录指着同一个文件就别删文件，只清这条重复记录
        keep_file = any(str(x.get("path")) == str(p) for x in _state["downloads"] if x not in drop)
        if not keep_file:
            try:
                p.unlink(missing_ok=True)
            except OSError:
                pass
        _progress.pop(str(p), None)
    _state["downloads"] = [d for d in _state["downloads"] if str(d.get("path")) not in gone]
    save_state()
    if verbose:
        _say(f"清掉 {len(drop)} 条重复的下载记录")
    return len(drop)


def _reorganize_downloads() -> dict:
    """把已有文件挪进「视频类型/系列名或作者名」两级文件夹、文件名统一成 <标题>_<清晰度>；正在下载的不动。"""
    _dedupe_downloads(verbose=True)
    moved = skipped = 0
    meta_changed = 0
    root = DATA_DIR / "downloads"
    _pl_kind_votes: dict[str, dict[str, int]] = {}
    for _rec in _state["downloads"]:
        if _genre_label(str(_rec.get("genre") or "")) == LINK_GENRE:
            continue
        _gk = _pl_group_key(_rec)
        if not _gk or not (_rec.get("group_title") or _rec.get("playlist_title")):
            continue
        _vk = _safe_name(str(_rec.get("genre") or ""), 40) or "未分类"
        _vv = _pl_kind_votes.setdefault(_gk, {})
        _vv[_vk] = _vv.get(_vk, 0) + 1
    _pl_kinds = {gk: max(vv, key=vv.get) for gk, vv in _pl_kind_votes.items()}
    for rec in list(_state["downloads"]):
        p = Path(str(rec.get("path") or ""))
        if not _in_current_dl_root(p):
            # 不在当前数据目录的下载根目录内：跳过，不挪也不删
            skipped += 1
            continue
        prog = _progress.get(str(p)) or {}
        if prog.get("status") in ("queued", "downloading", "paused") or not p.is_file():
            skipped += 1
            continue
        # 分段下载的临时件不是片子：老版本把 p0~p5 登记成记录了，改名会变成 "xx (2).mp4" 这种假视频
        if _PART_RE.search(p.name) or _PART_KIND_RE.match(str(rec.get("kind") or "")):
            skipped += 1
            continue
        author = _safe_name(_who_only(rec.get("author")), 60) or "未归类"
        kind = _safe_name(str(rec.get("genre") or ""), 40) or "未分类"
        title = str(rec.get("title") or p.stem)
        # 文件名里别再带一遍作者名：作者只当页面上的小标签，不进路径
        if author and author != "未归类" and title.lower().startswith(f"[{author.lower()}]"):
            title = title[len(author) + 2:].lstrip()
        # B 站外链：单个视频只归到 链接下载\bilibili 大文件夹，真正多视频的合集才单独一个子文件夹。
        # 旧版本把单视频按作者/域名塞进子文件夹（bilibili、www.bilibili.com、今天…），这里每次启动都收口。
        try:
            rp = p.relative_to(root).parts
        except ValueError:
            rp = ()
        _rec_genre = _genre_label(str(rec.get("genre") or ""))
        _su = str(rec.get("src") or "")
        _is_bili = False
        _bili_album = ""
        if _rec_genre == LINK_GENRE:
            _is_bili = (_is_bili_url(_su)
                        or (len(rp) >= 2 and rp[0] == LINK_GENRE and rp[1].lower() in ("bilibili", "www.bilibili.com"))
                        or str(rec.get("author") or "").strip().lower() in ("bilibili", "www.bilibili.com"))
        _pl_album = ""
        if _rec_genre != LINK_GENRE and (rec.get("playlist_id") or rec.get("playlist_title")):
            _pl_album = _safe_name(str(rec.get("group_title") or rec.get("playlist_title") or ""), 80)
        if _is_bili:
            _generic = ("bilibili", "bilibili.com", "www.bilibili.com")
            _sa = _safe_name(str(rec.get("subalbum") or ""), 60)
            if _sa and _sa.lower() not in _generic:
                _bili_album = _sa
            elif len(rp) >= 2 and rp[0] == LINK_GENRE:
                if len(rp) >= 4 and rp[1].lower() in _generic and rp[2].lower() not in _generic:
                    _bili_album = _safe_name(rp[2], 60)
                elif rp[1].lower() not in _generic:
                    _bili_album = _safe_name(rp[1], 60)
            want = root / LINK_GENRE / "bilibili"
            if _bili_album:
                want = want / _bili_album
            want = want / p.name
        elif _pl_album:
            # 同一个网页播放清单固定归在一个清单文件夹下（不再按作者，也不再套子目录）
            kind = _pl_kinds.get(_pl_group_key(rec), kind)
            if rec.get("renamed"):
                want = root / kind / _pl_album / p.name
            else:
                want = _dl_path(title, str(rec.get("quality") or ""),
                                p.suffix.lower() == ".ts", author, kind, album=_pl_album)
        else:
            folder = _folder_for(title, author, kind)
            if rec.get("renamed"):
                # 用户自己改过名，只挪位置不改文件名
                want = root / kind / folder / p.name
            else:
                want = _dl_path(title, str(rec.get("quality") or ""),
                                p.suffix.lower() == ".ts", author, kind)
            if rec.get("subalbum") or rec.get("subfolder"):
                want = want.parent / _safe_name(str(rec.get("subalbum") or rec.get("subfolder")), 60) / want.name
        if want == p:
            if _is_bili:
                _ch = False
                if str(rec.get("genre") or "") != LINK_GENRE:
                    rec["genre"] = LINK_GENRE
                    _ch = True
                if _bili_album and str(rec.get("subalbum") or "") != _bili_album:
                    rec["subalbum"] = _bili_album
                    _ch = True
                if not _bili_album and rec.get("subalbum"):
                    rec.pop("subalbum", None)
                    _ch = True
                if _ch:
                    meta_changed += 1
            elif _pl_album:
                _ch = False
                if str(rec.get("group_title") or "") != _pl_album:
                    rec["group_title"] = _pl_album
                    _ch = True
                if str(rec.get("subalbum") or "") != _pl_album:
                    rec["subalbum"] = _pl_album
                    _ch = True
                if _ch:
                    meta_changed += 1
            continue
        want.parent.mkdir(parents=True, exist_ok=True)
        base, n = want, 2
        while want.exists():
            want = base.with_name(f"{base.stem} ({n}){base.suffix}")
            n += 1
        try:
            shutil.move(str(p), str(want))
        except OSError as exc:
            _say(f"整理失败 {p.name}: {exc}")
            skipped += 1
            continue
        if str(p) != str(want) and str(p) in _progress:
            _progress[str(want)] = _progress.pop(str(p))
        rec["path"] = str(want)
        rec["name"] = want.name
        rec["author"] = author
        rec["genre"] = LINK_GENRE if _is_bili else kind
        if _is_bili:
            if _bili_album:
                rec["subalbum"] = _bili_album
            else:
                rec.pop("subalbum", None)
        elif _pl_album:
            rec["group_title"] = _pl_album
            rec["subalbum"] = _pl_album
        _cv = str(rec.get("cover") or "")
        if _cv.startswith("/api/local-thumb?"):
            try:
                _at = (parse_qs(urlparse(_cv).query).get("at") or ["8"])[0]
                rec["cover"] = "/api/local-thumb?path=" + quote(str(want)) + "&at=" + _at
            except Exception:
                pass
        moved += 1
    # 收拾空目录
    if root.is_dir():
        for d in sorted([x for x in root.rglob("*") if x.is_dir()], reverse=True):
            try:
                if not any(d.iterdir()):
                    d.rmdir()
            except OSError:
                pass
    if moved or meta_changed:
        save_state()
    return {"moved": moved, "skipped": skipped}


@app.post("/api/downloads/reorganize")
def downloads_reorganize():
    """按作者整理下载目录（正在下载的跳过，可以随时再点一次）。"""
    return _reorganize_downloads()


_PLAYLIST_SYNC_LOCK = asyncio.Lock()
_PLAYLIST_META_FLAG = DATA_DIR / "playlist_meta_v1.flag"


async def _sync_download_playlists() -> dict:
    """把已有下载按网页播放清单归到一起（幂等）。

    旧记录里没有清单标题/ID，只能从详情页补；同一个清单里只要有一集的旧目录
    已经是合集名（或用户改过名），优先沿用它，否则用站点清单标题。
    只采纳成员多于 1 的清单，避免把单支作品从作者合集里拆出来。
    """
    async with _PLAYLIST_SYNC_LOCK:
        rows: list[tuple[dict, Path, str]] = []
        for rec in list(_state["downloads"]):
            p = Path(str(rec.get("path") or ""))
            if not p.is_file():
                continue
            prog = _progress.get(str(p)) or {}
            if prog.get("status") in ("queued", "downloading", "paused"):
                continue
            if _PART_RE.search(p.name) or _PART_KIND_RE.match(str(rec.get("kind") or "")):
                continue
            if _genre_label(str(rec.get("genre") or "")) == LINK_GENRE:
                continue
            code = str(rec.get("code") or "").strip()
            if not code.isdigit():
                continue
            rows.append((rec, p, code))
        if not rows:
            return {"ok": True, "seeds": 0, "fetched": 0, "matched_records": 0,
                    "updated_fields": 0, "moved": 0, "skipped_no_playlist": 0, "failed": []}
        by_code: dict[str, list[tuple[dict, Path]]] = {}
        for rec, p, code in rows:
            by_code.setdefault(code, []).append((rec, p))
        # 种子：每个旧的 subalbum 文件夹取一个代表 + 系列类型里所有还没分组过的记录
        seeds: set[str] = set()
        by_dir: dict[tuple[str, str], str] = {}
        for rec, p, code in rows:
            if rec.get("subalbum") or rec.get("subfolder"):
                by_dir.setdefault((_safe_name(str(rec.get("genre") or ""), 40), str(p.parent)), code)
        seeds.update(by_dir.values())
        for rec, p, code in rows:
            if not (rec.get("subalbum") or rec.get("subfolder")) and _genre_label(str(rec.get("genre") or "")) in _SERIES_GENRES:
                seeds.add(code)
        sem = asyncio.Semaphore(3)

        async def _one(code: str):
            async with sem:
                for attempt in range(3):
                    try:
                        html = await fetch("watch", params={"v": code}, rescue=False, timeout=18, hedge=True)
                        v = parse_video(html, code, urljoin(_state["base"], f"watch?v={code}"))
                        members = list(dict.fromkeys(
                            str(x.get("code") or "") for x in (v.playlist or [])
                            if str(x.get("code") or "").isdigit()))
                        if v.playlist_title and len(members) > 1:
                            return code, v.playlist_id, v.playlist_title, members, "ok"
                        # 单支作品本来就没有播放清单：这不算抓取失败
                        return code, "", "", [], "no_playlist"
                    except Exception:
                        if attempt < 2:
                            await asyncio.sleep(0.8 * (attempt + 1))
                return code, "", "", [], "error"

        results = await asyncio.gather(*(_one(c) for c in sorted(seeds)))
        meta: dict[str, tuple[str, str]] = {}
        for _seed, pid, title, members, _state_name in results:
            if not title:
                continue
            for mc in members:
                if mc in by_code:
                    meta[mc] = (pid, title)
        # 每个清单组沿用已有文件夹名（用户改过的 group_title 优先，其次旧 subalbum）
        weights: dict[str, dict[str, int]] = {}
        for code, (pid, title) in meta.items():
            gkey = pid or ("t:" + title)
            for rec, _p in by_code.get(code, []):
                kind = str(rec.get("genre") or "")
                author = _safe_name(_who_only(rec.get("author")), 80)
                for raw, wt in ((str(rec.get("group_title") or ""), 3),
                                (str(rec.get("subalbum") or ""), 2),
                                (str(rec.get("subfolder") or ""), 2)):
                    val = _safe_name(raw, 80)
                    if not val or val in ("未归类", kind) or val == author:
                        continue
                    if _pl_generic_name(val) and not rec.get("renamed"):
                        continue
                    w = weights.setdefault(gkey, {})
                    w[val] = w.get(val, 0) + wt
        chosen = {gkey: max(w, key=w.get) for gkey, w in weights.items()}
        # 同一个网页清单统一采用组内多数类型；否则页面按 genre+folder 分组，
        # 同清单混了类型仍会被拆成两组。
        kind_votes: dict[str, dict[str, int]] = {}
        for rec, _p, code in rows:
            mt = meta.get(code)
            if not mt:
                continue
            pid, title = mt
            gk = pid or ("t:" + title)
            k = _safe_name(str(rec.get("genre") or ""), 40) or "未分类"
            kv = kind_votes.setdefault(gk, {})
            kv[k] = kv.get(k, 0) + 1
        group_kind = {gk: max(kv, key=kv.get) for gk, kv in kind_votes.items()}
        changed = 0
        matched = 0
        for rec, _p, code in rows:
            mt = meta.get(code)
            if not mt:
                continue
            pid, title = mt
            gk = pid or ("t:" + title)
            gt = chosen.get(gk) or title
            matched += 1
            for k, val in (("playlist_id", pid), ("playlist_title", title), ("group_title", gt)):
                if val and str(rec.get(k) or "") != val:
                    rec[k] = val
                    changed += 1
            kind = group_kind.get(gk)
            if kind and str(rec.get("genre") or "") != kind:
                rec["genre"] = kind
                changed += 1
        if changed:
            save_state()
        reorg = _reorganize_downloads() if changed else {"moved": 0, "skipped": 0}
        _DL_API_CACHE["data"] = None
        skipped_no_playlist = sum(1 for _s, _p, _t, _m, st in results if st == "no_playlist")
        failed = [seed for seed, _pid, title, _members, st in results if not title and st != "no_playlist"]
        if not failed:
            try:
                _PLAYLIST_META_FLAG.write_text(json.dumps({
                    "at": time.time(), "seeds": len(seeds),
                    "skipped_no_playlist": skipped_no_playlist,
                }, ensure_ascii=False), "utf-8")
            except OSError:
                pass
        return {"ok": True, "seeds": len(seeds),
                "fetched": sum(1 for _s, _p, t, _m, _st in results if t),
                "matched_records": matched, "updated_fields": changed,
                "moved": reorg.get("moved", 0), "skipped_no_playlist": skipped_no_playlist,
                "failed": failed}


@app.post("/api/downloads/sync-playlists")
async def downloads_sync_playlists():
    """补全旧下载的播放清单归属并归到一起（可重复调用）。"""
    return await _sync_download_playlists()


_BILI_ALBUM_FLAG = DATA_DIR / "bili_album_v1.flag"


async def _sync_bili_albums(force: bool = False) -> dict[str, Any]:
    """把旧版漏掉合集名的 B 站外链下载补回合集归属，并挪进对应子合集。

    旧版列分集时把 _bili_season_entries 里入口自带的 album 丢了，结果 128 集
    只落成一个扁平的「bilibili」大文件夹。这里按记录保存的 referer（当初用来
    列分集的视频页）重新取一次资料，只对确实是多集合集 / 多 P 的成员补字段；
    单视频直接下载、没有 referer 的记录不动。幂等，可手动重跑。
    """
    async with _PLAYLIST_SYNC_LOCK:
        if not force and _BILI_ALBUM_FLAG.exists():
            return {"ok": True, "skipped": True, "matched": 0, "updated": 0, "moved": 0}
        root = DATA_DIR / "downloads"
        groups: dict[str, list[dict[str, Any]]] = {}
        active = 0
        for rec in list(_state["downloads"]):
            if _genre_label(str(rec.get("genre") or "")) != LINK_GENRE:
                continue
            if not _is_bili_url(str(rec.get("src") or "")):
                continue
            if rec.get("subalbum"):
                continue
            p = Path(str(rec.get("path") or ""))
            if not p.is_file():
                continue
            prog = _progress.get(str(p)) or {}
            if prog.get("status") in ("queued", "downloading", "paused"):
                active += 1
                continue
            mref = re.search(r"bilibili\.com/video/(BV[0-9A-Za-z]+)", str(rec.get("referer") or ""), re.I)
            if not mref:
                continue
            groups.setdefault(mref.group(1), []).append(rec)
        matched = updated = 0
        failures: list[str] = []
        albums: dict[str, str] = {}
        for ref_bv, recs in groups.items():
            try:
                info = await asyncio.to_thread(_bili_season_info, "https://www.bilibili.com/video/" + ref_bv)
            except Exception as exc:
                failures.append(ref_bv)
                _say(f"B站合集信息获取失败 {ref_bv}：{exc}")
                continue
            entries = info.get("entries") or []
            album = _safe_name(str(info.get("album") or ""), 60)
            if len(entries) < 2 or not album:
                continue
            member_bvs = {str(e.get("id") or "") for e in entries if e.get("id")}
            pid = re.sub(r"[^0-9A-Za-z_-]", "", str(info.get("playlist_id") or ""))[:40]
            ptitle = _safe_name(str(info.get("album") or album), 80) or album
            hit = 0
            for rec in recs:
                msrc = re.search(r"bilibili\.com/video/(BV[0-9A-Za-z]+)", str(rec.get("src") or ""), re.I)
                if not msrc or msrc.group(1) not in member_bvs:
                    continue
                rec["subalbum"] = album
                rec["playlist_title"] = ptitle
                rec["group_title"] = ptitle
                if pid:
                    rec["playlist_id"] = pid
                updated += 1
                hit += 1
            if hit:
                matched += hit
                albums[ref_bv] = album
        if updated:
            save_state()
        reorg = _reorganize_downloads() if updated else {"moved": 0, "skipped": 0}
        if updated or reorg.get("moved"):
            _DL_API_CACHE["data"] = None
        out = {"ok": True, "refs": len(groups), "matched": matched, "updated": updated,
               "moved": reorg.get("moved", 0), "active_skipped": active,
               "albums": albums, "failed": failures}
        if not failures and not active:
            try:
                _BILI_ALBUM_FLAG.write_text(json.dumps({"at": time.time(), **out}, ensure_ascii=False), "utf-8")
            except OSError:
                pass
        return out


@app.post("/api/downloads/sync-bili-albums")
async def downloads_sync_bili_albums():
    """补全 B 站旧下载的合集归属并整理到子合集（可重复调用）。"""
    return await _sync_bili_albums(force=True)


@app.on_event("startup")
async def _startup_sync_bili_meta():
    """升级后补齐 B 站旧下载的子合集；一次没查全（网络失败/有任务在跑）下次启动再试。"""
    if _BILI_ALBUM_FLAG.exists():
        return
    try:
        await _sync_bili_albums()
    except Exception as exc:
        _say(f"B站合集归属补齐失败：{exc}")


@app.on_event("startup")
async def _startup_sync_playlist_meta():
    """首次升级后后台补一次旧的清单归属，不挡界面启动。"""
    if _PLAYLIST_META_FLAG.exists():
        return

    async def _run():
        try:
            await _sync_download_playlists()
        except Exception as exc:
            _say(f"清单归属补齐失败：{exc}")

    asyncio.create_task(_run())


# v512：旧版把 B 站外链下载的原始封面丢了，只留下视频抽帧，前端又按标题去搜图，
# 结果被换成同名别的视频。这里按记录里保存的 BV 回原视频页取 og:image，逐条恢复真实封面。
# 同一 BV 的多 P 共用一张，失败的下次启动再试，不拿别的视频的图凑数。
BILI_COVER_FLAG = DATA_DIR / "bili_source_covers_v512.flag"
_BILI_COVER_LOCK = asyncio.Lock()


def _bili_bv_of(url: str) -> str:
    m = re.search(r"BV[0-9A-Za-z]{10}", str(url or ""))
    return m.group(0) if m else ""


def _bili_cover_needs_repair(rec: dict[str, Any]) -> bool:
    cover = str(rec.get("cover") or "").strip()
    if not cover or cover.startswith("/api/local-thumb"):
        return True
    try:
        return (urlparse(cover).hostname or "").lower() in _BAD_COVER_HOSTS
    except Exception:
        return False


def _bili_cover_ok(img: str) -> bool:
    """只认 B 站图床的 HTTPS 原图，避免把错误页或别的站点图片写回下载库。"""
    try:
        host = (urlparse(img).hostname or "").lower()
        return img.startswith("https://") and (host == "hdslb.com" or host.endswith(".hdslb.com"))
    except Exception:
        return False


def _bili_api_cover_sync(bv: str, timeout: int = 12) -> str:
    """B 站页面偶尔返回风控/失效页，改问公开视频信息接口取该 BV 自己的 pic。

    这里同样只用 bvid 精确查询，不按标题搜索；接口给的是 http 时只升级协议，
    不更换图片地址。任何失败、非 0 返回码、非 B 站图床都返回空串。
    """
    if not re.fullmatch(r"BV[0-9A-Za-z]{10}", bv or ""):
        return ""
    try:
        raw = _get_text(
            f"https://api.bilibili.com/x/web-interface/view?bvid={bv}", timeout=timeout)
        data = json.loads(raw)
        if not isinstance(data, dict) or data.get("code") != 0:
            return ""
        img = str((data.get("data") or {}).get("pic") or "").strip()
        if img.startswith("//"):
            img = "https:" + img
        elif img.startswith("http://"):
            img = "https://" + img[len("http://"):]
        return img if _bili_cover_ok(img) else ""
    except Exception:
        return ""


async def _repair_bili_source_covers() -> dict[str, Any]:
    async with _BILI_COVER_LOCK:
        targets: list[tuple[dict[str, Any], str]] = []
        for rec in list(_state.get("downloads") or []):
            src = str(rec.get("src") or "")
            if not _is_bili_url(src) or not _bili_cover_needs_repair(rec):
                continue
            bv = _bili_bv_of(src)
            if bv:
                targets.append((rec, bv))
        bvs = list(dict.fromkeys(bv for _rec, bv in targets))
        found: dict[str, str] = {}
        missing = 0
        changed = 0
        dirty = False
        checked = 0
        sem = asyncio.Semaphore(4)

        async def _probe(_bv: str) -> tuple[str, str]:
            async with sem:
                try:
                    img, title = await asyncio.to_thread(
                        _page_meta_sync, f"https://www.bilibili.com/video/{_bv}/",
                        timeout=12, independent=True)
                    if not _bili_cover_ok(img):
                        # v512：部分正常 BV 的网页在无 Cookie 时返回「视频去哪了呢？」错误页；
                        # 页面没有 og:image 时按同一个 BV 再查一次公开视频信息接口。
                        img = await asyncio.to_thread(_bili_api_cover_sync, _bv, 12)
                    return _bv, (img, title)
                except Exception:
                    return _bv, ""

        # 这里每个请求都是独立 curl 子进程；4 路并发避免把大下载库拖成好几分钟。
        # 每验完一批就把拿到的原封面写回磁盘，中途关闭/限流也不丢已成功的结果。
        pending = [asyncio.create_task(_probe(bv)) for bv in bvs]
        for task in asyncio.as_completed(pending):
            try:
                bv, (img, _title) = await task
            except Exception:
                missing += 1
                checked += 1
                continue
            checked += 1
            if _bili_cover_ok(img):
                found[bv] = img
                for rec, rb in targets:
                    if rb == bv and rec.get("cover") != img:
                        rec["cover"] = img
                        changed += 1
                        dirty = True
            else:
                missing += 1
            if dirty and (checked % 12 == 0 or checked == len(bvs)):
                save_state()
                _DL_API_CACHE["data"] = None
                dirty = False
        if dirty:
            save_state()
            _DL_API_CACHE["data"] = None
        return {"ok": True, "changed": changed, "records": len(targets),
                "checked": len(bvs), "missing": missing}


def _bili_cover_flag_write(out: dict[str, Any]) -> None:
    try:
        BILI_COVER_FLAG.write_text(json.dumps({"at": time.time(), **out}, ensure_ascii=False), "utf-8")
    except OSError:
        pass


@app.post("/api/downloads/repair-bili-covers")
async def downloads_repair_bili_covers():
    out = await _repair_bili_source_covers()
    if not out.get("missing"):
        _bili_cover_flag_write(out)
    return out


@app.on_event("startup")
async def _startup_repair_bili_covers():
    if BILI_COVER_FLAG.exists():
        return

    async def _run():
        try:
            out = await _repair_bili_source_covers()
            if not out.get("missing"):
                _bili_cover_flag_write(out)
        except Exception as exc:
            _say(f"B站原封面补齐失败：{exc}")

    asyncio.create_task(_run())



COVERS_FILE = DATA_DIR / "covers.json"


def _group_covers() -> dict:
    """每个合集的指定封面：{"<类型>|||<文件夹名>": "<文件绝对路径>"}。"""
    try:
        raw = json.loads(COVERS_FILE.read_text("utf-8"))
        if not isinstance(raw, dict):
            return {}
        # 文件被移走 / 改名的陈旧合集封面直接作废，页面自动回到组内第一张可用封面
        dead = []
        for k, v in raw.items():
            try:
                if not isinstance(v, str) or not v or not Path(v).is_file():
                    dead.append(k)
            except Exception:
                dead.append(k)
        if dead:
            for k in dead:
                raw.pop(k, None)
            _save_group_covers(raw)
        return raw
    except Exception:
        return {}


def _save_group_covers(data: dict) -> None:
    try:
        COVERS_FILE.write_text(json.dumps(data, ensure_ascii=False, indent=2), "utf-8")
    except Exception as exc:
        _say(f"封面记录没写进去：{exc}")


def _group_key_of(rec: dict) -> str:
    kind = _safe_name(str(rec.get("genre") or ""), 40) or "未分类"
    folder = Path(str(rec.get("path") or "")).parent.name
    return f"{kind}|||{folder}"


@app.post("/api/downloads/cover-pick")
async def downloads_cover_pick(req: Request):
    """把某个视频的封面设成它所在合集的封面。body: {path}"""
    body = await req.json()
    want = str(body.get("path") or "")
    if not want:
        raise HTTPException(400, "没指定文件")
    rec = next((x for x in _state["downloads"] if str(x.get("path")) == want), None)
    if not rec:
        # 本地文件夹合集里的片子不在下载记录里，但它自己有抽帧封面，一样能当合集封面
        lkey = _local_coll_of_path(want)
        if not lkey:
            raise HTTPException(404, "这个文件不在下载记录里")
        data = _group_covers()
        data[lkey] = want
        _save_group_covers(data)
        return {"ok": True, "key": lkey, "path": want}
    if not rec.get("cover"):
        raise HTTPException(400, "这个视频还没有抓过封面，先回下载页等它抓一下")
    key = _group_key_of(rec)
    data = _group_covers()
    data[key] = want
    _save_group_covers(data)
    return {"ok": True, "key": key, "path": want}


@app.post("/api/downloads/cover-reset")
async def downloads_cover_reset(req: Request):
    """恢复这一组的自动封面（组内第一个有封面的文件）。body: {path} 或 {key}"""
    body = await req.json()
    key = str(body.get("key") or "")
    if not key and body.get("path"):
        rec = next((x for x in _state["downloads"] if str(x.get("path")) == str(body["path"])), None)
        if rec:
            key = _group_key_of(rec)
        else:
            key = _local_coll_of_path(str(body["path"]))
    if not key:
        raise HTTPException(400, "没指定合集")
    data = _group_covers()
    data.pop(key, None)
    _save_group_covers(data)
    return {"ok": True, "key": key}


@app.post("/api/downloads/rename")
def downloads_rename(body: dict[str, Any]):
    """给下载的视频改名：磁盘文件跟着改，记录里的标题/路径同步更新。"""
    raw = str(body.get("path") or "")
    new = _safe_name(str(body.get("name") or ""), 120)
    display = _safe_name(str(body.get("title") or ""), 120) or new
    if not raw:
        raise HTTPException(400, "缺少文件路径")
    if not new:
        raise HTTPException(400, "名字不能为空（只允许 Windows 文件名里合法的字符）")
    p = Path(raw)
    if not p.is_file():
        raise HTTPException(404, "文件不见了，可能已经被删掉")
    prog = _progress.get(raw) or {}
    if prog.get("status") in ("queued", "downloading"):
        raise HTTPException(409, "这个还在下载，下完再改名")
    target = p.with_name(new + p.suffix)
    if target == p:
        return {"ok": True, "path": raw, "name": p.name, "title": new, "unchanged": True}
    if target.exists():
        raise HTTPException(409, "同目录下已经有同名文件了")
    try:
        p.rename(target)
    except OSError as exc:
        raise HTTPException(500, f"改名失败：{exc}")
    rec = next((d for d in _state["downloads"] if d.get("path") == raw), None)
    if rec is not None:
        rec["path"] = str(target)
        rec["name"] = target.name
        rec["title"] = display
        rec["renamed"] = True  # 用户手动改过名，启动时的自动整理别再改回去
    if raw in _progress:
        _progress[str(target)] = _progress.pop(raw)
    save_state()
    return {"ok": True, "path": str(target), "name": target.name, "title": display}


@app.post("/api/downloads/rename-group")
def downloads_rename_group(body: dict[str, Any]):
    """给一整个合集（作者文件夹）改名：文件夹跟着改，组内记录一起迁过去。"""
    who = str(body.get("folder") or body.get("author") or "").strip()
    kind = _safe_name(str(body.get("genre") or ""), 40)
    new = _safe_name(str(body.get("name") or ""), 60)
    if not who:
        raise HTTPException(400, "缺少合集名")
    if not new:
        raise HTTPException(400, "名字不能为空（只允许 Windows 文件名里合法的字符）")

    def _folder_of(d) -> str:
        return Path(str(d.get("path") or "")).parent.name

    root = DATA_DIR / "downloads"
    root.mkdir(parents=True, exist_ok=True)
    kind = kind or "未分类"
    parent_dir = root / kind
    parent_dir.mkdir(parents=True, exist_ok=True)
    old_top = parent_dir / who
    # 连子目录里的文件一起算：网站合集「链接下载/www.bilibili.com」下面还挂着
    # 子合集目录，只迁直属文件的话，旧目录会被剩下的文件重建，改名看起来就「变回去」了。
    recs = [d for d in _state["downloads"]
            if old_top in Path(str(d.get("path") or "")).parents
            and (not kind or (str(d.get("genre") or "").strip() or "未分类") == kind)]
    if not recs:
        raise HTTPException(404, "没有这个合集")
    for d in recs:
        prog = _progress.get(str(d.get("path"))) or {}
        if prog.get("status") in ("queued", "downloading"):
            raise HTTPException(409, "这个合集中还有文件在下载，下完再改名")
    dest = parent_dir / new
    if dest.exists() and old_top != dest:
        raise HTTPException(409, "这个类型下已经有同名文件夹了")
    # 情况 A：整个目录树都在 <类型>/<旧名> 下面 —— 直接重命名顶层目录，子目录原样保留
    if old_top.is_dir() and all(old_top in Path(str(d.get("path") or "")).parents for d in recs):
        if old_top != dest:
            old_top.rename(dest)
        for d in recs:
            old = str(d.get("path"))
            rel = Path(old).relative_to(old_top)
            np = str(dest / rel)
            d["path"] = np
            d["name"] = Path(np).name
            if len(rel.parts) >= 2:
                d["subalbum"] = rel.parent.name
            if old in _progress:
                _progress[np] = _progress.pop(old)
    # 情况 B：记录散在别处 —— 建新目录，按相对子路径挪过去
    else:
        dest.mkdir(parents=True, exist_ok=True)
        for d in recs:
            src = Path(str(d.get("path")))
            if not src.is_file():
                continue
            rel = src.relative_to(old_top) if old_top in src.parents else Path(src.name)
            tgt = dest / rel
            tgt.parent.mkdir(parents=True, exist_ok=True)
            n = 2
            while tgt.exists():
                tgt = tgt.with_name(f"{tgt.stem} ({n}){tgt.suffix}")
                n += 1
            try:
                shutil.move(str(src), str(tgt))
            except OSError as exc:
                raise HTTPException(500, f"把 {src.name} 挪过去失败：{exc}")
            old = str(d.get("path"))
            d["path"] = str(tgt)
            d["name"] = tgt.name
            if len(rel.parts) >= 2:
                d["subalbum"] = rel.parent.name
            if old in _progress:
                _progress[str(tgt)] = _progress.pop(old)
    for d in recs:
        d["genre"] = kind
        if d.get("playlist_id") or d.get("playlist_title"):
            # 清单文件夹改名不等于改作者：作者保持原样，清单组名跟着改
            d["group_title"] = new
        else:
            d["author"] = new
        d["renamed"] = True
    # 顺手把旧目录链里剩下的空目录收掉
    for cur in [old_top, *sorted({Path(str(d.get("path") or "")).parent for d in recs}, key=lambda p: -len(p.parts))]:
        try:
            if cur != dest and cur.is_dir() and not any(cur.iterdir()):
                cur.rmdir()
        except OSError:
            pass
    save_state()
    return {"ok": True, "folder": new, "author": recs[0].get("author", ""), "genre": kind, "count": len(recs)}


@app.post("/api/downloads/cleanup")
def downloads_cleanup():
    """清掉下载目录里没主认领的缓存分片（.pN/.tmp/join/part/ytdl）。

    活跃任务正在写的分片不碰：按记录 path 前缀排除。
    """
    root = DATA_DIR / "downloads"
    active: set[str] = set()
    for rec in _state["downloads"]:
        p = rec.get("path")
        pg = _progress.get(str(p)) or {}
        if p and (pg.get("status") in ("queued", "downloading", "paused")
                  or str(p) in _interrupted):
            active.add(str(Path(p)))
            active.add(str(Path(p)) + ".")
    n = 0
    freed = 0
    if root.is_dir():
        for f in root.rglob("*"):
            if not f.is_file() or not _PART_RE.search(f.name):
                continue
            if any(str(f).startswith(a) for a in active):
                continue
            try:
                sz = f.stat().st_size
                f.unlink()
                n += 1
                freed += sz
            except OSError:
                pass
    save_state()
    return {"ok": True, "removed": n, "freed": freed}


def _unlink_retry(p: Path, tries: int = 20, delay: float = 0.25) -> None:
    """删文件遇到 WinError 32/5（被播放器、缩略图预览短暂占用）就等一下重试。

    一次瞬时占用不该让整条下载删不掉——用户点删除时文件常常正被别的句柄读着。
    """
    import time as _t
    last: OSError | None = None
    for _ in range(tries):
        try:
            p.unlink()
            return
        except OSError as exc:
            last = exc
            if getattr(exc, "winerror", None) not in (32, 5):
                raise
            _t.sleep(delay)
    if last is not None:
        raise last


def _dl_delete_one(raw: str) -> None:
    """删掉一条下载：磁盘文件 + 下载记录，空掉的作者 / 类型文件夹顺手收走。"""
    p = Path(raw)
    if p.is_file():
        _unlink_retry(p)
    _progress.pop(raw, None)
    _dl_jobs.pop(raw, None)
    _state["downloads"] = [d for d in _state["downloads"] if d.get("path") != raw]
    try:
        root = DATA_DIR / "downloads"
        for d in (p.parent, p.parent.parent):
            if d != root and root in d.parents and d.is_dir() and not any(d.iterdir()):
                d.rmdir()
    except OSError:
        pass
    save_state()


@app.post("/api/downloads/batch-op")
async def downloads_batch_op(body: dict[str, Any]):
    """批量操作一坨下载：delete 删文件+记录 / cancel 取消正在下的 / pause / resume。"""
    act = str(body.get("action") or "")
    raw = body.get("paths")
    if not isinstance(raw, list):
        raise HTTPException(400, "paths 要给数组")
    if act not in ("delete", "cancel", "pause", "resume"):
        raise HTTPException(400, "不认识的操作：" + act)
    n = 0
    failed: list[str] = []
    for one in raw:
        p = str(one or "")
        if not p.strip():
            continue
        name = Path(p).name
        try:
            if act == "delete":
                _dl_delete_one(p)
                ok = True
            elif act == "cancel":
                # 批量「取消」只碰在下的：已完成的片子不该被顺手删掉
                pg = _progress.get(p)
                if not (pg and pg.get("status") in ("queued", "downloading", "paused")):
                    continue
                ok = _dl_cancel_one(p)
            elif act == "pause":
                ok = _dl_pause_one(p)
            else:
                ok = _dl_resume_one(p)
        except Exception as exc:  # noqa: BLE001
            failed.append(f"{name}: {exc}")
            continue
        if ok:
            n += 1
        elif act in ("pause", "resume"):
            failed.append(f"{name}：这条现在动不了")
    return {"ok": True, "count": n, "failed": failed}


@app.post("/api/downloads/delete")
def downloads_delete(body: dict[str, Any]):
    """删掉一个下载（文件 + 记录）。"""
    raw = str(body.get("path") or "")
    try:
        _dl_delete_one(raw)
    except OSError as exc:
        raise HTTPException(500, f"删不掉：{exc}")
    return {"ok": True}


@app.post("/api/open-folder")
def open_folder(body: dict[str, Any]):
    """在资源管理器里定位到这个文件；传空路径就打开下载总目录。"""
    p = Path(str(body.get("path") or ""))
    if not str(body.get("path") or "").strip():
        p = DATA_DIR / "downloads"
        p.mkdir(parents=True, exist_ok=True)
    if not p.exists():
        raise HTTPException(404, "文件不存在")
    try:
        if sys.platform == "win32":
            if p.is_dir():
                subprocess.Popen(["explorer", str(p)])  # noqa: S606
            else:
                subprocess.Popen(["explorer", "/select,", str(p)])  # noqa: S606
        elif sys.platform == "darwin":
            subprocess.Popen(["open", "-R", str(p)] if p.is_file() else ["open", str(p)])
        else:
            subprocess.Popen(["xdg-open", str(p if p.is_dir() else p.parent)])
    except Exception as exc:
        raise HTTPException(500, f"打开失败：{exc}")
    return {"ok": True}


_RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")


def _range_response(request: Request, p: Path, media_type: str):
    """自己实现 Range，不指望框架。

    安卓端打包的是 starlette 0.27，它的 FileResponse 根本没有字节分段的概念
    （回 200 整段、不带 Content-Range），播放器一拖进度就只能从头重下一遍 ——
    用户看到的就是「本地播放能播不能快进，一快进就跳回开头」。
    这里自己按 Range 头切文件，PC 端和安卓端行为一致。
    """
    try:
        size = p.stat().st_size
    except OSError:
        raise HTTPException(404, "文件不存在")
    hdr = (request.headers.get("range") or "").strip()
    m = _RANGE_RE.match(hdr)
    start, end = 0, size - 1
    partial = False
    if m and (m.group(1) or m.group(2)):
        a, b = m.group(1), m.group(2)
        if a == "":
            # bytes=-N：末尾 N 字节
            n = int(b)
            start = max(0, size - n) if n > 0 else size
            end = size - 1
        else:
            start = int(a)
            end = int(b) if b else size - 1
        if end >= size:
            end = size - 1
        if start >= size or start > end:
            return Response(status_code=416,
                            headers={"Content-Range": f"bytes */{size}",
                                     "Accept-Ranges": "bytes"})
        partial = True
    length = (end - start + 1) if size > 0 else 0
    headers = {"Accept-Ranges": "bytes", "Content-Length": str(length),
               "Cache-Control": "no-store"}
    if partial:
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"

    def body():
        with p.open("rb") as f:
            f.seek(start)
            left = length
            while left > 0:
                chunk = f.read(min(256 * 1024, left))
                if not chunk:
                    break
                left -= len(chunk)
                yield chunk

    return StreamingResponse(body(), status_code=206 if partial else 200,
                             media_type=media_type, headers=headers)


def _looks_mpegts(p: Path) -> bool:
    """missav 等 HLS 站会把 .ts 流直接存成 .mp4，光看扩展名会按 MP4 解析失败。"""
    try:
        with p.open("rb") as f:
            head = f.read(188 * 12)
        return (len(head) >= 188 * 4 and head[0] == 0x47 and
                sum(1 for i in range(0, len(head), 188) if head[i] == 0x47) >= 8)
    except OSError:
        return False


_REMUX_CACHE: dict[str, tuple[float, int, Path]] = {}


def _mp4_for_ts(p: Path) -> Path:
    """TS 内容无损转封装成 MP4 缓存（不重编码、不动原文件），返回可直接喂浏览器的 mp4。"""
    sig = (p.stat().st_mtime_ns, p.stat().st_size)
    key = hashlib.md5(str(p).encode("utf-8", "replace")).hexdigest()
    cached = _REMUX_CACHE.get(key)
    if cached and cached[0] == sig[0] and cached[1] == sig[1] and cached[2].is_file():
        return cached[2]
    cache_dir = DATA_DIR / "ts-remux"
    cache_dir.mkdir(parents=True, exist_ok=True)
    out = cache_dir / (key + ".mp4")
    exe = _ffmpeg()
    if not exe:
        raise HTTPException(500, "找不到 ffmpeg，没法把 TS 转成浏览器能播的 MP4")
    if not out.is_file() or out.stat().st_size < 65536:
        tmp = out.with_name(out.stem + ".part.mp4")
        try:
            r = subprocess.run(
                [exe, "-y", "-loglevel", "error", "-i", str(p), "-c", "copy",
                 "-bsf:a", "aac_adtstoasc", "-movflags", "+faststart", str(tmp)],
                capture_output=True, timeout=3600, creationflags=_NO_WIN)
            if r.returncode != 0 or not tmp.is_file() or tmp.stat().st_size < 65536:
                raise HTTPException(500, "TS 转封装失败：" + r.stderr.decode("utf-8", "replace")[:300])
            tmp.replace(out)
        finally:
            if tmp.is_file():
                try:
                    tmp.unlink()
                except OSError:
                    pass
    _REMUX_CACHE[key] = (sig[0], sig[1], out)
    return out


@app.get("/api/local-video")
def local_video(request: Request, path: str = Query(...)):
    p = Path(path)
    if not p.is_file():
        raise HTTPException(404, "文件不存在")
    # .mp4 后缀也可能是 HLS 直接落盘的 TS 流；按内容嗅探，别信扩展名。
    if _looks_mpegts(p):
        p = _mp4_for_ts(p)
    mime = {".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm",
            ".mkv": "video/x-matroska", ".ts": "video/mp2t"}.get(p.suffix.lower(), "video/mp4")
    # 走自己实现的 Range：安卓端 starlette 0.27 的 FileResponse 不支持分段，
    # 回整段 200 之后播放器拖进度只能重头下，看起来就是「快进跳回开头」。
    return _range_response(request, p, media_type=mime)


_META_CACHE: dict[str, tuple[float, int, dict]] = {}


def _ffprobe_meta(path: str) -> dict:
    """用 ffprobe（如果有）读视频参数：分辨率/帧率/编码/码率/时长/音轨。没有 ffprobe 就给空。"""
    import shutil as _sh
    try:
        _st = Path(path).stat()
        _sig = (_st.st_mtime, _st.st_size)
    except Exception:
        _sig = None
    if _sig is not None:
        _hit = _META_CACHE.get(path)
        if _hit and _hit[0] == _sig[0] and _hit[1] == _sig[1]:
            return dict(_hit[2])
    packed_probe = APP_DIR / "tools" / "ffprobe.exe"
    ff = (str(packed_probe) if packed_probe.is_file()
          else (_sh.which("ffprobe") or _ffprobe() or "ffprobe"))
    if not Path(ff).exists() and not _sh.which("ffprobe"):
        return {}
    try:
        out = subprocess.run(
            [ff, "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path],
            capture_output=True, text=True, timeout=15, encoding="utf-8", errors="replace",
            creationflags=_NO_WIN).stdout
        d = json.loads(out or "{}")
    except Exception:
        return {}
    v = next((s for s in d.get("streams", []) if s.get("codec_type") == "video"), None)
    a = next((s for s in d.get("streams", []) if s.get("codec_type") == "audio"), None)
    if not v:
        return {}
    def _r(x):  # 分数 "30000/1001" → 29.97
        try:
            n, den = str(x).split("/"); return round(int(n) / int(den), 2)
        except Exception:
            try: return round(float(x), 2)
            except Exception: return None
    _res = {"width": v.get("width"), "height": v.get("height"),
            "fps": _r(v.get("avg_frame_rate") or v.get("r_frame_rate")),
            "vcodec": (v.get("codec_name") or "").upper(),
            "bitrate": int(v.get("bit_rate") or d.get("format", {}).get("bit_rate") or 0) or None,
            "duration": round(float(d.get("format", {}).get("duration") or 0), 1) or None,
            "acodec": (a.get("codec_name") or "").upper() if a else None,
            "asample": int(a.get("sample_rate") or 0) or None if a else None,
            # 真容器名（别拿扩展名糊人：.mp4 里面装 TS 的时候，<video> 一样放不了）
            "container": _container_label(d.get("format", {}).get("format_name") or "")}
    if _sig is not None:
        _META_CACHE[path] = (_sig[0], _sig[1], dict(_res))
    return _res


@app.get("/api/local-meta")
def local_meta(path: str = Query(...)):
    """本地视频参数：文件壳 + ffprobe 流信息。"""
    p = Path(path)
    if not p.is_file():
        raise HTTPException(404, "文件不存在")
    st = p.stat()
    meta = _ffprobe_meta(str(p))
    return {"name": p.name, "size": st.st_size,
            "modified": datetime.fromtimestamp(st.st_mtime).strftime("%Y-%m-%d %H:%M"),
            "ext": p.suffix.lstrip(".").lower(), **meta}


@app.get("/api/local-meta-batch")
def local_meta_batch(paths: str = Query("")):
    """一次读多个文件的参数（前端列表视图用）。paths 用 | 分隔，返回 {path: meta}。"""
    out: dict[str, Any] = {}
    for raw in [x for x in (paths or "").split("|") if x.strip()][:80]:
        p = Path(raw)
        if not p.is_file():
            out[raw] = {"missing": True}
            continue
        st = p.stat()
        out[raw] = {"size": st.st_size, "modified": datetime.fromtimestamp(st.st_mtime).strftime("%Y-%m-%d %H:%M"),
                    "ext": p.suffix.lstrip(".").lower(), **_ffprobe_meta(str(p))}
    return out


# 本地文件夹当合集：扫一遍目录，把里面的视频列成播放清单
_VIDEO_EXTS = (".mp4", ".m4v", ".webm", ".mkv", ".mov", ".avi", ".flv", ".wmv",
               ".mpg", ".mpeg", ".ts")


def _nat_key(text: str) -> list:
    """按文件名自然序：第2集排在第10集前面，数字按数值比不是按字符比。"""
    return [int(x) if x.isdigit() else str(x).lower()
            for x in re.split(r"(\d+)", str(text or ""))]


@app.post("/api/pick-folder")
async def pick_folder():
    """弹系统的文件夹选择框。tkinter 只在子线程里跑，别卡住事件循环。"""
    def _run() -> str:
        try:
            import tkinter as tk
            from tkinter import filedialog
        except Exception:
            return ""
        try:
            root = tk.Tk()
            root.withdraw()
            try:
                root.attributes("-topmost", True)
            except Exception:
                pass
            try:
                picked = filedialog.askdirectory(title="挑一个装着视频的文件夹")
            finally:
                root.destroy()
        except Exception:
            return ""
        return str(picked or "")

    picked = await asyncio.to_thread(_run)
    if not picked:
        raise HTTPException(400, "没有选文件夹（没装图形组件时手动粘路径）")
    return {"ok": True, "path": picked}


# ── 下载视频的标签 + 按标签归类的本地合集（v335）──────────────────────────
# 跟「本地文件夹合集」是两套东西：这里不扫磁盘文件夹，直接引用下载库里的片子，
# 合集成员 = 打了合集绑定标签的视频（可手动加 / 移出）。数据全落 data/tag_colls.json。
TAG_COLLS_FILE = DATA_DIR / "tag_colls.json"


def _tag_colls() -> list[dict[str, Any]]:
    try:
        raw = json.loads(TAG_COLLS_FILE.read_text("utf-8"))
        if isinstance(raw, dict):
            raw = raw.get("colls") or []
        return [x for x in raw if isinstance(x, dict)] if isinstance(raw, list) else []
    except Exception:
        return []


def _save_tag_colls(data: list[dict[str, Any]]) -> None:
    try:
        TAG_COLLS_FILE.write_text(json.dumps({"colls": data}, ensure_ascii=False, indent=2), "utf-8")
    except Exception as exc:
        _say(f"标签合集没写进去：{exc}")


def _norm_tag_list(raw: Any) -> list[str]:
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    for t in raw:
        v = str(t or "").strip().lstrip("#").strip()
        if not v or v in out:
            continue
        try:
            v = resolve_tag(v) or v
        except Exception:
            pass
        out.append(v)
    return out[:60]


def _dl_by_path(raw: str) -> dict[str, Any] | None:
    key = str(raw or "")
    if not key:
        return None
    low = key.replace("/", "\\").lower()
    for d in _state["downloads"]:
        p = str(d.get("path") or "")
        if p == key or p.replace("/", "\\").lower() == low:
            return d
    return None


_PL_GENRE_TITLES = {
    "3d": "3D", "2d": "2D", "2.5d": "2.5D",
    "里番": "里番", "泡面番": "泡面番",
    "motionanime": "Motion Anime", "ai生成": "AI生成",
    "mmd": "MMD", "cosplay": "Cosplay", "新番预告": "新番预告",
}


def _pl_label_key(raw: str) -> str:
    """清单名 / 类型 / 标签的归一化键：3DCG 与 3D，2D動畫 与 2d 视为同一类。"""
    s = unicodedata.normalize("NFKC", str(raw or "")).strip().lower()
    s = re.sub(r"[^0-9a-z\u4e00-\u9fff]+", "", s)
    for suf in ("动画", "動畫", "动漫", "動漫"):
        if s.endswith(suf) and len(s) > len(suf):
            s = s[:-len(suf)]
            break
    return {
        "3dcg": "3d", "3d": "3d",
        "2dcg": "2d", "2d": "2d",
        "25d": "2.5d", "2.5d": "2.5d",
        "裏番": "里番", "里番": "里番",
        "ai": "ai生成", "ai生成": "ai生成",
    }.get(s, s)


def _auto_collect_download(path: str) -> list[str]:
    """站点视频下载成功后，按类型和标签自动加入本机对应的分类标签清单。"""
    try:
        d = _dl_by_path(str(path))
        code = str((d or {}).get("code") or "").strip()
        if not code:
            return []
        title = str((d or {}).get("title") or (d or {}).get("name") or code)
        cover = str((d or {}).get("cover") or "")
        author = str((d or {}).get("author") or "")
        genre = str((d or {}).get("genre") or "")
        tags = (d or {}).get("tags") or []
        if not isinstance(tags, (list, tuple, set)):
            tags = []
        target_keys: set[str] = set()
        gk = _pl_label_key(genre)
        if gk:
            target_keys.add(gk)
        for tag in tags:
            k = _pl_label_key(str(tag))
            if k:
                target_keys.add(k)
        if not target_keys:
            return []
        loc = _loc()
        playlists = loc.setdefault("playlists", [])
        matched = [p for p in playlists
                   if isinstance(p, dict) and _pl_label_key(str(p.get("title") or "")) in target_keys]
        changed = False
        has_genre_list = any(
            _pl_label_key(str(p.get("title") or "")) == gk
            for p in playlists if isinstance(p, dict)
        )
        gname = _PL_GENRE_TITLES.get(gk)
        if not matched and not gname:
            return []
        if gname and not has_genre_list:
            seed = int(time.time() * 1000)
            used = {str(p.get("id")) for p in playlists if isinstance(p, dict)}
            lid = "L" + str(seed)[-10:]
            n = 1
            while lid in used:
                lid = "L" + str(seed + n)[-10:]
                n += 1
            newp = {"id": lid, "title": gname, "description": "下载时自动归档",
                    "items": [], "at": time.time()}
            playlists.append(newp)
            matched.append(newp)
            changed = True
        added: list[str] = []
        for p in matched:
            items = [str(c) for c in (p.get("items") or []) if str(c).strip()]
            if code not in items:
                items.insert(0, code)
                added.append(str(p.get("title") or "清单"))
                changed = True
            p["items"] = items
        lib = loc.setdefault("lib", {})
        if isinstance(lib, dict) and not isinstance(lib.get(code), dict):
            lib[code] = {"title": title, "cover": cover, "duration": "",
                         "views": "", "artist": author,
                         "genre": _genre_label(genre) or genre, "at": time.time()}
            changed = True
        if changed:
            save_state()
        return added
    except Exception as exc:
        _say(f"自动加入分类清单失败 {path}: {exc!r}")
        return []


def _tag_family_map() -> dict[str, set[str]]:
    """标签别名族：官方标签的 value / label 互为别名（無碼 ↔ 无码），
    下载视频里存的是页面原样的写法，合集里存的是目录里的写法，两边要靠这一层对齐。"""
    try:
        _, alias = load_tag_catalog()
    except Exception:
        return {}
    fam: dict[str, set[str]] = {}
    for name, canon in alias.items():
        s = fam.setdefault(str(canon), set())
        s.add(str(canon))
        s.add(str(name))
    # 让别名键（简体显示名等）也指向同一族，合集里存的是显示名时也能命中
    for name, canon in alias.items():
        fam.setdefault(str(name), set()).update(fam.get(str(canon), {str(canon)}))
    return fam


def _ensure_auto_tag_colls(pairs: list[tuple[str, Any]]) -> int:
    """给每对 (视频路径, 标签列表) 确保每个标签都有一个单标签自动合集。

    成员仍由 _tag_coll_items 按标签实时算出，所以视频改标签会自动同步；
    已有单标签合集（手动或自动）会复用，不重复创建。
    """
    data = _tag_colls()
    fam = _tag_family_map() if _tag_cache.get("alias") else {}
    by_tag: dict[str, dict[str, Any]] = {}
    for c in data:
        ct = [str(x) for x in (c.get("tags") or []) if str(x).strip()]
        if len(ct) != 1:
            continue
        ct0 = ct[0]
        for k in (fam.get(ct0) or {ct0}) | {ct0}:
            by_tag.setdefault(k, c)
    created = 0
    for path, tags in pairs:
        if not path or not isinstance(tags, list):
            continue
        vals: list[str] = []
        for raw in tags:
            t = str(raw or "").strip().lstrip("#").strip()
            if t and t not in vals and len(t) <= 80:
                vals.append(t)
        for tag in vals[:80]:
            if tag in by_tag or (fam and any(k in by_tag for k in (fam.get(tag) or {tag}))):
                continue
            c = {"id": uuid.uuid4().hex[:12], "name": tag[:60], "tags": [tag],
                 "pinned": [], "excluded": [], "at": time.time(), "auto": True}
            data.append(c)
            created += 1
            for k in (fam.get(tag) or {tag}) | {tag}:
                by_tag[k] = c
    if created:
        _save_tag_colls(data)
    return created


def _auto_tag_colls_for(path: str, tags: Any) -> int:
    """下载/改标签后调用：只给这条视频的标签补齐自动合集。"""
    if not path or not isinstance(tags, list) or not tags:
        return 0
    return _ensure_auto_tag_colls([(str(path), tags)])


TAG_AUTO_BACKFILL_FLAG = DATA_DIR / "tag_colls_auto_v1.flag"


def _auto_tag_colls_backfill() -> int:
    """按当前下载记录补齐自动标签合集（幂等：已有合集复用，只在新建时写盘）。

    以前靠一次性 flag 只跑一次，碰到「flag 还在但 tag_colls.json 被清掉、
    或旧版升级上来标签没建合集」就再也不会补，下载记录明明有标签却看不到合集。
    现在每次读标签合集页都对齐一遍；_ensure_auto_tag_colls 按标签建索引，
    只在缺标签时才写文件，开销很小。
    """
    pairs = [(str(d.get("path") or ""), list(d.get("tags") or []))
             for d in (_state.get("downloads") or []) if d.get("tags")]
    created = _ensure_auto_tag_colls(pairs)
    try:
        TAG_AUTO_BACKFILL_FLAG.write_text("v1", "utf-8")
    except Exception:
        pass
    return created


def _tag_coll_items(coll: dict[str, Any], ctx: Optional[dict[str, Any]] = None) -> list[dict[str, Any]]:
    want = [str(x) for x in (coll.get("tags") or []) if str(x).strip()]
    pinned = set(str(x) for x in (coll.get("pinned") or []) if str(x).strip())
    excluded = set(str(x) for x in (coll.get("excluded") or []) if str(x).strip())
    records = (ctx or _tag_coll_context())["records"]
    out: list[dict[str, Any]] = []
    for rec in records:
        path = rec["_path"]
        if path in excluded:
            continue
        # 交集判定：每个绑定的标签都要有（别名族里任意一种写法都算命中）
        hit = bool(want) and all(w in rec["_expanded"] for w in want)
        if path in pinned or hit:
            item = {k: v for k, v in rec.items() if not k.startswith("_")}
            item["manual"] = path in pinned
            out.append(item)
    out.sort(key=lambda x: x["title"])
    return out


def _tag_coll_playlist_sync(coll: dict[str, Any], ctx: Optional[dict[str, Any]] = None,
                            create: bool = False, title: Optional[str] = None
                            ) -> tuple[Optional[dict[str, Any]], bool]:
    """把标签合集当前成员同步进本机清单（v508）。

    清单用 tag_coll_id 指回合集；成员实时取 _tag_coll_items 的 code，
    封面/标题快照一起补进 lib，清单页和清单内页都能直接显示。返回 (清单, 是否新建)。
    """
    loc = _loc()
    pls = loc.setdefault("playlists", [])
    pid = str(coll.get("playlist_id") or "")
    hit = next((p for p in pls if pid and str(p.get("id")) == pid), None)
    if hit is None:
        hit = next((p for p in pls if str(p.get("tag_coll_id") or "") == str(coll.get("id") or "")), None)
    created = False
    if hit is None:
        if not create:
            return None, False
        taken = {str(p.get("id") or "") for p in pls}
        pid = _pl_new_id(taken)
        hit = {"id": pid, "title": str(title or coll.get("name") or "标签合集")[:80],
               "description": "来自标签合集，成员自动同步", "items": [], "at": time.time(),
               "tag_coll_id": str(coll.get("id") or ""), "synced": True}
        pls.insert(0, hit)
        created = True
    if pid and str(coll.get("playlist_id") or "") != pid:
        coll["playlist_id"] = pid
    hit["tag_coll_id"] = str(coll.get("id") or "")
    hit["synced"] = True
    hit["description"] = "来自标签合集「%s」，成员自动同步" % str(coll.get("name") or "")[:60]
    if title is not None and str(title).strip():
        hit["title"] = str(title).strip()[:80]
    items = _tag_coll_items(coll, ctx)
    lib = loc.setdefault("lib", {})
    base_codes: list[str] = []
    for it in items:
        code = str(it.get("code") or "").strip()
        if not code or code in base_codes:
            continue
        base_codes.append(code)
        snap = lib.get(code)
        if not isinstance(snap, dict):
            snap = {}
            lib[code] = snap
        for src, dst in (("title", "title"), ("cover", "cover"), ("author", "artist"), ("genre", "genre")):
            val = it.get(src)
            if val and snap.get(dst) != val:
                snap[dst] = val
        if not snap.get("at"):
            snap["at"] = time.time()
    # 每个清单自己的移除 / 加回记录优先于标签规则，互不影响别的清单和合集。
    excluded = {str(x) for x in (hit.get("excluded_codes") or []) if str(x)}
    extras = [str(x) for x in (hit.get("extra_codes") or []) if str(x)]
    codes: list[str] = []
    for code in extras + base_codes:
        if code and code not in excluded and code not in codes:
            codes.append(code)
    if hit.get("items") != codes:
        hit["items"] = codes
    if created or "sync_at" not in hit:
        hit["sync_at"] = time.time()
    return hit, created


def _sync_linked_tag_coll_playlists(ctx: Optional[dict[str, Any]] = None) -> bool:
    """把所有已关联清单的标签合集对齐一遍；有改动才写盘。"""
    data = _tag_colls()
    if not any(str(c.get("playlist_id") or "") for c in data):
        return False
    loc = _loc()
    before = json.dumps(loc, ensure_ascii=False, sort_keys=True)
    for c in data:
        if not str(c.get("playlist_id") or ""):
            continue
        try:
            _tag_coll_playlist_sync(c, ctx, create=False)
        except Exception as exc:
            _say(f"标签合集同步清单失败：{exc}")
    after = json.dumps(loc, ensure_ascii=False, sort_keys=True)
    changed = before != after
    if changed:
        save_state()
    return changed


async def _tags_orig_of(d: dict[str, Any]) -> list[str]:
    """这条下载最初带的标签。

    新版在入队时就把快照写进 tags_orig；老记录没有快照，就回它的详情页现抓一次补存，
    抓不到才退回当前标签（至少按钮不会把标签清空）。
    """
    cur = [str(x) for x in (d.get("tags") or []) if str(x).strip()]
    orig = d.get("tags_orig")
    if isinstance(orig, list) and orig:
        return [str(x) for x in orig if str(x).strip()]
    code = str(d.get("code") or "")
    if code:
        try:
            html = await fetch("watch", params={"v": code}, rescue=False)
            v = parse_video(html, code, urljoin(_state["base"], f"watch?v={code}"))
            got = list(dict.fromkeys(str(t) for t in (v.tags or []) if str(t).strip()))
            if got:
                d["tags_orig"] = got
                save_state()
                return got
        except Exception:
            pass
    return cur


@app.get("/api/download-tags")
async def download_tags_get(path: str = Query(...)):
    """读一条下载记录上的标签；顺手带上「原来那份」快照，给一键改回用。"""
    d = _dl_by_path(path)
    if not d:
        raise HTTPException(404, "下载库里没有这一条")
    tags = [str(x) for x in (d.get("tags") or []) if str(x)]
    orig = [str(x) for x in (d.get("tags_orig") or []) if str(x)]
    if not orig and str(d.get("code") or ""):
        # 老记录没快照：趁这次读取去详情页补一份，补到就存进 downloads.json
        try:
            orig = await _tags_orig_of(d)
        except Exception:
            orig = []
    return {"path": str(d.get("path") or ""), "tags": tags,
            "labels": [tag_label(t) for t in tags],
            "orig": orig, "origReady": bool(orig),
            "origLabels": [tag_label(t) for t in orig],
            "code": str(d.get("code") or "")}


@app.post("/api/download-tags")
async def download_tags_set(body: dict[str, Any]):
    """改一条下载记录上的标签；同时存进 downloads.json，重启后还在。

    body 带 restore=true 时不看 tags，直接把标签改回最初那份快照。
    """
    d = _dl_by_path(str(body.get("path") or ""))
    if not d:
        raise HTTPException(404, "下载库里没有这一条")
    if body.get("restore"):
        tags = await _tags_orig_of(d)
        d["tags"] = list(tags)
        _auto_tag_colls_for(str(d.get("path") or ""), d["tags"])
        save_state()
        return {"ok": True, "restored": True, "path": str(d.get("path") or ""),
                "tags": list(tags), "labels": [tag_label(t) for t in tags],
                "orig": list(tags)}
    tags = _norm_tag_list(body.get("tags"))
    d["tags"] = tags
    _auto_tag_colls_for(str(d.get("path") or ""), d["tags"])
    save_state()
    return {"ok": True, "path": str(d.get("path") or ""), "tags": tags,
            "labels": [tag_label(t) for t in tags]}


def _tag_coll_context() -> dict[str, Any]:
    """标签合集接口一次请求共用：下载记录只规范化一次，标签族只展开一次，文件存在性只查一次。

    以前每个合集都从 636 条下载记录重新拆标签并重读官方标签库，532 个合集就是几十万次
    重复工作，接口卡住 1.3 秒，点击后还会把主线程整体堵住。这里预计算为只读快照，成员
    判定仍沿用原来的别名族交集规则。
    """
    fam = _tag_family_map()
    records: list[dict[str, Any]] = []
    for d in _state.get("downloads") or []:
        path = str(d.get("path") or "")
        if not path:
            continue
        tags = {str(x).strip() for x in (d.get("tags") or []) if str(x).strip()}
        expanded = set(tags)
        for t in tags:
            ws = fam.get(t)
            if ws:
                expanded.update(ws)
        nm = d.get("name") or Path(path).name
        records.append({
            "_path": path, "_expanded": expanded,
            "path": path, "name": nm,
            "title": d.get("title") or nm or Path(path).stem,
            "cover": d.get("cover") or "", "code": d.get("code") or "",
            "genre": d.get("genre") or "", "author": d.get("author") or "",
            "quality": d.get("quality") or "",
            "size": int(d.get("size") or 0), "status": d.get("status") or "done",
            "exists": Path(path).is_file(),
            "tags": sorted(tags),
        })
    return {"records": records}


@app.get("/api/tag-colls")
def tag_colls_list():
    """标签本地合集 + 每个合集当前的成员（从下载库现算，不另存一份）。"""
    try:
        _auto_tag_colls_backfill()
    except Exception as exc:
        _say(f"自动标签合集回填失败：{exc}")
    ctx = _tag_coll_context()
    try:
        _sync_linked_tag_coll_playlists(ctx)
    except Exception as exc:
        _say(f"标签合集同步清单失败：{exc}")
    out = []
    for c in _tag_colls():
        items = _tag_coll_items(c, ctx)
        out.append({"id": c.get("id") or "", "name": c.get("name") or "未命名合集",
                    "tags": c.get("tags") or [], "at": c.get("at") or 0,
                    "auto": bool(c.get("auto") or False),
                    "count": len(items), "items": items,
                    "playlist_id": str(c.get("playlist_id") or "")})
    # 直接返回紧凑 JSON，绕过 FastAPI 对大嵌套 dict 的逐字段编码；这是纯界面读取接口，
    # 不需要经过响应模型。数据不变时内容完全等价，前端照样按 JSON 解析。
    body = json.dumps({"colls": out}, ensure_ascii=False, separators=(",", ":"))
    return Response(content=body, media_type="application/json")


@app.post("/api/tag-colls")
async def tag_colls_create(body: dict[str, Any]):
    name = str(body.get("name") or "").strip()
    if not name:
        raise HTTPException(400, "给合集起个名字")
    tags = _norm_tag_list(body.get("tags"))
    pinned = [str(x) for x in (body.get("pinned") or []) if str(x).strip()]
    excluded = [str(x) for x in (body.get("excluded") or []) if str(x).strip()]
    if not tags and not pinned:
        raise HTTPException(400, "至少选一个标签")
    data = _tag_colls()
    cid = uuid.uuid4().hex[:12]
    data.insert(0, {"id": cid, "name": name[:60], "tags": tags,
                    "pinned": list(dict.fromkeys(pinned)),
                    "excluded": list(dict.fromkeys(excluded)), "at": time.time()})
    _save_tag_colls(data)
    return {"ok": True, "id": cid}


@app.post("/api/tag-colls/sync")
async def tag_colls_sync(body: dict[str, Any]):
    """把标签合集添加／同步到侧边栏的播放清单；重复点击就再对齐一次。"""
    cid = str(body.get("id") or "")
    data = _tag_colls()
    hit = next((c for c in data if str(c.get("id")) == cid), None)
    if not hit:
        raise HTTPException(404, "没有这个合集")
    ctx = _tag_coll_context()
    pl, created = _tag_coll_playlist_sync(hit, ctx, create=True)
    if pl is None:
        raise HTTPException(500, "没能创建清单")
    _save_tag_colls(data)
    save_state()
    return {"ok": True, "id": cid, "playlist_id": str(pl.get("id") or ""),
            "title": str(pl.get("title") or ""), "created": created,
            "count": len(pl.get("items") or [])}


@app.post("/api/tag-colls/edit")
async def tag_colls_edit(body: dict[str, Any]):
    """改名 / 改绑定标签。"""
    cid = str(body.get("id") or "")
    data = _tag_colls()
    hit = next((c for c in data if str(c.get("id")) == cid), None)
    if not hit:
        raise HTTPException(404, "没有这个合集")
    old_name = str(hit.get("name") or "")
    if "name" in body:
        name = str(body.get("name") or "").strip()
        if not name:
            raise HTTPException(400, "名字不能为空")
        hit["name"] = name[:60]
    if "tags" in body:
        tags = _norm_tag_list(body.get("tags"))
        if not tags:
            raise HTTPException(400, "至少选一个标签")
        hit["tags"] = tags
    _save_tag_colls(data)
    if hit.get("playlist_id"):
        pl, _ = _tag_coll_playlist_sync(hit, _tag_coll_context(), create=False,
                                        title=str(hit.get("name") or "") if str(hit.get("name") or "") != old_name else None)
        if pl is not None:
            save_state()
    return {"ok": True, "id": cid}


@app.post("/api/tag-colls/delete")
async def tag_colls_delete(body: dict[str, Any]):
    cid = str(body.get("id") or "")
    data = _tag_colls()
    left = [c for c in data if str(c.get("id")) != cid]
    if len(left) == len(data):
        raise HTTPException(404, "没有这个合集")
    hit = next(c for c in data if str(c.get("id")) == cid)
    _save_tag_colls(left)
    pid = str(hit.get("playlist_id") or "")
    if pid:
        loc = _loc()
        pls = loc.get("playlists") or []
        kept = [p for p in pls if str(p.get("id")) != pid and str(p.get("tag_coll_id") or "") != cid]
        if len(kept) != len(pls):
            loc["playlists"] = kept
            save_state()
    return {"ok": True, "id": cid}


@app.post("/api/tag-colls/member")
async def tag_colls_member(body: dict[str, Any]):
    """把某条下载手动加进 / 移出合集；移出只影响这一个合集，不改视频标签。"""
    cid = str(body.get("id") or "")
    path = str(body.get("path") or "")
    add = bool(body.get("add"))
    data = _tag_colls()
    hit = next((c for c in data if str(c.get("id")) == cid), None)
    if not hit:
        raise HTTPException(404, "没有这个合集")
    if not _dl_by_path(path):
        raise HTTPException(404, "下载库里没有这一条")
    pinned = [str(x) for x in (hit.get("pinned") or []) if str(x)]
    excluded = [str(x) for x in (hit.get("excluded") or []) if str(x)]
    if add:
        if path in excluded:
            excluded.remove(path)
        if path not in pinned:
            pinned.insert(0, path)
    else:
        if path in pinned:
            pinned.remove(path)
        if path not in excluded:
            excluded.insert(0, path)
    hit["pinned"] = pinned
    hit["excluded"] = excluded
    _save_tag_colls(data)
    if hit.get("playlist_id"):
        pl, _ = _tag_coll_playlist_sync(hit, _tag_coll_context(), create=False)
        if pl is not None:
            save_state()
    return {"ok": True, "id": cid, "path": path, "add": add}


LOCAL_COLL_GENRE = "本地文件夹"
LOCAL_COLLS_FILE = DATA_DIR / "local_colls.json"


def _local_colls() -> dict[str, dict]:
    """登记过的本地文件夹合集：{"本地文件夹|||<文件夹名>": {dir, deep, at}}。

    登记了才会出现在下载页 / 链接页的合集列表里，能改封面、能改名、能整组连播。
    """
    try:
        raw = json.loads(LOCAL_COLLS_FILE.read_text("utf-8"))
        return raw if isinstance(raw, dict) else {}
    except Exception:
        return {}


def _save_local_colls(data: dict) -> None:
    try:
        LOCAL_COLLS_FILE.write_text(json.dumps(data, ensure_ascii=False, indent=2), "utf-8")
    except Exception as exc:
        _say(f"本地合集记录没写进去：{exc}")


def _local_coll_key(dir_name: str) -> str:
    nm = _safe_name(dir_name or LOCAL_COLL_GENRE, 60) or LOCAL_COLL_GENRE
    return f"{LOCAL_COLL_GENRE}|||{nm}"


def _thumb_url(path: str, mtime: int) -> str:
    return f"/api/local-thumb?path={quote(path, safe='')}&at={int(mtime)}"


def _scan_dir(root_dir: Path, deep: bool, limit: int = 800) -> dict[str, Any]:
    """把一个目录里的视频列成合集条目。

    字段跟下载记录对齐（path / title / size / at / exists / genre / folder / status），
    封面直接给本地抽帧地址，播放清单和合集方块那套不用另起一套。
    """
    if not root_dir.is_dir():
        return {"ok": False, "items": [], "reason": f"这个文件夹不存在：{root_dir}"}
    found: list[Path] = []
    if deep:
        for cur, dirs, names in os.walk(root_dir):
            dirs[:] = [d for d in dirs if not d.startswith(".")]
            for nm in names:
                fp = Path(cur) / nm
                if fp.suffix.lower() in _VIDEO_EXTS:
                    found.append(fp)
            if len(found) >= limit:
                break
    else:
        try:
            entries = list(root_dir.iterdir())
        except OSError as exc:
            return {"ok": False, "items": [], "reason": f"这个文件夹打不开：{exc}"}
        for fp in entries:
            if fp.suffix.lower() in _VIDEO_EXTS and fp.is_file():
                found.append(fp)
    found.sort(key=lambda q: _nat_key(q.name))
    found = found[:limit]
    items: list[dict[str, Any]] = []
    folder = root_dir.name or LOCAL_COLL_GENRE
    for fp in found:
        try:
            st = fp.stat()
        except OSError:
            continue
        items.append({"name": fp.name, "title": fp.stem, "path": str(fp),
                      "size": st.st_size, "at": int(st.st_mtime),
                      "exists": True, "quality": "",
                      "cover": _thumb_url(str(fp), int(st.st_mtime)),
                      "status": "done", "kind": fp.suffix.lstrip(".").lower(),
                      "code": "", "author": "", "queue": 0, "pct": 100,
                      "genre": LOCAL_COLL_GENRE, "folder": folder})
    reason = "" if items else "这个文件夹里没有 mp4 / mkv / webm 这类浏览器能放的视频"
    return {"ok": True, "items": items, "count": len(items), "reason": reason}


_LOCAL_CACHE: dict[str, tuple[float, list[dict[str, Any]]]] = {}
_LOCAL_CACHE_TTL = 20.0


def _local_coll_items(info: dict) -> list[dict[str, Any]]:
    """登记合集的当前内容（20 秒内复用，别让 1.6 秒自刷把磁盘扫穿）。"""
    dir_str = str(info.get("dir") or "")
    if not dir_str:
        return []
    hit = _LOCAL_CACHE.get(dir_str)
    now = time.time()
    if hit and now - hit[0] < _LOCAL_CACHE_TTL:
        return hit[1]
    res = _scan_dir(Path(dir_str), bool(info.get("deep")), 1200)
    items = res.get("items") or []
    _LOCAL_CACHE[dir_str] = (now, items)
    return items


def _local_coll_of_path(path: str) -> str:
    """这个文件属于哪个登记过的本地合集（不在任何合集里就返回空串）。"""
    if not path:
        return ""
    p = Path(path)
    for k, info in _local_colls().items():
        try:
            if Path(str(info.get("dir") or "")) in p.parents:
                return k
        except Exception:
            continue
    return ""


@app.post("/api/local-scan")
async def local_scan(body: dict[str, Any]):
    """把一个本地文件夹里的视频列成一个合集，前端直接丢给播放器当播放清单。"""
    raw_dir = str(body.get("dir") or "").strip().strip('"').strip("'")
    if not raw_dir:
        raise HTTPException(400, "先给一个文件夹路径")
    try:
        limit = max(1, min(2000, int(body.get("limit") or 800)))
    except Exception:
        limit = 800
    root_dir = Path(raw_dir)
    info = await asyncio.to_thread(_scan_dir, root_dir, bool(body.get("deep")), limit)
    info["dir"] = str(root_dir)
    return info


@app.post("/api/local-coll/save")
async def local_coll_save(body: dict[str, Any]):
    """把扫到的文件夹登记成一个持久合集：之后它就跟下载页那些合集并排出现。"""
    raw_dir = str(body.get("dir") or "").strip().strip('"').strip("'")
    if not raw_dir:
        raise HTTPException(400, "先给一个文件夹路径")
    root = Path(raw_dir)
    deep = bool(body.get("deep"))
    res = await asyncio.to_thread(_scan_dir, root, deep, 1200)
    if not res.get("ok"):
        raise HTTPException(400, res.get("reason") or "这个文件夹扫不到东西")
    key = _local_coll_key(root.name)
    data = _local_colls()
    data[key] = {"dir": str(root), "deep": deep, "at": time.time()}
    _save_local_colls(data)
    _LOCAL_CACHE.pop(str(root), None)
    return {"ok": True, "key": key, "dir": str(root),
            "count": res.get("count") or 0, "reason": res.get("reason") or "",
            "items": res.get("items") or []}


@app.post("/api/local-coll/remove")
async def local_coll_remove(body: dict[str, Any]):
    """取消登记（只从列表里拿掉，磁盘上的文件一个都不动）。"""
    key = str(body.get("key") or "")
    data = _local_colls()
    info = data.pop(key, None)
    _save_local_colls(data)
    if info:
        _LOCAL_CACHE.pop(str(info.get("dir") or ""), None)
    return {"ok": True, "key": key}


@app.post("/api/local-coll/rename")
async def local_coll_rename(body: dict[str, Any]):
    """给本地合集改名：磁盘上的文件夹跟着改，登记表里的键一起迁。"""
    key = str(body.get("key") or "")
    new = _safe_name(str(body.get("name") or ""), 60)
    data = _local_colls()
    info = data.get(key)
    if not info:
        raise HTTPException(404, "没有登记过这个本地合集")
    if not new:
        raise HTTPException(400, "名字不能为空（只允许 Windows 文件名里合法的字符）")
    root = Path(str(info.get("dir") or ""))
    target = root.with_name(new)
    if target != root:
        if target.exists():
            raise HTTPException(409, "同级目录下已经有同名文件夹了")
        try:
            await asyncio.to_thread(root.rename, target)
        except OSError as exc:
            raise HTTPException(500, f"改名失败：{exc}")
    new_key = _local_coll_key(target.name)
    data.pop(key, None)
    data[new_key] = {**info, "dir": str(target)}
    _save_local_colls(data)
    _LOCAL_CACHE.pop(str(root), None)
    _LOCAL_CACHE.pop(str(target), None)
    return {"ok": True, "key": new_key, "folder": target.name, "dir": str(target)}


# 本地视频的缩略图：用 ffmpeg 从片子里截一帧，按「路径 + mtime」缓存成 jpg。
# 本地文件没有站点封面，清单里就靠这个当预览图。
_THUMB_DIR = DATA_DIR / "thumbs"
_THUMB_MEM: dict[str, Path] = {}


def _thumb_key(path: str, mtime: int) -> str:
    return hashlib.md5(f"{path}|{mtime}".encode("utf-8")).hexdigest()[:20]


def _grab_thumb(path: str, mtime: int, at: float = 8.0) -> Path | None:
    """截一帧存到 data/thumbs/<md5>.jpg；同一个文件只做一次。"""
    key = _thumb_key(path, mtime)
    if key in _THUMB_MEM and _THUMB_MEM[key].is_file():
        return _THUMB_MEM[key]
    out = _THUMB_DIR / f"{key}.jpg"
    if out.is_file() and out.stat().st_size > 800:
        _THUMB_MEM[key] = out
        return out
    ff = _ffmpeg()
    if not ff or not os.path.isfile(ff):
        return None
    try:
        _THUMB_DIR.mkdir(parents=True, exist_ok=True)
    except OSError:
        return None
    seek = max(3.0, float(at or 8.0))
    tmp = out.with_suffix(".tmp.jpg")
    # 太短的片子 seek 过头会截不到：退回 1 秒、再退回 0 秒
    for ss in (seek, 1.0, 0.0):
        try:
            r = subprocess.run(
                [ff, "-y", "-loglevel", "error", "-ss", f"{ss:.2f}", "-i", path,
                 "-frames:v", "1", "-an", "-vf", "scale=320:-2",
                 "-q:v", "5", str(tmp)],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                timeout=45, creationflags=_NO_WIN)
        except Exception:
            continue
        if r.returncode == 0 and tmp.is_file() and tmp.stat().st_size > 800:
            try:
                tmp.replace(out)
            except OSError:
                pass
            _THUMB_MEM[key] = out
            return out
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
    # 特殊编码 / 坏帧实在抽不出来，也别让整组封面空着：给一张统一占位图
    try:
        r = subprocess.run(
            [ff, "-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=0x20202a:s=320x180",
             "-frames:v", "1", "-q:v", "5", str(tmp)],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=20, creationflags=_NO_WIN)
        if r.returncode == 0 and tmp.is_file() and tmp.stat().st_size > 100:
            try:
                tmp.replace(out)
            except OSError:
                pass
            _THUMB_MEM[key] = out
            return out
    except Exception:
        pass
    return None


@app.get("/api/local-thumb")
def local_thumb(path: str = Query(...), at: float = 8.0):
    """本地视频的一帧缩略图。用文件 mtime 当缓存键，文件换了自动重截。"""
    p = Path(path)
    if not p.is_file():
        raise HTTPException(404, "文件不存在")
    # 下载中的半截文件解不出画面：抽出来只会是那张统一灰占位图，还被浏览器
    # 缓存七天（v526 之前新下载封面全灰的根因之一）。等下完再来抽。
    _pg = _progress.get(path)
    if _pg and _pg.get("status") in ("queued", "downloading", "paused"):
        raise HTTPException(404, "还在下载，等完成后再抽帧")
    try:
        mtime = int(p.stat().st_mtime)
    except OSError:
        mtime = 0
    got = _grab_thumb(str(p), mtime, at)
    if not got:
        raise HTTPException(404, "截不到缩略图（没装 ffmpeg，或者这个格式解不了）")
    return FileResponse(got, media_type="image/jpeg",
                        headers={"Cache-Control": "max-age=604800"})


@app.post("/api/local-thumb-batch")
def local_thumb_batch(body: dict[str, Any]):
    """清单一次要好几十张：后端并行截，前端只等一次。"""
    raw = body.get("paths") or []
    if not isinstance(raw, list):
        raw = []
    paths = [str(x) for x in raw[:120] if x]
    try:
        at = float(body.get("at") or 8.0)
    except Exception:
        at = 8.0

    def _one(pp: str) -> tuple[str, str]:
        p = Path(pp)
        if not p.is_file():
            return pp, ""
        _pg = _progress.get(pp)
        if _pg and _pg.get("status") in ("queued", "downloading", "paused"):
            return pp, ""   # 下载中抽不出画面，别产灰占位图
        try:
            created = int(p.stat().st_mtime)
        except OSError:
            created = 0
        got = _grab_thumb(str(p), created, at)
        if not got:
            return pp, ""
        return pp, f"/api/local-thumb?path={quote(str(p))}&at={at:g}"

    out: dict[str, str] = {}
    with ThreadPoolExecutor(max_workers=4) as pool:
        for pp, url in pool.map(_one, paths):
            if url:
                out[pp] = url
    return {"ok": True, "thumbs": out, "count": len(out)}


@app.post("/api/open-file")
def open_file(body: dict[str, Any]):
    p = Path(body.get("path", ""))
    if not p.is_file():
        raise HTTPException(404, "文件不存在")
    try:
        if sys.platform == "win32":
            os.startfile(str(p))  # noqa: S606
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(p)])
        else:
            subprocess.Popen(["xdg-open", str(p)])
    except Exception as exc:
        raise HTTPException(500, f"打开失败：{exc}")
    return {"ok": True}


if STATIC_DIR.exists():
    app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


def _port_busy(port: int) -> bool:
    """端口已被占用（多半是上一份自己还在跑）。"""
    import socket

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        try:
            s.bind(("127.0.0.1", port))
        except OSError:
            return True
    return False


def _alive(url: str) -> bool:
    """确认占用端口的确实是本程序（打了个轻量接口）。"""
    import urllib.request

    try:
        with urllib.request.urlopen(f"{url}api/settings", timeout=4) as r:
            return r.status == 200 and b"base" in r.read(400)
    except Exception:
        return False


def _app_hwnds(marker: str = "Han1meViewer PC") -> list[int]:
    """找标题含 marker 的所有可见顶层窗口句柄（原生窗口被藏进托盘时是空的）。"""
    import ctypes
    from ctypes import wintypes

    user32 = ctypes.windll.user32
    hits: list[int] = []
    enum_proc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def each(hwnd, _lparam):
        if not user32.IsWindowVisible(hwnd):
            return True
        n = user32.GetWindowTextLengthW(hwnd)
        if n:
            buf = ctypes.create_unicode_buffer(n + 1)
            user32.GetWindowTextW(hwnd, buf, n + 1)
            title = buf.value.strip()
            if title == marker or title.startswith(marker + " - "):
                hits.append(hwnd)
        return True

    try:
        user32.EnumWindows(enum_proc(each), 0)
    except Exception:
        return []
    return hits


def _app_hwnd(marker: str = "Han1meViewer PC") -> int:
    """找标题含 marker 的可见顶层窗口，返回句柄（没有就 0）。"""
    hits = _app_hwnds(marker)
    return hits[0] if hits else 0


def _focus_app_window(marker: str = "Han1meViewer PC") -> bool:
    """把已经开着的应用窗口还原、提到前台（不改大小、不动别的窗口）。"""
    import ctypes

    user32 = ctypes.windll.user32
    hwnd = _app_hwnd(marker)
    if not hwnd:
        return False
    try:
        if user32.IsIconic(hwnd):
            user32.ShowWindow(hwnd, 9)      # SW_RESTORE
        user32.BringWindowToTop(hwnd)
        user32.SetForegroundWindow(hwnd)
    except Exception:
        return False
    return True


def _dpi_aware() -> None:
    """让本进程按物理像素干活：否则 Win32 窗口坐标会被系统按 150% 缩放虚拟化，
    MoveWindow 拿到的 1440 会被再缩一次，窗口反而变小。

    注意 SetProcessDpiAwarenessContext 的入参是指针 HANDLE，必须用 c_void_p(-4)；
    直接传 Python 的 int -4 会被截断成无效值，函数返回 0（失败）但不抛异常。
    """
    import ctypes

    try:
        if ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4)):
            return
    except Exception:
        pass
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        pass


def _fit_window(marker: str = "Han1meViewer PC", w: int = 1440, h: int = 900) -> None:
    """把应用窗口摆成 1440x900（CSS 像素）居中；太小（Edge 记住了旧的窄尺寸）就纠正。

    注意：本机是 150% 缩放，MoveWindow 吃的是物理像素，所以要先乘 DPI 比例，
    否则 1440x900 物理像素只等于 960x600 CSS，窗口会明显偏小。
    """
    import ctypes
    from ctypes import wintypes

    _dpi_aware()
    user32 = ctypes.windll.user32
    hwnd = _app_hwnd(marker)
    if not hwnd:
        return
    if user32.IsIconic(hwnd):
        user32.ShowWindow(hwnd, 9)
        time.sleep(0.35)
    try:
        scale = user32.GetDpiForWindow(hwnd) / 96.0
    except Exception:
        scale = 1.0
    if scale <= 0:
        scale = 1.0

    class RECT(ctypes.Structure):
        _fields_ = [("left", wintypes.LONG), ("top", wintypes.LONG),
                    ("right", wintypes.LONG), ("bottom", wintypes.LONG)]

    work = RECT()
    try:
        user32.SystemParametersInfoW(0x0030, 0, ctypes.byref(work), 0)  # SPI_GETWORKAREA
        avail_w, avail_h = work.right - work.left, work.bottom - work.top
        ox, oy = work.left, work.top
    except Exception:
        avail_w, avail_h, ox, oy = user32.GetSystemMetrics(0), user32.GetSystemMetrics(1), 0, 0

    target_w = min(int(w * scale), avail_w)
    target_h = min(int(h * scale), avail_h)

    rect = wintypes.RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(rect))
    cw, ch = rect.right - rect.left, rect.bottom - rect.top
    # 尺寸够大但位置在屏幕外（Edge 记住了跨屏/负坐标）也要纠正，
    # 否则窗口整个跑到工作区右边，用户看不到也点不着。
    offscreen = (rect.right <= ox or rect.left >= ox + avail_w or
                 rect.bottom <= oy or rect.top >= oy + avail_h)
    if cw >= target_w * 0.98 and ch >= target_h * 0.98 and not offscreen:
        return
    x = ox + max(0, (avail_w - target_w) // 2)
    y = oy + max(0, (avail_h - target_h) // 3)
    try:
        user32.MoveWindow(hwnd, x, y, target_w, target_h, True)
    except Exception:
        pass


def _apply_win_icon() -> None:
    """把任务栏图标固定成红色 H：直接给主窗口发 WM_SETICON。

    原生 WebView2 窗口和 Edge --app= 回退窗口都走这里，后者以前一直显示 Edge 图标。
    v496：图标句柄缓存在本进程里反复用（每次 LoadImage 会漏句柄），并且应用到这个
    进程名下所有可见的同名窗口，避免出现两个窗口只贴了其中一个。
    """
    try:
        import ctypes
        from ctypes import wintypes
        u = ctypes.windll.user32
        u.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
        u.FindWindowW.restype = wintypes.HWND
        u.LoadImageW.argtypes = [wintypes.HINSTANCE, wintypes.LPCWSTR, wintypes.UINT, ctypes.c_int, ctypes.c_int, wintypes.UINT]
        u.LoadImageW.restype = wintypes.HANDLE
        u.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
        u.SendMessageW.restype = wintypes.LPARAM
        hwnds = _app_hwnds()
        ico = STATIC_DIR / "icon-h.ico"
        if not hwnds or not ico.exists():
            return
        # 多个线程可能同时第一次贴图标：句柄只加载一次，避免互相覆盖导致任务栏一会儿换一个
        with _ICON_LOCK:
            handles = _WIN.get("hicon_handles")
            if not handles:
                handles = []
                for cid, sz in ((0, (16, 16)), (1, (256, 256))):
                    h = u.LoadImageW(None, str(ico), 1, sz[0], sz[1], 0x10)  # IMAGE_ICON | LR_LOADFROMFILE
                    if h:
                        handles.append((cid, h))
                _WIN["hicon_handles"] = handles
        for hwnd in hwnds:
            for cid, h in handles:
                u.SendMessageW(hwnd, 0x0080, cid, h)  # WM_SETICON
    except Exception:
        pass


def _icon_keeper_loop() -> None:
    """v496：持续把红色 H 贴回应用窗口。

    Edge --app= 回退窗口的图标是用本进程的 HICON 句柄贴上去的，本进程一退出句柄失效，
    任务栏就会弹回 Edge 图标；Edge 页面加载完有时也会自己把图标改回去。所以只要本进程
    还活着，就隔一会儿检查并把红色 H 重新贴上（原生 WebView2 窗口同样适用，开销可忽略）。
    """
    if _WIN.get("icon_keeper_started"):
        return
    _WIN["icon_keeper_started"] = True
    while not _WIN.get("tray_exit"):
        time.sleep(1.2)
        _apply_win_icon()


def _settle_window(seconds: float = 16.0) -> None:
    """等窗口起来 → 还原（父进程从 wscript 继承了 SW_HIDE，窗口常常是最小化的）→ 纠正尺寸。"""
    import ctypes
    from ctypes import wintypes

    user32 = ctypes.windll.user32
    deadline = time.time() + seconds
    while time.time() < deadline:
        time.sleep(0.25)
        hwnd = _app_hwnd()
        if not hwnd:
            continue
        if user32.IsIconic(hwnd):
            user32.ShowWindow(hwnd, 9)      # SW_RESTORE
            time.sleep(0.45)
            continue
        _fit_window()
        rect = wintypes.RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(rect))
        if rect.right - rect.left > 900 and rect.bottom - rect.top > 500:
            _apply_win_icon()
            import threading
            threading.Timer(0.6, _apply_win_icon).start()
            _focus_app_window()
            return


def _find_edge_exe() -> Optional[Path]:
    """找 Microsoft Edge 的可执行文件：x86 / x64 / 当前用户安装都认（v494）。"""
    cands: list[Path] = []
    for envk, sub in (("ProgramFiles(x86)", r"Microsoft\Edge\Application\msedge.exe"),
                      ("ProgramFiles", r"Microsoft\Edge\Application\msedge.exe"),
                      ("LOCALAPPDATA", r"Microsoft\Edge\Application\msedge.exe")):
        v = os.environ.get(envk)
        if v:
            cands.append(Path(v) / sub)
    cands += [Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
              Path(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe")]
    for c in cands:
        try:
            if c.is_file():
                return c
        except OSError:
            pass
    w = shutil.which("msedge.exe") or shutil.which("msedge")
    return Path(w) if w else None


def _open_window(url: str, wait: bool = False) -> None:
    # 窗口已经开着就只把它叫出来，别再开第二个（不动用户自己调过的尺寸）
    if _focus_app_window():
        # 刚被 WM_CLOSE 关掉的窗口还能查到句柄：盯 2 秒，期间它消失了就照常开新窗口
        alive = True
        for _ in range(8):
            time.sleep(0.25)
            if _app_hwnd() is None:
                alive = False
                break
        if alive:
            return
    edge = _find_edge_exe()
    if edge:
        # wscript 用 SW_HIDE 拉起本进程，这个 STARTUPINFO 会一路继承给 Edge，
        # 结果是应用窗口一出生就是最小化的。显式要求正常显示。
        si = None
        if sys.platform == "win32":
            si = subprocess.STARTUPINFO()
            si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
            si.wShowWindow = 1              # SW_SHOWNORMAL
        subprocess.Popen([
            str(edge), f"--app={url}", "--window-title=Han1meViewer PC",
            "--window-size=1440,900", "--disable-features=Translate",
        ], startupinfo=si)
    else:
        webbrowser.open(url)
        return

    import threading
    _say(f"已打开 Edge 窗口：{url}（{edge}）")

    # v496：Edge 回退窗口的「住后台 + 红 H 图标」全靠本进程守着，先把状态记下来。
    _WIN["edge_url"] = url
    if not _WIN.get("icon_keeper_started"):
        threading.Thread(target=_icon_keeper_loop, daemon=True, name="icon-keeper").start()

    if wait:
        # 重复启动时本进程马上就要退出，daemon 线程会被一起带走，所以同步等
        _settle_window()
        return

    threading.Thread(target=_settle_window, daemon=True).start()
    # Edge 回退窗口不是 pywebview 窗口，关掉它就等于进程退出；这里补上系统托盘，
    # 让点 X 之后服务、下载继续后台运行，托盘可恢复窗口或彻底退出。
    if not _WIN.get("win") and os.name == "nt" and not _WIN.get("edge_tray_started"):
        _WIN["edge_tray_started"] = True
        threading.Thread(target=_edge_tray_loop, args=(url,), daemon=True,
                         name="edge-tray").start()
        if not _WIN.get("edge_watch_started"):
            threading.Thread(target=_edge_win_watch, daemon=True, name="edge-watch").start()


def _quiet_log() -> None:
    """无控制台启动（pythonw/pyw）时把 stdout/stderr 接到 data/app.log。

    pythonw 下 sys.stdout 是 None，任何 print() 都会抛 AttributeError 直接崩掉进程，
    uvicorn 的日志配置也会去引用 sys.stdout —— 所以先把这两个口子接上文件再往下走。
    """
    if sys.stdout is not None and sys.stderr is not None:
        return
    log_path = DATA_DIR / "app.log"
    try:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        # 太大就清一次，别让它无限长
        if log_path.exists() and log_path.stat().st_size > 2 * 1024 * 1024:
            log_path.write_text("", encoding="utf-8")
        stream = open(log_path, "a", encoding="utf-8", buffering=1)
    except OSError:
        return
    if sys.stdout is None:
        sys.stdout = stream
    if sys.stderr is None:
        sys.stderr = stream

    import logging

    fh = logging.FileHandler(log_path, encoding="utf-8")
    fh.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    root = logging.getLogger()
    root.addHandler(fh)
    root.setLevel(logging.INFO)


# ───────────── 原生窗口（WebView2 / pywebview） ─────────────

WIN_STATE_FILE = DATA_DIR / "window.json"
_WIN: dict[str, Any] = {}
_ICON_LOCK = threading.Lock()
_TRAY_TITLE = "Han1meViewer PC"


def _tray_ready() -> bool:
    """托盘是否已经挂好：WinForms 或纯 Win32 任一种都算。"""
    return _WIN.get("tray") is not None or _WIN.get("w32_tray") is not None


def _start_native_w32_tray(win: Any) -> None:
    """v500：原生 WebView2 也优先用纯 Win32 托盘，装不上再退回 WinForms。

    以前只有 Edge 回退用了 Win32 托盘，原生窗口还依赖 pythonnet/WinForms；别的电脑
    CLR/WinForms 一旦初始化失败，界面正常但关窗后没有托盘图标，看起来就是「不能
    常驻后台」。这里跟 Edge 模式统一成同一套 Win32 托盘实现。
    """
    if _WIN.get("w32_tray_loop_started"):
        return
    _WIN["w32_tray_loop_started"] = True

    def run() -> None:
        ok = False
        try:
            ok = _win32_tray_loop("", native=True)
        except Exception as exc:
            _say(f"Win32 托盘启动失败（原生窗口），改用 WinForms 托盘：{exc}")
        if not ok:
            _say("Win32 托盘不可用（原生窗口），改用 WinForms 托盘")
            _schedule_tray_icon(win)

    threading.Thread(target=run, daemon=True, name="w32-tray").start()


def _webview2_runtime_ok() -> bool:
    """系统有没有 WebView2 Evergreen Runtime（便携包只带 Loader，不带运行时）。"""
    if os.environ.get("HAN1ME_PC_FORCE_EDGE", "").strip() == "1":
        return False
    try:
        import winreg
    except Exception:
        return False
    clsid = r"SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
    for hive, sub in (
        (winreg.HKEY_LOCAL_MACHINE, clsid),
        (winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"),
        (winreg.HKEY_CURRENT_USER, clsid),
    ):
        try:
            with winreg.OpenKey(hive, sub) as k:
                pv, _ = winreg.QueryValueEx(k, "pv")
                if pv and str(pv).strip() not in ("", "0.0.0.0"):
                    return True
        except OSError:
            pass
    return False


def _native_available() -> bool:
    """装了 pywebview + WebView2 运行时才能开自己的窗口。"""
    if not _webview2_runtime_ok():
        return False
    try:
        import webview  # noqa: F401
    except Exception:
        return False
    return True


def _busy_downloads() -> int:
    """还在排队/在下的任务数（从托盘彻底退出前要问一句）。"""
    fake = os.environ.get("HAN1ME_PC_FAKE_BUSY", "").strip()
    if fake.isdigit():
        return int(fake)

    n = 0
    for v in _progress.values():
        if isinstance(v, dict) and v.get("status") in ("queued", "downloading"):
            n += 1
    return n


def _win_state_load() -> dict[str, int]:
    """读上次的几何。位置允许是负数——窗口拖到屏幕左边外面一半是正常操作。"""
    try:
        raw = json.loads(WIN_STATE_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {}
    if not isinstance(raw, dict):
        return {}
    out: dict[str, int] = {}
    for k in ("width", "height"):
        v = raw.get(k)
        if isinstance(v, (int, float)) and v > 0:
            out[k] = int(v)
    for k in ("x", "y"):
        v = raw.get(k)
        if isinstance(v, (int, float)):
            out[k] = int(v)
    return out


def _win_state_now() -> dict[str, int]:
    """量一次真实窗口矩形（物理像素）换算成逻辑像素。

    这里不去读 pywebview 的 win.width / win.x：那两个是 WinForms 控件的属性，
    在非 UI 线程量会抛异常然后被吞掉，整份记录就丢了 —— 表现就是「每次开局都回到默认位置」。
    直接按标题找 HWND，用 GetWindowRect 量，任何线程都能调。
    """
    try:
        import ctypes
        from ctypes import wintypes

        hwnd = _app_hwnd("Han1meViewer PC")
        if not hwnd:
            return {}
        user32 = ctypes.windll.user32
        if user32.IsIconic(hwnd) or user32.IsZoomed(hwnd):
            return {}          # 最小化 / 最大化不记，保住上一次的普通尺寸
        r = wintypes.RECT()
        if not user32.GetWindowRect(hwnd, ctypes.byref(r)):
            return {}
        scale = user32.GetDpiForWindow(hwnd) / 96.0 or 1.0
        w = int((r.right - r.left) / scale)
        h = int((r.bottom - r.top) / scale)
        if w < 400 or h < 300:
            return {}
        return {"width": w, "height": h,
                "x": int(round(r.left / scale)), "y": int(round(r.top / scale))}
    except Exception:
        return {}


_WIN_SAVE_TIMER: list[Any] = [None]


def _win_state_save(win: Any = None) -> None:
    """记下窗口大小/位置（逻辑像素），下次开局照旧。"""
    geo = _win_state_now()
    if not geo:
        return
    try:
        WIN_STATE_FILE.write_text(json.dumps(geo, ensure_ascii=False), encoding="utf-8")
    except OSError:
        pass


def _win_state_save_soon(delay: float = 1.2) -> None:
    """拖动 / 缩放停下来一会儿再落盘：进程被强杀也不会丢位置。"""
    try:
        import threading

        t = _WIN_SAVE_TIMER[0]
        if t is not None:
            t.cancel()
        t = threading.Timer(delay, _win_state_save)
        t.daemon = True
        _WIN_SAVE_TIMER[0] = t
        t.start()
    except Exception:
        pass


def _default_window_size() -> tuple[int, int]:
    """按工作区和 DPI 算一个不越界的初始大小（逻辑像素）。"""
    try:
        import ctypes
        from ctypes import wintypes

        _dpi_aware()
        user32 = ctypes.windll.user32
        work = wintypes.RECT()
        user32.SystemParametersInfoW(0x0030, 0, ctypes.byref(work), 0)
        scale = user32.GetDpiForWindow(user32.GetDesktopWindow()) / 96.0 or 1.0
        avail_w = (work.right - work.left) / scale
        avail_h = (work.bottom - work.top) / scale
    except Exception:
        return (1120, 700)
    w = max(760, min(1240, int(avail_w * 0.86)))
    h = max(460, min(780, int(avail_h * 0.86)))
    return (w, h)


def _window_limits() -> tuple[int, int]:
    """逻辑像素下的最大可用宽高（工作区 / DPI 缩放）。"""
    try:
        import ctypes
        from ctypes import wintypes

        _dpi_aware()
        user32 = ctypes.windll.user32
        work = wintypes.RECT()
        user32.SystemParametersInfoW(0x0030, 0, ctypes.byref(work), 0)
        scale = user32.GetDpiForWindow(user32.GetDesktopWindow()) / 96.0 or 1.0
        return (int((work.right - work.left) / scale), int((work.bottom - work.top) / scale))
    except Exception:
        return (1280, 720)


def _confirm_exit_with_downloads(n: int) -> bool:
    """彻底退出时还有任务在跑：问一句，是=现在退出（下载中断），否=继续留在托盘。

    普通点关闭按钮只是把窗口藏到系统托盘，不会走这里；只有托盘菜单里的「退出」或
    系统关机/结束任务才会真正结束整个程序：窗口、内置服务、下载队列一起没。
    """
    try:
        import ctypes

        msg = (
            f"还有 {n} 个任务在下载。\n\n"
            "退出程序会把它们全部中断。\n"
            "「是」  现在退出\n"
            "「否」  不退出，留在系统托盘继续下载"
        )
        # 走统一的 _msg_box：它会自己抢焦点、置顶，不会缩在主窗口后面
        flags = 0x00000004 | 0x00000030            # YESNO | 警告图标
        return _msg_box(msg, "Han1meViewer PC", flags) == 6
    except Exception:
        return True


def _tray_show_window(win: Any = None) -> bool:
    """从托盘（或重复启动）把主窗口恢复、还原并提到前台。"""
    win = win or _WIN.get("win")
    if win is None:
        # Edge 回退窗口模式：没有 pywebview 对象，直接把 Edge 窗口重新拉起来
        edge_url = _WIN.get("edge_url")
        if not edge_url:
            return False
        try:
            _open_window(edge_url)
            _WIN["hidden_in_tray"] = False
            return True
        except Exception as exc:
            _say(f"从托盘恢复 Edge 窗口失败：{exc}")
            return False
    try:
        win.show()
        # 只有确实最小化到任务栏时才 restore：最大化后收进托盘再打开，仍保持最大化。
        try:
            import ctypes
            hwnd = _app_hwnd(_TRAY_TITLE)
            if hwnd and ctypes.windll.user32.IsIconic(hwnd):
                win.restore()
        except Exception:
            pass
        _focus_app_window(_TRAY_TITLE)
        _WIN["hidden_in_tray"] = False
        return True
    except Exception as exc:
        _say(f"从托盘恢复窗口失败：{exc}")
        return False


def _tray_hide_to_tray(win: Any = None) -> bool:
    """把主窗口藏到系统托盘；内置服务、播放与下载都继续在后台运行。"""
    win = win or _WIN.get("win")
    if win is None:
        return False
    _win_state_save(win)
    try:
        win.hide()
    except Exception as exc:
        _say(f"收进系统托盘失败：{exc}")
        return False
    _WIN["hidden_in_tray"] = True
    _say("窗口已收进系统托盘（程序、服务与下载在后台继续）")
    # 第一次只提示一次，之后安静待在托盘，不再反复打扰。
    if not _WIN.get("tray_tip_shown"):
        tray = _WIN.get("tray")
        if tray is not None:
            try:
                from System.Windows.Forms import ToolTipIcon
                tray.ShowBalloonTip(
                    2600,
                    "Han1meViewer 还在后台",
                    "点托盘图标恢复窗口；右键托盘图标可彻底退出。",
                    ToolTipIcon.Info,
                )
                _WIN["tray_tip_shown"] = True
            except Exception:
                pass
        elif _WIN.get("w32_tray") is not None:
            if _win32_tray_balloon(
                "Han1meViewer 还在后台",
                "点托盘里的红 H 图标恢复窗口；右键托盘图标可彻底退出。",
            ):
                _WIN["tray_tip_shown"] = True
    return True


def _tray_exit_app(win: Any = None) -> bool:
    """托盘菜单「退出」的唯一入口：允许真正关窗退出。"""
    win = win or _WIN.get("win")
    if win is None:
        return False
    _WIN["tray_exit"] = True
    _say("从托盘退出（原生窗口）")
    try:
        win.destroy()
        return True
    except Exception as exc:
        _WIN["tray_exit"] = False
        _say(f"从托盘退出失败：{exc}")
        return False


def _install_tray_icon(win: Any) -> bool:
    """在 WinForms UI 线程安装系统托盘图标（复用内置的 pythonnet，无需额外依赖）。

    win=None 表示 Edge 回退窗口模式：没有 pywebview 窗口对象，恢复/退出走独立函数。
    """
    if os.name != "nt" or _tray_ready():
        return _tray_ready()
    ico_path = STATIC_DIR / "icon-h.ico"
    if not ico_path.exists():
        _say("系统托盘未建立：找不到 static/icon-h.ico")
        return False
    import clr
    clr.AddReference("System.Windows.Forms")
    clr.AddReference("System.Drawing")
    from System.Drawing import Icon
    from System.Windows.Forms import (
        ContextMenuStrip, MouseButtons, NotifyIcon, ToolStripMenuItem, ToolStripSeparator,
    )

    tray = NotifyIcon()
    tray_icon = Icon(str(ico_path))
    tray.Icon = tray_icon
    tray.Text = _TRAY_TITLE
    tray.Visible = False
    menu = ContextMenuStrip()
    show_item = ToolStripMenuItem("显示主窗口")
    quit_item = ToolStripMenuItem("退出 Han1meViewer")

    def _on_show(_sender: Any, _args: Any) -> None:
        _tray_show_window(win)

    def _on_quit(_sender: Any, _args: Any) -> None:
        if win is None:
            _tray_exit_edge_app()
        else:
            _tray_exit_app(win)

    def _on_mouse_click(_sender: Any, args: Any) -> None:
        try:
            if args.Button == MouseButtons.Left:
                _tray_show_window(win)
        except Exception as exc:
            _say(f"托盘点击处理失败：{exc}")

    show_item.Click += _on_show
    quit_item.Click += _on_quit
    menu.Items.Add(show_item)
    menu.Items.Add(ToolStripSeparator())
    menu.Items.Add(quit_item)
    tray.ContextMenuStrip = menu
    tray.MouseClick += _on_mouse_click
    _WIN["tray"] = tray
    _WIN["tray_icon"] = tray_icon
    _WIN["tray_menu"] = menu
    _WIN["tray_show_item"] = show_item
    _WIN["tray_quit_item"] = quit_item
    # 让 .NET 事件和菜单项在本次进程生命周期内一直有 Python 引用，不能被回收。
    _WIN["tray_handlers"] = (_on_show, _on_quit, _on_mouse_click)
    tray.Visible = True

    # pywebview 的 closing 回调不带原因：再挂一个后置 FormClosing 处理，确保
    # Windows 关机/注销/任务管理器关闭能直接放行，不会被「藏到托盘」拦住。
    form = getattr(win, "native", None)
    if form is not None and not _WIN.get("tray_form_watch"):
        def _after_form_closing(_sender: Any, args: Any) -> None:
            try:
                from System.Windows.Forms import CloseReason
                if args.CloseReason != CloseReason.UserClosing:
                    _say(f"窗体关闭原因={args.CloseReason} cancel={args.Cancel} tray_exit={_WIN.get('tray_exit')}")
                if args.CloseReason in (
                    CloseReason.WindowsShutDown,
                    CloseReason.TaskManagerClosing,
                    CloseReason.ApplicationExitCall,
                ):
                    _WIN["tray_exit"] = True
                    args.Cancel = False
            except Exception:
                pass
        form.FormClosing += _after_form_closing
        _WIN["tray_form_watch"] = _after_form_closing

    _say("系统托盘已就绪：左键恢复窗口，右键可显示主窗口或彻底退出")
    _promote_tray_icon_async()
    return True


def _schedule_tray_icon(win: Any, attempt: int = 0) -> None:
    """把托盘安装切回 WinForms UI 线程（shown 回调本身在后台线程）。

    v496：别的电脑上 shown 回调偶尔比原生窗体就绪早一步（拿不到 form），以前直接 return，
    托盘从此没有，关窗就真退出了。现在拿不到或安装失败都隔 0.5 秒重试，最多约 12 秒。
    """
    if _tray_ready():
        return
    form = getattr(win, "native", None)
    if form is None:
        if attempt < 24:
            threading.Timer(0.5, lambda: _schedule_tray_icon(win, attempt + 1)).start()
        return

    def _retry() -> None:
        if attempt < 24:
            threading.Timer(0.5, lambda: _schedule_tray_icon(win, attempt + 1)).start()

    def _ui_install() -> None:
        try:
            if not _install_tray_icon(win):
                _retry()
        except Exception as exc:
            _say(f"系统托盘初始化失败（第 {attempt + 1} 次）：{exc}")
            _retry()

    try:
        from System import Action
        if getattr(form, "InvokeRequired", False):
            form.BeginInvoke(Action(_ui_install))
        else:
            _ui_install()
    except Exception as exc:
        _say(f"系统托盘调度失败：{exc}")
        _retry()


def _dispose_tray_icon() -> None:
    """真正退出前把托盘图标摘掉，避免残留到鼠标划过才消失。"""
    w32 = _WIN.pop("w32_tray", None)
    if w32 is not None:
        try:
            import ctypes
            ctypes.windll.shell32.Shell_NotifyIconW(2, ctypes.byref(w32["nid"]))  # NIM_DELETE
        except Exception:
            pass
    tray = _WIN.pop("tray", None)
    if tray is not None:
        try:
            tray.Visible = False
        except Exception:
            pass
        try:
            tray.Dispose()
        except Exception:
            pass
    tray_icon = _WIN.pop("tray_icon", None)
    if tray_icon is not None:
        try:
            tray_icon.Dispose()
        except Exception:
            pass
    for key in ("tray_menu", "tray_show_item", "tray_quit_item", "tray_handlers", "tray_form_watch"):
        _WIN.pop(key, None)


def _tray_exit_edge_app() -> None:
    """Edge 回退窗口模式下托盘菜单「退出」：关掉 Edge 窗口并结束整个后台进程。"""
    try:
        import ctypes
        for hwnd in _app_hwnds(_TRAY_TITLE):
            ctypes.windll.user32.PostMessageW(hwnd, 0x0010, 0, 0)  # WM_CLOSE
    except Exception:
        pass
    _dispose_tray_icon()
    _say("从托盘退出（Edge 窗口模式）")
    os._exit(0)


_W32_TRAY_CLASS = "Han1meViewerTrayWnd"
_W32_TRAY_MSG = 0x8001          # WM_APP + 1


def _promote_tray_icon_once() -> bool:
    """v499：把本程序的托盘图标设为「始终在任务栏通知区显示」。

    Win11 默认把新加的托盘图标塞进 ^ 溢出区，用户关窗后看不到图标就会以为程序没后台。
    系统会在 HKCU\\Control Panel\\NotifyIconSettings 里记录每个托盘图标，找到本进程
    （pythonw.exe）且 InitialTooltip 是本程序名的项，把 IsPromoted 置 1 即可立即显示。
    """
    try:
        import winreg
        sub = r"Control Panel\NotifyIconSettings"
        exe_norm = os.path.normcase(os.path.abspath(sys.executable or ""))
        try:
            root = winreg.OpenKey(winreg.HKEY_CURRENT_USER, sub, 0,
                                  winreg.KEY_READ | winreg.KEY_SET_VALUE)
        except OSError:
            return False
        found_ours = False
        changed = False
        with root:
            i = 0
            while True:
                try:
                    name = winreg.EnumKey(root, i)
                except OSError:
                    break
                i += 1
                try:
                    with winreg.OpenKey(root, name, 0, winreg.KEY_READ | winreg.KEY_SET_VALUE) as k:
                        tip = ""
                        exe = ""
                        try:
                            tip = str(winreg.QueryValueEx(k, "InitialTooltip")[0] or "")
                        except OSError:
                            pass
                        try:
                            exe = str(winreg.QueryValueEx(k, "ExecutablePath")[0] or "")
                        except OSError:
                            pass
                        exe = exe.strip().strip('"')
                        same_exe = bool(exe) and os.path.normcase(os.path.abspath(exe)) == exe_norm
                        ours = tip == _TRAY_TITLE or (same_exe and not tip)
                        if ours or same_exe:
                            if ours:
                                found_ours = True
                            try:
                                promoted = int(winreg.QueryValueEx(k, "IsPromoted")[0] or 0)
                            except OSError:
                                promoted = 0
                            if promoted != 1:
                                winreg.SetValueEx(k, "IsPromoted", 0, winreg.REG_DWORD, 1)
                                changed = True
                except OSError:
                    continue
        if changed:
            _say("托盘图标已设为始终在任务栏通知区显示")
            try:
                import ctypes
                ctypes.windll.user32.SendMessageTimeoutW(
                    0xFFFF, 0x001A, 0, ctypes.c_wchar_p("TraySettings"), 0x0002, 500, None)
            except Exception:
                pass
        return found_ours
    except Exception:
        return False


def _promote_tray_icon_async() -> None:
    """Explorer 新建托盘设置项可能晚半拍：后台重试几秒，找到就把图标设为常显。"""
    def run() -> None:
        # v500：Explorer 在慢电脑上写入托盘设置项可能晚十几秒；等满 60 秒。
        for _ in range(120):
            if _promote_tray_icon_once():
                return
            time.sleep(0.5)
    try:
        import threading
        threading.Thread(target=run, daemon=True, name="tray-promote").start()
    except Exception:
        pass


def _win32_tray_balloon(title: str, msg: str) -> bool:
    """用 Shell_NotifyIconW 修改托盘图标弹气泡（纯 Win32 模式）。"""
    w32 = _WIN.get("w32_tray")
    if not w32:
        return False
    try:
        import ctypes
        nid = w32["nid"]
        nid.uFlags = 0x10       # NIF_INFO
        nid.szInfoTitle = (title or "")[:63]
        nid.szInfo = (msg or "")[:255]
        nid.dwInfoFlags = 0x01  # NIIF_INFO
        nid.uVersion = 0
        ok = ctypes.windll.shell32.Shell_NotifyIconW(1, ctypes.byref(nid))  # NIM_MODIFY
        nid.uFlags = 0x07       # NIF_MESSAGE | NIF_ICON | NIF_TIP
        return bool(ok)
    except Exception:
        return False


def _win32_tray_loop(url: str, native: bool = False) -> bool:
    """v499/v500：纯 Win32 的 Shell_NotifyIconW 托盘（不依赖 pythonnet / .NET）。

    别的电脑上 WinForms 托盘偶发初始化失败（CLR/WinForms 环境差异），关窗后就没有
    托盘图标。这里用系统 API 自己建隐藏窗口 + 消息循环 + 气泡，只依赖 windows 自带的
    user32/shell32，成功返回 True 并一直运行到托盘「退出」；失败返回 False 交给旧方案。
    v500：原生 WebView2 窗口和 Edge 回退窗口共用这一套。
    """
    import ctypes
    from ctypes import wintypes
    import threading

    user32 = ctypes.windll.user32
    shell32 = ctypes.windll.shell32
    kernel32 = ctypes.windll.kernel32
    LRESULT = ctypes.c_ssize_t
    WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)

    class GUID(ctypes.Structure):
        _fields_ = [("Data1", wintypes.DWORD), ("Data2", wintypes.WORD),
                    ("Data3", wintypes.WORD), ("Data4", ctypes.c_ubyte * 8)]

    class NOTIFYICONDATAW(ctypes.Structure):
        _fields_ = [
            ("cbSize", wintypes.DWORD),
            ("hWnd", wintypes.HWND),
            ("uID", wintypes.UINT),
            ("uFlags", wintypes.UINT),
            ("uCallbackMessage", wintypes.UINT),
            ("hIcon", ctypes.c_void_p),
            ("szTip", wintypes.WCHAR * 128),
            ("dwState", wintypes.DWORD),
            ("dwStateMask", wintypes.DWORD),
            ("szInfo", wintypes.WCHAR * 256),
            ("uVersion", wintypes.UINT),
            ("szInfoTitle", wintypes.WCHAR * 64),
            ("dwInfoFlags", wintypes.DWORD),
            ("guidItem", GUID),
            ("hBalloonIcon", ctypes.c_void_p),
        ]

    class WNDCLASSEXW(ctypes.Structure):
        _fields_ = [
            ("cbSize", wintypes.UINT),
            ("style", wintypes.UINT),
            ("lpfnWndProc", WNDPROC),
            ("cbClsExtra", ctypes.c_int),
            ("cbWndExtra", ctypes.c_int),
            ("hInstance", ctypes.c_void_p),
            ("hIcon", ctypes.c_void_p),
            ("hCursor", ctypes.c_void_p),
            ("hbrBackground", ctypes.c_void_p),
            ("lpszMenuName", wintypes.LPCWSTR),
            ("lpszClassName", wintypes.LPCWSTR),
            ("hIconSm", ctypes.c_void_p),
        ]

    # 64 位下必须显式声明参数/返回类型：ctypes 默认按 32 位 int 处理未声明的参数，
    # 模块句柄、窗口句柄这类指针会被截断，在本机能跑、换台电脑就创建窗口失败。
    kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
    kernel32.GetModuleHandleW.restype = ctypes.c_void_p
    user32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user32.DefWindowProcW.restype = LRESULT
    user32.RegisterClassExW.argtypes = [ctypes.c_void_p]
    user32.RegisterClassExW.restype = ctypes.c_ushort
    user32.CreateWindowExW.argtypes = [
        wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
        ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
        ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
    ]
    user32.CreateWindowExW.restype = wintypes.HWND
    user32.LoadImageW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR, wintypes.UINT,
                                  ctypes.c_int, ctypes.c_int, wintypes.UINT]
    user32.LoadImageW.restype = ctypes.c_void_p
    user32.GetMessageW.restype = ctypes.c_int
    user32.GetMessageW.argtypes = [ctypes.c_void_p, wintypes.HWND, wintypes.UINT, wintypes.UINT]
    user32.TranslateMessage.argtypes = [ctypes.c_void_p]
    user32.DispatchMessageW.argtypes = [ctypes.c_void_p]
    user32.DispatchMessageW.restype = LRESULT
    user32.CreatePopupMenu.restype = ctypes.c_void_p
    user32.AppendMenuW.argtypes = [ctypes.c_void_p, wintypes.UINT, ctypes.c_void_p, wintypes.LPCWSTR]
    user32.TrackPopupMenu.argtypes = [ctypes.c_void_p, wintypes.UINT, ctypes.c_int, ctypes.c_int,
                                      ctypes.c_int, wintypes.HWND, ctypes.c_void_p]
    user32.TrackPopupMenu.restype = ctypes.c_int
    user32.DestroyMenu.argtypes = [ctypes.c_void_p]
    user32.SetForegroundWindow.argtypes = [wintypes.HWND]
    user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user32.RegisterWindowMessageW.restype = wintypes.UINT
    user32.RegisterWindowMessageW.argtypes = [wintypes.LPCWSTR]
    user32.GetCursorPos.argtypes = [ctypes.c_void_p]
    shell32.Shell_NotifyIconW.argtypes = [wintypes.DWORD, ctypes.c_void_p]
    shell32.Shell_NotifyIconW.restype = wintypes.BOOL

    ico_path = STATIC_DIR / "icon-h.ico"
    if not ico_path.exists():
        return False
    hicon = user32.LoadImageW(None, str(ico_path), 1, 0, 0, 0x10)
    if not hicon:
        return False

    def popup_menu(hwnd: int) -> None:
        hmenu = user32.CreatePopupMenu()
        if not hmenu:
            return
        user32.AppendMenuW(hmenu, 0x0, 1, "显示主窗口")
        user32.AppendMenuW(hmenu, 0x0, 2, "退出 Han1meViewer")
        class POINT(ctypes.Structure):
            _fields_ = [("x", wintypes.LONG), ("y", wintypes.LONG)]
        pt = POINT()
        user32.GetCursorPos(ctypes.byref(pt))
        user32.SetForegroundWindow(hwnd)
        cmd = user32.TrackPopupMenu(hmenu, 0x0100 | 0x0002, pt.x, pt.y, 0, hwnd, None)
        _say(f"托盘菜单命令={cmd}")
        # TPM_RETURNCMD 下 TrackPopupMenu 直接返回菜单项 ID，不需要再投递空消息；
        # 以前这里多写了 5 个参数的 PostMessageW（必须是 4 个），抛 ctypes.ArgumentError
        # 导致下面 cmd==1/2 的「显示主窗口 / 退出」两分支永远不会执行。
        user32.DestroyMenu(hmenu)
        if cmd == 1:
            threading.Thread(target=lambda: _tray_show_window(None), daemon=True).start()
        elif cmd == 2:
            if native:
                win = _WIN.get("win")
                if win is not None:
                    threading.Thread(target=lambda: _tray_exit_app(win), daemon=True).start()
                else:
                    _tray_exit_edge_app()
            else:
                _tray_exit_edge_app()

    taskbar_created = user32.RegisterWindowMessageW("TaskbarCreated")
    state = {"hwnd": 0, "nid": None}

    def wndproc(hwnd, msg, wparam, lparam):
        try:
            if msg == _W32_TRAY_MSG:
                _say(f"托盘收到消息 wparam={wparam} lparam={lparam}")
                ev = lparam & 0xFFFF
                if ev == 0x0205:        # WM_RBUTTONUP
                    popup_menu(hwnd)
                elif ev in (0x0202, 0x0201):  # WM_LBUTTONUP / DOWN -> 恢复窗口
                    threading.Thread(target=lambda: _tray_show_window(None), daemon=True).start()
            elif msg == taskbar_created and taskbar_created:
                # 资源管理器重启后要把图标重新加回去
                if state["nid"] is not None:
                    shell32.Shell_NotifyIconW(0, ctypes.byref(state["nid"]))
                    _promote_tray_icon_async()
        except Exception as exc:
            try:
                _say(f"Win32 托盘回调失败：{exc}")
            except Exception:
                pass
        return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

    wndproc_ref = WNDPROC(wndproc)
    hinst = kernel32.GetModuleHandleW(None)
    wc = WNDCLASSEXW()
    wc.cbSize = ctypes.sizeof(WNDCLASSEXW)
    wc.lpfnWndProc = wndproc_ref
    wc.hInstance = hinst
    wc.lpszClassName = _W32_TRAY_CLASS
    atom = user32.RegisterClassExW(ctypes.byref(wc))
    if not atom:
        err = ctypes.get_last_error()
        if err != 1410:         # ERROR_CLASS_ALREADY_EXISTS
            _say(f"Win32 托盘注册窗口类失败：{err}")
            return False
    hwnd = user32.CreateWindowExW(0, _W32_TRAY_CLASS, _TRAY_TITLE, 0, 0, 0, 0, 0, None, None, hinst, None)
    if not hwnd:
        _say("Win32 托盘创建隐藏窗口失败")
        return False
    nid = NOTIFYICONDATAW()
    nid.cbSize = ctypes.sizeof(NOTIFYICONDATAW)
    nid.hWnd = hwnd
    nid.uID = 1
    nid.uFlags = 0x07           # NIF_MESSAGE | NIF_ICON | NIF_TIP
    nid.uCallbackMessage = _W32_TRAY_MSG
    nid.hIcon = hicon
    nid.szTip = _TRAY_TITLE
    if not shell32.Shell_NotifyIconW(0, ctypes.byref(nid)):  # NIM_ADD
        _say("Win32 托盘 Shell_NotifyIconW 添加图标失败")
        return False
    state["hwnd"] = hwnd
    state["nid"] = nid
    _WIN["w32_tray"] = {"hwnd": hwnd, "nid": nid, "hicon": hicon, "wndproc": wndproc_ref}
    _say("系统托盘已就绪（Win32）：左键恢复窗口，右键可显示主窗口或彻底退出")
    _promote_tray_icon_async()
    msg = wintypes.MSG()
    while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
        user32.TranslateMessage(ctypes.byref(msg))
        user32.DispatchMessageW(ctypes.byref(msg))
    return True


def _edge_tray_loop(url: str) -> None:
    """Edge 回退窗口没有 pywebview 的 WinForms 消息循环，自己起一个 STA 线程挂托盘。"""
    if os.name != "nt" or _WIN.get("win") is not None:
        _WIN["edge_tray_started"] = False
        return
    _WIN["edge_url"] = url
    _say("Edge 回退模式：正在初始化系统托盘")
    try:
        import ctypes
        ctypes.windll.ole32.CoInitializeEx(None, 2)  # COINIT_APARTMENTTHREADED
    except Exception:
        pass
    # v499：优先纯 Win32（不依赖 CLR/WinForms），失败再退回 WinForms
    try:
        if _win32_tray_loop(url):
            return
        _say("Win32 托盘不可用，改用 WinForms 托盘")
    except Exception as exc:
        _say(f"Win32 托盘启动失败，改用 WinForms 托盘：{exc}")
    try:
        import clr
        clr.AddReference("System.Windows.Forms")
        from System.Windows.Forms import Application
        _install_tray_icon(None)
        _say("Edge 回退模式：系统托盘线程开始监听（点关闭后程序留在托盘后台）")
        Application.Run()
    except Exception as exc:
        _WIN["edge_tray_started"] = False
        _say(f"Edge 窗口模式的系统托盘初始化失败：{exc}")


def _edge_win_watch() -> None:
    """v498：盯住 Edge 回退窗口什么时候被关掉。

    托盘图标本身由 `_edge_tray_loop` 挂在后台；但用户点 X 关掉 Edge 窗口时，
    我们这边没有原生窗体的 closing 回调，既不会写日志也不会弹提示，看起来就像
    「程序被关掉了」而且不知道托盘里还有。这里检测「从有窗口变成没窗口」，记一行
    日志并弹一次气泡提示（图标可能在任务栏溢出区里，不提示容易被忽略）。
    只负责提示，不关闭进程——后台服务和下载继续跑。
    """
    if _WIN.get("edge_watch_started"):
        return
    _WIN["edge_watch_started"] = True
    while not _WIN.get("tray_exit"):
        time.sleep(0.8)
        try:
            hwnd = _app_hwnd(_TRAY_TITLE)
        except Exception:
            hwnd = 0
        if hwnd:
            _WIN["edge_was_open"] = True
            _WIN["hidden_in_tray"] = False
            continue
        if not _WIN.get("edge_was_open"):
            continue
        _WIN["edge_was_open"] = False
        _WIN["hidden_in_tray"] = True
        _say("Edge 窗口已关闭：程序留在系统托盘后台运行（点托盘图标恢复窗口）")
        tray = _WIN.get("tray")
        if tray is not None and not _WIN.get("edge_tip_shown"):
            try:
                from System.Windows.Forms import ToolTipIcon
                tray.ShowBalloonTip(
                    2600,
                    "Han1meViewer 还在后台",
                    "正在托盘里继续运行；点红 H 图标恢复窗口，右键可彻底退出。",
                    ToolTipIcon.Info,
                )
                _WIN["edge_tip_shown"] = True
            except Exception:
                pass
        elif tray is None and not _WIN.get("edge_tip_shown"):
            # v499：纯 Win32 托盘模式用 Shell_NotifyIconW 弹气泡
            if _win32_tray_balloon(
                "Han1meViewer 还在后台",
                "正在托盘里继续运行；点红 H 图标恢复窗口，右键可彻底退出。",
            ):
                _WIN["edge_tip_shown"] = True


class _WinApi:
    """暴露给页面的窗口级 API。

    整页全屏（F11）让外壳窗口自己进全屏：
    前端调 window.pywebview.api.toggle_fullscreen()。
    播放器全屏只在应用窗口内用 CSS 铺满，不调用这里的窗口全屏。
    """

    def __init__(self) -> None:
        self._on = False

    def toggle_fullscreen(self) -> bool:
        win = _WIN.get("win")
        if win is None:
            return self._on
        try:
            win.toggle_fullscreen()
        except Exception as exc:
            _say(f"切换全屏失败：{exc}")
            return self._on
        self._on = not self._on
        return self._on

    def is_fullscreen(self) -> bool:
        return self._on


def _run_native_window(url: str, port: int) -> None:
    """主线程跑 GUI，uvicorn 跑子线程 —— pywebview 要求 start() 在主线程。"""
    import threading

    import webview
    if _WIN.get("w32_tray") is None:
        # 重试原生窗口时，上一次的 Win32 托盘线程可能已经退出，允许重新挂一次
        _WIN["w32_tray_loop_started"] = False

    # WebView2 的 UserDataFolder 同一份缓存目录只允许一个进程占用：换端口调试时要走独立目录，
    # 否则后来那个实例会报 (0x8007139F) 组或资源的状态不是执行请求操作的正确状态。
    storage = DATA_DIR / ("webview" if port == 8788 else f"webview-{port}")
    try:
        storage.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass

    def _serve() -> None:
        import uvicorn

        uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")

    # v496：原生窗口失败重试时会再次进到这里，服务已经起来了就别再起第二个
    if not _alive(url):
        threading.Thread(target=_serve, daemon=True, name="uvicorn").start()
    for _ in range(120):
        if _alive(url):
            break
        time.sleep(0.25)
    else:
        raise RuntimeError("服务没能起来")

    geo = _win_state_load()
    dw, dh = _default_window_size()
    max_w, max_h = _window_limits()
    # window.json 里存的也是逻辑像素，但换过缩放/换过屏之后可能越界，先夹住
    if "width" in geo:
        geo["width"] = max(720, min(int(geo["width"]), max_w))
    if "height" in geo:
        geo["height"] = max(460, min(int(geo["height"]), max_h))
    # 上次的位置可能是负的（窗口探出屏幕左边），也可能换了屏之后整个跑到外面，
    # 夹一下：至少留 240 逻辑像素宽、120 高在屏内，够抓住标题栏拖回来。
    if "x" in geo and "y" in geo:
        _w = int(geo.get("width", dw))
        geo["x"] = max(240 - _w, min(int(geo["x"]), max_w - 240))
        geo["y"] = max(0, min(int(geo["y"]), max_h - 120))
    kwargs: dict[str, Any] = dict(
        width=geo.get("width", dw),
        height=geo.get("height", dh),
        min_size=(720, 460),
        background_color="#0b0b0d",
        text_select=True,          # 要能选中复制路径/链接
        confirm_close=False,       # 关窗确认自己管
        resizable=True,
    )
    if "x" in geo and "y" in geo:
        kwargs.update(x=geo["x"], y=geo["y"])

    _apply_win_icon()
    api = _WinApi()
    win = webview.create_window("Han1meViewer PC", url, js_api=api, **kwargs)
    _WIN["win"] = win
    _WIN["tray_exit"] = False
    _WIN["hidden_in_tray"] = False
    _WIN["webview_ready"] = False
    _WIN["pending_hide"] = False

    def _on_shown() -> None:
        _apply_win_icon()
        import threading
        threading.Timer(0.6, _apply_win_icon).start()
        if not _WIN.get("icon_keeper_started"):
            threading.Thread(target=_icon_keeper_loop, daemon=True, name="icon-keeper").start()
        _focus_app_window("Han1meViewer PC")
        # v500：原生窗口也先走纯 Win32 托盘（不依赖 CLR/WinForms），失败时该函数内部再退回 WinForms
        _start_native_w32_tray(win)

    def _on_closing() -> Any:
        # 点标题栏 X / Alt+F4：只收进托盘，程序、服务和后台下载全部继续。
        # 只有托盘菜单「退出」、Windows 关机/注销、任务管理器关闭才真正结束进程。
        # v496：以前要求托盘图标已经装好才肯隐藏，托盘还没就绪（另一台电脑上 shown 早于
        # 窗体就绪）时点 X 就直接退出了；现在只要不是「从托盘退出」就先藏起来，并补装托盘。
        if not _WIN.get("tray_exit"):
            if not _tray_ready():
                if _WIN.get("w32_tray_loop_started"):
                    _say("关闭时托盘图标还在初始化：先把窗口收进后台，Win32 托盘就绪后图标会出现")
                else:
                    _say("关闭时托盘图标还没就绪：先把窗口收进后台，并继续重试托盘")
                    _schedule_tray_icon(win)
            # v496：WebView2 还在初始化时直接 hide 会把初始化中止（E_ABORT），pywebview 随即
            # 关窗退出，表现就是「刚打开就点 X，程序没了」。先记下关窗意图，等页面 loaded 再收。
            if not _WIN.get("webview_ready"):
                _WIN["pending_hide"] = True
                _say("窗口还在初始化：等页面加载完再收进托盘")
                return False
            _tray_hide_to_tray(win)
            return False
        n = _busy_downloads()
        _win_state_save(win)
        if not n:
            return None
        if _confirm_exit_with_downloads(n):
            _say(f"退出：中断 {n} 个下载任务，进程退出")
            return None
        _WIN["tray_exit"] = False
        _say("退出被取消：还有任务在下载，继续留在系统托盘")
        return False               # 取消关闭，窗口留着

    def _on_loaded(*_a: Any) -> None:
        if not _WIN.get("webview_ready"):
            _say("页面加载完成（WebView2 已就绪）")
        _WIN["webview_ready"] = True
        if _WIN.get("pending_hide"):
            _WIN["pending_hide"] = False
            _say("页面已加载完成：按刚才的关闭请求收进托盘")
            _tray_hide_to_tray(win)

    win.events.shown += _on_shown
    win.events.closing += _on_closing
    try:
        win.events.loaded += _on_loaded
    except Exception as exc:
        _say(f"挂 loaded 事件失败（关窗照样可用）：{exc}")
        _WIN["webview_ready"] = True
    # 拖动或改大小之后停 1.2 秒就写进 window.json（不用等关窗，强杀也不丢）
    win.events.resized += lambda *a: _win_state_save_soon()
    win.events.moved += lambda *a: _win_state_save_soon()
    # 想连进来调试时：set HAN1ME_PC_DEBUG=9223 再启动
    dbg_port = os.environ.get("HAN1ME_PC_DEBUG", "").strip()
    if dbg_port.isdigit():
        webview.settings["REMOTE_DEBUGGING_PORT"] = int(dbg_port)
        _say(f"调试端口已开：{dbg_port}")

    # pywebview 把 AreDefaultContextMenusEnabled 绑在 debug 上，debug=False 时
    # 连输入框的右键「粘贴 / 复制」都没有；这里只把内置右键菜单打开，不开 devtools。
    def _enable_context_menu():
        try:
            import webview.platforms.edgechromium as _ec
            for obj in vars(_ec).values():
                if isinstance(obj, type) and hasattr(obj, "on_webview_ready"):
                    _orig = obj.on_webview_ready
                    def _wrap(self, sender, args, _orig=_orig):
                        _orig(self, sender, args)
                        try:
                            sender.CoreWebView2.Settings.AreDefaultContextMenusEnabled = True
                        except Exception:
                            pass
                    obj.on_webview_ready = _wrap
                    return True
        except Exception:
            pass
        return False

    _enable_context_menu()
    _say("开原生窗口（WebView2）")
    webview.start(
        gui="edgechromium",
        debug=False,
        private_mode=False,                 # 要保 localStorage（用户设置）
        storage_path=str(storage),
        icon=str(STATIC_DIR / "icon-h.ico") if (STATIC_DIR / "icon-h.ico").exists() else None,
    )
    _dispose_tray_icon()
    _say("窗口已关闭，进程退出")
    try:
        sys.stdout.flush()
        sys.stderr.flush()
    except Exception:
        pass
    os._exit(0)


def _request_native_show(url: str) -> bool:
    """已经在跑的时候，让那份进程把自己的原生窗口叫出来。"""
    try:
        import urllib.request

        req = urllib.request.Request(
            f"{url}api/window/show",
            data=b"{}",
            method="POST",
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=5) as r:
            body = json.loads((r.read(4000) or b"{}").decode("utf-8", "ignore") or "{}")
    except Exception:
        return False
    # v496：Edge 回退模式（native=false）能恢复窗口也算成功；以前这里要求 native=true，
    # 结果托盘已经把窗口拉回来了，新进程还当失败又开一个 Edge 窗口（双窗口 + 新窗口图标变回 Edge）。
    return bool(body.get("ok"))


@app.post("/api/window/show")
def api_window_show() -> dict[str, Any]:
    """把收进后台的原生窗口重新显示出来（重复启动时会打到这）。"""
    win = _WIN.get("win")
    if win is None:
        if _WIN.get("edge_url") and _tray_show_window(None):
            return {"ok": True, "native": False}
        return {"ok": False, "native": False}
    if _tray_show_window(win):
        return {"ok": True, "native": True}
    # 原生窗口对象可能已经失效（比如 WebView2 初始化中途失败过）：能走 Edge 回退就回退
    if _WIN.get("edge_url") and _tray_show_window(None):
        return {"ok": True, "native": False, "recovered": True}
    return {"ok": False, "native": True, "error": "显示主窗口失败"}

def _msg_box(text: str, title: str = "Han1meViewer PC", flags: int = 0x00000004) -> int:
    """弹一个原生消息框（YESNO 时返回 6=是 7=否；失败返回 0）。

    不用 MessageBoxW 直接弹：那样弹出的框不抢焦点，主窗口挡在前面就看不见，
    用户只会觉得「怎么没反应」。这里自己开线程弹框、再把它找出来提到最前。
    """
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.windll.user32
        _dpi_aware()
        full = flags | 0x00040000 | 0x00010000      # 置顶 | MB_SETFOREGROUND
        box: dict[str, int] = {}

        def run() -> None:
            try:
                box["r"] = int(user32.MessageBoxW(None, text, title, full))
            except Exception:
                box["r"] = 0

        th = threading.Thread(target=run, daemon=True)
        th.start()
        # 等窗口真正建出来（一般 60ms 内），再连点三次「提到前台」
        hwnd = 0
        for _ in range(120):
            hwnd = user32.FindWindowW("#32770", title)
            if hwnd:
                break
            if not th.is_alive():
                return 0
            time.sleep(0.05)
        if hwnd:
            try:
                # 允许本进程抢焦点：前台锁（foreground lock）会拦掉 SetForegroundWindow
                fg = user32.GetForegroundWindow()
                tid_fg = user32.GetWindowThreadProcessId(fg, None) if fg else 0
                tid_me = ctypes.windll.kernel32.GetCurrentThreadId()
                if tid_fg and tid_fg != tid_me:
                    user32.AttachThreadInput(tid_fg, tid_me, True)
                user32.ShowWindow(hwnd, 5)              # SW_SHOW
                user32.BringWindowToTop(hwnd)
                user32.SetWindowPos(hwnd, wintypes.HWND(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040)
                user32.SetForegroundWindow(hwnd)
                user32.SetActiveWindow(hwnd)
                # WM_NEXTDLGCTL：把键盘焦点挪到第一个按钮，回车直接就是「是」
                user32.SendMessageW(hwnd, 0x0028, 0, 1)
                if tid_fg and tid_fg != tid_me:
                    user32.AttachThreadInput(tid_fg, tid_me, False)
            except Exception:
                pass
        while th.is_alive():
            time.sleep(0.05)
        return int(box.get("r", 0))
    except Exception:
        return 0


def _ask_start_another(url: str) -> bool:
    """重复启动时问一句：要不要再开一个独立的窗口。默认不开。

    注意顺序：先弹框再叫原窗口。反过来的话原窗口刚被提到前台，
    正好把问话框压到后面去，用户完全看不见（以前就是这么「没反应」的）。
    """
    code = _msg_box(
        f"已经有一个 Han1meViewer 在运行了\n（{url}）。\n\n"
        "「是」  再开一个独立的窗口（两个可以各看各的）\n"
        "「否」  不开了，把原来那个窗口叫到前面",
        flags=0x00000004 | 0x00000020,   # MB_YESNO | MB_ICONQUESTION
    )
    return code == 6


def _pick_free_port(start: int, span: int = 40) -> Optional[int]:
    """从 start 往上找第一个没被占的端口。"""
    for p in range(start, start + span):
        if not _port_busy(p):
            return p
    return None


def _open_window_when_ready(url: str, tries: int = 60) -> None:
    """等服务真正能应答再开窗口，避免 --quiet 启动时窗口先到、页面白屏。"""
    for _ in range(tries):
        if _alive(url):
            break
        time.sleep(0.25)
    _open_window(url)


def _say(msg: str) -> None:
    """带时间戳写一行到日志/stdout（无控制台时就是 data/app.log）。"""
    import datetime

    stamp = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{stamp}] {msg}"
    # 控制台是 GBK：文件名里的 ♥ 🎞️ 这类字符编不过去，别让一行日志把整个任务炸掉
    try:
        print(line, flush=True)
    except UnicodeEncodeError:
        enc = getattr(sys.stdout, "encoding", None) or "utf-8"
        print(line.encode(enc, "replace").decode(enc, "replace"), flush=True)


def main() -> None:
    port = int(os.environ.get("HAN1ME_PC_PORT", "8788"))
    url = f"http://127.0.0.1:{port}/"
    # 窗口用 localhost：127.0.0.1 那个源在 Edge 里早就缓存了「没有站点图标」，
    # 换成同服务的另一个源名，标题栏才会去取 /favicon.ico（站点官方 H 图标）
    win_url = f"http://localhost:{port}/"
    _dpi_aware()
    want_window = "--window" in sys.argv
    quiet = "--quiet" in sys.argv or "--no-browser" in sys.argv
    _quiet_log()
    _say(f"启动检查 pid={os.getpid()} port={port} argv={' '.join(sys.argv[1:])}")
    if os.name == "nt" and not _CURL_EXE:
        _say("系统里没找到 curl.exe，网络请求自动改用内置 httpx（功能照常，下载首帧可能略慢）")
    # 以前同一部片被排进队列两次，会留下一模一样的两张卡：开窗前先清一遍
    try:
        _dup_gone = _dedupe_downloads()
        if _dup_gone:
            _say(f"启动时清掉 {_dup_gone} 条重复的下载记录")
    except Exception as _exc:
        _say(f"重复记录清理失败：{_exc}")

    # 已经在跑：默认静默把后台原窗口叫回前台，不再弹「要不要多开」。
    # 只有显式带 --multi（或 HAN1ME_PC_MULTI=1）才弹框询问另开独立实例。
    if _port_busy(port):
        if _alive(url):
            _say(f"已经在运行：{url}")
            if not want_window:
                return
            want_multi = "--multi" in sys.argv or os.environ.get("HAN1ME_PC_MULTI") == "1"
            if not want_multi or not _ask_start_another(url):
                _say("把原窗口叫到前面" if not want_multi else "用户选择不多开，把原窗口叫出来")
                if not _request_native_show(url):
                    _open_window(win_url, wait=True)
                return
            free = _pick_free_port(port + 1)
            if free is None:
                _say("没有空闲端口，多开不了")
                _msg_box(f"从 {port + 1} 往上找了 40 个端口都被占着，这次不开了。")
                return
            port = free
            url = f"http://127.0.0.1:{port}/"
            win_url = f"http://localhost:{port}/"
            _say(f"用户选择多开，换到端口 {port}")
        else:
            # v494：以前这里直接 return，进程退出码还是 0，start.vbs 一声不吭，
            # 用户双击就是「没反应/一直正常不了」。现在自动往上找一个空闲端口继续开。
            free = _pick_free_port(port + 1)
            if free is None:
                _say(f"端口 {port} 被别的程序占着，往上找 40 个端口也都被占，无法启动")
                _msg_box(f"端口 {port} 被别的程序占着，往上的 40 个端口也都被占着，这次没法启动。\n请关掉占用端口的程序后再试。")
                return
            _say(f"端口 {port} 被别的程序占着，自动换到端口 {free}")
            port = free
            url = f"http://127.0.0.1:{port}/"
            win_url = f"http://localhost:{port}/"

    _say(f"已启动：{url}")
    try:
        info = _reorganize_downloads()
        if info["moved"]:
            _say(f"下载目录已按作者整理：{info['moved']} 个文件")
    except Exception as exc:                      # 整理只是顺手，失败不能挡住启动
        _say(f"整理下载目录失败：{exc}")
    if want_window and _native_available():
        import traceback
        for attempt in (1, 2):
            if attempt > 1:
                time.sleep(2.0)
                _say("原生窗口启动重试：第 2 次")
            try:
                _run_native_window(url, port)
                return
            except Exception as exc:
                _say(f"原生窗口起不来（第 {attempt} 次）：{exc}")
                try:
                    tail = traceback.format_exc().strip().splitlines()[-1]
                    _say(f"原生窗口异常：{tail[:300]}")
                except Exception:
                    pass
                # v496：pywebview 已经 create_window 但 start 失败时，_WIN["win"] 还留着
                # 旧对象。后面回退 Edge 模式会因此不装托盘、/api/window/show 也打不开窗口，
                # 表现就是「再打开图标变回 Edge、关掉就真关了」。这里必须清干净。
                _WIN.pop("win", None)
                _WIN["tray_exit"] = False
                _WIN["hidden_in_tray"] = False
                _WIN["edge_tray_started"] = False
                try:
                    _dispose_tray_icon()
                except Exception:
                    pass
        _say("原生窗口两次都没起来，改用 Edge 窗口（后台服务继续保留）")
        if _alive(url):
            import threading
            _open_window(win_url)
            threading.Event().wait()
    if want_window:
        import threading

        threading.Thread(target=_open_window_when_ready, args=(win_url,), daemon=True).start()
    elif not quiet:
        webbrowser.open(win_url)
    import uvicorn

    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")


if __name__ == "__main__":
    main()
