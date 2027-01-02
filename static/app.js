const view = document.getElementById('view');
const player = document.getElementById('player');
const videoEl = document.getElementById('videoEl');
const qualitySelect = document.getElementById('qualitySelect');
const state = { page: 1, query: '', tags: [], genre: '', sort: '', date: '', duration: '', stype: 'video', maxPage: 1, current: null, stack: [], dlGenre: '', dlPage: 'done' };
// 当前站点是 hanime19 直连镜像：没有登录区，订阅/收藏/历史/清单都记在本机
let MIRROR = false;
// 本地已下载库索引：code -> { qualities:Set(清晰度), done:Set, busy:Set }
// 详情页「下载」按钮用它把已下过的清晰度标出来，免得用户不知道自己下过。
let _dlLibByCode = null;
let _dlLibByTitle = null;
let _dlLibAt = 0;
// 链接下载的记录 code 是空的，站点却按 code 认已下载 —— 认不出来。
// 但详情页的日文原题跟下载记录标题（去清晰度后缀）是一致的，用归一化标题兜底。
const _dlNormTitle = t => String(t || '')
  .replace(/\.(mp4|mkv|ts|avi|flv|webm)$/i, '')
  .replace(/[_\s]*(2160p|1080p|720p|480p|360p|4k)$/i, '')
  .replace(/[\s\u3000]+/g, '')
  .toLowerCase();
const _emptyDlLib = () => ({ done: new Set(), busy: new Set() });
// 链接下载的 quality 字段是空的，清晰度其实写在文件名末尾（xxx_1080p.mp4）。
// 建索引时从这里补回来，否则空串会塞进 done 集合，导致选任何档都误报已下载。
const _qFromName = n => {
  const s = String(n || '').replace(/\.(mp4|mkv|ts|avi|flv|webm)$/i, '');
  const m = s.match(/(2160p|1080p|720p|480p|360p|4k)$/i);
  if (!m) return '';
  const q = m[1].toLowerCase();
  return q === '4k' ? '2160p' : q;
};
// v506：同一部影片的多个清晰度版本（「多清晰度」按钮用）。
const _dlQualityOf = x => {
  const raw = String((x && x.quality) || '').trim().toLowerCase();
  if (raw) return raw === '4k' ? '2160p' : raw;
  return _qFromName((x && (x.name || x.title)) || '') || '未知清晰度';
};
const _dlQualityRank = q => {
  const s = String(q || '').toLowerCase();
  if (s === '4k') return 2160;
  const m = s.match(/(\d{3,4})/);
  return m ? Number(m[1]) : 0;
};
const _dlQualityLabel = q => {
  const s = String(q || '').toLowerCase();
  if (!s || s === '未知清晰度') return '清晰度未知';
  if (s === '2160p' || s === '4k') return '4K';
  return s.toUpperCase();
};
const _dlParentFolder = x => {
  const fp = String((x && x.folder) || '').trim();
  if (fp) return fp;
  const p = String((x && x.path) || '').replace(/[\\/]+$/, '');
  const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
  if (i <= 0) return '';
  const rest = p.slice(0, i);
  const j = Math.max(rest.lastIndexOf('\\'), rest.lastIndexOf('/'));
  return j >= 0 ? rest.slice(j + 1) : rest;
};
function buildDlMultiGroups(items) {
  const map = new Map();
  (items || []).forEach(x => {
    if (!x || String(x.status) !== 'done' || x.exists === false) return;
    const title = _dlNormTitle(x.title || x.name || '');
    if (!title) return;
    const author = String(x.author || '').trim();
    const folder = _dlParentFolder(x);
    const who = (author || folder || '未归类').trim();
    const key = `${who.toLowerCase()}||${title}`;
    let g = map.get(key);
    if (!g) {
      g = { key, who, title: String(x.title || '').trim() || String(x.name || title).replace(/\.(mp4|mkv|ts|avi|flv|webm)$/i, '').replace(/[_\s]*(2160p|1080p|720p|480p|360p|4k)$/i, '') || title, genre: String(x.genre || '').trim() || '未分类', items: [], qualities: new Set(), bytes: 0 };
      map.set(key, g);
    }
    g.items.push(x);
    g.qualities.add(_dlQualityOf(x));
    g.bytes += Number(x.size) || 0;
  });
  const out = [];
  map.forEach(g => {
    if (g.qualities.size < 2) return;
    // 同一路径只列一次；按清晰度从高到低，其次按大小从大到小。
    const seen = new Set();
    g.items = g.items.filter(x => { const k = String(x.path || ''); if (seen.has(k)) return false; seen.add(k); return true; })
      .sort((a, b) => _dlQualityRank(_dlQualityOf(b)) - _dlQualityRank(_dlQualityOf(a)) || (Number(b.size) || 0) - (Number(a.size) || 0));
    g.bytes = g.items.reduce((s, x) => s + (Number(x.size) || 0), 0);
    out.push(g);
  });
  out.sort((a, b) => String(a.title).localeCompare(String(b.title), 'zh') || String(a.who).localeCompare(String(b.who), 'zh'));
  return out;
}
const dlLibFor = (code, title) => {
  const m = _dlLibByCode || new Map();
  const byCode = m.get(String(code == null ? '' : code));
  if (byCode && (byCode.done.size || byCode.busy.size)) return byCode;
  // code 是空的（链接下载）或对不上：按归一化标题找
  const nt = _dlNormTitle(title);
  if (nt && _dlLibByTitle) {
    const byTitle = _dlLibByTitle.get(nt);
    if (byTitle) return byTitle;
  }
  return byCode || _emptyDlLib();
};
// 后端把进度塞在状态字符串里：'downloading 12345/67890'，不能拿全等去比。
const dlIsBusy = st => {
  const s = String(st == null ? '' : st);
  return s === 'queued' || s === 'paused' ||
         s === 'downloading' || s.startsWith('downloading ');
};
const refreshDlLib = async () => {
  if (_dlLibByCode && Date.now() - _dlLibAt < 15000) return;
  try {
    const d = await api('/api/downloads');
    // 这次本来就是下拉完整下载库：顺手给下载管理页复用，别让第一次点导航再扫一遍
    _dlApiCache = { at: Date.now(), data: d };
    const m = new Map();
    const tm = new Map();
    (d.items || []).forEach(x => {
      // 清晰度大小写不统一（2160P / 2160p），比对时都压成小写
      // quality 空就从文件名末尾补（链接下载那批），别让空串进 done 集合
      const k = (String(x.quality || '') || _qFromName(x.name || x.title)).toLowerCase();
      const isDone = String(x.status) === 'done' && x.exists !== false;
      const isBusy = dlIsBusy(x.status);
      if (!isDone && !isBusy) return;
      const e = _emptyDlLib();
      if (isDone) e.done.add(k); else e.busy.add(k);
      const c = String(x.code || '');
      if (c) {
        const old = m.get(c) || _emptyDlLib();
        old.done.forEach(v => e.done.add(v));
        old.busy.forEach(v => e.busy.add(v));
        m.set(c, e);
      }
      // 标题索引：链接下载的 code 空，靠日文原题认
      const nt = _dlNormTitle(x.title || x.name || '');
      if (nt) {
        const old = tm.get(nt) || _emptyDlLib();
        old.done.forEach(v => e.done.add(v));
        old.busy.forEach(v => e.busy.add(v));
        tm.set(nt, e);
      }
    });
    _dlLibByCode = m;
    _dlLibByTitle = tm;
    _dlLibAt = Date.now();
    if (typeof applyDlMarks === 'function') applyDlMarks();
  } catch (_) {}
};
// 详情页「下载」按钮文案：当前清晰度已下载 → ✓ 已下载；在下载 → ⏬ 下载中；否则 ⬇ 下载
// 注意：这里只能读 state.current —— 以前引用了一个不存在的模块级 v，
// 每次调用都抛 ReferenceError: v is not defined，按钮永远停在「⬇ 下载」。
const dlVideo = (may) => may || state.current || null;
const dlPickedSource = (vid) => {
  const sel = document.getElementById('detailQuality');
  const idx = Number((sel || {}).value) || 0;
  return ((vid && vid.sources) || [])[idx] || null;
};
const dlHas = (set, q) => {
  const s = String(q || '');
  if (!s) return false; // 空串不再当通配符：只下过 1080P，选 720P 就不该亮已下载
  return set.has(s.toLowerCase()) || set.has(s);
};
// 库里已经有这部片（哪怕别的清晰度）= 后端不会再下一份，按钮就不该装作没下过。
// 返回应该显示的清晰度：当前档优先，否则拿库里已有的那档。
const dlDoneQ = (lib, q) => {
  const lq = String(q || '').toLowerCase();
  if (lib.done.has(lq)) return q;
  if (lib.done.has('')) return '';
  const any = [...lib.done].find(Boolean);
  return any ? String(any).toUpperCase() : null;
};
// 这一档已经下好了吗（只认选中的这一档：别的清晰度下过不算）
const dlOtherQ = (lib, q) => {
  const lq = String(q || '').toLowerCase();
  return [...lib.done].filter(k => k !== lq).map(k => String(k).toUpperCase());
};
const dlBtnLabel = (may) => {
  const vid = dlVideo(may);
  if (!vid) return '⬇ 下载';
  const s = dlPickedSource(vid);
  const q = (s && s.quality) || '';
  const lib = dlLibFor(vid.code, vid.title);
  if (dlHas(lib.busy, q)) return '⏬ 下载中…';
  if (dlHas(lib.done, q)) return `✓ 已下载${q ? ' ' + q : ''}`;
  return '⬇ 下载';
};
const syncDlBtn = (may) => {
  const b = document.getElementById('detailDl');
  if (!b) return;
  const vid = dlVideo(may);
  if (!vid) return;
  if (!(vid.sources || []).length) {
    b.textContent = '⬇ 下载';
    b.classList.remove('dl-done', 'dl-busy');
    b.title = '这部没有可用的片源';
    b.disabled = true;
    const tip = document.getElementById('qdlTip');
    if (tip) tip.textContent = '暂无可用片源';
    return;
  }
  const s = dlPickedSource(vid);
  const q = (s && s.quality) || '';
  const lib = dlLibFor(vid.code, vid.title);
  const done = dlHas(lib.done, q);
  const busy = !done && dlHas(lib.busy, q);
  const other = done ? [] : dlOtherQ(lib, q);
  b.textContent = done ? `✓ 已下载${q ? ' ' + q : ''}` : busy ? '⏬ 下载中…' : '⬇ 下载';
  b.classList.toggle('dl-done', done);
  b.classList.toggle('dl-busy', busy);
  b.title = done ? '这一档已经下好了，点一下去下载页看这条'
    : busy ? '正在下载，点一下去下载页看进度'
    : other.length ? `这一档还没下（已有 ${other.join(' / ')}）；点一下下这个清晰度`
    : '按左边选的清晰度下载这部（已下过的会标出来）';
  b.disabled = false;
  // 画质组尾部的提示：别的档位也能另外下一份，不会互相顶掉
  const tip = document.getElementById('qdlTip');
  if (tip) {
    const remain = (vid.sources || []).map(s => String(s.quality || '')).filter(k2 => k2 && !dlHas(lib.done, k2) && !dlHas(lib.busy, k2));
    if (done && remain.length) tip.textContent = `还能再下 ${remain.join(' / ')}`;
    else if (done) tip.textContent = '其它档也能再下';
    else if (other.length) tip.textContent = `已有 ${other.join(' / ')}，这档另存一份`;
    else tip.textContent = '可同时下多档';
  }
};
// 详情页开着一个 2 秒的轮询：只在下载按钮存在时跑，切页/换视频就停。
// 这样点了下载不用手动刷新，按钮会自己从「下载中」跳成「已下载」。
let dlBtnTimer = null;
const stopDlBtnPoll = () => {
  if (dlBtnTimer) { clearInterval(dlBtnTimer); dlBtnTimer = null; }
};
const startDlBtnPoll = (vid) => {
  stopDlBtnPoll();
  dlBtnTimer = setInterval(async () => {
    if (!document.getElementById('detailDl') || state.current !== vid) { stopDlBtnPoll(); return; }
    _dlLibAt = 0;          // 强制重新拉一次 /api/downloads，别吃 15 秒缓存
    await refreshDlLib();
    syncDlBtn(vid);
  }, 2000);
};
// 当前站点地址（来自 /api/settings 的 base）。
// 以前「站内原页」「分享」「Google 登入」都写死 hanime1.me，站点换掉后这些按钮
// 还在把用户往老域名上送，所以这里统一留一个真源，跟着设置走。
let SITE_BASE = '';
// 这堆本机记录叫什么名字（侧栏左上角、各页抬头、导出的文件名都用它）。
// 名字本身存在 data/local.json 的 owner 里，跟着导出文件一起搬走。
let OWNER_NAME = '本机记录';
const ownerFileSlug = () => (String(OWNER_NAME || '').replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
  .replace(/^[ ._]+|[ ._]+$/g, '') || 'han1me-records').slice(0, 40);
const localTag = () => MIRROR
  ? `<span class="localtag" title="镜像站没有登录区，这些记录存在本机 data/local.json；名字在账号页可以改">${esc(OWNER_NAME)}</span>` : '';

// 页面的滚动条在 #view 上（不是 window），所以详情页那个透明按钮要跟着滚动重算位置。
// 这里装一次捕获阶段的监听，具体重算函数由 openVideo 赋给 peekPlacer。
let peekPlacer = null;

// 收纳按钮（那颗 ›）要落在「播放器」和「右侧栏」之间那道缝隙的正中，
// 不许压到右栏上。缝隙宽度随布局变（26 / 22 / 16 / 12 / 10px，见 style.css 的
// .watch gap 与窄窗媒体查询），所以按钮宽度也跟着缩，最窄 10px。
// el 是按钮；mr / sr 是播放器与右栏的 getBoundingClientRect；baseLeft 是
// el 定位原点在视口里的 x（fixed 传 0，absolute 传 wrap.left）。
function peekPlaceIn(el, mr, sr, z, baseLeft) {
  if (!el || !mr) return;
  const gap = Math.max(0, (sr ? sr.left : mr.right + 26) - mr.right);
  const w = Math.max(7, Math.min(18, Math.round(gap) - 4));
  el.style.width = w + 'px';
  // 偏移不许吃掉整条缝隙的余量：gap 10px 时 w 只剩 7，off 最多 3
  const off = Math.min(Math.max(2, (gap - w) / 2), Math.max(0, gap - w));
  el.style.left = Math.round((mr.right - (baseLeft || 0) + off) / (z || 1)) + 'px';
  el.style.right = 'auto';
}
let soloPeekPlacer = null;
document.addEventListener('scroll', () => { if (peekPlacer) peekPlacer(); }, { capture: true, passive: true });

// 控制条中间那排时间跳跃按钮：每一步的秒数都能单独改，存 localStorage。
// 数组下标 0/1/2 是后退（取负号），3/4/5 是前进（取正号）。
const JUMP_KEY = 'pcJumpSteps';
const JUMP_DEFAULT = [600, 60, 10, 10, 60, 600];
function loadJumpSteps() {
  try {
    const a = JSON.parse(localStorage.getItem(JUMP_KEY) || '[]');
    if (Array.isArray(a) && a.length === 6) {
      return a.map(n => Math.min(86400, Math.max(1, Math.abs(parseInt(n, 10) || 1))));
    }
  } catch (e) {}
  return JUMP_DEFAULT.slice();
}
let jumpSteps = loadJumpSteps();
const fmtStep = s => {
  s = Math.abs(Math.round(s)) || 1;
  if (s < 60) return s + 's';
  if (s % 3600 === 0) return (s / 3600) + 'h';
  if (s % 60 === 0) return (s / 60) + 'm';
  return s + 's';
};
const jumpLabel = i => { const t = fmtStep(jumpSteps[i]); return i < 3 ? '«' + t : t + '»'; };
const jumpTitle = i => (i < 3 ? '后退 ' : '前进 ') + fmtStep(jumpSteps[i]) + '（左键跳转，右键单击改秒数）';
const jumpStepValue = i => (i < 3 ? -1 : 1) * jumpSteps[i];

let _dlApiCache = { at: 0, data: null };
let _dlBgRefresh = false;
// 标签合集列表（/api/tag-colls 3MB+）：切回标签页先用内存里的，免得每次等网络
let _tcCache = { at: 0, data: null };
let _tcPrefetch = null;
// 外层合集列表里未滚到的分组先只留一个等高占位，靠近视口才生成里面的卡片
let _tcGroupIO = null;
function _dlCacheLive(d) {
  if (!d) return false;
  if ((d.queue || 0) > 0) return true;
  return (d.items || []).some(x => typeof x.status === 'string'
    && (x.status.startsWith('downloading') || x.status === 'queued'));
}
let _dlApiInflight = null;
async function dlApiGet(force) {
  const now = Date.now();
  const live = _dlCacheLive(_dlApiCache.data);
  // 下载中仍然紧跟进度；空闲时保留下载目录结果，切页面回来不再每次重扫 600+ 文件
  if (!force && _dlApiCache.data && now - _dlApiCache.at < (live ? 800 : 20000)) return _dlApiCache.data;
  // 连续快点几次侧栏时共用同一次后端请求，别让 900+ 条目录扫描叠成一堆
  if (_dlApiInflight && !force) return _dlApiInflight;
  const work = (async () => {
    let timer = null;
    const req = api('/api/downloads');
    let d;
    try {
      // 大盘下载中重扫会很慢：超过 3 秒先用上一份缓存让页面立刻切过去，
      // 后台请求回来后照常刷新缓存，下一次重画就是最新结果。
      d = await Promise.race([
        req,
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), 3000); })
      ]);
    } catch (e) {
      if (e.message === 'timeout') {
        if (_dlApiCache.data) return _dlApiCache.data;
        // 首次打开、还没有旧缓存：再多等一会儿，别把「读取慢」显示成「读取失败：timeout」
        try { d = await req; }
        catch (e2) { throw new Error('下载库读取超时，请稍后再试'); }
      } else throw e;
    } finally { clearTimeout(timer); }
    _dlApiCache = { at: Date.now(), data: d };
    return d;
  })().finally(() => { if (_dlApiInflight === work) _dlApiInflight = null; });
  _dlApiInflight = work;
  return work;
}
// 下载页先用旧列表即时响应，再在后台核对；列表真的变了才带着新数据安静重画一次
function _dlBgSig(d) {
  return JSON.stringify([
    d.queue || 0,
    (d.items || []).map(x => [x.path, x.status || '', x.size || 0, !!x.exists,
      x.title || x.name || '', x.cover || '', x.genre || '', x.folder || '',
      x.group_title || '', x.album || '']),
    (d.local_colls || []).map(c => [c.id, c.name, (c.items || []).length])
  ]);
}
function _scheduleDlRevalidate(oldD) {
  if (_dlBgRefresh) return;
  _dlBgRefresh = true;
  setTimeout(async () => {
    try {
      const nd = await dlApiGet(true);
      if (!document.querySelector('.dl-top') || state.dlPage === 'tagcoll') return;
      if (_dlBgSig(nd) === _dlBgSig(oldD)) return;
      const y = view.scrollTop;
      await renderDownloads(nd);
      view.scrollTop = y;
    } catch (e) { /* 后台核对失败就继续用已经显示的缓存，不打断当前操作 */ }
    finally { _dlBgRefresh = false; }
  }, 60);
}
// 启动后偷空把标签合集取回来：第一次点「标签合集」也不用再等几 MB 的下拉和计算
function warmTagCollCache(force) {
  // v489：写操作后 api() 会把 _tcCache.at 置 0；这里必须认这个失效标记，否则新建的合集看不到
  if (!force && _tcCache.data && _tcCache.at && Date.now() - _tcCache.at < 10000) return Promise.resolve(_tcCache.data);
  if (_tcPrefetch) return _tcPrefetch;
  _tcPrefetch = api('/api/tag-colls').then(d => {
    _tcCache = { at: Date.now(), data: d };
    return d;
  }).finally(() => { _tcPrefetch = null; });
  return _tcPrefetch;
}
async function api(path, opts) {
  // 任何写操作后，下一次下载页读取都强制走后端，不拿短缓存
  if (opts && opts.method && opts.method.toUpperCase() !== 'GET') { _dlApiCache.at = 0; _tcCache.at = 0; }
  // 带 JSON body 的 POST 一律补上 Content-Type。少写一次后端就认不出 body
  // （FastAPI 会把它当成字符串，报 dict_type 422），这种漏一个按钮就失灵。
  const o = opts ? { ...opts } : {};
  const hasBody = typeof o.body === 'string' && o.body.length > 0;
  if (hasBody) o.headers = { 'Content-Type': 'application/json', ...(o.headers || {}) };
  if (!o.priority) o.priority = 'high';   // 切页/收藏/播放操作优先于封面排队
  const r = await fetch(path, o);
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  return r.json();
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
// 封面统一走后端代理：图床证书主机名不匹配，浏览器直连必然裂图
// 本地文件的封面是本站相对路径（/api/local-thumb?…），不能再套一层代理
// 外链封面换用另一个回环主机名访问同一个服务：浏览器按主机名分连接池，
// 慢图床再多也只占图片的连接；页面接口和高优先级操作不会被堵在图片后面。
const _imgAltOrigin = (() => {
  try {
    const h = location.hostname, p = location.port;
    if (!p || (h !== 'localhost' && h !== '127.0.0.1')) return '';
    return `${location.protocol}//${h === 'localhost' ? '127.0.0.1' : 'localhost'}:${p}`;
  } catch (e) { return ''; }
})();
const imgSrc = u => !u ? '' : (/^\/(?!\/)/.test(u) ? u : `${_imgAltOrigin}/api/img?url=${encodeURIComponent(u)}`);

// 网页视频卡片预览图上的「已下载」角标：按 code 或归一化标题查本地下载库
const _dlMarkHtml = (code, title, dl) => {
  // 服务端随 /api/home、/api/search 直接下发已下载档位，首屏就有角标，不等 /api/downloads
  let q;
  if (Array.isArray(dl)) q = dl.find(Boolean) || (dl.length ? '' : null);
  if (q === undefined) {
    const lib = dlLibFor(code, title);
    q = [...lib.done].find(Boolean) || (lib.done.has('') ? '' : null);
  }
  if (q !== null) {
    const ql = String(q || '').toLowerCase();
    // 角标一律中文，不露 1080P / 4K 这类英文
    const qc = /2160|4k/.test(ql) ? '超清' : /1080/.test(ql) ? '高清' : /720/.test(ql) ? '标清' : /480/.test(ql) ? '普清' : '';
    const t = `✓ 已下载${qc ? ' ' + qc : ''}`;
    return `<span class="dl-mark done" title="${esc(t)}">${esc(t)}</span>`;
  }
  if (dlLibFor(code, title).busy.size) return '<span class="dl-mark busy" title="下载中">⏬ 下载中</span>';
  return '';
};
// 每次渲染列表都给已渲染的卡片补角标；下载库没加载好就等下一次，不再一次失败锁死
const applyDlMarks = () => {
  // 下载库还没加载好：保留服务端随卡片下发的角标，别乱删
  if (!_dlLibByCode) return;
  document.querySelectorAll('#view .card[data-code]').forEach(card => {
    const thumb = card.querySelector('.thumb');
    if (!thumb) return;
    const html = _dlMarkHtml(card.dataset.code, (card.querySelector('.card-title') || {}).textContent || '');
    const old = thumb.querySelector('.dl-mark');
    if (!html) {
      // 旧的「下载中」已不在忙碌集合里就摘掉；服务端下发的「已下载」留着
      if (old && old.classList.contains('busy')) old.remove();
      return;
    }
    const box = document.createElement('span');
    box.innerHTML = html;
    const fresh = box.firstElementChild;
    if (!fresh) return;
    if (old) {
      if (old.className !== fresh.className || old.textContent !== fresh.textContent) old.replaceWith(fresh);
    } else {
      thumb.appendChild(fresh);
    }
  });
};
// 右键下载入队后，卡片左下角的「下载中」角标要马上出现，完了自动换回「已下载」
let dlMarkTimer = 0;
const stopDlMarkPoll = () => { if (dlMarkTimer) { clearInterval(dlMarkTimer); dlMarkTimer = 0; } };
const startDlMarkPoll = () => {
  if (dlMarkTimer) return;
  dlMarkTimer = setInterval(async () => {
    if (!document.querySelector('#view .card[data-code]')) { stopDlMarkPoll(); return; }
    _dlLibAt = 0;
    await refreshDlLib();
    applyDlMarks();
    const anyBusy = !!(_dlLibByCode && [..._dlLibByCode.values()].some(v => v && v.busy && v.busy.size));
    if (!anyBusy) stopDlMarkPoll();
  }, 3000);
};
const ensureDlLib = () => {
  if (_dlLibByCode && Date.now() - _dlLibAt < 15000) { applyDlMarks(); return; }
  refreshDlLib().then(applyDlMarks);
};

function cardHtml(item) {
  const noCover = !item.cover;
  const noMissTxt = item.no_mirror ? '镜像上没有这部' : '封面未同步';
  return `<article class="card${noCover ? ' no-cover' : ''}" data-code="${esc(item.code)}">
    <div class="thumb">
      ${noCover
        ? `<div class="thumb-miss"><span>${noMissTxt}</span></div>`
        : `<img loading="lazy" src="${esc(imgSrc(item.cover))}" alt="${esc(item.title)}" onload="thumbFit(this)" />`}
      ${item.duration ? `<span class="duration">${esc(item.duration)}</span>` : ''}
      ${_dlMarkHtml(item.code, item.title, item.dl)}
      <button class="fav ${item.favorite ? 'on' : ''}" data-fav="${esc(item.code)}" title="收藏">★</button>
      <button class="pick" data-pick="${esc(item.code)}" title="选择这条"></button>
    </div>
    <div class="card-body">
      <div class="card-title" title="${esc(item.title)}">${esc(item.title)}</div>
      <div class="card-meta">${esc(item.subtitle || item.views || '')}</div>
    </div>
  </article>`;
}
// 封面加载完量一下宽高：竖版海报（里番/泡面番）把 16:9 换成 2:3，整张显示
function thumbFit(img) {
  try {
    if (img.naturalHeight > img.naturalWidth * 1.05) img.parentElement.classList.add('portrait');
  } catch (e) { /* 加载失败就保持 16:9 */ }
}
// 本机记录的卡片可能还没有封面快照（老收藏/老历史）：给一颗按钮一次补齐
const missingCodes = items => (items || [])
  .filter(x => !x.no_mirror && (x.missing || !x.cover)).map(x => x.code);
const goneCodes = items => (items || []).filter(x => x.no_mirror).length;
function fillBarHtml(items, onDone) {
  const codes = missingCodes(items);
  const gone = goneCodes(items);
  if (!MIRROR || (!codes.length && !gone)) return '';
  if (!codes.length) {
    return `<div class="fillbar" id="fillBar"><span>${gone} 部在这台镜像上没有收录，封面和标题补不回来（换回主站能看到）</span></div>`;
  }
  return `<div class="fillbar" id="fillBar">
    <span>还有 ${codes.length} 部没有封面${gone ? `（另有 ${gone} 部镜像上没有）` : ''}</span>
    <button class="mini" id="fillBtn">补全封面（${codes.length}）</button>
  </div>`;
}
function wireFillBar(items, rerender) {
  const btn = document.getElementById('fillBtn');
  if (!btn) return;
  const codes = missingCodes(items);
  btn.onclick = async () => {
    if (!codes.length) return;
    btn.disabled = true;
    btn.textContent = `补抓中… 0/${codes.length}`;
    let done = 0, filled = 0, missed = 0;
    // 分批提交，按钮上的进度才有意义，也避免一次把站点打急
    for (let i = 0; i < codes.length; i += 12) {
      const part = codes.slice(i, i + 12);
      try {
        const d = await api('/api/local/fill', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ codes: part }),
        });
        filled += d.filled || 0;
        missed += (d.failed || []).length;
      } catch (_) { missed += part.length; /* 这一批整体失败，剩下的继续 */ }
      done += part.length;
      btn.textContent = `补抓中… ${done}/${codes.length}`;
    }
    toast(`补齐 ${filled} 部封面` + (missed ? `，${missed} 部镜像上没有这部` : ''));
    rerender();
  };
}

function gridHtml(items, extra) {
  ensureDlLib();
  return items.length
    ? `<div class="grid${extra ? ' ' + extra : ''}">${items.map(cardHtml).join('')}</div>`
    : `<div class="empty">这里还没有内容</div>`;
}

// v506：自定义每页显示多少条。0 / 未设置 = 沿用站点原来的每页条数。
const LIST_PAGE_SIZE_KEY = 'listPageSize_v1';
const LIST_PAGE_CACHE = new Map();
const LIST_PAGE_TTL = 60000;
function normListPageSize(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return 0;
  const n = Number(s);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) return 0;
  // 不设业务上限：任意正整数都接受；仅把超出 JS 安全整数范围的超大值当作「全部显示」。
  return Math.min(n, Number.MAX_SAFE_INTEGER);
}
function listPageSizePref() {
  try {
    const raw = String(localStorage.getItem(LIST_PAGE_SIZE_KEY) || '').trim();
    return normListPageSize(raw);
  } catch (e) { return 0; }
}
function setListPageSizePref(n) {
  try {
    const v = normListPageSize(n);
    if (!v) { localStorage.removeItem(LIST_PAGE_SIZE_KEY); return; }
    localStorage.setItem(LIST_PAGE_SIZE_KEY, String(v));
  } catch (e) {}
}
// 本机数组（例如未登录的观看历史）也按同一份每页条数切片；没设置时返回 null 沿用旧样。
function localListPage(items, page) {
  const n = listPageSizePref();
  if (!n) return null;
  const all = Array.isArray(items) ? items : [];
  const total = all.length;
  const maxPage = Math.max(1, Math.ceil(total / n));
  const lp = Math.max(1, Math.min(maxPage, parseInt(page, 10) || 1));
  return { items: all.slice((lp - 1) * n, lp * n), page: lp, maxPage, _total: total, _pageSize: n };
}
// 每页条数大于站点接口的一页时，把接口的几页拼起来再按条数切片。
// 只有「这一屏要显示的结果」受条数控制，接口、收藏等业务数据不改。
async function loadPagedView(key, page, fetchPage, opts = {}) {
  const want = Math.max(1, parseInt(page, 10) || 1);
  const n = opts.noSize ? 0 : listPageSizePref();
  if (!n) { LIST_PAGE_CACHE.delete(key); return fetchPage(want); }
  let ent = LIST_PAGE_CACHE.get(key);
  if (opts.fresh || !ent || Date.now() - ent.at > LIST_PAGE_TTL || ent.size !== n) {
    ent = { at: Date.now(), size: n, pages: new Map(), inflight: new Map() };
    LIST_PAGE_CACHE.set(key, ent);
    while (LIST_PAGE_CACHE.size > 12) LIST_PAGE_CACHE.delete(LIST_PAGE_CACHE.keys().next().value);
  }
  const loadUp = u => {
    if (ent.pages.has(u)) return Promise.resolve(ent.pages.get(u));
    if (ent.inflight.has(u)) return ent.inflight.get(u);
    const p = Promise.resolve().then(() => fetchPage(u)).then(r => {
      ent.pages.set(u, r); ent.inflight.delete(u); ent.at = Date.now(); return r;
    }).catch(e => { ent.inflight.delete(u); throw e; });
    ent.inflight.set(u, p);
    return p;
  };
  const first = await loadUp(1);
  const maxUp = Math.max(1, parseInt(first.maxPage, 10) || 1);
  const firstItems = Array.isArray(first.items) ? first.items : [];
  const finish = (items, total, origMax) => {
    const totalNum = Number.isFinite(Number(total)) ? Number(total) : items.length;
    const localMax = Math.max(1, Math.ceil(totalNum / n));
    const lp = Math.max(1, Math.min(localMax, want));
    const start = (lp - 1) * n;
    return Object.assign({}, first, {
      items: items.slice(start, start + n), page: lp, maxPage: localMax,
      _total: totalNum, _pageSize: n, _origMaxPage: origMax,
    });
  };
  if (maxUp === 1 || first.logged_in === false) {
    LIST_PAGE_CACHE.delete(key);
    return finish(firstItems, first.total, 1);
  }
  let last = first;
  try { last = await loadUp(maxUp); } catch (e) { last = first; }
  const lastItems = Array.isArray(last.items) ? last.items : [];
  // 站点每页条数固定：用首页定步长，尾页实际条数算总数。
  const K = firstItems.length || lastItems.length || 30;
  const total = Math.max(0, (maxUp - 1) * K + (lastItems.length || (last === first ? firstItems.length : 0)));
  const localMax = Math.max(1, Math.ceil(total / n));
  const lp = Math.max(1, Math.min(localMax, want));
  const start = (lp - 1) * n, end = start + n;
  const out = [];
  for (let u = 1; u <= maxUp; u++) {
    const pgStart = (u - 1) * K;
    if (pgStart + K <= start) continue;
    if (pgStart >= end) break;
    const data = u === 1 ? first : (u === maxUp ? last : await loadUp(u));
    const arr = Array.isArray(data.items) ? data.items : [];
    const from = Math.max(0, start - pgStart);
    const to = Math.min(arr.length, end - pgStart);
    for (let i = from; i < to; i++) out.push(arr[i]);
  }
  return Object.assign({}, first, {
    items: out, page: lp, maxPage: localMax, _total: total, _pageSize: n, _origMaxPage: maxUp,
  });
}
function pagerHtml(d, go, opts = {}) {
  if (!d) return '';
  const max = Math.max(1, parseInt(d.maxPage, 10) || 1);
  const pref = listPageSizePref();
  const showSize = !opts.noSize;
  const cur = Math.max(1, Math.min(max, parseInt(d.page, 10) || 1));
  const shownCount = Array.isArray(d.items) ? d.items.length : 0;
  const total = d._total != null ? d._total : shownCount;
  // 默认条数且只有一页的旧列表不再显示整条分页；但「每页条数」控件要一直能找到，
  // 否则一页装得下的列表（或本机历史一次返回全部）就没地方把它调少了。
  if (showSize && max <= 1 && !shownCount && !pref) return '';
  if (!showSize && max <= 1) return '';
  const info = d._pageSize
    ? `第 ${cur} / ${max} 页 · 本页 ${shownCount} 条 · 共 ${total} 条`
    : (max > 1 ? `第 ${cur} / ${max} 页` : `共 ${total} 条`);
  const sizeCtl = showSize
    ? `<span class="pg-jump pg-size" title="设置列表每页显示多少条（填任意正整数，不设上限），留空或填 0 恢复默认；数字越大一页显示越多，可以一直往下滚；只影响显示，不会多下载或改动数据"><span>每页</span><input type="number" class="pg-size-num" min="1" step="1" inputmode="numeric" placeholder="默认" value="${pref || ''}" aria-label="每页显示条数（不设上限）" /><span>条</span><button type="button" class="pg-size-go">应用</button></span>`
    : '';
  if (max <= 1) {
    // 只有一页时不必摆一排不能用的翻页按钮，只留总数和每页条数设置。
    return `<div class="pagination"><span>${info}</span>${sizeCtl}</div>`;
  }
  const listOpts = [];
  for (let p = 1; p <= max; p++) listOpts.push(`<option value="${p}"${p === cur ? ' selected' : ''}>第 ${p} 页</option>`);
  return `<div class="pagination">
    <button data-page="${Math.max(1, cur - 1)}" ${cur <= 1 ? 'disabled' : ''}>上一页</button>
    <span>${info}</span>
    <button data-page="${Math.min(max, cur + 1)}" ${cur >= max ? 'disabled' : ''}>下一页</button>
    <span class="pg-jump"><select class="pg-sel">${listOpts.join('')}</select></span>
    <span class="pg-jump"><input type="number" class="pg-num" min="1" max="${max}" placeholder="页码" /><button class="pg-go" data-max="${max}">跳转</button></span>
    ${sizeCtl}
  </div>`;
}
function bindPager(go) {
  const pg = view.querySelector('.pagination');
  if (!pg) return;
  pg.querySelectorAll('[data-page]').forEach(b => {
    b.onclick = () => { if (!b.disabled) go(Number(b.dataset.page)); };
  });
  // 下拉直达 + 输入页码跳转
  const sel = pg.querySelector('.pg-sel');
  if (sel) sel.onchange = () => go(Number(sel.value));
  const num = pg.querySelector('.pg-num');
  const goBtn = pg.querySelector('.pg-go');
  if (goBtn && num) {
    const jump = () => {
      const max = Number(goBtn.dataset.max) || 1;
      const p = Math.max(1, Math.min(max, Number(num.value) || 0));
      if (p) go(p);
    };
    goBtn.onclick = jump;
    num.onkeydown = e => { if (e.key === 'Enter') jump(); };
  }
  const sizeGo = pg.querySelector('.pg-size-go');
  const sizeNum = pg.querySelector('.pg-size-num');
  if (sizeGo && sizeNum) {
    const applySize = () => {
      const raw = String(sizeNum.value == null ? '' : sizeNum.value).trim();
      if (!raw || Number(raw) === 0) {
        setListPageSizePref(0);
        toast('已恢复默认每页条数');
        go(1);
        return;
      }
      const n = Number(raw);
      if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
        toast('每页条数请填大于等于 1 的整数（留空或填 0 恢复默认）');
        try { sizeNum.focus(); sizeNum.select(); } catch (e) {}
        return;
      }
      const prefN = normListPageSize(n);
      setListPageSizePref(prefN);
      toast(prefN < n ? '已设为显示全部（每页不限）' : `已设为每页显示 ${prefN} 条`);
      go(1);
    };
    sizeGo.onclick = applySize;
    sizeNum.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); applySize(); } };
  }
}

function bindCards() {
  view.querySelectorAll('[data-fav]').forEach(btn => btn.addEventListener('click', async e => {
    e.stopPropagation();
    const d = await api(`/api/favorite/${btn.dataset.fav}`, { method: 'POST' });
    btn.classList.toggle('on', d.favorite);
  }));
  view.querySelectorAll('[data-pick]').forEach(btn => btn.addEventListener('click', e => {
    e.stopPropagation();
    togglePick(btn.dataset.pick);
  }));
  view.querySelectorAll('.card').forEach(card => {
    card.addEventListener('click', () => {
      if (sel.on && card.dataset.code) { togglePick(card.dataset.code); return; }
      prefetchVideo(card.dataset.code);
      openVideo(card.dataset.code);
    });
    // 悬停 250ms 就开始预取：真点下去时详情多半已经在路上
    let hovT = null;
    card.addEventListener('mouseenter', () => { if (card.dataset.code) hovT = setTimeout(() => prefetchVideo(card.dataset.code), 250); });
    card.addEventListener('mouseleave', () => clearTimeout(hovT));
  });
  syncPick();
}

// ── 批量选择下载 ──
const sel = { on: false, map: new Map() };
let selBar = null;

function ensureSelBar() {
  if (selBar) return selBar;
  selBar = document.createElement('div');
  selBar.id = 'selBar';
  selBar.className = 'selbar hidden';
  selBar.innerHTML = `<span class="selcount">已选 0 项</span>
    <button id="selAll" class="mini">全选本页</button>
    <button id="selInv" class="mini">反选</button>
    <button id="selNone" class="mini">清空</button>
    <span class="grow"></span>
    <label class="selq">清晰度
      <select id="selQuality">
        <option value="">最高（推荐）</option>
        <option value="1080P">1080P</option>
        <option value="720P">720P</option>
        <option value="480P">480P</option>
      </select>
    </label>
    <button id="selGo" class="primary" disabled>下载所选</button>
    <button id="selExit" class="mini">退出选择</button>`;
  document.body.appendChild(selBar);
  selBar.querySelector('#selExit').onclick = () => setSelectMode(false);
  selBar.querySelector('#selNone').onclick = () => { sel.map.clear(); syncPick(); };
  selBar.querySelector('#selAll').onclick = () => {
    view.querySelectorAll('.card[data-code], .pl-item[data-code]').forEach(c => addPick(c.dataset.code, c));
    syncPick();
  };
  selBar.querySelector('#selInv').onclick = () => {
    view.querySelectorAll('.card[data-code], .pl-item[data-code]').forEach(c => {
      if (sel.map.has(c.dataset.code)) sel.map.delete(c.dataset.code);
      else addPick(c.dataset.code, c);
    });
    syncPick();
  };
  selBar.querySelector('#selGo').onclick = batchDownload;
  return selBar;
}

function addPick(code, card) {
  if (!code || sel.map.has(code)) return;
  const el = card ? card.querySelector('.card-title, .pl-title') : null;
  sel.map.set(code, ((el && el.textContent) || code).trim());
}

function setSelectMode(on) {
  sel.on = !!on;
  if (!sel.on) sel.map.clear();
  view.classList.toggle('selecting', sel.on);
  const b = document.getElementById('selBtn');
  if (b) b.classList.toggle('on', sel.on);
  ensureSelBar().classList.toggle('hidden', !sel.on);
  syncPick();
}

function togglePick(code) {
  if (!code) return;
  if (sel.map.has(code)) sel.map.delete(code);
  else addPick(code, view.querySelector(`.card[data-code="${code}"], .pl-item[data-code="${code}"]`));
  syncPick();
}

function syncPick() {
  const picked = el => el.classList.toggle('picked', sel.map.has(el.dataset.code));
  view.querySelectorAll('.card[data-code], .pl-item[data-code]').forEach(picked);
  if (!selBar) return;
  const n = sel.map.size;
  selBar.querySelector('.selcount').textContent = `已选 ${n} 项`;
  const go = selBar.querySelector('#selGo');
  go.disabled = n === 0;
  go.textContent = n ? `下载所选（${n}）` : '下载所选';
}

// 复制文本：先走 navigator.clipboard，它在窗口没聚焦时会被拒（"Document is not focused"），
// 退回隐藏 textarea + execCommand 兜底，最后才是把内容当 toast 摊开让人手动抄。
function copyText(text, okMsg = '已复制') {
  const done = () => toast(okMsg);
  const fallback = () => {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      ta.remove();
      if (ok) { done(); return; }
    } catch (e) { /* 继续往下 */ }
    toast(text, 6000);
  };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(fallback);
  } else {
    fallback();
  }
}

function toast(msg, ms = 3400) {
  let t = document.getElementById('toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; document.body.appendChild(t); }
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('on'), ms);
}

// 确认框：批量动作（整个清单一起下、选中一批）落地前先问一句，给个后悔的机会。
// 传了 anchor 就贴在按钮旁边浮出来（不遮页面）；没传才用居中的遮罩层。
// 都用页面内元素，不开原生 confirm（webview 里会卡住渲染循环）。
let askClose = null;
function askConfirm(opts) {
  const o = opts || {};
  let askResolve = null;
  let done = false;
  if (askClose) askClose(false);
  const anchor = o.anchor && o.anchor.isConnected ? o.anchor : null;
  const host = document.createElement('div');
  host.className = 'ask-host' + (anchor ? ' ask-host-pop' : ' ask-host-modal');
  const danger = o.danger !== false;
  host.innerHTML = `<div class="ask-box" role="dialog" aria-modal="true">
    <div class="ask-title">${esc(o.title || '确认一下')}</div>
    ${o.body ? `<div class="ask-body">${o.body}</div>` : ''}
    <div class="ask-actions">
      <button class="ask-no" id="askNo">${esc(o.cancelText || '取消')}</button>
      <button class="ask-yes${danger ? ' danger' : ''}" id="askYes">${esc(o.okText || '确定')}</button>
    </div>
  </div>`;
  document.body.appendChild(host);
  const box = host.querySelector('.ask-box');
  // 贴着按钮摆：优先落在按钮下方，下面放不开就翻到上方，右边缘跟按钮右边缘对齐
  const place = () => {
    if (!anchor || !anchor.isConnected) return;
    const a = anchor.getBoundingClientRect();
    const bw = box.offsetWidth;
    const bh = box.offsetHeight;
    const gap = 10;
    let top = a.bottom + gap;
    let side = 'top';
    if (top + bh > window.innerHeight - 10) {
      const up = a.top - gap - bh;
      if (up > 10) { top = up; side = 'bottom'; }
      else top = Math.max(10, window.innerHeight - bh - 10);
    }
    const left = Math.min(Math.max(10, a.right - bw), Math.max(10, window.innerWidth - bw - 10));
    const ax = Math.max(16, Math.min(a.left + a.width / 2 - left, bw - 16));
    box.style.left = left + 'px';
    box.style.top = top + 'px';
    box.style.setProperty('--ask-ax', ax + 'px');
    box.dataset.side = side;
  };
  const close = val => {
    if (done) return;
    done = true;
    askClose = null;
    host.classList.remove('on');
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('mousedown', onOutside, true);
    window.removeEventListener('scroll', place, true);
    window.removeEventListener('resize', place);
    setTimeout(() => host.remove(), 150);
    const r = askResolve; askResolve = null;
    if (r) r(val);
  };
  const onKey = ev => {
    if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); close(false); }
    else if (ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); close(true); }
  };
  const onOutside = ev => {
    if (host.contains(ev.target)) return;
    if (anchor && anchor.contains(ev.target)) return;   // 点按钮本身交给按钮自己的 click
    ev.stopPropagation();
    close(false);
  };
  host.querySelector('#askNo').onclick = e => { e.stopPropagation(); close(false); };
  host.querySelector('#askYes').onclick = e => { e.stopPropagation(); close(true); };
  host.addEventListener('click', e => { if (e.target === host) close(false); });
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('mousedown', onOutside, true);
  if (anchor) { window.addEventListener('scroll', place, true); window.addEventListener('resize', place); }
  const p = new Promise(res => { askResolve = res; });
  askClose = close;
  place();
  requestAnimationFrame(() => {
    place();
    host.classList.add('on');
    const y = box.querySelector('#askYes');
    if (y) y.focus();
  });
  return p;
}

async function batchDownload() {
  const codes = [...sel.map.keys()];
  if (!codes.length) return;
  const quality = document.getElementById('selQuality').value;
  const btn = document.getElementById('selGo');
  const ok = await askConfirm({
    anchor: btn,
    title: `下载选中的 ${codes.length} 部影片？`,
    body: `清晰度：<b>${quality || '最高可用'}</b>，会依次排队下载。<br>已经在库里或正在下载的会跳过。`,
    okText: `开始下载（${codes.length}）`,
    cancelText: '先不动',
    danger: true
  });
  if (!ok) return;
  btn.disabled = true;
  btn.textContent = '提交中…';
  try {
    const items = codes.map(c => ({ code: c, title: sel.map.get(c) }));
    const d = await api('/api/download/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ codes, items, quality })
    });
    setSelectMode(false);
    state.dlPage = 'busy';  // 只记状态，不跳走打断浏览

    const bad = d.failed || [];
    const dup = d.duplicates || [];
    if (dup.length) toast(`已加入 ${d.count} 个任务，${dup.length} 个重复已跳过（${dup[0].title || dup[0].code}）`, 5200);
    else if (bad.length) toast(`已加入 ${d.count} 个任务，${bad.length} 个失败（${bad[0].reason}）`, 5200);
    else toast(`已加入 ${d.count} 个下载任务，按顺序排队下载`, 5200);
  } catch (e) {
    btn.disabled = false;
    btn.textContent = `下载所选（${codes.length}）`;
    toast('提交失败：' + e.message, 5200);
  }
}


// 搜索页「下载作者全部」：收集所有分页的 code，走批量下载接口。
// 用法场景：点详情页作者名 -> showSearch(v.artist) -> 结果全是这位作者的作品。
async function downloadAuthorAll(q, genre, sort, firstItems, maxPage, anchor) {
  // 注意：按钮在第 2 页以后点时，firstItems 是「当前页」而不是第 1 页。
  // 所以这里一律自己从第 1 页抓到 maxPage，绝不拿调用方传来的当前页当第 1 页种子，
  // 否则第 1 页会被整页漏掉。firstItems 只作为接口全挂时的兜底。
  let items = [];
  const seen = new Set();
  for (let p = 1; p <= (maxPage || 1); p++) {
    try {
      const qs = new URLSearchParams({ q, page: String(p) });
      if (genre) qs.set('genre', genre);
      if (sort) qs.set('sort', sort);
      const d = await api('/api/search?' + qs.toString());
      for (const it of (d.items || [])) {
        const c = String(it.code);
        if (c && !seen.has(c)) { seen.add(c); items.push(it); }
      }
    } catch (e) { /* 单页失败就跳过，不打断整批 */ }
  }
  // 一页都没抓到（比如搜索接口临时全挂）才退回调用方传入的当前页，至少别让用户白点
  if (!items.length) {
    items = (firstItems || []).slice();
    for (const it of items) seen.add(String(it.code));
  }
  const codes = items.map(x => String(x.code)).filter(Boolean);
  if (!codes.length) { toast('没有可下载的视频'); return; }
  window.__dlAuthorQ = '';
  const ok = await askConfirm({
    anchor,
    title: `下载「${q}」的全部 ${codes.length} 部影片？`,
    body: `清晰度：<select id="dlAuthorQuality" class="ask-quality" onchange="window.__dlAuthorQ=this.value">` +
      `<option value="">最高（推荐）</option><option value="1080P">1080P</option>` +
      `<option value="720P">720P</option><option value="480P">480P</option></select>` +
      `<br>会依次排队下载，已经在库里或正在下载的会跳过。`,
    okText: `开始下载（${codes.length}）`,
    cancelText: '先不动',
    danger: true
  });
  if (!ok) return;
  const qsel = document.getElementById('dlAuthorQuality');
  const quality = (qsel ? qsel.value : '') || window.__dlAuthorQ || '';
  anchor.disabled = true;
  anchor.textContent = '提交中…';
  try {
    const d = await api('/api/download/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        codes,
        items: items.map(x => ({ code: String(x.code), title: x.title || '' })),
        quality
      })
    });
    const dup = d.duplicates || [], bad = d.failed || [];
    if (dup.length) toast(`已加入 ${d.count} 个任务，${dup.length} 个重复已跳过`, 5200);
    else if (bad.length) toast(`已加入 ${d.count} 个任务，${bad.length} 个失败（${bad[0].reason}）`, 5200);
    else toast(`已加入 ${d.count} 个下载任务，按顺序排队下载`, 5200);
  } catch (e) {
    anchor.disabled = false;
    anchor.textContent = '⬇ 下载作者全部';
    toast('提交失败：' + e.message, 5200);
  }
}

// 页面渲染序号：每次 pushView（换页）加一。
// 渲染函数开头记下自己的 mySeq，await 回来后对不上就说明用户已经切走了 —— 这次结果直接丢掉，
// 绝不再写 view.innerHTML。没有这道闸，慢接口（订阅 / 收藏 / 历史）回来时会把新页面整块盖掉。
let viewSeq = 0;
// 离开播放器 / 删除文件前先把 <video> 源卸掉，Windows 上不然文件句柄一直被占，删会报 WinError 32
function releasePlayerFile() {
  try {
    const dv = document.getElementById('detailVideo');
    if (dv) { try { dv.pause(); } catch (e) {} dv.removeAttribute('src'); dv.load(); }
  } catch (e) {}
}
// 切页/重绘时把还没下完的外链封面从浏览器请求队列里撤掉。只把 <img> 从页面删掉，
// WebView 仍会让旧图占着连接；底图图床一慢，新页的小封面就被堵在后面。
function cancelImgLoad(im) {
  try {
    if (im && !im.complete && /\/api\/img\?/.test(im.src || '')) {
      im.onload = null; im.onerror = null;
      im.src = ''; im.removeAttribute('src');
    }
  } catch (e) {}
}
function cancelViewImgs(root) {
  if (!root) return;
  if (root.tagName === 'IMG') cancelImgLoad(root);
  if (root.querySelectorAll) root.querySelectorAll('img').forEach(cancelImgLoad);
}
// 同一页里切换方块/列表、筛选或刷新局部列表也会重绘；统一监听被移走的旧图。
new MutationObserver(records => {
  for (const rec of records) rec.removedNodes.forEach(cancelViewImgs);
}).observe(view, { childList: true, subtree: true });
function pushView(name) {
  releasePlayerFile();
  cancelViewImgs(view);
  viewSeq++;
  stopDlBtnPoll();
  if (accPollTimer) { clearInterval(accPollTimer); accPollTimer = null; }
  if (dlTimer) { clearInterval(dlTimer); dlTimer = null; }
  if (sel.on) setSelectMode(false);
  state.stack.push(name);
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('active', b.dataset.nav === name));
}
let accPollTimer = null;
let dlTimer = null;
const coverTried = new Set();   // 每条下载只试着补一次封面
// 补封面失败过的：同一条只提示一次，不然切来切去一直弹
const coverNagged = new Set();
// 收起来的作者分组（列表每 1.6 秒重画一次，得记住；顺手写进 localStorage，重开窗口也记得）
const dlCollapsed = (() => {
  try {
    const raw = JSON.parse(localStorage.getItem('dlCollapsed') || '[]');
    return new Set(Array.isArray(raw) ? raw.filter(x => typeof x === 'string') : []);
  } catch (e) { return new Set(); }
})();
function saveDlCollapsed() {
  try { localStorage.setItem('dlCollapsed', JSON.stringify([...dlCollapsed])); } catch (e) {}
}
let vsDocCloser = null;
   // 「合集内视图」弹出层的点外部收起监听
// 下载页视图（列表/方块）持久化：重开窗口也保持上次的选择
const savedDlView = (() => {
  // 默认方块：localStorage 里没存过（null）也是方块，只有明确存过 'list' 才是列表
  try {
    const v = localStorage.getItem('dlView');
    return v === 'list' ? 'list' : 'tiles';
  } catch (e) { return 'tiles'; }
})();
// 合集封面：用户在页面上指定的封面文件，键是「类型|||文件夹名」，值是该文件的路径
// 后端存在 data/covers.json，随 /api/downloads 一起回来
state.covers = state.covers || {};
function pickCovers(key, list) {
  const pk = (state.covers || {})[key];
  const withCov = list.filter(x => x.cover);
  const pin = pk ? withCov.find(x => x.path === pk) : null;
  return pin ? [pin, ...withCov.filter(x => x !== pin)] : withCov;
}
function pickCover(key, list) { return pickCovers(key, list)[0] || list[0]; }
// 下载页的搜索词：只过滤下载页（链接下载、详情页都不受影响），空串表示不过滤
function dlQuery() {
  return String(state.dlQ || '').trim().toLowerCase();
}
// 下载页显示的标题：后面挂上清晰度，同一部片的 2160P 和 480P 才分得清。
// 只影响显示，不动存盘的 title（改名、分组都还按原名走）。
const dlTitleText = (x) => {
  const raw = String(x.title || x.name || '');
  const q = String(x.quality || '').trim();
  if (!q) return raw;
  if (raw.toLowerCase().includes(q.toLowerCase())) return raw;
  return `${raw} · ${q}`;
};
const LK_SITES = [
  { g: '已实测跑通', items: [
    ['hanime1.me / www.hanime19.net', '站内片源，镜像直连不用代理'],
    ['www.yasetube.com', '页面里抠 mp4 直链，已下完整片'],
    ['www.bilibili.com / b23.tv', 'yt-dlp 原生解析'],
    ['本地直链 mp4 / m3u8', '直接多连接分段下，不经 yt-dlp'],
  ] },
  { g: '专门适配', items: [
    ['hsex.men', '--impersonate chrome 过 Cloudflare 指纹'],
    ['missav.live / missav 番号', 'microlink 渲染后取 c.surrit.com 源'],
    ['xvideos.com / pornhub.com', 'yt-dlp 原生提取器'],
  ] },
  { g: 'yt-dlp 原生支持（1700+ 站，列常见几个）', items: [
    ['youtube.com / youtu.be', 'YouTube'],
    ['vimeo.com', 'Vimeo'],
    ['twitter.com / x.com', 'Twitter / X'],
    ['tiktok.com / instagram.com', 'TikTok / Instagram'],
    ['twitch.tv / soundcloud.com', 'Twitch / SoundCloud'],
  ] },
  { g: '通用兜底', items: [
    ['其它任意站', 'yt-dlp 认不出时，从页面 HTML 里正则抠 mp4 / m3u8 直链；抠到就能下'],
  ] },
];

function lkSitesHtml() {
  const open = !!state.lkSitesOpen;
  const n = LK_SITES.reduce((a, g) => a + g.items.length, 0);
  return `<div class="lk-sites-full${open ? ' open' : ''}" id="lkSites">
    <button class="lk-sites-toggle" id="lkSitesToggle" title="点一下展开/收起支持网站清单">
      <i class="lk-sites-caret">${open ? '▾' : '▸'}</i>
      <span>目前支持的网站</span>
      <small>实测跑通 + yt-dlp 原生 + 通用兜底</small>
      <b class="lk-sites-count">${n} 个站</b>
    </button>
    <div class="lk-sites-body" id="lkSitesBody" style="display:${open ? 'block' : 'none'}">
      ${LK_SITES.map(group => `<div class="lk-site-group">
        <div class="lk-site-g">${esc(group.g)}</div>
        <div class="lk-site-rows">${group.items.map(([site, note]) =>
          `<div class="lk-site-row"><b>${esc(site)}</b><span>${esc(note)}</span></div>`).join('')}</div>
      </div>`).join('')}
    </div>
  </div>`;
}

// 一条下载记录是否命中搜索词：标题 / 文件名 / 作者 / 类型 / 文件夹都算
function dlMatch(x, q) {
  if (!q) return true;
  const hay = [x.title, x.name, x.author, x.genre, x.folder, x.path, x.code]
    .filter(Boolean).join(' ').toLowerCase();
  return q.split(/\s+/).filter(Boolean).every(w => hay.includes(w));
}
// 分组键：视频类型 + 第二层文件夹名（里番是系列名，MMD/3D 等是作者名）
// 下载页排序：时间（文件落盘时间，没落盘用开跑时间）、大小、名称
const DL_SORTS = [
  ['time', '下载时间 新→旧'],
  ['timeOld', '下载时间 旧→新'],
  ['size', '大小 大→小'],
  ['sizeOld', '大小 小→大'],
  ['name', '名称 A→Z'],
];
function dlSortMode() {
  let v = 'time';
  try { v = localStorage.getItem('dlSort') || 'time'; } catch (e) {}
  return DL_SORTS.some(x => x[0] === v) ? v : 'time';
}
function dlCollSortOf(key) {
  if (key) {
    try {
      const v = localStorage.getItem('dlCollSort:' + key);
      if (v && DL_SORTS.some(x => x[0] === v)) return v;
    } catch (e) {}
  }
  return dlSortMode();
}
function dlSortLabel(mode) {
  const hit = DL_SORTS.find(x => x[0] === mode);
  return hit ? hit[1] : DL_SORTS[0][1];
}
function dlSorted(list, mode) {
  const arr = [...list];
  const at = x => Number(x.at || x.started || 0);
  const sz = x => Number(x.size || 0);
  const nm = x => String(x.title || x.name || '');
  const cnNum = s => {
    const d = { 零:0, 〇:0, 一:1, 二:2, 两:2, 三:3, 四:4, 五:5, 六:6, 七:7, 八:8, 九:9 };
    const u = { 十:10, 百:100, 千:1000 };
    let total = 0, sec = 0, num = 0;
    for (const ch of s) {
      if (d[ch] !== undefined) num = d[ch];
      else if (u[ch]) { sec += (num || 1) * u[ch]; num = 0; if (u[ch] === 1000) { total += sec; sec = 0; } }
      else return null;
    }
    return total + sec + num;
  };
  const epNum = s => {
    const m = String(s || '').match(/第?([零〇一二两三四五六七八九十百千\d]+)[集话期章回]/);
    if (!m) return null;
    return /^\d+$/.test(m[1]) ? parseInt(m[1], 10) : cnNum(m[1]);
  };
  const byName = (a, b) => {
    const x = nm(a), y = nm(b), nx = epNum(x), ny = epNum(y);
    if (nx !== null && ny !== null && nx !== ny) return nx - ny;
    return x.localeCompare(y, 'zh', { numeric: true });
  };
  if (mode === 'timeOld') return arr.sort((a, b) => at(a) - at(b) || byName(a, b));
  if (mode === 'size') return arr.sort((a, b) => sz(b) - sz(a) || at(b) - at(a));
  if (mode === 'sizeOld') return arr.sort((a, b) => sz(a) - sz(b) || at(a) - at(b));
  if (mode === 'name') return arr.sort(byName);
  return arr.sort((a, b) => at(b) - at(a) || byName(a, b));
}
let sortDocCloser = null;

function gkey(x) {
  return ((x.genre || '').trim() || '未分类') + '|||' +
    (((x.folder || '').trim()) || baseTitle(x.title || x.name || '') || (x.author || '未归类'));
}
function gFolder(k) { return (k || '').split('|||')[1] || ''; }
function gFolderShort(k) { return (k || '').split('|||').slice(-1)[0] || ''; }
function subKeyOf(x) { return x.subfolder ? gkey(x) + '|||' + x.subfolder : gkey(x); }
function gGenre(k) { return (k || '').split('|||')[0] || ''; }
// 下载页的重画序号：并发重画时只让「最后一次」落盘，否则先发起的那次晚到会把新结果盖掉
let dlRenderSeq = 0;
function saveDlView() {
  try { localStorage.setItem('dlView', state.dlView || 'tiles'); } catch (e) {}
}
// 合集里面（下钻后）的视图，跟下载页顶层的「列表 / 方块」各记各的
const savedDlInnerView = (() => {
  try {
    const v = localStorage.getItem('dlInnerView');
    return v === 'list' ? 'list' : 'tiles';
  } catch (e) { return 'tiles'; }
})();
function saveDlInnerView() {
  try { localStorage.setItem('dlInnerView', state.dlInnerView || 'tiles'); } catch (e) {}
}
// 方块视图里，每个合集自己记「点进去以后怎么显示」：'' = 跟随全局，'list' = 行，'tiles' = 小方块
const savedTileViews = (() => {
  try {
    const raw = JSON.parse(localStorage.getItem('dlTileViews') || '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch (e) { return {}; }
})();
function saveTileViews() {
  try { localStorage.setItem('dlTileViews', JSON.stringify(state.dlTileViews || {})); } catch (e) {}
}
function tileViewOf(key) {
  const v = (state.dlTileViews || {})[key];
  return v === 'list' || v === 'tiles' ? v : '';
}
// 点进某个合集以后到底怎么显示：该合集单独设过就用它，没设过就跟随全局
function innerViewOf(key) {
  const own = tileViewOf(key);
  if (own) return own;
  // 组内排法没单独设过时跟随全局：全局方块 → 组内也方块
  return state.dlGroupViewAll === 'rows' ? 'list' : 'tiles';
}
// 列表视图里每个合集自己记：展开后是封面卡片（grid）还是一行一个（rows）
const savedGroupViews = (() => {
  try {
    const raw = JSON.parse(localStorage.getItem('dlGroupViews') || '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch (e) { return {}; }
})();
function saveGroupViews() {
  try { localStorage.setItem('dlGroupViews', JSON.stringify(state.dlGroupViews || {})); } catch (e) {}
}
function saveGroupViewAll() {
  try { localStorage.setItem('dlGroupViewAll', state.dlGroupViewAll || 'grid'); } catch (e) {}
}
function groupViewOf(key) {
  const own = (state.dlGroupViews || {})[key];
  if (own === 'rows' || own === 'grid') return own;
  return state.dlGroupViewAll === 'rows' ? 'rows' : 'grid';
}

async function showHome() {
  pushView('home');
  const mySeq = viewSeq;
  const _renderHome = d => {
    const moreList = d.sections.map(s => s.more || null);
    view.innerHTML = `<h1>首页 <small style="font-size:12px;color:var(--muted)">来源：${esc(d.base)}</small></h1>` +
      d.sections.map((s, i) => `<section class="section"><h2>${esc(s.title)}` +
        (s.more ? `<button class="sec-more" data-more="${i}" title="看这一类的全部影片">查看更多 ›</button>` : '') +
        `</h2>${gridHtml(s.items)}</section>`).join('');
    bindCards();
    view.querySelectorAll('[data-more]').forEach(b => {
      b.onclick = ev => {
        ev.preventDefault();
        ev.stopPropagation();
        const m = moreList[Number(b.dataset.more)];
        if (!m) return;
        showSearch('', 1, [], m.genre || '', m.sort || '', { date: '', duration: '', stype: 'video' });
      };
    });
  };
  // 先秒开上次缓存的首页，再后台拉新的；站点再慢也不空转
  try {
    const c = JSON.parse(localStorage.getItem('homeCache_v1') || 'null');
    if (c && Array.isArray(c.sections) && c.sections.length) _renderHome(c);
  } catch (e) {}
  if (!view.querySelector('.section')) view.innerHTML = `<div class="loading">正在加载首页…</div>`;
  try {
    const d = await api('/api/home');
    if (mySeq !== viewSeq) return;
    try { localStorage.setItem('homeCache_v1', JSON.stringify(d)); } catch (e) {}
    _renderHome(d);
  } catch (e) {
    if (mySeq !== viewSeq) return;
    if (view.querySelector('.section')) return;
    view.innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`;
    if ((view.textContent || '').includes('站点请求失败') || (view.textContent || '').includes('502')) {
      setTimeout(() => showOfflineHome(), 100);
    }
  }
}

function offlineCards() {
  return [
    {code:'409604',title:'【示例数据】站点连通时自动加载真实内容',cover:'',subtitle:'当前网络无法访问源站，展示离线占位',favorite:false},
  ];
}

function showOfflineHome() {
  pushView('home');
  view.innerHTML = `<h1>首页 <small style="font-size:12px;color:var(--muted)">离线模式 · 示例数据</small></h1>
    <div class="empty">暂时连不上源站，下面只是界面占位示例。网络恢复后刷新即可加载真实内容。</div>
    <section class="section"><h2>示例内容</h2>${gridHtml(offlineCards())}</section>`;
  bindCards();
}

// 影片类型（与后端 /api/genres 一致，先放一份本地表，接口回来再覆盖）
const GENRE_FALLBACK = [
  ['裏番', '里番'], ['泡麵番', '泡面番'], ['Motion Anime', 'Motion Anime'],
  ['3DCG', '3DCG'], ['2.5D', '2.5D'], ['2D動畫', '2D动画'],
  ['AI生成', 'AI生成'], ['MMD', 'MMD'], ['Cosplay', 'Cosplay'],
  ['新番預告', '新番预告'],
];
let genreList = GENRE_FALLBACK.map(([value, label]) => ({ value, label }));

function genreOptions() {
  return `<option value="">影片类型：全部</option>` + genreList.map(g =>
    `<option value="${esc(g.value)}"${g.value === state.genre ? ' selected' : ''}>${esc(g.label)}</option>`).join('');
}

async function loadGenres() {
  try {
    const d = await api('/api/genres');
    if (d.items && d.items.length) genreList = d.items;
  } catch (e) { /* 接口不通就用本地表 */ }
}

// 站点的排序原词是繁体（最新上傳 / 他們在看），界面上显示简体，请求仍旧传原词
const SORT_CN = { '最新上傳': '最新上传', '最新上市': '最新上市', '他們在看': '他们在看',
  '最多觀看': '最多观看', '最高評分': '最高评分', '本週热门': '本周热门' };
const sortLabel = s => SORT_CN[s] || String(s || '')
  .replace(/傳/g, '传').replace(/觀/g, '观').replace(/們/g, '们')
  .replace(/這/g, '这').replace(/開/g, '开').replace(/週/g, '周');

// —— v410 搜索页筛选栏：照原站搜索页那一排（类型 / 标签 / 排序方式 / 发布日期 / 时长 / 搜索框 / 搜寻作者）——
const SF_SORTS = [['最新上市', '最新上市'], ['最新上傳', '最新上传'], ['本日排行', '本日排行'], ['本週排行', '本周排行'], ['本月排行', '本月排行'], ['觀看次數', '观看次数'], ['讚好比例', '点赞比例'], ['時長最長', '时长最长'], ['他們在看', '他们在看']];
const SF_DATES = [['', '全部'], ['過去 24 小時', '过去 24 小时'], ['過去 2 天', '过去 2 天'], ['過去 1 週', '过去 1 周'], ['過去 1 個月', '过去 1 个月'], ['過去 3 個月', '过去 3 个月'], ['過去 1 年', '过去 1 年']];
const SF_DURS = [['', '全部'], ['1 分鐘 +', '1 分钟 +'], ['5 分鐘 +', '5 分钟 +'], ['10 分鐘 +', '10 分钟 +'], ['20 分鐘 +', '20 分钟 +'], ['30 分鐘 +', '30 分钟 +'], ['60 分鐘 +', '60 分钟 +'], ['0 - 10 分鐘', '0 - 10 分钟'], ['0 - 20 分鐘', '0 - 20 分钟']];
const sfListLabel = (list, v) => { const hit = list.find(x => x[0] === v); return hit ? hit[1] : String(v || ''); };
const sfItemsHtml = (list, cur) => list.map(([v, l]) => `<button type="button" class="sf-mi${v === cur ? ' on' : ''}" data-v="${esc(v)}">${esc(l)}</button>`).join('');

function sfBarHtml() {
  const gLabel = state.genre ? ((genreList.find(g => g.value === state.genre) || {}).label || state.genre) : '全部类型';
  const artist = state.stype === 'artist';
  const tn = (state.tags || []).length;
  const dLabel = state.date ? sfListLabel(SF_DATES, state.date) : '';
  const duLabel = state.duration ? sfListLabel(SF_DURS, state.duration) : '';
  let dy = '全部', dm = '全部';
  const ym = /^(\d{4}) 年(?: (\d{1,2}) 月)?$/.exec(state.date || '');
  if (ym) { dy = ym[1] + ' 年'; dm = ym[2] ? ym[2] + ' 月' : '全部'; }
  const years = '<option value="全部">全部年份...</option>' + Array.from({ length: 37 }, (_, i) => 2026 - i).map(y => `<option value="${y} 年"${y + ' 年' === dy ? ' selected' : ''}>${y} 年</option>`).join('');
  const months = '<option value="全部">全部月份...</option>' + Array.from({ length: 12 }, (_, i) => i + 1).map(m => `<option value="${m} 月"${m + ' 月' === dm ? ' selected' : ''}>${m} 月</option>`).join('');
  return `<div class="sfbar" id="sfBar">
    <div class="sf-pop">
      <button type="button" class="sf-genre" id="sfGenreBtn" title="按影片类型筛选">${esc(gLabel)} <i>▾</i></button>
      <div class="sf-menu hidden" id="sfGenreMenu">${sfItemsHtml([['', '全部']].concat(genreList.map(g => [g.value, g.label])), state.genre || '')}</div>
    </div>
    <button type="button" class="sf-btn${tn ? ' on' : ''}" id="sfTagsBtn" title="打开站内标签面板">标签${tn ? ` (${tn})` : ''} ▾</button>
    <div class="sf-pop">
      <button type="button" class="sf-btn${state.sort ? ' on' : ''}" id="sfSortBtn" title="排序方式">${state.sort ? esc(sfListLabel(SF_SORTS, state.sort)) : '排序方式'} ▾</button>
      <div class="sf-menu hidden" id="sfSortMenu">${sfItemsHtml(SF_SORTS, state.sort || '')}</div>
    </div>
    <div class="sf-pop">
      <button type="button" class="sf-btn${state.date ? ' on' : ''}" id="sfDateBtn" title="发布日期">${esc(dLabel || '发布日期')} ▾</button>
      <div class="sf-menu hidden sf-datemenu" id="sfDateMenu">
        ${sfItemsHtml(SF_DATES, state.date || '')}
        <div class="sf-sep"></div>
        <div class="sf-datepick"><select id="sfDateYear" title="年份">${years}</select><select id="sfDateMonth" title="月份">${months}</select></div>
        <button type="button" class="sf-apply" id="sfDateApply">显示搜索结果</button>
      </div>
    </div>
    <div class="sf-pop">
      <button type="button" class="sf-btn${state.duration ? ' on' : ''}" id="sfDurBtn" title="时长">${esc(duLabel || '时长')} ▾</button>
      <div class="sf-menu hidden" id="sfDurMenu">${sfItemsHtml(SF_DURS, state.duration || '')}</div>
    </div>
    <span class="sf-search"><input id="sfQuery" type="text" value="${esc(state.query || '')}" placeholder="${artist ? '输入作者名，按回车搜索' : '搜索'}" autocomplete="off" /><button type="button" id="sfGo" title="搜索">🔍</button></span>
    <button type="button" class="sf-btn sf-artist${artist ? ' on' : ''}" id="sfArtistBtn" title="${artist ? '切回影片搜索' : '按作者名搜寻'}">👤 ${artist ? '搜寻影片' : '搜寻作者'}</button>
  </div>`;
}

let _sfDocBound = false;
function _sfCloseMenus() { view.querySelectorAll('.sf-menu').forEach(m => m.classList.add('hidden')); }
function _sfOpts() { return { date: state.date || '', duration: state.duration || '', stype: state.stype === 'artist' ? 'artist' : 'video' }; }

function bindSfBar() {
  if (!document.getElementById('sfBar')) return;
  if (!_sfDocBound) {
    _sfDocBound = true;
    document.addEventListener('click', e => {
      if (!document.getElementById('sfBar')) return;
      if (e.target && e.target.closest && e.target.closest('.sf-pop')) return;
      _sfCloseMenus();
    });
  }
  const q = state.query || '';
  const qi = document.getElementById('sfQuery');
  const go = () => {
    const v = (qi ? qi.value : '').trim();
    _sfCloseMenus();
    if (state.stype === 'artist') {
      if (!v) { toast('先输入作者名'); if (qi) qi.focus(); return; }
      showSearch(v, 1, [], '', '', { date: state.date || '', duration: state.duration || '', stype: 'artist' });
    } else {
      showSearch(v, 1, [], state.genre, state.sort, { date: state.date || '', duration: state.duration || '', stype: 'video' });
    }
  };
  if (qi) qi.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
  const goBtn = document.getElementById('sfGo');
  if (goBtn) goBtn.onclick = go;

  const drop = (btnId, menuId) => {
    const b = document.getElementById(btnId), m = document.getElementById(menuId);
    if (!b || !m) return;
    b.onclick = ev => {
      ev.stopPropagation();
      const willOpen = m.classList.contains('hidden');
      _sfCloseMenus();
      if (willOpen) m.classList.remove('hidden');
    };
  };
  drop('sfGenreBtn', 'sfGenreMenu');
  drop('sfSortBtn', 'sfSortMenu');
  drop('sfDateBtn', 'sfDateMenu');
  drop('sfDurBtn', 'sfDurMenu');

  // 选影片筛选条件 = 回到「搜影片」；关键词 q 与另一个维度的已选值保留
  const videoWith = over => {
    _sfCloseMenus();
    const g = ('genre' in over) ? over.genre : state.genre;
    const s = ('sort' in over) ? over.sort : state.sort;
    const f = { date: ('date' in over) ? over.date : (state.date || ''),
                duration: ('duration' in over) ? over.duration : (state.duration || ''),
                stype: 'video' };
    showSearch(q, 1, q ? [] : (state.tags || []), g, s, f);
  };
  const bindMenu = (menuId, fn) => {
    const m = document.getElementById(menuId);
    if (!m) return;
    m.querySelectorAll('[data-v]').forEach(b => b.onclick = ev => { ev.stopPropagation(); fn(b.dataset.v || ''); });
  };
  bindMenu('sfGenreMenu', v => videoWith({ genre: v }));
  bindMenu('sfSortMenu', v => videoWith({ sort: v }));
  bindMenu('sfDurMenu', v => videoWith({ duration: v }));
  bindMenu('sfDateMenu', v => videoWith({ date: v }));

  const dApply = document.getElementById('sfDateApply');
  if (dApply) dApply.onclick = ev => {
    ev.stopPropagation();
    const y = (document.getElementById('sfDateYear') || {}).value || '全部';
    const mo = (document.getElementById('sfDateMonth') || {}).value || '全部';
    if (y === '全部') { toast('先在左边选年份，再选月份'); return; }
    videoWith({ date: mo !== '全部' ? `${y} ${mo}` : y });
  };

  const tagsBtn = document.getElementById('sfTagsBtn');
  if (tagsBtn) tagsBtn.onclick = () => { _sfCloseMenus(); toggleTagPanel(); };

  const ab = document.getElementById('sfArtistBtn');
  if (ab) ab.onclick = () => {
    _sfCloseMenus();
    const v = (qi ? qi.value : '').trim();
    if (state.stype === 'artist') showSearch(v, 1, [], '', '', { date: state.date || '', duration: state.duration || '', stype: 'video' });
    else showSearch(v, 1, [], '', '', { date: state.date || '', duration: state.duration || '', stype: 'artist' });
  };
}

async function showSearch(q = '', page = 1, tagList = null, genre = null, sort = null, f = null) {
  q = q || '';
  f = (f && typeof f === 'object') ? f : {};
  // 关键词模式与标签模式互斥：给了关键词就清空标签，给了标签就清空关键词
  const tags = q ? [] : (tagList !== null ? tagList.slice() : (state.tags || []));
  if (genre !== null) state.genre = genre || '';
  // sort 同样是「给了才生效」：从首页「查看更多」进来会带它，普通搜索一律清掉
  if (sort !== null) state.sort = sort || '';
  // v410 筛选（日期 / 时长 / 搜作者）：给了 f 就按它设，没给就清空；翻页、移除标签、改筛选时把当前 f 带上
  state.date = typeof f.date === 'string' ? f.date : '';
  state.duration = typeof f.duration === 'string' ? f.duration : '';
  state.stype = f.stype === 'artist' ? 'artist' : 'video';
  state.query = q;
  state.tags = tags;
  state.page = page;
  pushView('search');
  const mySeq = viewSeq;
  document.getElementById('globalSearch').value = q;
  document.getElementById('globalSearch').dispatchEvent(new Event('input'));
  view.innerHTML = `<div class="loading">${state.stype === 'artist' ? '寻找作者…' : '搜索中…'}</div>`;

  // ── 搜寻作者（原站 type=artist）：列出作者卡片，点作者再看 TA 的全部作品 ──
  if (state.stype === 'artist') {
    if (!q) {
      state.maxPage = 1;
      view.innerHTML = sfBarHtml() + `
        <div id="tagPanel" class="tagpanel hidden"></div>
        <div class="empty">输入作者名后按回车或点 🔍，就能按作者找人</div>`;
      bindSfBar();
      const qi0 = document.getElementById('sfQuery');
      if (qi0) setTimeout(() => { try { qi0.focus(); } catch (e) {} }, 0);
      return;
    }
    try {
      const artistKey = `search-artist|${JSON.stringify([q, listPageSizePref()])}`;
      const ad = await loadPagedView(artistKey, page, u => {
        const aqs = new URLSearchParams({ q, page: String(u), type: 'artist' });
        return api(`/api/search?${aqs.toString()}`);
      }, { noSize: true });
      if (mySeq !== viewSeq) return;
      state.maxPage = ad.maxPage || 1;
      if (page > state.maxPage && state.maxPage >= 1) return showSearch(q, state.maxPage, [], '', '', _sfOpts());
      const arts = ad.artists || [];
      view.innerHTML = sfBarHtml() + `
        <div id="tagPanel" class="tagpanel hidden"></div>
        <div class="sf-meta"><span class="hint">作者搜索「<b>${esc(q)}</b>」· 找到 ${arts.length} 位作者 · 点作者看 TA 的全部作品</span></div>
        ${arts.length ? `<div class="agrid">${arts.map(a => `<article class="acard" data-artist="${esc(a.name)}" title="查看 ${esc(a.name)} 的作品">
          <div class="acard-av"><span class="acard-ph">${esc((a.name || '?').slice(0, 1))}</span>${a.avatar ? `<img loading="lazy" src="${esc(imgSrc(a.avatar))}" alt="${esc(a.name)}" onerror="this.style.display='none'" />` : ''}</div>
          <div class="acard-b"><div class="acard-name">${esc(a.name)}</div><div class="acard-cnt">${esc(a.count || '')}</div></div>
        </article>`).join('')}</div>` : `<div class="empty">没有找到作者「${esc(q)}」</div>`}
        ${pagerHtml(ad, p => showSearch(q, p, [], '', '', _sfOpts()), { noSize: true })}`;
      bindSfBar();
      bindPager(p => showSearch(q, p, [], '', '', _sfOpts()));
      view.querySelectorAll('.acard').forEach(el => el.onclick = () => {
        // 原站作者卡指向的是按作者名的普通搜索：点作者 = 用 TA 的名字搜影片
        showSearch(el.dataset.artist, 1, [], '', '', { date: '', duration: '', stype: 'video' });
      });
    } catch (e) {
      if (mySeq !== viewSeq) return;
      view.innerHTML = sfBarHtml() + `
        <div id="tagPanel" class="tagpanel hidden"></div>
        <div class="empty">搜索失败：${esc(e.message)}</div>`;
      bindSfBar();
    }
    return;
  }

  // ── 搜影片 ──
  const sk = (state.stype || '');
  const searchKey = `search-video|${JSON.stringify([q, tags, state.genre || '', state.sort || '', state.date || '', state.duration || '', sk, listPageSizePref()])}`;
  try {
    const d = await loadPagedView(searchKey, page, u => {
      const qs = new URLSearchParams({ q, page: String(u) });
      tags.forEach(t => qs.append('tags', t));
      if (state.genre) qs.set('genre', state.genre);
      if (state.sort) qs.set('sort', state.sort);
      if (state.date) qs.set('date', state.date);
      if (state.duration) qs.set('duration', state.duration);
      return api(`/api/search?${qs.toString()}`);
    });
    if (mySeq !== viewSeq) return;
    state.maxPage = d.maxPage;
    // 站点偶尔给的分页上限比当前页小（末页高亮项是 span），越界时回落到最后一页重查
    if (!listPageSizePref() && page > d.maxPage && d.maxPage >= 1) {
      return showSearch(q, d.maxPage, tagList, state.genre, state.sort, _sfOpts());
    }
    // 后端会把「关键词恰好是站内标签」的搜索自动升级成标签查询，这里跟着切换显示与状态
    const eff = d.tags && d.tags.length ? d.tags : tags;
    const keywordHit = !!q && eff.length > 0;
    state.tags = keywordHit ? [] : eff.slice();
    const labels = d.labels && d.labels.length === eff.length ? d.labels : eff;
    const chips = eff.map((v, i) => `<span class="tag on" data-untag="${esc(v)}">${esc(labels[i])} ✕</span>`).join(' ');
    const meta = [];
    if (eff.length) meta.push((tags.length ? '标签：' : '标签（关键词命中）：') + chips + '<span class="hint">点标签可移除 · 多个标签是「同时满足」</span>');
    else if (q) meta.push(`<span class="hint">搜索：<b>${esc(q)}</b></span>`);
    const dlAuthorBtn = (q && eff.length === 0) ? '<button class="mini dl-author-all" id="dlAuthorAllBtn" title="把这位作者的全部影片加入下载队列">⬇ 下载作者全部</button>' : '';
    view.innerHTML = sfBarHtml() + `
      <div id="tagPanel" class="tagpanel hidden"></div>
      ${meta.length ? `<div class="sf-meta">${meta.join(' ')}</div>` : ''}
      ${dlAuthorBtn}
      ${gridHtml(d.items)}
      ${pagerHtml(d, p => showSearch(q, p, state.tags, state.genre, state.sort, _sfOpts()))}`;
    bindCards();
    bindPager(p => showSearch(q, p, state.tags, state.genre, state.sort, _sfOpts()));
    bindSfBar();
    view.querySelectorAll('[data-untag]').forEach(el => el.onclick = () => {
      const rest = eff.filter(t => t !== el.dataset.untag);
      // 关键词命中标签的情况：移除即退出标签模式，回到普通搜索结果
      showSearch(keywordHit ? '' : q, 1, keywordHit ? [] : rest, null, null, _sfOpts());
    });
    const dlAuthorAllBtn = document.getElementById('dlAuthorAllBtn');
    if (dlAuthorAllBtn) dlAuthorAllBtn.onclick = () => downloadAuthorAll(q, state.genre, state.sort, d.items, d._origMaxPage || d.maxPage || 1, dlAuthorAllBtn);
  } catch (e) {
    if (mySeq !== viewSeq) return;
    view.innerHTML = sfBarHtml() + `
      <div id="tagPanel" class="tagpanel hidden"></div>
      <div class="empty">搜索失败：${esc(e.message)}</div>`;
    bindSfBar();
  }
}

async function toggleTagPanel() {
  const panel = document.getElementById('tagPanel');
  if (!panel.classList.contains('hidden')) { panel.classList.add('hidden'); return; }
  if (panel.dataset.loaded !== '1') {
    panel.innerHTML = `<div class="loading">加载标签…</div>`;
    try {
      const d = await api('/api/tags');
      panel.innerHTML = d.groups.map(g => `<div class="taggroup"><h3>${esc(g.title)}</h3>
        <div class="row">${g.tags.map(t => `<span class="tag" data-addtag="${esc(t.value)}" data-label="${esc(t.label)}">${esc(t.label)}</span>`).join('')}</div></div>`).join('');
      panel.dataset.loaded = '1';
    } catch (e) { panel.innerHTML = `<div class="empty">标签加载失败：${esc(e.message)}</div>`; return; }
  }
  panel.classList.remove('hidden');
  panel.querySelectorAll('[data-addtag]').forEach(el => el.onclick = () => {
    const t = el.dataset.addtag;
    const cur = (state.tags || []).slice();
    if (cur.includes(t)) return;
    cur.push(t);
    // 从关键词结果里点标签 = 切换到标签模式，关键词要让位，否则两种条件叠加会把结果收窄成 0
    // 同时清掉首页带过来的 sort / genre：标签本身就是最精确的条件
    showSearch('', 1, cur, '', '', { date: '', duration: '', stype: 'video' });
  });
}

let accFlash = '';

// 没有头像（未登录 / 镜像的本机记录）时，img.src='' 会画一个破图标；
// 头像图床挂了也会画破图。两处都落到 static/avatar.png 上。
const AVA_FALLBACK = '/static/avatar.png';
// 头像 <img> 统一走这个：src 空 / 加载失败都换兜底图，并把 onerror 摘掉免得循环。
function avaTag(url, cls = 'accavatar') {
  const real = url ? imgSrc(url) : '';
  return `<img class="${cls}" src="${esc(real || AVA_FALLBACK)}" alt="" data-fb="${esc(AVA_FALLBACK)}" onerror="this.onerror=null;this.src=this.dataset.fb;this.classList.add('fallback')" />`;
}

async function showAccount(flash) {
  if (typeof flash === 'string') accFlash = flash;
  pushView('account');
  const mySeq = viewSeq;
  view.innerHTML = `<div class="loading">读取账号…</div>`;
  let a = null, err = '';
  try { a = await api('/api/account'); } catch (e) { err = e.message; }
  if (mySeq !== viewSeq) return;
  const logged = a && a.logged_in;
  const mirror = !!(a && a.mirror);
  const head = err
    ? `<div class="empty">读取失败：${esc(err)}</div>`
    : (mirror
      ? `<div class="accbox">
           ${avaTag('')}
           <div><div class="accname">镜像站 · 没有登录区</div>
             <div class="hint">现在连的是 hanime19 镜像，它没有账号体系：评论、点赞、站内收藏都用不了。下面「本机记录」那一栏才是正在用的东西，跟登录没关系。</div>
             <div class="hint">想要原站的账号功能，把侧栏「站点与连接」里的站点换成 hanime1 主站再登录。</div></div>
         </div>`
      : logged
      ? `<div class="accbox">
           ${avaTag(a.avatar)}
           <div><div class="accname">${esc(a.name || '已登录用户')}</div>
             <div class="hint">${a.id ? `UID ${esc(a.id)}` : ''}${a.host ? ` · ${esc(a.host)}` : ''}</div>
             <div class="hint">Cookie ${a.has_cookie ? '已保存' : '未保存'}${a.window ? ' · 登录窗口开着' : ''}</div></div>
         </div>`
      : `<div class="accbox">
           ${avaTag(a && a.avatar)}
           <div><div class="accname">未登录</div>
             <div class="hint">${a && a.has_cookie ? '有 Cookie 但站点没认：可能已过期，重新登录一次' : '登录后才能看评论、收藏同步、我的列表'}</div></div>
         </div>`);

  view.innerHTML = `<h1>账号</h1>${head}
    <div class="acc-diff">
      <div class="acc-diff-col">
        <div class="acc-diff-h">🌐 原网站账号</div>
        <div class="acc-diff-b">hanime1 上的那个账号。要登录、要联网：登录后才看得到评论、收藏同步、我的列表。Cookie 存在 <code>data/cookies.txt</code>，只发给站点本身。</div>
      </div>
      <div class="acc-diff-col">
        <div class="acc-diff-h">💾 本机记录</div>
        <div class="acc-diff-b">收藏、稍后观看、订阅、清单、历史全在这台机器上，跟网站没关系、不登录也能用。换机器靠导出一个 json 搬过去。</div>
      </div>
    </div>
    <section class="section"><h2><span class="acc-tag">🌐 原网站</span>登录（hCaptcha 要你自己过）</h2>
      <ol class="steps">
        <li>点下面的「打开登录窗口」，会弹一个 Edge 窗口直接到站点登录页（窗口被最小化就再点一次，程序会把它拉回前台）。</li>
        <li>在那个窗口里填邮箱密码。勾选框那边站点很可能直接弹图片题（拖拼块 / 点两个环形），在窗口里把它做完就行。</li>
        <li>也可以点窗口里的「Google 登入」用谷歌账号进，这条路通常根本不弹验证。</li>
        <li>看到站点右上角变成你的头像，回到这里点「我已登录，抓取 Cookie」。</li>
      </ol>
      <div class="hint">为什么程序不替你过：站点用的 hCaptcha 在这台机器上不给你「点一下勾选框就放行」的待遇，而是直接出图片题。图片题得人看，所以这里只做两件事 —— 帮你把登录页开出来，再把 <code>hanime1_session</code> 这一个 cookie 抓回来存进 data/cookies.txt。</div>
      <div class="row">
        <button class="primary" id="openLogin">打开登录窗口</button>
        <button id="googleLogin">直接开 Google 登入</button>
        <button id="grabCookie">我已登录，抓取 Cookie</button>
        <span id="winState" class="hint"></span>
      </div>
    </section>
    <section class="section"><h2><span class="acc-tag">🌐 原网站</span>导入 Cookie 文件 / 手动粘贴</h2>
      <div class="hint">最省事：直接把浏览器插件导出的 <code>hanime1.me_cookies.txt</code> 路径填进去点「从文件导入」。Netscape 格式和 <code>name=value; name2=value2</code> 两种都能吃，<code>#HttpOnly_</code> 开头的行也会读。</div>
      <div class="row"><input id="cookieFile" class="grow" placeholder="D:\\DOWNLORD\\hanime1.me_cookies.txt" /><button id="cookieFileBtn">从文件导入</button></div>
      <div class="hint">也可以粘贴内容：F12 → Application → Cookies，或直接粘整份 cookies.txt 文本。</div>
      <div class="row"><input id="manualCookie" class="grow" type="password" placeholder="hanime1_session=...; XSRF-TOKEN=..." /><button id="manualSave">导入</button></div>
    </section>
    <section class="section"><h2><span class="acc-tag">🌐 原网站</span>会话</h2>
      <div class="row"><button id="logoutBtn">退出登录（清本地 Cookie）</button><button id="recheckBtn">重新检测</button></div>
      <div id="accMsg" class="hint"></div>
    </section>
    <section class="section acc-local"><h2><span class="acc-tag acc-tag-local">💾 本机</span>本机记录（导出 / 导入）</h2>
      <div class="hint">这一块跟网站账号一点关系都没有：不需要登录，也不联网。收藏、稍后观看、赞 / 踩、订阅的作者、播放清单、观看纪录、影片封面快照全存在这台机器的 <code>data</code> 目录里。换机器、重装或挪 data 目录时，把这里导出的一个 json 搬到新机器导入，记录就全回来了。</div>
      <div id="locStats" class="hint">正在读本机记录…</div>
      <div class="row">
        <span>名称</span>
        <input id="locOwner" class="grow" maxlength="40" placeholder="本机记录"
               title="这堆记录的名字：侧栏左上角显示它，导出的文件名也以它开头" />
        <button id="locOwnerSave">保存</button>
        <span id="locOwnerMsg" class="hint"></span>
      </div>
      <div class="hint">名字会跟着导出文件一起走：换机器导入后，新机器的侧栏左上角也是这个名字。导出文件叫 <code>&lt;名字&gt;-年月日-时分秒.json</code>。</div>
      <div class="row">
        <button class="primary" id="locExport">⬇ 导出为文件</button>
        <button id="locExportInline">⬇ 存到下载文件夹</button>
        <span id="locExportMsg" class="hint"></span>
      </div>
      <div class="hint">两个都是写文件、文件名带时间戳：<b>导出为文件</b> 落在 <code>data\\exports\\</code>（只留最近 8 份）；<b>存到下载文件夹</b> 落在系统的「下载」里，方便直接拖给别人 —— 这个窗口是 WebView2，浏览器那种「点一下就下载」的通道被关了，所以走的是后端写盘，不会偷偷攒到临时目录。</div>
      <hr class="sep" />
      <div class="row">
        <span>导入方式</span>
        <label class="pick"><input type="radio" name="locMode" value="merge" checked /> 合并（只加不删）</label>
        <label class="pick"><input type="radio" name="locMode" value="replace" /> 覆盖（用文件顶替本机）</label>
      </div>
      <div class="hint">合并：同一条记录按时间取新的，清单只往里面加片子；覆盖：本机这几张表整个换成文件里的，本机独有的会丢。两种都不会动下载库和设置。</div>
      <div class="row"><input id="locPath" class="grow" placeholder="D:\\无限制\\02 动漫播放器\\电脑版（当前用的）\\data\\exports\\han1me-records-20261207-060000.json" /><button id="locImportFile">从文件导入</button></div>
      <div class="hint">没有文件在手上就选一个 json 传上来：</div>
      <div class="row"><input id="locUpload" type="file" accept=".json,application/json" /><span id="locUploadName" class="hint"></span></div>
      <div class="hint">也可以直接粘贴 json 内容：</div>
      <textarea id="locPaste" class="loc-paste" spellcheck="false" placeholder='{"kind":"han1me-local-records", ...}'></textarea>
      <div class="row"><button id="locImportPaste">导入粘贴的内容</button><span id="locImportMsg" class="hint"></span></div>
    </section>`;

  const msg = document.getElementById('accMsg');
  const say = s => { msg.textContent = s; };
  if (accFlash) { say(accFlash); accFlash = ''; }
  // 实时看登录窗口里的站点有没有登录成功，省得用户反复点
  const winState = document.getElementById('winState');
  if (accPollTimer) { clearInterval(accPollTimer); accPollTimer = null; }
  async function pollWindow() {
    if (accPollTimer) { clearInterval(accPollTimer); accPollTimer = null; }
    let grabbed = false;
    const tick = async () => {
      if (!document.getElementById('winState')) { clearInterval(accPollTimer); accPollTimer = null; return; }
      try {
        const s = await api('/api/login/status');
        if (!s.window) { winState.textContent = '登录窗口没开'; return; }
        if (s.logged_in) {
          winState.textContent = `窗口里已登录${s.name ? `：${s.name}` : ''} → 正在抓 Cookie…`;
          if (!grabbed) {
            grabbed = true;
            try {
              const d = await api('/api/login/cookies', {method:'POST'});
              if (d.ok) {
                const line = `已自动抓取 ${d.saved} 个 Cookie，账号 ${d.account && d.account.name ? d.account.name : '已识别'}`;
                say(line);
                refreshAccountChip();
              } else {
                say(d.hint || '窗口已登录，但 Cookie 还没被站点认：点「我已登录，抓取 Cookie」再试一次');
                grabbed = false;
              }
            } catch (e) { say('抓取失败：' + e.message); grabbed = false; }
          }
          return;
        }
        winState.textContent = '窗口已开，正在等你登录…（图片验证在窗口里做）';
      } catch (_) { winState.textContent = ''; }
    };
    tick();
    accPollTimer = setInterval(tick, 2500);
  }
  pollWindow();
  document.getElementById('openLogin').onclick = async () => {
    try {
      const d = await api('/api/login/open', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({})});
      say(d.opened ? `已打开登录窗口：${d.url}（端口 ${d.port}），登录完回来点「我已登录」` : `窗口已在：${d.url}（已拉回前台）`);
      pollWindow();
    } catch (e) { say('打开失败：' + e.message); }
  };
  document.getElementById('googleLogin').onclick = async () => {
    try {
      const d = await api('/api/login/open', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({url:(SITE_BASE || 'https://hanime1.me/') + 'auth/google'})});
      say(d.opened ? '已打开 Google 登入页，在窗口里选账号即可' : '窗口已在（已拉回前台），可以点里面的「Google 登入」');
      pollWindow();
    } catch (e) { say('打开失败：' + e.message); }
  };
  document.getElementById('grabCookie').onclick = async () => {
    say('正在从登录窗口读 Cookie…');
    try {
      const d = await api('/api/login/cookies', {method:'POST'});
      if (d.ok) {
        const line = `成功：保存 ${d.saved} 个 Cookie，账号 ${d.account && d.account.name ? d.account.name : '已识别'}`;
        say(line);
        refreshAccountChip();
        setTimeout(() => showAccount(line), 600);
      } else {
        say(d.hint || `没取到登录态：${d.error || ''}（读到 ${(d.names||[]).join(',') || '空'}）`);
      }
    } catch (e) { say('读取失败：' + e.message); }
  };
  const importCookie = async (body, label) => {
    const d = await api('/api/login/cookie', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});
    if (!d.ok) return say(d.error || '导入失败');
    const who = d.account && d.account.name ? d.account.name : '';
    const uid = d.account && d.account.id ? `（UID ${d.account.id}）` : '';
    say(`${label}：写入 ${d.saved} 项${who ? `，账号 ${who}${uid}` : ''}${d.hint ? ' · ' + d.hint : ''}`);
    refreshAccountChip();
    setTimeout(() => showAccount(`${label}：写入 ${d.saved} 项${who ? `，账号 ${who}${uid}` : ''}${d.hint ? ' · ' + d.hint : ''}`), 700);
  };
  document.getElementById('manualSave').onclick = async () => {
    const cookie = document.getElementById('manualCookie').value.trim();
    if (!cookie) return say('先粘贴 Cookie');
    try { await importCookie({cookie}, '粘贴导入完成'); } catch (e) { say('导入失败：' + e.message); }
  };
  document.getElementById('cookieFileBtn').onclick = async () => {
    const path = document.getElementById('cookieFile').value.trim();
    if (!path) return say('先填 cookies.txt 的完整路径');
    say('正在读文件并验证登录态…');
    try {
      const d = await api('/api/login/cookie-file', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({path})});
      if (!d.ok) return say(d.error || '导入失败');
      const who = d.account && d.account.name ? d.account.name : '';
      const uid = d.account && d.account.id ? `（UID ${d.account.id}）` : '';
      const line = `从文件导入 ${d.saved} 项${who ? `，账号 ${who}${uid}` : ''}${d.hint ? ' · ' + d.hint : ''}`;
      say(line);
      refreshAccountChip();
      setTimeout(() => showAccount(line), 700);
    } catch (e) { say('导入失败：' + e.message); }
  };
  document.getElementById('logoutBtn').onclick = async () => {
    await api('/api/logout', {method:'POST'});
    say('已清除本地 Cookie');
    refreshAccountChip();
    setTimeout(() => showAccount(), 400);
  };
  document.getElementById('recheckBtn').onclick = () => showAccount();
  wireLocalRecords();
}

// ── 本机记录导出 / 导入 ────────────────────────────────────────────────
// api() 抛的是 `${status} ${body}`，后端 detail 在 body 的 json 里，直接显示太丑，
// 这里把它剥出来只留人话。
function apiErr(e) {
  const m = String((e && e.message) || '');
  const j = m.match(/\{[\s\S]*\}$/);
  if (j) {
    try {
      const o = JSON.parse(j[0]);
      if (o && o.detail) return String(o.detail);
    } catch (_) { /* 不是 json 就原样显示 */ }
  }
  return m;
}

function locStatText(c) {
  if (!c) return '';
  const rows = [['收藏', c.favorites], ['历史', c.history], ['订阅的作者', c.subs],
                ['稍后观看', c.saves], ['赞', c.likes], ['踩', c.dislikes],
                ['清单', c.playlists], ['影片快照', c.lib]];
  return rows.filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(' · ') || '本机暂时没有记录';
}

async function refreshLocStats() {
  const el = document.getElementById('locStats');
  if (!el) return;
  try {
    const d = await api('/api/local/stats');
    if (d.owner) {
      OWNER_NAME = String(d.owner);
      const nm = document.getElementById('accName');
      if (nm && MIRROR) nm.textContent = OWNER_NAME;
    }
    const inp = document.getElementById('locOwner');
    if (inp && document.activeElement !== inp) inp.value = d.owner || '';
    el.innerHTML = `<b>${esc(locStatText(d.counts))}</b><br />导出目录：<code>${esc(d.export_dir || '')}</code>`
      + ` <button class="mini" id="locOpenDir" title="在资源管理器里打开这个文件夹">📂 打开</button>`;
    const op = document.getElementById('locOpenDir');
    if (op) op.onclick = async () => {
      try { await api('/api/open-folder', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: d.export_dir }) }); }
      catch (e) { toast('打不开：' + apiErr(e)); }
    };
  } catch (e) {
    el.textContent = '读本机记录失败：' + apiErr(e);
  }
}

// 侧栏胶囊和抬头那颗 localtag 都读 OWNER_NAME；改完名字当场刷一下，
// 不等 refreshAccountChip 那趟 /api/account（它要抓一次站点首页，慢的时候好几秒）。
function paintOwnerName() {
  if (!MIRROR) return;
  const nm = document.getElementById('accName');
  if (nm) nm.textContent = OWNER_NAME;
  const chip = document.getElementById('accChip');
  if (chip) chip.title = `${OWNER_NAME}：镜像站没有登录区，收藏 / 稍后 / 订阅 / 清单 / 历史都存在本机。名字可以在账号页改`;
  document.querySelectorAll('.localtag').forEach(el => {
    el.textContent = OWNER_NAME;
    el.title = '这堆记录叫「' + OWNER_NAME + '」，名字在账号页可以改；数据存在本机 data/local.json';
  });
}

function locMode() {
  const r = document.querySelector('input[name="locMode"]:checked');
  return r ? r.value : 'merge';
}

async function locImport(body) {
  const msg = document.getElementById('locImportMsg');
  const say = s => { if (msg) msg.textContent = s; };
  say('正在导入…');
  try {
    const d = await api('/api/local/import', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ mode: locMode() }, body)),
    });
    say(`导入完成（${d.mode === 'replace' ? '覆盖' : '合并'}）：` + locStatText(d.counts));
    toast(`已导入：` + locStatText(d.counts), 4000);
    refreshLocStats();
    refreshAccountChip();
  } catch (e) {
    say('导入失败：' + apiErr(e));
  }
}

function wireLocalRecords() {
  refreshLocStats();
  const ownInp = document.getElementById('locOwner');
  const ownBtn = document.getElementById('locOwnerSave');
  if (ownBtn) ownBtn.onclick = async () => {
    const msg = document.getElementById('locOwnerMsg');
    const say = s => { if (msg) msg.textContent = s; };
    say('正在保存…');
    try {
      const d = await api('/api/local/owner', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: (ownInp && ownInp.value || '').trim() }),
      });
      OWNER_NAME = d.owner || '本机记录';
      if (ownInp) ownInp.value = (d.owner || '') === '本机记录' ? '' : d.owner;
      say('已保存：' + OWNER_NAME);
      toast('名字已改成「' + OWNER_NAME + '」', 3000);
      paintOwnerName();
      refreshAccountChip();
    } catch (e) { say('改名失败：' + apiErr(e)); }
  };
  if (ownInp) ownInp.onkeydown = ev => {
    if (ev.key === 'Enter' && ownBtn) { ev.preventDefault(); ownBtn.click(); }
  };
  const ex = document.getElementById('locExport');
  if (ex) ex.onclick = async () => {
    const out = document.getElementById('locExportMsg');
    const say = s => { if (out) out.textContent = s; };
    say('正在写文件…');
    try {
      const d = await api('/api/local/export?to=file');
      say(`已写出 ${d.name || ''}（${(d.size / 1024).toFixed(1)} KB）：` + locStatText(d.counts));
      toast('记录已导出到 data\\exports', 4000);
      refreshLocStats();
    } catch (e) { say('导出失败：' + apiErr(e)); }
  };
  const ex2 = document.getElementById('locExportInline');
  if (ex2) ex2.onclick = async () => {
    const out = document.getElementById('locExportMsg');
    const say = s => { if (out) out.innerHTML = s; };
    say('正在写文件…');
    // 别用 blob + a[download]：这个窗口是 WebView2，pywebview 默认 ALLOW_DOWNLOADS=False，
    // 下载请求会被 args.Cancel = True 掐掉 —— 界面上写着「已下载」，其实一个字节都没落盘。
    // 所以让后端自己往系统的「下载」文件夹写，再把真实路径回报出来。
    try {
      const d = await api('/api/local/export?to=downloads');
      say(`已存到 <code>${esc(d.path || d.name || '')}</code>（${(d.size / 1024).toFixed(1)} KB）：`
        + esc(locStatText(d.counts))
        + ` <button class="mini" id="locExportOpen" title="${esc(d.path || '')}">📂 打开所在文件夹</button>`);
      const op = document.getElementById('locExportOpen');
      if (op) op.onclick = () => api('/api/open-folder', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: d.path }),
      }).catch(e => toast('打不开：' + apiErr(e)));
      toast(`已存到下载文件夹：${d.name}`, 6000);
      refreshLocStats();
    } catch (e) { say('导出失败：' + esc(apiErr(e))); }
  };
  const impFile = document.getElementById('locImportFile');
  if (impFile) impFile.onclick = () => {
    const p = document.getElementById('locPath');
    const path = (p && p.value || '').trim();
    if (!path) { toast('先填导出文件的完整路径'); return; }
    locImport({ path });
  };
  let uploadText = '';
  const up = document.getElementById('locUpload');
  if (up) up.onchange = () => {
    const f = up.files && up.files[0];
    const nameEl = document.getElementById('locUploadName');
    if (!f) { uploadText = ''; if (nameEl) nameEl.textContent = ''; return; }
    if (nameEl) nameEl.textContent = `${f.name} · ${(f.size / 1024).toFixed(1)} KB`;
    const fr = new FileReader();
    fr.onload = () => {
      uploadText = String(fr.result || '');
      // 选完直接问一句要不要现在导，省得再点一次按钮
      askConfirm({
        title: '导入这份文件？', danger: false,
        body: `<b>${esc(f.name)}</b><br>方式：<b>${locMode() === 'replace' ? '覆盖本机' : '只加不删'}</b>`,
        okText: '导入', cancelText: '先不导',
      }).then(ok => { if (ok) locImport({ text: uploadText }); });
    };
    fr.readAsText(f, 'utf-8');
  };
  const impPaste = document.getElementById('locImportPaste');
  if (impPaste) impPaste.onclick = () => {
    const ta = document.getElementById('locPaste');
    const txt = (ta && ta.value || '').trim();
    if (!txt) { toast('先粘贴 json 内容'); return; }
    locImport({ text: txt });
  };
}

function setAvatar(url) {
  const el = document.getElementById('accAvatar');
  if (!el) return;
  el.classList.toggle('fallback', !url);
  el.onerror = () => { el.onerror = null; el.src = AVA_FALLBACK; el.classList.add('fallback'); };
  el.src = url ? imgSrc(url) : AVA_FALLBACK;
}

async function refreshAccountChip() {
  const chip = document.getElementById('accChip');
  try {
    const a = await api('/api/account');
    if (a.mirror) {
      const L = a.local || {};
      // 只列有数的项：侧栏窄，`订阅 0 · 收藏 21 · 稍后 0` 会折成两行
      const pairs = [['订阅', L.subs || 0], ['收藏', (L.favorites || 0) + (L.likes || 0)],
                     ['稍后', L.saves || 0], ['历史', L.history || 0]];
      const brief = pairs.filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(' · ');
      if (L.owner) OWNER_NAME = String(L.owner);
      document.getElementById('accName').textContent = OWNER_NAME;
      chip.title = `${OWNER_NAME}：镜像站没有登录区，收藏 / 稍后 / 订阅 / 清单 / 历史都存在本机。名字可以在账号页改`;
      const subEl = document.getElementById('accSub');
      subEl.textContent = brief || '本机暂无记录';
      subEl.title = brief || '';
      setAvatar('');
      chip.classList.remove('on');
      return;
    }
    document.getElementById('accName').textContent = a.logged_in === true ? (a.name || '已登录') : (a.logged_in === null ? '账号状态未知' : '未登录');
    document.getElementById('accSub').textContent = a.logged_in === true ? (a.id ? `UID ${a.id}` : '已登录') : '点这里登录';
    setAvatar(a.avatar || '');
    chip.classList.toggle('on', a.logged_in === true);
  } catch (_) {
    document.getElementById('accName').textContent = '未登录';
    document.getElementById('accSub').textContent = '点这里登录';
    setAvatar('');
  }
}

async function showFavorites(page = 1) {
  pushView('favorites');
  const mySeq = viewSeq;
  view.innerHTML = `<h1>我的收藏</h1><div class="loading">读取账号的赞好影片…</div>`;
  let d = null;
  try {
    d = await loadPagedView(`me|likes|${listPageSizePref()}`, page, u => api(`/api/me/likes?page=${u}`));
  } catch (e) {
    if (mySeq !== viewSeq) return;
    view.innerHTML = `<h1>我的收藏</h1><div class="empty">读取失败：${esc(e.message)}</div>`; return;
  }
  if (mySeq !== viewSeq) return;
  if (d.logged_in === false) {
    view.innerHTML = `<h1>我的收藏</h1><div class="empty">${esc(d.hint || '需要先登录')} <button class="mini" id="goLogin">去登录</button></div>`;
    document.getElementById('goLogin').onclick = () => showAccount();
    return;
  }
  const curPage = d.page || page;
  const totalN = d._total != null ? d._total : d.items.length;
  view.innerHTML = `<h1>我的收藏 ${localTag()} <small style="font-size:12px;color:var(--muted)">${d.local ? '星标本机' : '赞好的影片'} · 共 ${totalN} 条</small></h1>`
    + (d.items.length ? fillBarHtml(d.items) + gridHtml(d.items) + pagerHtml(d, p => showFavorites(p)) : `<div class="empty">这里还没有内容</div>`);
  wireFillBar(d.items, () => showFavorites(curPage));
  bindCards(); bindPager(p => showFavorites(p));
}

async function showHistory(page = 1) {
  pushView('history');
  const mySeq = viewSeq;
  view.innerHTML = `<h1>观看历史</h1><div class="loading">读取账号的观看纪录…</div>`;
  let d = null;
  try {
    d = await loadPagedView(`me|histories|${listPageSizePref()}`, page, u => api(`/api/me/histories?page=${u}`));
  } catch (e) { d = null; }
  if (mySeq !== viewSeq) return;
  if (d && d.local) {
    const curPage = d.page || page;
    const totalN = d._total != null ? d._total : d.items.length;
    view.innerHTML = `<h1>观看历史 ${localTag()} <small style="font-size:12px;color:var(--muted)">共 ${totalN} 条</small></h1>`
      + fillBarHtml(d.items)
      + (d.items.length ? gridHtml(d.items) + pagerHtml(d, p => showHistory(p)) : `<div class="empty">暂无历史记录</div>`);
    wireFillBar(d.items, () => showHistory(curPage));
    bindCards(); bindPager(p => showHistory(p));
    return;
  }
  if (!d || d.logged_in === false) {
    const hist = await api('/api/history');
    if (mySeq !== viewSeq) return;
    const lp = localListPage(hist, page);
    const shown = lp ? lp.items : hist;
    const pg = lp ? lp : null;
    view.innerHTML = `<h1>观看历史</h1>` +
      (shown.length ? `<div class="hint" style="margin-bottom:10px">本机记录（未登录账号）${lp ? ` · 共 ${lp._total} 条` : ''}</div>`
        + gridHtml(shown.map(h => ({ code: h.code, title: h.title, cover: '', favorite: false })))
        + (pg ? pagerHtml(pg, p => showHistory(p)) : '')
        : `<div class="empty">暂无历史记录</div>`);
    bindCards();
    if (pg) bindPager(p => showHistory(p));
    return;
  }
  const totalN = d._total != null ? d._total : d.items.length;
  view.innerHTML = `<h1>观看历史 <small style="font-size:12px;color:var(--muted)">观看纪录 · 共 ${totalN} 条</small></h1>`
    + gridHtml(d.items) + pagerHtml(d, p => showHistory(p));
  bindCards(); bindPager(p => showHistory(p));
}

/* 订阅页顶部作者条：左右透明箭头 + 滚轮横向滚动 */
function wireSubStrip() {
  const box = view.querySelector('.sub-strip');
  if (!box) return;
  const rail = box.querySelector('.sub-artists');
  const left = box.querySelector('.sub-arrow.l');
  const right = box.querySelector('.sub-arrow.r');
  if (!rail || !left || !right) return;
  const step = () => Math.max(120, Math.round(rail.clientWidth * 0.8));
  const paint = () => {
    const max = rail.scrollWidth - rail.clientWidth;
    left.classList.toggle('off', rail.scrollLeft <= 2);
    right.classList.toggle('off', rail.scrollLeft >= max - 2);
    box.classList.toggle('edges', max <= 2);
  };
  left.onclick = () => { rail.scrollBy({ left: -step(), behavior: 'smooth' }); };
  right.onclick = () => { rail.scrollBy({ left: step(), behavior: 'smooth' }); };
  /* 竖着滚滚轮也当成左右翻：只要这一条还能横着走，就吃掉纵向增量 */
  rail.addEventListener('wheel', ev => {
    const max = rail.scrollWidth - rail.clientWidth;
    if (max <= 2) return;
    const dy = ev.deltaY;
    if (!dy) return;
    if (Math.abs(ev.deltaX) > Math.abs(dy)) return;
    const atLeft = rail.scrollLeft <= 0 && dy < 0;
    const atRight = rail.scrollLeft >= max - 1 && dy > 0;
    if (atLeft || atRight) return;
    rail.scrollLeft += dy;
    ev.preventDefault();
  }, { passive: false });
  rail.addEventListener('scroll', paint, { passive: true });
  paint();
}

function subArtistHtml(a, cur) {
  const on = cur && cur === a.uid;
  return `<button class="sub-artist${on ? ' on' : ''}" data-uid="${esc(a.uid)}" title="${esc(a.name)}">
    ${a.avatar ? `<img loading="lazy" src="${esc(imgSrc(a.avatar))}" alt="${esc(a.name)}" />` : ''}
    <span>${esc(a.name)}</span>
  </button>`;
}

// 订阅这一页要抓 7 个作者的更新页，后端一轮 0.6~2 秒。为了「点开就有东西」：
//   1. 内存里留一份上次的结果（SUBS_CACHE），切页回来先把它画出来，不空等；
//   2. 后端也缓存 60 秒，重复点几乎立刻返回；
//   3. 「🔄 刷新」按钮带 refresh=1 真的抓一遍。
let SUBS_CACHE = null;          // { key, at, d }
const SUBS_REUSE = 300000;      // 5 分钟内切回来直接用这份，不再发请求

function subsLoadView(page, aid, backendForce, bypassCache) {
  const n = listPageSizePref();
  return loadPagedView(`subs|${aid}|${n}`, page, u => api(
    `/api/subscriptions?page=${u}&artist_id=${encodeURIComponent(aid)}${backendForce && u === 1 ? '&refresh=1' : ''}`
  ), bypassCache ? { fresh: true } : {});
}

async function showSubscriptions(page = 1, artistId = '', artists = null, force = false) {
  pushView('subscriptions');
  const mySeq = viewSeq;
  const aid = artistId || '';
  const prefN = listPageSizePref();
  const cacheKey = `${page}|${aid}|${prefN}`;
  const stamp = d => (new Date(d.at || 0)).toLocaleTimeString('zh-CN', { hour12: false });
  // 骨架先出来：抬头 + 一行占位卡，点击到第一帧不到 16ms
  view.innerHTML = `<h1>订阅 ${localTag()}</h1><div class="loading" id="subsLoading">读取订阅更新…</div>`;

  // 手上那份是本页的、还算新 → 直接画，不请求
  if (!force && SUBS_CACHE && SUBS_CACHE.key === cacheKey
      && Date.now() - SUBS_CACHE.at < SUBS_REUSE) {
    if (mySeq !== viewSeq) return;
    paintSubscriptions(SUBS_CACHE.d, page, aid, artists, Date.now() - SUBS_CACHE.at);
    return;
  }

  let d = null;
  try { d = await subsLoadView(page, aid, force, force); }
  catch (e) {
    if (mySeq !== viewSeq) return;
    view.innerHTML = `<h1>订阅</h1><div class="empty">读取失败：${esc(e.message)}</div>`; return;
  }
  if (mySeq !== viewSeq) return;
  const curPage = d.page || page;
  SUBS_CACHE = { key: `${curPage}|${aid}|${prefN}`, at: Date.now(), d };
  paintSubscriptions(d, curPage, aid, artists, 0, d.stale ? `缓存 ${Math.round(d.age)} 秒前（正在更新…）` : '');
}

// 画订阅页（原来 showSubscriptions 的后半段，搬进来让缓存和网络两条路都能用）
function paintSubscriptions(d, page, aid, artists, ageMs, note) {
  if (d.local && !(d.items || []).length && !(d.artists || []).length) {
    view.innerHTML = `<h1>订阅 ${localTag()}</h1><div class="empty">${esc(d.hint || '还没订阅作者')}</div>`;
    return;
  }
  if (d.logged_in === false) {
    view.innerHTML = `<h1>订阅</h1><div class="empty">${esc(d.hint || '需要先登录')} <button class="mini" id="goLogin">去登录</button></div>`;
    document.getElementById('goLogin').onclick = () => showAccount();
    return;
  }
  const list = (artists && artists.length ? artists : (d.artists || []));
  page = d.page || page;
  const totalN = d._total != null ? d._total : d.items.length;
  const ageSec = Math.round((ageMs || 0) / 1000);
  const noteTxt = String(note || (ageSec >= 5 ? `缓存 ${ageSec} 秒前` : '') || '').trim();
  const agoTxt = noteTxt
    ? `<span class="subs-note" title="这一份是缓存的，点右边「刷新」才会真的去站点抓新的">${esc(noteTxt)}</span>`
    : '';
  const strip = list.length
    ? `<div class="sub-strip">
        <button class="sub-arrow l" type="button" title="往前翻（也可以直接在作者条上滚滚轮）" aria-label="往前翻">‹</button>
        <div class="sub-artists">${aid ? `<button class="sub-artist back" data-uid="" title="看全部">↩ 全部</button>` : ''}${list.map(a => subArtistHtml(a, aid)).join('')}</div>
        <button class="sub-arrow r" type="button" title="往后翻（也可以直接在作者条上滚滚轮）" aria-label="往后翻">›</button>
      </div>`
    : '';
  const who = aid ? (list.find(a => a.uid === aid)?.name || '该作者') : '';
  const busy = !!d.cached;
  view.innerHTML = `<h1>订阅 ${localTag()} <small style="font-size:12px;color:var(--muted)">${aid ? esc(who) + ' · ' : ''}共 ${totalN} 条</small>`
    + ` <button class="mini subs-refresh" id="subsRefresh" title="真的去站点抓一遍（不读缓存）">🔄 刷新</button>${agoTxt}</h1>`
    + strip
    + (d.items.length
      ? gridHtml(d.items) + pagerHtml(d, p => showSubscriptions(p, aid, list))
      : `<div class="empty">${aid ? '这个作者还没有更新' : '订阅里暂时没有更新'}</div>`);
  view.querySelectorAll('.sub-artist').forEach(b => {
    b.onclick = () => showSubscriptions(1, b.dataset.uid, list);
  });
  wireSubStrip();
  bindCards(); bindPager(p => showSubscriptions(p, aid, list));
  const rf = document.getElementById('subsRefresh');
  if (rf) rf.onclick = () => {
    if (rf.disabled) return;
    rf.disabled = true; rf.textContent = '⏳ 刷新中…';
    SUBS_CACHE = null;
    showSubscriptions(page, aid, list, true);
  };
  if (d.stale) {
    // 后端给的是过期缓存（它已在后台抓新的）。等一会儿再问一次，拿到了就悄悄替换。
    const seq2 = viewSeq;
    setTimeout(() => {
      if (seq2 !== viewSeq) return;
      subsLoadView(page, aid, false, true)
        .then(n => {
          if (seq2 !== viewSeq || !n || n.cached) return;
          const np = n.page || page;
          SUBS_CACHE = { key: `${np}|${aid}|${listPageSizePref()}`, at: Date.now(), d: n };
          paintSubscriptions(n, np, aid, list || n.artists, 0, '');
        }).catch(() => {});
    }, 1600);
  }
}

async function showSaves(page = 1) {
  pushView('saves');
  const mySeq = viewSeq;
  view.innerHTML = `<h1>稍后观看</h1><div class="loading">读取账号的稍后观看…</div>`;
  let d = null;
  try {
    d = await loadPagedView(`me|saves|${listPageSizePref()}`, page, u => api(`/api/me/saves?page=${u}`));
  } catch (e) {
    if (mySeq !== viewSeq) return;
    view.innerHTML = `<h1>稍后观看</h1><div class="empty">读取失败：${esc(e.message)}</div>`; return;
  }
  if (mySeq !== viewSeq) return;
  if (d.logged_in === false) {
    view.innerHTML = `<h1>稍后观看</h1><div class="empty">${esc(d.hint || '需要先登录')} <button class="mini" id="goLogin">去登录</button></div>`;
    document.getElementById('goLogin').onclick = () => showAccount();
    return;
  }
  const totalN = d._total != null ? d._total : d.items.length;
  const curPage = d.page || page;
  view.innerHTML = `<h1>稍后观看 ${localTag()} <small style="font-size:12px;color:var(--muted)">${d.local ? '本机' : '稍后观看'} · 共 ${totalN} 条</small></h1>`
    + fillBarHtml(d.items)
    + (d.items.length ? gridHtml(d.items) + pagerHtml(d, p => showSaves(p)) : `<div class="empty">稍后观看里还没有片子</div>`);
  wireFillBar(d.items, () => showSaves(curPage));
  bindCards(); bindPager(p => showSaves(p));
}

function playlistCardHtml(p) {
  return `<article class="card pl-card" data-list="${esc(p.id)}" data-local="${p.local ? '1' : '0'}" data-linked="${p.tag_coll_id ? '1' : '0'}">
    <div class="thumb">
      ${p.cover ? `<img loading="lazy" src="${esc(imgSrc(p.cover))}" alt="${esc(p.title)}" />` : ''}
      <span class="duration">${esc(p.count ? p.count + ' 部' : '')}</span>
      <button class="dl-pen pl-share-card" data-share-list="${esc(p.id)}"
        title="把这一个清单导成文件发给别人">📤</button>
      <button class="dl-pen pl-pen" data-ren-list="${esc(p.id)}" data-ren-cur="${esc(p.title || '')}"
        title="给这个清单改名">✎</button>
    </div>
    <div class="card-body">
      <div class="card-title" data-pl-title="1" title="${esc(p.title)}">${esc(p.title)}</div>
      <div class="card-meta">${esc(p.stat || '')}</div>
    </div>
  </article>`;
}

// 就地改名：把一个元素换成输入框，回车 / 失焦提交，Esc 放弃。
// 清单页和清单内页都用它，所以放在模块级（下载页那份是私有的，两边各管各的）。
function inlineEdit(el, value, onDone) {
  if (!el || el.querySelector('.pl-ren')) return;
  const inp = document.createElement('input');
  inp.className = 'dl-ren pl-ren';
  inp.value = value || '';
  inp.spellcheck = false;
  inp.maxLength = 80;
  el.style.display = 'none';
  el.parentNode.insertBefore(inp, el.nextSibling);
  const swallow = ev => { ev.stopPropagation(); };
  inp.onclick = swallow;
  inp.onmousedown = swallow;
  inp.onpointerdown = swallow;
  inp.focus();
  inp.select();
  let done = false;
  const finish = commit => {
    if (done) return;
    done = true;
    const v = inp.value.trim();
    inp.remove();
    el.style.display = '';
    if (commit && v && v !== value) onDone(v);
  };
  inp.onkeydown = e => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  };
  inp.onblur = () => finish(true);
}

// 给清单改名：本机记录改 local.json，站点模式顺带提交给站点
async function renamePlaylist(listId, title) {
  const r = await api(`/api/playlist/${encodeURIComponent(listId)}/rename`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title })
  });
  return r;
}

// 把列表里那条清单的标题也换掉，省得整页重画（滚动位置会跳）
function patchPlaylistTitle(listId, title) {
  document.querySelectorAll(`[data-list="${CSS.escape(String(listId))}"] [data-pl-title]`).forEach(el => {
    el.textContent = title;
  });
  // 清单列表页那份缓存也一起改，否则切一下方块/列表名字又跳回老的
  if (_plsCache.d && _plsCache.d.items) {
    _plsCache.d.items.forEach(it => { if (String(it.id) === String(listId)) it.title = title; });
  }
  if (_plCache.d && String(_plCache.id) === String(listId)) {
    _plCache = { id: _plCache.id, d: { ..._plCache.d, title } };
  }
}

// 清单列表页的排法：跟清单内页那个 plView 分开记，两边各存各的
let plsView = 'grid';                      // 'grid' 方块 | 'list' 列表
try { if (localStorage.getItem('plsView') === 'list') plsView = 'list'; } catch (e) {}
function savePlsView() { try { localStorage.setItem('plsView', plsView); } catch (e) {} }
let _plsCache = { page: 0, d: null };      // 切方块/列表时不重新拉一遍接口

// 列表排法：一行一个清单，左边封面，中间名字 + 部数，右边那支 ✎ 改名
function playlistRowHtml(p) {
  return `<div class="pl-row pls-row" data-list="${esc(p.id)}" data-local="${p.local ? '1' : '0'}" data-linked="${p.tag_coll_id ? '1' : '0'}">
      <div class="pl-row-thumb">
        ${p.cover ? `<img loading="lazy" src="${esc(imgSrc(p.cover))}" alt="" />` : `<span class="pl-row-ph">📚</span>`}
        ${p.count ? `<span class="duration">${esc(p.count + ' 部')}</span>` : ''}
      </div>
      <div class="pl-row-main">
        <div class="pl-row-title" data-pl-title="1">${esc(p.title)}</div>
        <div class="pl-row-meta">${esc(p.stat || (p.count ? p.count + ' 部影片' : ''))}</div>
      </div>
      <button class="mini pls-share" data-share-list="${esc(p.id)}"
        title="把这一个清单导成文件发给别人">📤</button>
      <button class="dl-pen pls-pen" data-ren-list="${esc(p.id)}" data-ren-cur="${esc(p.title || '')}"
        title="给这个清单改名">✎</button>
    </div>`;
}

// ── 清单分享：把合集导成一份 json 发给别人，对面导入就多出这几个清单 ──
// 文件里连每部影片的封面快照一起带走，对面不用先抓一遍站点也能直接看见封面。
function plShareName(n) {
  const at = new Date();
  const pad = v => String(v).padStart(2, '0');
  return `${ownerFileSlug()}-清单-${n}个-${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}`
    + `-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}.json`;
}

async function sharePlaylists(ids, btn) {
  const list = (ids || []).filter(Boolean).map(String).join(',');
  if (btn) btn.disabled = true;
  try {
    // 同样不走 blob：这个窗口里 WebView2 的下载会被 pywebview 掐掉。
    // 后端直接写进系统「下载」文件夹，提示里给出真实路径。
    const d = await api('/api/playlist/share/export?to=downloads'
      + (list ? `&ids=${encodeURIComponent(list)}` : ''));
    toast(`已导出 ${d.counts.playlists} 个清单（${d.counts.videos} 部影片）到下载文件夹：`
      + `${d.name}`, 7000);
  } catch (e) {
    toast('导出失败：' + apiErr(e), 5000);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function importPlaylistShare(file) {
  if (!file) return;
  let text = '';
  try {
    if (typeof file.text === 'function') text = await file.text();
    else text = await new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(String(fr.result || ''));
      fr.onerror = () => rej(fr.error || new Error('读文件失败'));
      fr.readAsText(file, 'utf-8');
    });
  } catch (e) { toast('读不了这个文件：' + apiErr(e), 5000); return; }
  let n = 0;
  try {
    const o = JSON.parse(text);
    n = (o.playlists || []).length;
  } catch (e) { toast('这份文件不是合法 json', 5000); return; }
  const ok = await askConfirm({
    title: '导入别人分享的清单？', danger: false,
    body: `<b>${esc(file.name)}</b><br>里面 ${n} 个清单<br><br>`
      + '名字一样的就当成同一个清单，把影片加进去；<br>其余都当新清单加进来。本机原有的不会被删。',
    okText: '导入', cancelText: '先不导',
  });
  if (!ok) return;
  try {
    const r = await api('/api/playlist/share/import', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, mode: 'merge' }),
    });
    const bits = [];
    if (r.added) bits.push(`新增 ${r.added} 个清单`);
    if (r.merged) bits.push(`并进 ${r.merged} 个已有的`);
    toast(`导入完成：${bits.join('，') || '没有变化'}${r.shared_by ? `（来自 ${r.shared_by}）` : ''}`, 5600);
    _plsCache = { page: 0, d: null };
    _plCache = { id: '', d: null };
    showPlaylists(1);
  } catch (e) { toast('导入失败：' + apiErr(e), 6000); }
}

// v495：新建清单弹窗（只收一个名字，回车/「创建清单」提交，Esc/点遮罩/取消关闭）
function askNewPlaylist() {
  return new Promise(resolve => {
    const host = document.createElement('div');
    host.className = 'ask-host ask-host-modal pl-newdlg';
    host.innerHTML = `<div class="ask-box" role="dialog" aria-modal="true" aria-label="新建播放清单">
      <div class="ask-title">＋ 新建播放清单</div>
      <div class="pl-newdlg-row"><input id="plNewName" class="pl-newdlg-inp" type="text" maxlength="80"
        placeholder="清单名字，比如：本季最爱" autocomplete="off" spellcheck="false" /></div>
      <div class="ask-body pl-newdlg-tip">建好后会立刻出现在清单列表里；之后在任意影片上右键「加入清单」，或进详情页点「储存 / 加入清单」就能把片子放进来。</div>
      <div class="ask-actions">
        <button class="ask-no" id="plNewCancel">取消</button>
        <button class="ask-yes" id="plNewOk">创建清单</button>
      </div>
    </div>`;
    document.body.appendChild(host);
    const inp = host.querySelector('#plNewName');
    const okBtn = host.querySelector('#plNewOk');
    let done = false;
    const finish = val => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      host.remove();
      resolve(val);
    };
    const onKey = ev => {
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); finish(null); }
    };
    const tryOk = () => {
      const title = (inp.value || '').replace(/\s+/g, ' ').trim();
      if (!title) { toast('先给清单起个名字'); inp.focus(); return; }
      finish({ title });
    };
    okBtn.onclick = tryOk;
    host.querySelector('#plNewCancel').onclick = () => finish(null);
    inp.onkeydown = ev => {
      if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); tryOk(); }
    };
    host.addEventListener('mousedown', ev => { if (ev.target === host) finish(null); });
    document.addEventListener('keydown', onKey, true);
    setTimeout(() => { host.classList.add('on'); inp.focus(); }, 10);
  });
}

async function showPlaylists(page = 1, keepView) {
  if (!keepView) pushView('playlists');
  const mySeq = viewSeq;
  const cached = keepView && _plsCache.d && _plsCache.page === page;
  if (!cached) view.innerHTML = `<h1>播放清单</h1><div class="loading">读取账号的播放清单…</div>`;
  let d = cached ? _plsCache.d : null;
  if (!d) {
    try { d = await api(`/api/me/playlists?page=${page}`); } catch (e) {
      if (mySeq !== viewSeq) return;
      view.innerHTML = `<h1>播放清单</h1><div class="empty">读取失败：${esc(e.message)}</div>`; return;
    }
    if (mySeq !== viewSeq) return;
    _plsCache = { page, d };
  }
  if (mySeq !== viewSeq) return;
  if (d.logged_in === false) {
    view.innerHTML = `<h1>播放清单</h1><div class="empty">${esc(d.hint || '需要先登录')} <button class="mini" id="goLogin">去登录</button></div>`;
    document.getElementById('goLogin').onclick = () => showAccount();
    return;
  }
  let items = d.items || [];
  // 本机刚建的清单补到最前，避免站点列表延迟导致「返回不显示」
  try {
    const mine = JSON.parse(localStorage.getItem('myPls_v1') || '[]');
    const has = new Set(items.map(x => String(x.id)));
    const add = mine.filter(x => !has.has(String(x.id)))
      .map(x => ({ id: x.id, title: x.title, cover: x.cover || '', count: 1, stat: '1 部影片', local: true }));
    if (add.length) items = [...add, ...items];
  } catch (e) {}
  const tiles = plsView !== 'list';
  view.innerHTML = `<div class="pl-head">`
    + `<h1>播放清单 ${localTag()} <small style="font-size:12px;color:var(--muted)">共 ${items.length} 个清单</small></h1>`
    + `<div class="pl-headr">`
    + `<button class="mini pl-share-btn pl-new-btn" id="plNew" title="新建一个空的播放清单，之后把影片加进去">＋ 新建清单</button>`
    + `<button class="mini pl-share-btn" id="plShareAll" title="把所有清单（连同封面）导成一份 json，发给别人导入">📤 分享</button>`
    + `<button class="mini pl-share-btn" id="plImport" title="选别人发来的清单 json，导进来就成了本机的清单">📥 导入</button>`
    + `<div class="dl-viewsw pl-viewsw">`
    + `<button id="plsViewTiles" class="${tiles ? 'on' : ''}" title="一个清单一张封面">▦ 方块</button>`
    + `<button id="plsViewList" class="${!tiles ? 'on' : ''}" title="一行一个清单，名字更好找">≡ 列表</button>`
    + `</div></div></div>`
    + `<input type="file" id="plSharePick" accept=".json,application/json" style="display:none" />`
    + (items.length
      ? (tiles ? `<div class="grid">${items.map(playlistCardHtml).join('')}</div>`
        : `<div class="pl-rows pls-rows">${items.map(playlistRowHtml).join('')}</div>`)
      : `<div class="empty">还没有自建清单</div>`)
    + pagerHtml(d, p => showPlaylists(p), { noSize: true });
  view.querySelectorAll('[data-list]').forEach(card => card.addEventListener('click', () => openPlaylist(card.dataset.list)));
  bindPager(p => showPlaylists(p, false));
  // ▦ 方块 / ≡ 列表：只在本地换排法，接口那份结果留在 _plsCache 里
  const shareAll = document.getElementById('plShareAll');
  if (shareAll) shareAll.onclick = () => sharePlaylists([], shareAll);
  const pick = document.getElementById('plSharePick');
  const impBtn = document.getElementById('plImport');
  if (impBtn && pick) {
    impBtn.onclick = () => { pick.value = ''; pick.click(); };
    pick.onchange = () => {
      const f = pick.files && pick.files[0];
      if (f) importPlaylistShare(f);
    };
  }
  // v495：新建清单 —— 建完重拉列表，把新卡片滚到眼前并短暂高亮，不用再找
  const newBtn = document.getElementById('plNew');
  if (newBtn) newBtn.onclick = async () => {
    if (newBtn.dataset.busy === '1') return;
    const r = await askNewPlaylist();
    if (!r) return;
    newBtn.dataset.busy = '1';
    newBtn.disabled = true;
    try {
      const d = await api('/api/create-playlist', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: r.title }),
      });
      if (!d || !d.ok || !d.id) throw new Error((d && d.detail) || '服务端没有返回新清单');
      _plsCache = { page: 0, d: null };
      await showPlaylists(1, true);
      const nid = String(d.id);
      const sel = `.pl-head ~ .grid .pl-card[data-list="${CSS.escape(nid)}"], .pl-head ~ .pl-rows .pls-row[data-list="${CSS.escape(nid)}"]`;
      const card = document.querySelector(sel) || [...document.querySelectorAll('[data-list]')].find(el => String(el.dataset.list) === nid);
      if (card) {
        card.classList.add('pl-new-hit');
        try { card.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) { card.scrollIntoView(); }
        setTimeout(() => card.classList.remove('pl-new-hit'), 3200);
      }
      toast(`清单「${d.title || r.title}」已创建，右键影片「加入清单」就能加进去`, 4200);
    } catch (e) {
      toast('新建失败：' + (e && e.message ? e.message : e), 5000);
      const again = document.getElementById('plNew');
      if (again) { again.dataset.busy = ''; again.disabled = false; }
    }
  };
  view.querySelectorAll('[data-share-list]').forEach(b => {
    b.onclick = e => { e.stopPropagation(); e.preventDefault(); sharePlaylists([b.dataset.shareList], b); };
  });
  const swT = document.getElementById('plsViewTiles');
  const swL = document.getElementById('plsViewList');
  if (swT) swT.onclick = () => { if (plsView === 'grid') return; plsView = 'grid'; savePlsView(); showPlaylists(page, true); };
  if (swL) swL.onclick = () => { if (plsView === 'list') return; plsView = 'list'; savePlsView(); showPlaylists(page, true); };
  // ✎ 改名：点到小铅笔就别跳进清单，改成就地输入
  view.querySelectorAll('[data-ren-list]').forEach(btn => {
    btn.onclick = e => {
      e.stopPropagation();
      e.preventDefault();
      const box = btn.closest('[data-list]');
      const el = box ? box.querySelector('[data-pl-title]') : null;
      if (!el) return;
      inlineEdit(el, btn.dataset.renCur || el.textContent.trim(), async v => {
        try {
          const r = await renamePlaylist(btn.dataset.renList, v);
          patchPlaylistTitle(btn.dataset.renList, r.title || v);
          toast(`已改名：「${r.title || v}」`);
        } catch (err) { toast('改名失败：' + err.message, 5000); }
      });
    };
  });
}

// ── 清单内页：方块 / 列表两种排法 + 每部片子的「原网页」「本地」快捷入口 ──
// 站点地址来自 /api/settings 的 base（镜像站换域名后这里跟着走）
const siteWatchUrl = code => (SITE_BASE || 'https://hanime1.me/') + `watch?v=${encodeURIComponent(code)}`;
const siteHostOf = u => { try { return new URL(u).host; } catch (e) { return SITE_BASE || '站点'; } };

let plView = 'grid';                       // 'grid' 方块 | 'list' 列表
try { if (localStorage.getItem('plView') === 'list') plView = 'list'; } catch (e) {}
function savePlView() { try { localStorage.setItem('plView', plView); } catch (e) {} }

// 这一部在本机下过没有：done 里存的是小写清晰度（空串 = 不知道档位）
function plLocalOf(code, title) {
  const lib = dlLibFor(code, title);
  const qs = [...lib.done].filter(Boolean).map(k => String(k).toUpperCase());
  return { has: lib.done.size > 0, qs, busy: lib.busy.size > 0 };
}

// 每部片子底下那两粒：🌐 原界面（永远在）、▶ 本地 N（本机有这个文件才出现）
function plActsHtml(item) {
  const loc = plLocalOf(item.code, item.title);
  const siteBtn = `<button class="mini pl-site" data-site="${esc(item.code)}"`
    + ` title="在应用里打开这部片子的界面（右侧带清单顺序），不跳浏览器">🌐 原界面</button>`;
  let localBtn = '';
  if (loc.has) {
    const q = loc.qs[0] || '本地';
    localBtn = `<button class="mini pl-local on" data-local="${esc(item.code)}"`
      + ` title="本机已有 ${esc(loc.qs.join(' / ') || '这份文件')}，点一下跳到下载页看这条">▶ 本地 ${esc(q)}</button>`;
  } else if (loc.busy) {
    localBtn = `<button class="mini pl-local busy" disabled title="这部正在下载，下完这里会变成「▶ 本地」">⏬ 下载中</button>`;
  }
  return `<div class="pl-acts">${siteBtn}${localBtn}</div>`;
}

function plCardHtml(item) {
  const html = cardHtml(item);
  const at = html.lastIndexOf('</article>');
  if (at < 0) return html;
  return html.slice(0, at) + plActsHtml(item) + html.slice(at);
}

function plListHtml(items, listId = '') {
  return `<div class="pl-rows"${listId ? ` data-pl-open="${esc(listId)}"` : ''}>${items.map(x => `<div class="pl-row" data-code="${esc(x.code)}">
      <div class="pl-row-thumb">
        ${x.cover ? `<img loading="lazy" src="${esc(imgSrc(x.cover))}" alt="" />` : `<span class="pl-row-ph">🎬</span>`}
        ${x.duration ? `<span class="duration">${esc(x.duration)}</span>` : ''}
      </div>
      <div class="pl-row-main">
        <div class="pl-row-title">${esc(x.title || '视频 ' + x.code)}</div>
        <div class="pl-row-meta">${esc(x.subtitle || '')}${x.views ? `　${esc(x.views)}` : ''}</div>
      </div>
      ${plActsHtml(x)}
    </div>`).join('')}</div>`;
}

let _plCache = { id: '', d: null };        // 切方块/列表时不重新拉一遍接口

// 清单内页右键「从此清单移除」：只减成员，不碰下载记录和本地文件。
// 更新缓存后原地重画并保持滚动位置；正在播放队列的旧闭包也随之作废。
async function removeFromOpenList(listId, code, listName) {
  try {
    const d = await api(`/api/playlist/${encodeURIComponent(listId)}/remove-item`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: String(code) }),
    });
    if (!d || !d.ok) throw new Error((d && d.detail) || '服务端没有确认');
    if (_plCache && String(_plCache.id) === String(listId) && _plCache.d) {
      _plCache.d.items = (_plCache.d.items || []).filter(x => String(x.code) !== String(code));
    } else {
      _plCache = { id: '', d: null };
    }
    _plsCache = { page: 0, d: null };
    const st = view.scrollTop;
    await openPlaylist(listId, true);
    view.scrollTop = st;
    toast(`已从「${listName || '这个清单'}」移出，本地文件还在`, 3600);
  } catch (e) {
    toast('移出失败：' + apiErr(e), 5000);
  }
}

// v508：合集点开后的内部排序（标签合集详情、播放清单详情共用同一套选项）。
const COLLECTION_SORTS = [
  ['default', '默认顺序'],
  ['titleAsc', '标题 A→Z'], ['titleDesc', '标题 Z→A'],
  ['sizeDesc', '大小 大→小'], ['sizeAsc', '大小 小→大'],
  ['durDesc', '时长 长→短'], ['durAsc', '时长 短→长'],
  ['authorAsc', '作者 A→Z'], ['authorDesc', '作者 Z→A'],
  ['genreAsc', '类型 A→Z'],
];
function collectionSortMode(key, options = COLLECTION_SORTS) {
  let v = 'default';
  try { v = localStorage.getItem(key) || 'default'; } catch (e) {}
  return options.some(x => x[0] === v) ? v : 'default';
}
function collectionSortOptions(items) {
  const arr = items || [];
  return COLLECTION_SORTS.filter(([v]) => {
    if (v.startsWith('size')) return arr.some(x => Number(x.size || 0) > 0);
    if (v.startsWith('dur')) return arr.some(x => collectionSortDuration(x.duration) > 0);
    if (v.startsWith('author')) return arr.some(x => String(x.artist || x.author || '').trim());
    if (v.startsWith('genre')) return arr.some(x => String(x.genre || '').trim());
    return true;
  });
}
function collectionSortDuration(v) {
  if (typeof v === 'number') return v;
  const parts = String(v || '').split(':').map(x => Number(x));
  if (!parts.length || parts.some(x => !Number.isFinite(x))) return 0;
  return parts.reduce((n, x) => n * 60 + x, 0);
}
function collectionSortItems(items, mode) {
  if (!mode || mode === 'default') return items || [];
  const dir = mode.endsWith('Desc') ? -1 : 1;
  const val = x => {
    if (mode.startsWith('title')) return String(x.title || x.name || '');
    if (mode.startsWith('size')) return Number(x.size || 0);
    if (mode.startsWith('dur')) return collectionSortDuration(x.duration);
    if (mode.startsWith('author')) return String(x.artist || x.author || '');
    return String(x.genre || '');
  };
  return (items || []).map((x, i) => ({ x, i })).sort((a, b) => {
    const va = val(a.x), vb = val(b.x);
    const c = typeof va === 'number' ? va - vb : va.localeCompare(vb, 'zh-CN', { numeric: true });
    return c * dir || a.i - b.i;
  }).map(o => o.x);
}
function collectionSortControlHtml(prefix, mode, options = COLLECTION_SORTS) {
  const cur = (options.find(x => x[0] === mode) || options[0])[1];
  return `<div class="dl-vswbox coll-inner-sortbox" id="${prefix}SortBox">
    <button class="dl-vs-toggle" id="${prefix}SortToggle" title="给当前合集里的视频排序"><span>排序</span><i class="dl-vs-cur">${esc(cur)}</i><b class="dl-vs-caret">▾</b></button>
    <div class="dl-vs-pop" id="${prefix}SortPop" role="menu">${options.map(([v, label]) => `<button data-coll-sort-val="${v}" class="${mode === v ? 'on' : ''}">${esc(label)}</button>`).join('')}</div>
  </div>`;
}
function wireCollectionSortControl(prefix, key, onPick) {
  const box = document.getElementById(prefix + 'SortBox');
  const toggle = document.getElementById(prefix + 'SortToggle');
  if (!box || !toggle) return;
  toggle.onclick = ev => {
    ev.stopPropagation();
    const open = !box.classList.contains('open');
    box.classList.toggle('open', open);
    toggle.classList.toggle('open', open);
    if (open) {
      if (typeof _fitDlVsPop === 'function') _fitDlVsPop(box);
      requestAnimationFrame(() => { if (typeof _fitDlVsPop === 'function') _fitDlVsPop(box); });
      const closer = e => {
        if (box.contains(e.target)) return;
        box.classList.remove('open'); toggle.classList.remove('open');
        document.removeEventListener('mousedown', closer, true);
      };
      document.addEventListener('mousedown', closer, true);
    }
  };
  box.querySelectorAll('[data-coll-sort-val]').forEach(b => b.onclick = ev => {
    ev.stopPropagation();
    try { localStorage.setItem(key, b.dataset.collSortVal); } catch (e) {}
    box.classList.remove('open'); toggle.classList.remove('open');
    onPick(b.dataset.collSortVal);
  });
}

async function openPlaylist(listId, keepView) {
  if (!keepView) pushView('playlist');
  const mySeq = viewSeq;
  const cached = keepView && _plCache.d && String(_plCache.id) === String(listId);
  // 切方块 / 列表是 keepView 重跑，同样要认序号：中间要是被别的页抢走，这次就别画了
  let d = cached ? _plCache.d : null;
  if (!d) {
    view.innerHTML = `<div class="loading">加载清单…</div>`;
    try { d = await api(`/api/playlist/${listId}`); } catch (e) {
      if (mySeq !== viewSeq) return;
      view.innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`; return;
    }
    _plCache = { id: listId, d };
  }
  // 「本机有没有这部」靠下载库判：15 秒缓存够用，不每次打接口
  try { await refreshDlLib(); } catch (e) {}
  if (mySeq !== viewSeq) return;
  const rawItems = d.items || [];
  const plSortOpts = collectionSortOptions(rawItems);
  const plInnerKey = 'plInnerSort:' + String(listId);
  const plSort = collectionSortMode(plInnerKey, plSortOpts);
  const items = collectionSortItems(rawItems, plSort);
  const tiles = plView !== 'list';
  const nLocal = items.filter(x => plLocalOf(x.code, x.title).has).length;
  view.innerHTML = `<h1><span id="plTitle">${esc(d.title || '清单 ' + listId)}</span>`
    + ` <button class="dl-pen pl-title-pen" id="plRename" title="给这个清单改名">✎</button>`
    + ` <button class="mini pl-share-btn" id="plShareOne" data-share-list="${esc(listId)}" title="把这一个清单（连同封面）导成一份 json 发给别人">📤 分享</button>`
    + ` <small style="font-size:12px;color:var(--muted)">${rawItems.length} 部影片</small></h1>`
    + `<div class="actions"><button id="playAll" class="primary" data-pl-play="${esc(listId)}">▶ 从第一集播放</button><button id="backList">← 返回清单列表</button>`
    + `<span class="pl-locsum">${nLocal ? `本机已有 ${nLocal} 部` : '本机一部都没有'}</span>`
    + `<div class="dl-viewsw pl-viewsw">
        <button id="plViewTiles" class="${tiles ? 'on' : ''}" title="这部清单里的片子一张封面一个">▦ 方块</button>
        <button id="plViewList" class="${!tiles ? 'on' : ''}" title="这部清单里的片子一行一个，带更多文字">≡ 列表</button>
      </div>${collectionSortControlHtml('plInner', plSort, plSortOpts)}</div>`
    + (items.length ? (tiles ? `<div class="grid" data-pl-open="${esc(listId)}">${items.map(plCardHtml).join('')}</div>` : plListHtml(items, listId))
      : `<div class="empty">这部清单里还没有片子</div>`);

  // 卡片有自己的点击（进详情），列表行也得能点
  if (tiles) bindCards();
  else view.querySelectorAll('.pl-row').forEach(row => {
    row.onclick = () => { if (row.dataset.code) openVideo(row.dataset.code); };
  });
  // 原界面 / 跳本地：两粒按钮都要拦住冒泡，否则顺手把详情页也开了
  view.querySelectorAll('[data-site]').forEach(b => b.onclick = e => {
    e.stopPropagation();
    const code = b.dataset.site;
    if (code) openVideo(code, { queue: items || [] });
  });
  view.querySelectorAll('[data-local]').forEach(b => b.onclick = e => {
    e.stopPropagation();
    goDlForCode(b.dataset.local);
  });
  const tBtn = document.getElementById('plViewTiles');
  const lBtn = document.getElementById('plViewList');
  if (tBtn) tBtn.onclick = () => { if (plView !== 'grid') { plView = 'grid'; savePlView(); openPlaylist(listId, true); } };
  if (lBtn) lBtn.onclick = () => { if (plView !== 'list') { plView = 'list'; savePlView(); openPlaylist(listId, true); } };
  wireCollectionSortControl('plInner', plInnerKey, () => openPlaylist(listId, true));

  const plRen = document.getElementById('plRename');
  if (plRen) plRen.onclick = e => {
    e.stopPropagation();
    const el = document.getElementById('plTitle');
    if (!el) return;
    inlineEdit(el, el.textContent.trim(), async v => {
      try {
        const r = await renamePlaylist(listId, v);
        el.textContent = r.title || v;
        patchPlaylistTitle(listId, r.title || v);
        if (_plCache.d) _plCache.d.title = r.title || v;
        toast(`已改名：「${r.title || v}」`);
      } catch (err) { toast('改名失败：' + err.message, 5000); }
    });
  };
  const shOne = document.getElementById('plShareOne');
  if (shOne) shOne.onclick = () => sharePlaylists([listId], shOne);
  document.getElementById('backList').onclick = () => navBackOr(() => showPlaylists());
  document.getElementById('playAll').onclick = () => {
    if (!items.length) { toast('这个清单里还没有片子'); return; }
    // 走详情页那套舞台播放器（自定义控制条 + 右侧顺序列表），不再开老顶栏播放器
    openVideo(items[0].code, { queue: items, autoplay: true });
  };
}

// 下载页画质角标统一中文，不露 1080P / 2160P / 4K 这类英文
function dlQcn(q) {
  const s = String(q || '').toLowerCase();
  if (!s) return '';
  if (/2160|4k/.test(s)) return '超清';
  if (/1080/.test(s)) return '高清';
  if (/720/.test(s)) return '标清';
  if (/480/.test(s)) return '普清';
  if (/360/.test(s)) return '流畅';
  return String(q);
}

function dlStatusText(x) {
  if (x.status === 'queued') {
    return (x.resumed ? '接着上次下' : '排队中') + ` · 第 ${x.queue || 1} 位`;
  }
  // 进程被强杀过、这次开机自动接着下：别写成「已暂停」，那是用户自己按的
  if (x.status === 'paused') return (x.resumed ? '接着上次下' : '已暂停') + (x.pct ? ` · ${x.pct.toFixed(1)}%` : '');
  if (x.status === 'done') return '已完成';
  if (x.status === 'failed') return '失败' + (x.error ? `：${x.error}` : '');
  if (typeof x.status === 'string' && x.status.startsWith('downloading')) {
    const p = x.status.slice('downloading'.length).trim();
    if (p) return `下载中 ${p}`;
    // HLS 分片下载没有总字节数，用分片计数顶上去，别只显示「下载中…」
    if (Array.isArray(x.frag)) return `下载中 · 片段 ${x.frag[0]}/${x.frag[1]}`;
    return '下载中…';
  }
  const s = String(x.status || '');
  return s === 'downloading' ? '下载中…' : s === 'error' ? '出错' : s;
}

function sizeText(n) {
  if (!n) return '0 MB';
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  return (n / 1048576).toFixed(1) + ' MB';
}

// 本地文件就地播放：和详情页共用同一套舞台 / 控制条（stageHtml + bindStage）
// 本地播放页的播放清单：放在播放器下方（原来塞在右栏，窄窗只有 150px，标题全被截掉）。
// 排序五档 + 自定义顺序：自定义顺序存 localStorage['soloOrder:<合集键>']，是 path 数组。
const SOLO_SORTS = [
  ['custom', '自定义顺序'],
  ['time', '下载时间 新→旧'],
  ['timeOld', '下载时间 旧→新'],
  ['size', '大小 大→小'],
  ['sizeOld', '大小 小→大'],
  ['name', '名称 A→Z'],
];
// 三档就够：网格「一行两三个」、列表「一行一条大缩略图」、紧凑「不带图一行一条」。
// 之前的「大图」和列表几乎一样（都是整行一条，只差 20px 缩略图宽），删掉。
const SOLO_VIEWS = [
  ['rows', '☰ 列表'],
  ['grid', '▦ 网格'],
  ['compact', '≡ 紧凑'],
];
function soloViewMode() {
  let v = 'grid';
  try { v = localStorage.getItem('soloQView') || 'grid'; } catch (e) {}
  if (v === 'big') v = 'grid';           // 老版本存过 big 的，当网格看
  return SOLO_VIEWS.some(x => x[0] === v) ? v : 'grid';
}
function soloSortMode() {
  let v = 'custom';
  try { v = localStorage.getItem('soloSort') || 'custom'; } catch (e) {}
  return SOLO_SORTS.some(x => x[0] === v) ? v : 'custom';
}
// 每个合集记自己的排序档位：没有就沿用全局那档（老合集的习惯不变）
function soloSortOf(key) {
  if (key) {
    try {
      const v = localStorage.getItem('soloSort:' + key);
      if (v && SOLO_SORTS.some(x => x[0] === v)) return v;
    } catch (e) {}
  }
  return soloSortMode();
}
function soloSortSave(key, mode) {
  try { if (key) localStorage.setItem('soloSort:' + key, mode); } catch (e) {}
  try { localStorage.setItem('soloSort', mode); } catch (e) {}
}
function soloOrderGet(key) {
  try {
    const a = JSON.parse(localStorage.getItem('soloOrder:' + key) || '[]');
    return Array.isArray(a) ? a.map(String) : [];
  } catch (e) { return []; }
}
function soloOrderSet(key, arr) {
  try { localStorage.setItem('soloOrder:' + key, JSON.stringify(arr.map(String))); } catch (e) {}
}
// 自定义顺序里没出现过的条目（新下的片）按时间排在后面，不会因为加了新片就乱掉
function soloOrdered(list, key, mode) {
  if (mode && mode !== 'custom') return dlSorted(list, mode);
  const ord = soloOrderGet(key);
  const pos = new Map(ord.map((p, i) => [String(p), i]));
  const arr = [...list];
  arr.sort((a, b) => {
    const ia = pos.has(String(a.path)) ? pos.get(String(a.path)) : 1e9;
    const ib = pos.has(String(b.path)) ? pos.get(String(b.path)) : 1e9;
    if (ia !== ib) return ia - ib;
    return Number(b.at || b.started || 0) - Number(a.at || a.started || 0);
  });
  return arr;
}
// 本地文件没有站点封面：让后端用 ffmpeg 抽一帧当预览图（按路径缓存，
// 同一次会话只问一次；后端自己也有磁盘缓存）
const soloThumbGot = new Map();

function fillSoloThumbs(host, list) {
  if (!host || !list || !list.length) return;
  const need = list.filter(x => x && x.path && !x.cover && !soloThumbGot.has(x.path));
  if (!need.length) return;
  need.forEach(x => soloThumbGot.set(x.path, ''));   // 先占位，别重复请求
  api('/api/local-thumb-batch', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths: need.map(x => x.path), at: 8 })
  }).then(r => {
    const got = (r && r.thumbs) || {};
    Object.keys(got).forEach(p => soloThumbGot.set(p, got[p]));
    // 只改屏幕上还在的清单，别往已经换掉的页面里塞
    if (!document.body.contains(host)) return;
    host.querySelectorAll('.sq-item[data-lp]').forEach(li => {
      const p = li.dataset.lp;
      const url = soloThumbGot.get(p);
      if (!url) return;
      const box = li.querySelector('.sq-thumb');
      if (!box || box.querySelector('img')) return;
      const im = document.createElement('img');
      im.loading = 'lazy';
      im.alt = '';
      im.src = url;
      box.appendChild(im);
    });
  }).catch(() => {});
}

function soloQueueHtml(list, curPath, mode, view) {
  const cur = String(curPath || '');
  const md = mode || 'custom';
  const vw = view || 'grid';
  const sorts = SOLO_SORTS.map(([v, t]) =>
    `<option value="${v}"${v === md ? ' selected' : ''}>${t}</option>`).join('');
  const views = SOLO_VIEWS.map(([v, t]) =>
    `<button class="mini solo-qv${v === vw ? ' on' : ''}" data-qv="${v}" title="清单怎么排">${t}</button>`).join('');
  return `<section class="solo-qbar solo-qv-${vw}" id="soloQbar">
    <div class="solo-qhead">
      <span class="solo-qtitle">播放清单</span>
      <small class="solo-qn">${list.length} 条</small>
      <span class="solo-qviews">${views}</span>
      <label class="solo-qsort" title="清单按什么顺序排">排序
        <select id="soloQSort">${sorts}</select>
      </label>
      ${md === 'custom' ? `<span class="solo-qhint">用 ↑ ↓ 调顺序</span>` : ''}
      <button class="mini solo-qcaret" id="soloQShut" title="把整块清单折起来 / 放下来">▾</button>
    </div>
    <ol class="solo-qlist">${list.map((it, i) => `<li class="sq-item${String(it.path) === cur ? ' active' : ''}${it.exists ? '' : ' gone'}" data-lp="${esc(it.path)}" title="${esc(it.title || it.name || '')}">
      <span class="sq-no">${i + 1}</span>
      <span class="sq-thumb">${it.cover ? `<img loading="lazy" src="${esc(imgSrc(it.cover))}" alt="" />`
        : (soloThumbGot.get(it.path) ? `<img loading="lazy" src="${esc(soloThumbGot.get(it.path))}" alt="" />` : '')}</span>
      <span class="sq-txt">
        <span class="sq-title">${esc(it.title || it.name || '')}</span>
        <span class="sq-meta">${esc(sizeText(it.size || 0))}${it.quality ? ` · ${esc(it.quality)}` : ''}${it.exists ? '' : ' · 文件不在了'}</span>
      </span>
      ${md === 'custom' ? `<span class="sq-mv"><button class="sq-btn" data-mv="up" title="往前挪一位">↑</button><button class="sq-btn" data-mv="down" title="往后挪一位">↓</button></span>` : ''}
    </li>`).join('')}</ol>
  </section>`;
}

// 本地播放页：右栏高度钉成播放器高度，内容超了自己内部滚。
// 这样 grid 第一行永远等于播放器高度，下面的播放清单紧贴着排，不会被侧栏顶出空档。
let soloSideSync = null, soloSideRO = null;
if (!window.__soloSideResize) {
  window.__soloSideResize = 1;
  window.addEventListener('resize', () => { if (soloSideSync) soloSideSync(); });
}
function soloBindSideHeight(stage, side) {
  if (soloSideRO) { try { soloSideRO.disconnect(); } catch (e) {} soloSideRO = null; }
  soloSideSync = null;
  if (!stage || !side) return;
  const sync = () => {
    if (!stage.isConnected || !side.isConnected) return;
    const z = ZOOM || 1;
    const h = Math.round(stage.getBoundingClientRect().height / z);
    if (h > 0) side.style.height = h + 'px';
  };
  soloSideSync = sync;
  sync();
  // 拖柄改播放器高宽 / 窗口缩放都改 stage 尺寸；ResizeObserver 一响就跟着重钉
  if (window.ResizeObserver) {
    soloSideRO = new ResizeObserver(sync);
    soloSideRO.observe(stage);
  }
}

function playLocal(x, opts) {
  opts = opts || {};
  const keepFs = stageFsWantedNow();
  if (!x.exists) { toast('文件不在磁盘上了'); return; }
  // 记住这一趟是从哪一页点进来的：右上角 ✕ / ← 返回 要回到原来那页（比如标签合集），
  // 不能一律退回「已下载」。上一条 / 下一条 会重复调这个函数，那时 dlPage 没变，记的值也对。
  // 上一条 / 下一条 / 点播放清单里的其它视频都会再调一次 playLocal，那时页面已经是播放页、
  // scrollTop 是 0，不能把最初记下的「回来时滚到哪」冲掉，所以只在第一次进播放页时记位置
  if (!state.soloFrom) {
    state.soloFrom = { dlPage: state.dlPage, dlScope: state.dlScope, dlAuthor: state.dlAuthor,
                       scroll: (() => { try { return Math.round(view.scrollTop); } catch (e) { return 0; } })() };
  } else {
    state.soloFrom.dlPage = state.dlPage;
    state.soloFrom.dlScope = state.dlScope;
    state.soloFrom.dlAuthor = state.dlAuthor;
  }
  const ext = ((x.name || x.path || '').split('.').pop() || '').toLowerCase();
  if (ext === 'ts') { toast('这是旧的 .ts 分片文件，浏览器放不了，用「打开」交给系统播放器', 6000); return; }
  // 从「▶ 播放全部」进来时带着整个合集：播放器下方按顺序列出来，播完自动接下一集
  const baseQ = (Array.isArray(opts.queue) && opts.queue.length) ? opts.queue : null;
  // 这个合集用哪个键记自定义顺序：跟下载页的合集键同一套（类型|||文件夹）
  const qkey = baseQ ? gkey(baseQ[0]) : '';
  let qmode = qkey ? soloSortOf(qkey) : soloSortMode();
  let qview = soloViewMode();
  // keepOrder：从筛选结果进来时按屏幕上的顺序放，不按合集自定义顺序重排
  let q = baseQ ? (opts.keepOrder ? [...baseQ] : soloOrdered(baseQ, qkey, qmode)) : null;
  const qi = Math.max(0, Number(opts.index) || 0);
  state.current = null;
  const srcs = [{ quality: x.quality || '本地',
                  url: `/api/local-video?path=${encodeURIComponent(x.path)}` }];
  view.innerHTML = `<div class="watch watch-solo" id="soloWrap">
    <div class="watch-main">
      ${stageHtml({ sources: srcs, cover: x.cover ? imgSrc(x.cover) : '', chip: x.quality || '本地', closeable: true })}
    </div>
    <button id="sidePeek" class="side-peek" title="显示 / 隐藏右侧信息栏">›</button>
    <div class="watch-side solo-side" id="soloSide">
      <h1 class="watch-title">${esc(x.title || x.name)}</h1>
      <div class="desc-panel">
        <div class="desc-meta">${esc(x.author || '未归类')}　${esc(sizeText(x.size || 0))}${x.quality ? `　${esc(x.quality)}` : ''}</div>
        <div class="desc-text local-path">${esc(x.path)}</div>
      </div>
      <div class="stage-bar">
        <select id="detailQuality" class="hidden">${srcs.map((s, i) => `<option value="${i}">${esc(s.quality)}</option>`).join('')}</select>
        <button id="localTags" class="ghost">🏷 标签</button>
        <button id="localSite" class="ghost">🌐 原界面</button>
        <button id="localFolder" class="ghost">📂 文件夹</button>
        <button id="localOpen" class="ghost">▶ 用系统播放器</button>
        <button id="localBack" class="ghost">${(state.soloFrom && state.soloFrom.dlPage === 'tagcoll') ? '← 返回合集' : '← 返回下载'}</button>
      </div>
      <div class="desc-panel solo-meta"><div class="desc-text" id="soloMeta">读取视频参数…</div></div>
    </div>
    <div id="soloQhost"></div>
  </div>`;
  // v518：自动连播且原来就在全屏里，静默起播，不把进度条闪出来；
  // 手动点下一集/上一条仍按原来的交互显示控制条。
  const st = bindStage({ title: x.title || x.name, sources: srcs }, q ? {
    quietStart: keepFs && !!opts.autoNext,
    onPrev: () => {
      const at = q.findIndex(it => it && it.path === x.path);
      let pi = -1;
      for (let i = (at >= 0 ? at : qi) - 1; i >= 0; i--) {
        if (q[i] && q[i].exists) { pi = i; break; }
      }
      if (pi < 0) { toast('这已经是合集里的第一条了', 2200); return; }
      playLocal(q[pi], { queue: q, index: pi, autoplay: true });
    },
    onNext: () => {
      const at = q.findIndex(it => it && it.path === x.path);
      let pi = -1;
      for (let i = (at >= 0 ? at : qi) + 1; i < q.length; i++) {
        if (q[i] && q[i].exists) { pi = i; break; }
      }
      if (pi < 0) { toast('这已经是合集里的最后一条了', 2200); return; }
      playLocal(q[pi], { queue: q, index: pi, autoplay: true });
    },
    onEnded: o => {
      const at = q.findIndex(it => it && it.path === x.path);
      let next = null;
      let ni = -1;
      for (let i = (at >= 0 ? at : qi) + 1; i < q.length; i++) {
        if (q[i] && q[i].exists) { next = q[i]; ni = i; break; }
      }
      if (!next) {
        if (o && o.wrap) {                        // 循环清单：绕回第一条能放的
          const fi = q.findIndex(it => it && it.exists);
          if (fi >= 0) { playLocal(q[fi], { queue: q, index: fi, autoplay: true, autoNext: true }); return; }
        }
        toast('这个合集播完了，后面没有能放的了', 2800);
        return;
      }
      playLocal(next, { queue: q, index: ni, autoplay: true, autoNext: true });
    },
  } : {});
  if (keepFs && st) st.enterFs();
  // 从队列里跳过来的，进来就直接放，不用再点一下中间那个播放键
  if (opts.autoplay && st) { setTimeout(() => { if (st) st.play(0); }, 80); }
  // 下方清单：点哪条放哪条；↑ ↓ 调自定义顺序；排序变了重排（当前这条继续放，不受影响）
  const paintQueue = () => {
    const host = document.getElementById('soloQhost');
    if (!host || !baseQ) return;
    q = opts.keepOrder ? [...baseQ] : soloOrdered(baseQ, qkey, qmode);
    // 重画前把清单滚到哪儿记下来：切上一条/下一条时清单别跳回顶
    const keepQ = (() => { const o = host.querySelector('.solo-qlist'); return o ? o.scrollTop : 0; })();
    host.innerHTML = soloQueueHtml(q, x.path, qmode, qview);
    fillSoloThumbs(host, q);
    const bar = host.querySelector('#soloQbar');
    const list = host.querySelector('.solo-qlist');
    // 记住收起状态，重排后别自己弹开
    const shutKey = 'soloQShut';
    let shut = false;
    try { shut = localStorage.getItem(shutKey) === '1'; } catch (e) {}
    const applyShut = on => {
      if (bar) bar.classList.toggle('shut', on);
      const b = host.querySelector('#soloQShut');
      if (b) {
        b.textContent = on ? '▸' : '▾';
        b.title = on ? '把这块清单放下来（展开）' : '把这块清单折起来（收起）';
      }
      if (list) list.style.display = on ? 'none' : '';
    };
    applyShut(shut);
    // 收起 / 展开只归那颗箭头管，抬头里不再放第二颗「展开全部」
    try { if (localStorage.getItem('soloQFull') === '1') localStorage.removeItem('soloQFull'); } catch (e) {}
    const sb = host.querySelector('#soloQShut');
    if (sb) sb.onclick = () => {
      shut = !shut;
      try { localStorage.setItem(shutKey, shut ? '1' : '0'); } catch (e) {}
      applyShut(shut);
    };
    host.querySelectorAll('.solo-qv[data-qv]').forEach(b => {
      b.onclick = ev => {
        ev.preventDefault();
        ev.stopPropagation();
        qview = b.dataset.qv;
        try { localStorage.setItem('soloQView', qview); } catch (e) {}
        paintQueue();
      };
    });
    const sel = host.querySelector('#soloQSort');
    if (sel) sel.onchange = () => {
      qmode = sel.value;
      soloSortSave(qkey, qmode);
      if (qmode === 'custom') {
        // 头一次切到自定义：按屏幕上现在的顺序落一份，避免跳回旧顺序
        if (!soloOrderGet(qkey).length) soloOrderSet(qkey, q.map(it => it.path));
      }
      paintQueue();
    };
    // 点条目跳转
    host.querySelectorAll('.sq-item[data-lp]').forEach(li => {
      li.onclick = ev => {
        if (ev.target.closest('[data-mv]')) return;
        const p = li.dataset.lp;
        const i = q.findIndex(it => it && String(it.path) === String(p));
        if (i < 0) return;
        if (String(q[i].path) === String(x.path)) return;
        playLocal(q[i], { queue: q, index: i, autoplay: true });
      };
    });
    // ↑ ↓：在自定义顺序里挪一格
    host.querySelectorAll('.sq-btn[data-mv]').forEach(b => {
      b.onclick = ev => {
        ev.preventDefault();
        ev.stopPropagation();
        const li = b.closest('[data-lp]');
        const p = li && li.dataset.lp;
        const i = q.findIndex(it => it && String(it.path) === String(p));
        if (i < 0) return;
        const j = b.dataset.mv === 'up' ? i - 1 : i + 1;
        if (j < 0 || j >= q.length) return;
        const order = q.map(it => it.path);
        const tmp = order[i]; order[i] = order[j]; order[j] = tmp;
        soloOrderSet(qkey, order);
        qmode = 'custom';
        try { localStorage.setItem('soloSort', 'custom'); } catch (e) {}
        paintQueue();
      };
    });
    // 当前这条滚进视野（自动接下一集时不然看不到进度）。
    // 只调清单自己的 scrollTop —— 用 scrollIntoView 会连整页一起滚，
    // 结果播放器被顶到屏幕外面，看上去像「跳到清单里去了」。
    if (keepQ) { try { list.scrollTop = keepQ; } catch (e) {} }
    const act = host.querySelector('.sq-item.active');
    if (act && list) {
      const rr = act.getBoundingClientRect(), qr = list.getBoundingClientRect();
      if (rr.top < qr.top) list.scrollTop -= (qr.top - rr.top) + 4;
      else if (rr.bottom > qr.bottom) list.scrollTop += (rr.bottom - qr.bottom) + 4;
    }
  };
  if (baseQ) paintQueue();
  // 视频参数：分辨率 / 编码 / 帧率 / 码率 / 时长 / 音轨 / 修改时间 + 标签
  const localTagsBtn = document.getElementById('localTags');
  const paintSoloTags = (tags) => {
    const te = document.getElementById('soloMetaTags');
    if (!te) return;
    te.innerHTML = (tags || []).length
      ? tags.map(t => `<span class="dl-tagchip on" data-tag="${esc(t)}" title="点一下编辑标签">${esc(_tagLabel(t))}</span>`).join('')
        + '<button class="dl-tagchip meta-tag-add" title="编辑标签">＋</button>'
      : '<button class="dl-tagchip meta-tag-add" title="给这个视频打标签">＋ 添加标签</button>';
    te.querySelectorAll('[data-tag], .meta-tag-add').forEach(el => {
      el.onclick = () => { if (localTagsBtn) localTagsBtn.click(); };
    });
  };
  const refreshSoloTags = async () => {
    let tags = Array.isArray(x.tags) ? x.tags.slice() : [];
    paintSoloTags(tags);
    try {
      const r = await api('/api/download-tags?path=' + encodeURIComponent(x.path));
      tags = r.tags || [];
      x.tags = tags.slice();
      paintSoloTags(tags);
    } catch (e) {}
  };
  window.__soloPath = x.path;
  window.__refreshSoloTags = refreshSoloTags;
  const soloTagsRow = () => '<div class="meta-row"><span>标签</span><div class="meta-tags" id="soloMetaTags"><span class="hint">读取中…</span></div></div>';
  api(`/api/local-meta?path=${encodeURIComponent(x.path)}`)
    .then(m => {
      const el = document.getElementById('soloMeta');
      if (!el) return;
      if (!m.width) {
        el.innerHTML = '<div class="meta-row"><span>参数</span><b>（这台机器没有 ffprobe，读不出流参数）</b></div>' + soloTagsRow();
        refreshSoloTags();
        return;
      }
      const rows = [
        ['分辨率', `${m.width} × ${m.height}`],
        ['编码', [m.vcodec, m.acodec && `音频 ${m.acodec}${m.asample ? ` ${Math.round(m.asample / 1000)}kHz` : ''}`].filter(Boolean).join(' + ')],
        ['帧率', m.fps ? `${m.fps} fps` : ''],
        ['码率', m.bitrate ? `${(m.bitrate / 1000000).toFixed(1)} Mbps` : ''],
        ['时长', m.duration ? `${Math.floor(m.duration / 60)}:${String(Math.round(m.duration % 60)).padStart(2, '0')}` : ''],
        ['容器', m.container || (m.ext ? `.${m.ext.toUpperCase()}` : '')],
        ['修改', m.modified || ''],
      ].filter(r => r[1]);
      el.innerHTML = rows.map(([k, v]) => `<div class="meta-row"><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('') + soloTagsRow();
      refreshSoloTags();
    })
    .catch(() => {
      const el = document.getElementById('soloMeta');
      if (el) { el.innerHTML = '<div class="meta-row"><span>参数</span><b>参数读取失败</b></div>' + soloTagsRow(); refreshSoloTags(); }
    });
  const post = (ep, body) => api(ep, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                       body: JSON.stringify(body) }).catch(e => toast(e.message));
  if (localTagsBtn) localTagsBtn.onclick = async () => {
    let tags = [];
    try { const r = await api('/api/download-tags?path=' + encodeURIComponent(x.path)); tags = r.tags || []; } catch (e) {}
    openDlTagPop({ path: x.path, title: x.title || x.name, tags: tags }, localTagsBtn, refreshSoloTags);
  };
  document.getElementById('localFolder').onclick = () => post('/api/open-folder', { path: x.path });
  document.getElementById('localOpen').onclick = () => post('/api/open-file', { path: x.path });
  const siteBtn = document.getElementById('localSite');
  if (siteBtn) siteBtn.onclick = async () => {
    if (x.code) { openVideo(x.code); return; }
    // 链接下载没记 code：用日文原题反查站点编号（站点搜索也认日文原题）
    const clean = String(x.title || x.name || '')
      .replace(/\.(mp4|mkv|ts|avi|flv|webm)$/i, '')
      .replace(/[_\s]*(2160p|1080p|720p|480p|360p|4k)$/i, '').trim();
    if (!clean) { toast('这条下载没有标题，没法反查原界面'); return; }
    siteBtn.disabled = true;
    const oldTxt = siteBtn.textContent;
    siteBtn.textContent = '查找中…';
    try {
      const r = await api('/api/search?q=' + encodeURIComponent(clean));
      const items = r.items || [];
      let hit = items[0] || null;
      // 多集时按集数挑：日文「第NN話」↔中文标题里的数字
      const ep = (clean.match(/第\s*(\d+)\s*話/) || [])[1];
      if (ep && items.length > 1) {
        const found = items.find(it => String(it.code) && String(it.title || '').includes(String(Number(ep))));
        if (found) hit = found;
      }
      if (hit && hit.code) openVideo(String(hit.code));
      else toast('站点上没找到这部片子的原界面');
    } catch (e) {
      toast('反查原界面失败：' + (e.message || e));
    } finally {
      if (document.body.contains(siteBtn)) { siteBtn.disabled = false; siteBtn.textContent = oldTxt; }
    }
  };
  // ← 返回的绑定放到下面 closeSolo 定义之后再挂（提前引用会踩 TDZ）
  // 左缘透明按钮：折叠 / 展开右侧信息栏
  const peek = document.getElementById('sidePeek');
  if (peek) {
    const soloWrap = document.getElementById('soloWrap');
    const placeSoloPeek = () => {
      if (!document.body.contains(peek)) return;
      const z = ZOOM || 1;
      if (soloWrap.classList.contains('side-shut')) {
        peek.style.width = '';
        peek.style.left = 'auto';
        peek.style.right = '-22px';
        // 右栏收起时按钮贴在 #soloWrap 右缘，但竖直方向不能再用「视口正中」：
        // 那样往下一滚清单，它就浮在清单中间了。跟着播放器走，播放器滚出屏幕就收起。
        const wr0 = soloWrap.getBoundingClientRect();
        const st0 = soloWrap.querySelector('.stage');
        const sr0 = st0 ? st0.getBoundingClientRect() : null;
        if (sr0 && (sr0.bottom < 60 || sr0.top > innerHeight - 60)) {
          peek.classList.add('peek-away');
          return;
        }
        peek.classList.remove('peek-away');
        const cy = sr0 ? sr0.top + sr0.height / 2 : innerHeight / 2;
        peek.style.top = Math.round((Math.min(innerHeight - 60, Math.max(60, cy)) - wr0.top) / z) + 'px';
        return;
      }
      const side = soloWrap.querySelector('.solo-side');
      const main = soloWrap.querySelector('.watch-main');
      const sr = side ? side.getBoundingClientRect() : null;
      const mr = main ? main.getBoundingClientRect() : null;
      // 左栏现在含下方的播放清单，竖心要按播放器本身算，不然按钮掉到清单中间
      const stg = soloWrap.querySelector('.stage');
      const cr = stg ? stg.getBoundingClientRect() : mr;
      // 这颗按钮是 position:absolute，left/top 相对 #soloWrap ——
      // getBoundingClientRect 给的是视口坐标，必须减掉 wrap 自己的偏移才落得对。
      const wr = soloWrap.getBoundingClientRect();
      // 页面滚到下面清单那一段时，播放器和右栏都已经滚出屏幕了：这时候这颗按钮
      // 不该还赖在视口中间（以前算不出交集就退到「视口正中」，正好压在播放清单上）。
      // 锚点看不见就收起来，滚回去自己会回来。
      const vTop = 70;
      const vBot = innerHeight - 70;
      const away = on => peek.classList.toggle('peek-away', !!on);
      if (mr && sr && sr.top > mr.bottom + 4) {          // 单列了：贴容器右缘
        const cy0 = cr ? cr.top + cr.height / 2 : mr.top + mr.height / 2;
        if (!cr || cr.bottom < vTop || cr.top > vBot) { away(true); return; }
        away(false);
        peek.style.left = Math.round((wr.right - wr.left - 16) / z) + 'px';
        peek.style.right = 'auto';
        peek.style.top = Math.round(Math.min(vBot, Math.max(vTop, cy0)) - wr.top) + 'px';
        return;
      }
      if (sr && (sr.bottom < vTop || sr.top > vBot)) { away(true); return; }
      away(false);
      // 竖直方向要跟右侧栏居中：右栏比视口还长时取「它露在屏幕里那一段」的中点，
      // 这样按钮永远在视口里，也永远贴着右栏，不会像 50% 那样掉到页面下面
      let ty;
      if (sr && sr.height > 40) {
        // 右栏自己的中线 —— 不是「右栏露在屏幕里那一段」的中线。
        // 滚下去以后右栏上半截出了屏，按可见段算中线会让按钮跟着往下漂（实测偏 67px）。
        ty = sr.top + sr.height / 2;
      } else {
        ty = mr ? mr.top + mr.height / 2 : wr.top + wr.height / 2;
      }
      // 居中是居中了，但按钮本身有高度：整个还得留在视口里，所以最后夹一次
      const halfP = (peek.getBoundingClientRect().height || 72 * z) / 2;
      ty = Math.min(innerHeight - halfP - 6, Math.max(halfP + 6, ty));
      peek.style.top = Math.round((ty - wr.top) / z) + 'px';
      // 同样落在缝隙正中：以前是 left = mr.right + 0，窄窗缝隙只有 10px 时直接压上清单
      peekPlaceIn(peek, mr, sr, z, wr.left);
    };
    soloPeekPlacer = placeSoloPeek;
    // 窗口一改大小就得重摆：这个函数原来只在进页面时跑 60/400ms 两次，
    // 窗口缩了按钮还停在旧 x 上（实测 1585 宽时停在窄窗算出的 766，压到清单里）
    if (!window.__soloPeekResize) {
      window.__soloPeekResize = 1;
      window.addEventListener('resize', () => {
        if (typeof soloPeekPlacer === 'function' && soloPeekPlacer) soloPeekPlacer();
      });
      // 右栏是跟着页面滚的：按钮要重新算「右栏露在屏幕里那一段」的中点
      document.addEventListener('scroll', () => {
        if (typeof soloPeekPlacer === 'function' && soloPeekPlacer) soloPeekPlacer();
      }, { capture: true, passive: true });
    }
    peek.onclick = () => {
      const shut = soloWrap.classList.toggle('side-shut');
      peek.classList.toggle('shut', shut);
      peek.textContent = shut ? '‹' : '›';
      peek.title = shut ? '展开右侧信息栏' : '隐藏右侧信息栏';
      try { localStorage.setItem('soloSideShut', shut ? '1' : '0'); } catch (e) {}
      placeSoloPeek();
    };
    setTimeout(placeSoloPeek, 60);
    setTimeout(placeSoloPeek, 400);
    setTimeout(placeSoloPeek, 1200);
  }
  try { if (localStorage.getItem('soloSideShut') === '1') peek.click(); } catch (e) {}
  // ✕ 和 ← 返回：回到点进来时那一页。从标签合集点进来的就回标签合集（连点开的那一层都留着），
  // 从「已下载」点进来的还是回「已下载」。
  // 重画页面后内容高度是慢慢长出来的（还要等封面/缩略图），只设一两次 scrollTop 会被后续布局吃掉，
  // 所以每隔 80ms 往目标位置推一次，直到到位或者超时
  const putSlow = (yy) => {
    if (!(yy > 0)) return;
    let n = 0;
    const t = setInterval(() => {
      n++;
      try { view.scrollTop = yy; } catch (e) {}
      if (Math.abs((view.scrollTop || 0) - yy) < 4 || n > 30) clearInterval(t);
    }, 80);
    try { view.scrollTop = yy; } catch (e) {}
  };
  const closeSolo = async () => {
    // v516：原生窗口全屏不随 #stage 移除而自动退出，离开播放器前先显式归还。
    try { st.exitFs(); } catch (e) {}
    document.body.classList.remove('fs-lock');
    const f = state.soloFrom || null;
    state.soloFrom = null;
    if (f && f.dlPage === 'tagcoll') {
      state.dlPage = 'tagcoll';
      try {
        while (navStack.length && /^playLocal\|/.test(navStack[navStack.length - 1].key)) navStack.pop();
        if (navStack.length && /^showDownloads\|/.test(navStack[navStack.length - 1].key)) navStack.pop();
        navFwd.length = 0;
        navCur = { key: 'showDownloads|tagcoll', run: () => { state.dlPage = 'tagcoll'; state.dlGenre = ''; renderDownloads(); } };
      } catch (e) {}
      // 必须等渲染落地再滚：renderDownloads 是异步拉数据的，提前设 scrollTop 会被重画吃掉
      await renderDownloads();
      putSlow(Number(f.scroll) || 0);
      return;
    }
    // 上一条 / 下一条每换一部都会往历史栈压一条 playLocal|...，
    // 直接 navBack 就退回上一部视频了。把这些「同一个播放器的上几集」全吃掉，
    // 再退回进来之前的那一页（一般是下载页）。
    try {
      while (navStack.length && /^playLocal\|/.test(navStack[navStack.length - 1].key)) navStack.pop();
    } catch (e) {}
    navBackOr(() => showDownloads());
    // 从「已下载」之类的页面点进来的，也回到原来滚到的位置
    putSlow(Number(f && f.scroll) || 0);
  };
  document.getElementById('stageClose').onclick = closeSolo;
  const backBtn2 = document.getElementById('localBack');
  if (backBtn2) backBtn2.onclick = closeSolo;
  // 进来先停在预览图上，不自动起播（想放就点中间那个播放键 / 底下的 ▶）
  const hintEl = document.getElementById('stageHint');
  if (hintEl) hintEl.textContent = '点中间播放';
  // 换片 / 切上一条下一条时页面滚动会继承上一页（清单滚过 1000px，进来就看不见播放器），
  // 一律回到顶端：第一眼永远是播放器，清单在下面按需往下翻。
  try { view.scrollTop = 0; } catch (e) {}
}

// 列表视图中间那栏：本地视频参数（批量拉一次，前端也缓存，切视图不重复请求）
const metaCache = new Map();

function fmtDur(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  const pad = n => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(ss)}` : `${m}:${pad(ss)}`;
}

function metaCells(m) {
  if (!m || m.missing || (!m.width && !m.vcodec)) return '';
  const cells = [];
  if (m.width && m.height) cells.push(['分辨率', `${m.width}×${m.height}`]);
  const codec = [m.vcodec, m.acodec].filter(Boolean).join(' + ');
  if (codec) cells.push(['编码', codec]);
  if (m.fps) cells.push(['帧率', `${m.fps} fps`]);
  if (m.bitrate) cells.push(['码率', fmtSpeed(m.bitrate).replace('B/s', 'bps')]);
  if (m.duration) cells.push(['时长', fmtDur(m.duration)]);
  if (m.container || m.ext) cells.push(['容器', m.container || m.ext.toUpperCase()]);
  if (m.modified) cells.push(['修改', m.modified]);
  return cells.map(([k, v]) => `<span><i>${esc(k)}</i>${esc(String(v))}</span>`).join('');
}

async function fillRowMeta() {
  const slots = [...document.querySelectorAll('.dl-row-info[data-meta-for]')];
  if (!slots.length) return;
  const need = [];
  for (const el of slots) {
    const path = el.dataset.metaFor;
    if (!path) continue;
    if (metaCache.has(path)) {
      const html = metaCells(metaCache.get(path));
      el.innerHTML = html || '<span class="dl-row-info-wait">没有参数</span>';
    } else if (!el.dataset.waiting) {
      el.dataset.waiting = '1';
      need.push(path);
    }
  }
  if (!need.length) return;
  const chunks = [];
  for (let i = 0; i < need.length; i += 12) chunks.push(need.slice(i, i + 12));
  for (const chunk of chunks) {
    try {
      const d = await api('/api/local-meta-batch?paths=' + encodeURIComponent(chunk.join('|')));
      for (const k of Object.keys(d || {})) metaCache.set(k, d[k]);
    } catch (e) {
      for (const k of chunk) metaCache.set(k, { missing: true });
    }
    for (const el of document.querySelectorAll('.dl-row-info[data-meta-for]')) {
      const path = el.dataset.metaFor;
      if (!chunk.includes(path)) continue;
      delete el.dataset.waiting;
      const html = metaCells(metaCache.get(path));
      el.innerHTML = html || '<span class="dl-row-info-wait">没有参数</span>';
    }
  }
}

// 合集里的「列表」：一行一个文件（缩略图 + 片名 + 元信息 + 操作），跟方块视图彻底分开
function fileRowHtml(x, flat = false) {
  const cover = x.cover ? imgSrc(x.cover) : '';
  const pct = Math.max(0, Math.min(100, x.pct || 0));
  const busy = typeof x.status === 'string' && (x.status.startsWith('downloading') || x.status === 'queued' || x.status === 'paused');
  const raw = x.title || x.name || '';
  const who = x.author || '';
  const shown = (who && who !== '未归类' && raw.toLowerCase().startsWith(`[${who.toLowerCase()}]`))
    ? raw.slice(who.length + 2).trim() : raw;
  const picked = (state.covers || {})[gkey(x)] === x.path;
  const meta = [sizeText(x.size), dlStatusText(x), x.genre, flat ? `📁 ${gFolder(gkey(x))}` : ''].filter(Boolean).join(' · ');
  return `<article class="dl-card dl-row${picked ? ' picked' : ''}${x.status === 'failed' ? ' bad' : ''}" data-path="${esc(x.path)}">
    <div class="dl-thumb dl-row-thumb">
      ${dlSelBox(x)}
      ${cover ? `<img loading="lazy" src="${esc(cover)}" alt="" onerror="this.style.display='none';this.parentElement.classList.add('noimg')" />` : `<div class="dl-nocover">${esc((shown || x.name || '?').slice(0, 1))}</div>`}
      ${x.quality ? `<span class="dl-badge">${esc(dlQcn(x.quality))}</span>` : ''}
      ${x.exists && !busy ? `<button class="dl-coverbtn${picked ? ' on' : ''}" data-cover-path="${esc(x.path)}" title="${picked ? '这张是这个合集的封面，点一下恢复自动' : '设为这个合集的封面'}">${picked ? '★' : '🖼'}</button>` : ''}
      ${busy ? `<div class="dl-bar${pct ? '' : ' ind'}"><i style="width:${pct || 35}%"></i></div>` : ''}
    </div>
    <div class="dl-row-main">
      <div class="dl-row-title"><span title="${esc(shown)}">${esc(shown)}${x.quality ? ` <i class="dl-qtag">${esc(dlQcn(x.quality))}</i>` : ''}</span>
        ${picked ? '<i class="dl-covertag inline">封面</i>' : ''}
        ${x.exists && !busy ? `<button class="dl-pen" data-ren="${esc(x.path)}" data-ren-cur="${esc(x.title || x.name)}" title="给这个视频改名（磁盘文件一起改）">✎</button>` : ''}
      </div>
      <div class="dl-row-meta">${esc(meta)}</div>
    </div>
    ${x.exists && !busy ? `<div class="dl-row-info" data-meta-for="${esc(x.path)}"><span class="dl-row-info-wait">读取参数…</span></div>` : '<div class="dl-row-info"><span class="dl-row-info-wait">未就绪</span></div>'}
    <div class="dl-row-acts">
      <button class="mini" data-act="play" ${x.exists ? '' : 'disabled'}>▶ 播放</button>
      ${x.code ? `<button class="mini" data-act="site" title="打开这部影片的详情页">🌐 原界面</button><button class="mini dl-tagbtn" data-act="tags" title="给这个视频打标签（原网页标签 + 本地标签），点开一个方框编辑">🏷${(x.tags || []).length ? `<b>${(x.tags || []).length}</b>` : ''}</button>` : ''}
      <button class="mini" data-act="folder">📂 文件夹</button>
      <button class="mini" data-act="open" ${x.exists ? '' : 'disabled'}>打开</button>
      <button class="mini" data-act="copy">复制路径</button>
      ${busy ? dlTaskBtns(x, '      ')
        : `<button class="mini danger" data-act="del" title="把这个视频文件和下载记录一起删掉（点一下还会再问一次）">🗑 删除</button>`}
    </div>
  </article>`;
}

// 每条下载任务都带同一套控制键：⏸ 暂停 / ▶ 继续 / ✕ 取消。
// 状态不同只是把按钮置灰，不是「有的地方没有」——所有视图（卡片、行、方块、右键菜单）
// 都从这里取，以后不会再出现某个视图漏一个键。
function dlTaskState(x) {
  const s = typeof x.status === 'string' ? x.status : '';
  return {
    live: s.startsWith('downloading'),
    queued: s === 'queued',
    paused: s === 'paused',
    failed: s === 'failed',
    done: s === 'done',
  };
}

function dlTaskBtns(x, pad = '        ', short = false) {
  const st = dlTaskState(x);
  const busy = st.live || st.queued || st.paused;
  const canPause = st.live || st.queued;
  const canResume = st.paused || st.failed;
  // 方块视图里地方小，只用图标；行和卡片用带字的
  if (short) {
    return `${pad}<button class="mini${st.live ? ' on' : ''}" data-act="pause"${canPause ? '' : ' disabled'} title="暂停这条，已经下好的分片留着，之后接着下">⏸</button>
${pad}<button class="mini${st.paused ? ' on' : ''}" data-act="resume"${canResume ? '' : ' disabled'} title="${st.failed ? '这条失败了，重新下一遍' : '接着下（已下的分片接着用）'}">▶</button>
${pad}<button class="mini danger" data-act="cancel" title="${busy ? '取消这条下载，已下的分片一起删掉' : '这条已经完事了，点一下把记录和文件一起删掉'}">✕</button>`;
  }
  return `${pad}<button class="mini${st.live ? ' on' : ''}" data-act="pause"${canPause ? '' : ' disabled'} title="暂停这条，已经下好的分片留着，之后接着下">⏸ 暂停</button>
${pad}<button class="mini${st.paused ? ' on' : ''}" data-act="resume"${canResume ? '' : ' disabled'} title="${st.failed ? '这条失败了，重新下一遍' : '接着下（已下的分片接着用）'}">▶ ${st.failed ? '重下' : '继续'}</button>
${pad}<button class="mini danger" data-act="cancel" title="取消这条下载，已下的分片一起删掉">✕ 取消</button>`;
}

function dlCardHtml(x) {
  const cover = x.cover ? imgSrc(x.cover) : '';
  const pct = Math.max(0, Math.min(100, x.pct || 0));
  const busy = typeof x.status === 'string' && (x.status.startsWith('downloading') || x.status === 'queued' || x.status === 'paused');
  // 标题里不再重复作者名（磁盘上的文件名也早就不带了），作者留着当小字标签
  const raw = x.title || x.name || '';
  const who = x.author || '';
  const shown = (who && who !== '未归类' && raw.toLowerCase().startsWith(`[${who.toLowerCase()}]`))
    ? raw.slice(who.length + 2).trim() : raw;
  const badge = x.quality || ((x.name.split('.').pop() || '').toUpperCase() === 'MP4' ? '' : (x.name.split('.').pop() || '').toUpperCase());
  const meta = [sizeText(x.size), dlStatusText(x), x.genre].filter(Boolean).join(' · ');
  const picked = (state.covers || {})[gkey(x)] === x.path;
  return `<article class="dl-card${x.status === 'failed' ? ' bad' : ''}${picked ? ' picked' : ''}" data-path="${esc(x.path)}">
    <div class="dl-thumb">
      ${dlSelBox(x)}
      ${cover ? `<img loading="lazy" src="${esc(cover)}" alt="" onerror="this.style.display='none';this.parentElement.classList.add('noimg')" />` : `<div class="dl-nocover">${esc((shown || x.name || '?').slice(0, 1))}</div>`}
      ${badge ? `<span class="dl-badge">${esc(dlQcn(badge))}</span>` : ''}
      ${x.genre ? `<span class="dl-tag">${esc(x.genre)}</span>` : ''}
      ${picked ? '<i class="dl-covertag">封面</i>' : ''}
      ${x.exists && !busy ? `<button class="dl-coverbtn${picked ? ' on' : ''}" data-cover-path="${esc(x.path)}" title="${picked ? '这张是这个合集的封面，点一下恢复自动' : '把这张设成这个合集的封面；没有封面时会先自动去抓'}">${picked ? '★' : '🖼'}</button>` : ''}
      ${x.exists && !busy ? `<button class="dl-playbtn" data-act="play" title="就看这个文件">${IC_PLAY}</button>` : ''}
      ${busy ? `<div class="dl-bar${pct ? '' : ' ind'}"><i style="width:${pct || 35}%"></i></div>` : ''}
    </div>
    <div class="dl-body">
      <div class="dl-titlerow">
        <div class="dl-title" title="${esc(shown)}">${esc(shown)}${x.quality ? ` <i class="dl-qtag">${esc(dlQcn(x.quality))}</i>` : ''}</div>
        ${x.exists && !busy ? `<button class="dl-pen" data-ren="${esc(x.path)}" data-ren-cur="${esc(x.title || x.name)}" title="给这个视频改名（磁盘文件一起改）">✎</button>` : ''}
      </div>
      <div class="dl-meta">${esc(meta)}</div>
      <div class="dl-acts">
        <button class="mini" data-act="play" ${x.exists ? '' : 'disabled'}>▶ 播放</button>
        ${x.code ? `<button class="mini" data-act="site" title="打开这部影片的详情页">🌐 原界面</button><button class="mini dl-tagbtn" data-act="tags" title="给这个视频打标签（原网页标签 + 本地标签），点开一个方框编辑">🏷${(x.tags || []).length ? `<b>${(x.tags || []).length}</b>` : ''}</button>` : ''}
        <button class="mini" data-act="folder">📂 文件夹</button>
        <button class="mini" data-act="open" ${x.exists ? '' : 'disabled'}>打开</button>
        <button class="mini" data-act="copy">复制路径</button>
        ${busy ? dlTaskBtns(x, '        ')
          : `<button class="mini danger" data-act="del" title="把这个视频文件和下载记录一起删掉（点一下还会再问一次）">🗑 删除</button>`}
      </div>
    </div>
  </article>`;
}

// 详情页那个「✓ 已下载」按钮点了干什么：跳到下载页，把这一条挑出来给你看。
// 以前点它只会又发一次 /api/download，后端按 code 去重回 duplicate，界面上什么都不发生。
function goDlForCode(code, title) {
  const c = String(code == null ? '' : code);
  const nt = _dlNormTitle(title);
  if (!c && !nt) return;
  _dlLibAt = 0;                      // 绕开 15 秒缓存，按最新状态挑
  api('/api/downloads').then(d => {
    let hit = (d.items || []).filter(x => c && String(x.code || '') === c);
    // code 对不上（链接下载 code 为空）：按归一化日文标题兜底
    if (!hit.length && nt) {
      hit = (d.items || []).filter(x => _dlNormTitle(x.title || x.name || '') === nt);
    }
    if (!hit.length) { toast('下载库里没找到这部'); return; }
    // 优先挑已完成的，其次正在下/暂停的，最后随便哪条
    const pick = hit.find(x => x.status === 'done' && x.exists !== false)
      || hit.find(x => dlIsBusy(x.status) && x.status !== 'queued')
      || hit[0];
    state.dlScope = 'all';
    state.dlPage = pick.status === 'done' ? 'done' : 'busy';
    state.dlGenre = '';
    state.dlAuthor = '';
    state.dlQ = '';
    state.dlFlat = true;             // 摊平：不然这条藏在合集里，跳过去也看不见
    state.dlMultiOnly = false;
    state._dlMultiSaved = null;
    try { localStorage.setItem('dlFlat', '1'); } catch (e) {}
    state.dlFocus = String(pick.path || '');
    setTimeout(() => { state.dlFocus = ''; }, 4500);
    showDownloads(undefined, undefined, true);   // 页已算好，别再被打回默认页
  }).catch(e => toast('读下载库失败：' + e.message));
}

async function showDownloads(author, scope, keepPage) {
  // scope 缺省 = 全量下载页；传 'link' 时留在 🔗 外部链接下载 这一页里下钻
  const sc = scope === 'link' ? 'link' : 'all';
  pushView(sc === 'link' ? 'linkdl' : 'downloads');
  // 从侧栏点「下载」进来（没有指定作者）默认落在「✓ 已完成」那一页：
  // 大多数人点进来是想看已经下好的片子，不是在等进度。
  if (!keepPage && typeof author !== 'string') {
    state.dlPage = 'done';
    // v506：从侧栏点「下载」回到普通下载视图，不把上次的「多清晰度」筛选状态带进来
    state.dlMultiOnly = false;
    state._dlMultiSaved = null;
  }
  if (sc !== state.dlScope) {
    try { state.dlFlat = localStorage.getItem(sc === 'link' ? 'dlFlatLink' : 'dlFlat') === '1'; } catch (e) {}
  }
  state.dlScope = sc;
  // 带作者名 = 下钻到某位作者，作为导航栈里独立的一层，侧键可原路退回全部作者
  state.dlAuthor = typeof author === 'string' ? author : '';
  await renderDownloads();
}

// ── 「🔗 外部链接下载」：和 📥 下载 页共用同一套渲染，只把数据范围收窄成链接任务 ──
// 布局 / 搜索 / 排序 / 视图切换 / 队列批量 / 改名 / 封面 / 收起全部 / 右键菜单 全在 renderDownloads 里，
// 所以两页永远长一样；这里只负责切 scope，并把上一页残留的下钻和筛选清掉。
async function showLinkDl() {
  pushView('linkdl');
  state.dlScope = 'link';
  state.lkAutoFocused = false;
  state.dlAuthor = '';
  state.dlQ = '';
  state.dlGenre = '';
  state.dlMultiOnly = false;
  state._dlMultiSaved = null;
  // 摊平状态两页各记一份：链接页用 dlFlatLink，下载页仍用 dlFlat
  try { state.dlFlat = localStorage.getItem('dlFlatLink') === '1'; } catch (e) { state.dlFlat = false; }
  await renderDownloads();
}

// ── 「下载中」独立视图：一条任务一行，带进度条 / 速度 / 剩余时间 ──
let dlqTick = null;
let dlqSig = '';
let dlSig = '';
// 下载页的批量选择：dlSelMode 打开后每张卡 / 方块 / 行左上角出一个勾选框，
// 勾中的路径进 dlSel（重画不丢），再用底下的批量条一次删 / 取消 / 暂停。
let dlSelMode = false;
let dlSel = new Set();

function dlSelBox(x) {
  if (!dlSelMode) return '';
  const on = dlSel.has(x.path);
  return `<i class="dl-sel${on ? ' on' : ''}" data-sel="${esc(x.path)}" title="${on ? '取消选中' : '选中这一条'}"></i>`;
}

// 合集那一层的勾：勾一下就是这个合集里所有已下好的片子（选择模式下才出）
function groupselBox(key, list) {
  if (!dlSelMode) return '';
  const ok = list.filter(x => x.exists);
  if (!ok.length) return '';
  const n = ok.filter(x => dlSel.has(x.path)).length;
  const all = n === ok.length;
  const some = n > 0 && !all;
  return `<i class="dl-sel dl-sel-group${all ? ' on' : ''}${some ? ' half' : ''}" data-sel-group="${esc(key)}" title="${all ? '整个合集都勾上了，点一下取消' : `勾上这个合集里已下好的 ${ok.length} 条`}"></i>`;
}

// 批量动作：delete 删文件+记录 / cancel 取消在下的 / pause / resume。
// 只对勾中的路径生效；删除和取消都要先问一句。
async function dlBatchAct(act, paths) {
  const list = [...paths];
  if (!list.length) { toast('先勾几条再点'); return; }
  const n = list.length;
  if (act === 'delete' || act === 'cancel') {
    const del = act === 'delete';
    const ok = await askConfirm({
      title: del ? `删除 ${n} 个文件？` : `取消 ${n} 条下载？`,
      body: del
        ? '下载记录和磁盘上的文件一起删掉，删了没法恢复。<br>选中的片子：<b>' + n + '</b> 个'
        : '正在下的会掐掉、已下的分片一起删；已经完成的不会被碰。<br>选中的片子：<b>' + n + '</b> 个',
      okText: del ? '删除' : '取消下载',
      cancelText: del ? '先不动' : '继续下',
      danger: true,
    });
    if (!ok) return;
  }
  const ep = '/api/downloads/batch-op';
  try {
    const r = await api(ep, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: act, paths: list }),
    });
    const done = (r && r.count) || 0;
    const bad = (r && r.failed) || [];
    const label = { delete: '删除', cancel: '取消', pause: '暂停', resume: '继续' }[act];
    toast(bad.length
      ? `已${label} ${done} 条，${bad.length} 条没动成：${bad[0]}`
      : `已${label} ${done} 条`, bad.length ? 6000 : 2600);
    dlSel.clear();
    if (act === 'delete' || act === 'cancel') dlSelMode = false;
    dlqSig = ''; dlSig = '';
    await renderDownloads();
  } catch (e) {
    toast('批量' + act + '失败：' + e.message, 6000);
  }
}

// 队列视图：列表 / 方块；以及「收起」状态都记在本机
function queueIsTiles() { return state.dlqView === 'tiles'; }
function queueIsShut() { return state.dlqShut === true; }
function saveDlqPref() {
  try {
    localStorage.setItem('dlqView', state.dlqView || 'tiles');
    localStorage.setItem('dlqShut', state.dlqShut ? '1' : '0');
  } catch (e) {}
}
function loadDlqPref() {
  if (state.dlqView) return;
  let v = 'tiles';                 // 下载队列也默认方块
  let shut = false;
  try {
    v = localStorage.getItem('dlqView') === 'rows' ? 'rows' : 'tiles';
    shut = localStorage.getItem('dlqShut') === '1';
  } catch (e) {}
  state.dlqView = v;
  state.dlqShut = shut;
}

function fmtSpeed(bps) {
  if (!bps || bps < 512) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = bps;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${u[i]}/s`;
}

function fmtEta(sec) {
  if (sec == null || !isFinite(sec) || sec <= 0) return '';
  if (sec < 60) return `${Math.max(1, Math.round(sec))} 秒`;
  if (sec < 3600) return `${Math.round(sec / 60)} 分`;
  return `${Math.floor(sec / 3600)} 时 ${Math.round((sec % 3600) / 60)} 分`;
}

// ── 方块视图的右键菜单 ───────────────────────────────────────────────
// 方块上只有缩略图 + 名字，列表视图那一排「播放 / 原界面 / 文件夹 / 打开 / 复制路径 / 删除」
// 在这儿全塞不下，所以做成右键菜单：右键任意一个视频方块就弹出来，选项和列表视图一一对应。
let dlCtxEl = null;

function closeDlCtx() {
  if (!dlCtxEl) return;
  dlCtxEl.remove();
  dlCtxEl = null;
  document.removeEventListener('mousedown', dlCtxOutside, true);
  document.removeEventListener('keydown', dlCtxKey, true);
  document.removeEventListener('scroll', closeDlCtx, true);
  window.removeEventListener('blur', closeDlCtx);
  window.removeEventListener('resize', closeDlCtx);
}

function dlCtxOutside(ev) {
  if (dlCtxEl && !dlCtxEl.contains(ev.target)) closeDlCtx();
}

function dlCtxKey(ev) {
  if (ev.key === 'Escape') { ev.stopPropagation(); closeDlCtx(); }
}

// ── 网页视频卡片的右键菜单 ─────────────────────────────────────────
// 首页 / 搜索 / 收藏 / 历史 / 订阅 / 稍后观看 / 清单里的每一张卡都能右键：
// 播放、加进稍后观看、收藏、赞踩、塞进自建清单、直接下载、跳原网页、复制链接。
// 下载页的方块和行有自己那套（showDlCtx），这里靠 closest 排除掉，互不干扰。
let cardCtxEl = null;
let cardCtxInfo = null;            // {code, title, cover}
const cardCtxMenu = () => (cardCtxInfo ? document.getElementById('cardCtxBox') : null);

function closeCardCtx() {
  closeCardCtxSub();
  if (!cardCtxEl) return;
  cardCtxEl.remove();
  cardCtxEl = null;
  cardCtxInfo = null;
  document.removeEventListener('mousedown', cardCtxOutside, true);
  document.removeEventListener('keydown', cardCtxKey, true);
  document.removeEventListener('scroll', cardCtxScroll, true);
  window.removeEventListener('blur', closeCardCtx);
  window.removeEventListener('resize', closeCardCtx);
}

function cardCtxOutside(ev) {
  if (cardCtxSubEl && cardCtxSubEl.contains(ev.target)) return;
  if (cardCtxEl && !cardCtxEl.contains(ev.target)) closeCardCtx();
}

// 菜单本身太高时允许在菜单里滚动；只有背后的页面滚动才收起菜单。
function cardCtxScroll(ev) {
  if (cardCtxEl && cardCtxEl.contains(ev.target)) return;
  if (cardCtxSubEl && cardCtxSubEl.contains(ev.target)) return;
  closeCardCtx();
}

function cardCtxKey(ev) {
  if (ev.key === 'Escape') { ev.stopPropagation(); closeCardCtx(); }
}

let cardCtxSubEl = null;          // 「加入清单 / 下载选画质」飞出来的那个子面板
let cardCtxSubKind = 'lists';
let cardCtxSubTimer = 0;

function closeCardCtxSub() {
  if (cardCtxSubTimer) { clearTimeout(cardCtxSubTimer); cardCtxSubTimer = 0; }
  if (!cardCtxSubEl) return;
  cardCtxSubEl.remove();
  cardCtxSubEl = null;
}

function subDelayClose() {
  if (cardCtxSubTimer) clearTimeout(cardCtxSubTimer);
  // 220ms 是给鼠标从「加入清单」斜着挪进子面板的余量
  cardCtxSubTimer = setTimeout(closeCardCtxSub, 220);
}

function cardCtxListButtons() {
  // 清单还没从 /api/actions 拿回来时别谎报「没有清单」，先给加载提示
  if (!cardCtxInfo || !Array.isArray(cardCtxInfo.lists)) {
    if (cardCtxInfo && cardCtxInfo.listsErr) {
      return '<button class="dl-ctx-i" data-retry-lists="1" role="menuitem">清单没读到：'
        + esc(String(cardCtxInfo.listsErr).slice(0, 60)) + '（点一下重试）</button>';
    }
    return '<div class="ctx-tip">正在读取清单…</div>';
  }
  const lists = cardCtxInfo.lists.filter(p => p && p.id);
  if (!lists.length) return '<div class="ctx-tip">还没有自建清单，先去「清单」页建一个</div>';
  return lists.map(p => `<button class="dl-ctx-i${p.checked ? ' on' : ''}" data-list="${esc(p.id)}"`
    + ` data-checked="${p.checked ? '1' : '0'}" role="menuitem">`
    + `${p.checked ? '✓ ' : '＋ '}${esc(p.title || p.id)}</button>`).join('');
}

function wireCardCtxListBtns(host, info) {
  host.querySelectorAll('[data-list]').forEach(b => {
    b.onclick = async e => {
      e.stopPropagation();
      if (b.dataset.busy === '1') return;
      const willCheck = b.dataset.checked !== '1';
      const lid = b.dataset.list;
      const name = b.textContent.replace(/^[＋✓]\s*/, '');
      b.dataset.checked = willCheck ? '1' : '0';
      b.classList.toggle('on', willCheck);
      b.textContent = (willCheck ? '✓ ' : '＋ ') + name;
      b.dataset.busy = '1';
      try {
        const d = await api(`/api/save/${info.code}?list_id=${encodeURIComponent(lid)}&checked=${willCheck}`, { method: 'POST' });
        if (!d.ok) throw new Error('站点没确认');
        if (!!d.checked !== willCheck) {
          b.dataset.checked = d.checked ? '1' : '0';
          b.classList.toggle('on', !!d.checked);
          b.textContent = (d.checked ? '✓ ' : '＋ ') + name;
        }
        const row = (info.lists || []).find(p => p.id === lid);
        if (row) row.checked = willCheck;
        toast(willCheck ? `已加入「${name}」` : `已移出「${name}」`, 2200);
      } catch (err) {
        b.dataset.checked = willCheck ? '0' : '1';
        b.classList.toggle('on', !willCheck);
        b.textContent = (!willCheck ? '✓ ' : '＋ ') + name;
        toast('操作失败：' + err.message, 3600);
      } finally {
        b.dataset.busy = '';
      }
    };
  });
}

function fillCardCtxSub() {
  const sub = cardCtxSubEl;
  const info = cardCtxInfo;
  if (!sub || !info) return;
  if (cardCtxSubKind === 'download') {
    const real = (info.sources || []).map(s => s.quality).filter(Boolean);
    // 接口还没回来时先给常用档位，后端选源缺档会自动取最接近的一档，不必干等
    const qs = real.length ? real : ['2160P', '1080P', '720P', '480P'];
    const lib = dlLibFor(info.code, info.title);
    const rows = [`<button class="dl-ctx-i" data-dlq="" role="menuitem">⬇ 最高画质（推荐）</button>`];
    if (qs.length) rows.push('<div class="ctx-sep"></div>');
    for (const q of qs) {
      const done = lib.done.has(String(q).toLowerCase());
      rows.push(`<button class="dl-ctx-i${done ? ' on' : ''}" data-dlq="${esc(q)}" role="menuitem">${done ? '✓ ' : '⬇ '}${esc(q)}${done ? '（已下载）' : ''}</button>`);
    }
    sub.innerHTML = `<div class="ctx-head">下载画质</div>` + rows.join('');
    sub.querySelectorAll('[data-dlq]').forEach(b => {
      b.onclick = e => {
        e.stopPropagation();
        const q = b.dataset.dlq;
        closeCardCtx();
        toast('正在加入下载队列…', 1800);
        api('/api/download/batch', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ codes: [info.code], items: [{ code: info.code, title: info.title }], quality: q }),
        }).then(d => {
          const dup = (d.duplicates || []).length;
          const bad = d.failed || [];
          if (dup) toast('这一档已经在下载库里了', 3600);
          else if (bad.length) toast('加入失败：' + (bad[0].reason || '未知原因'), 5200);
          else toast('已加入下载任务（' + (q || '最高画质') + '）', 3200);
          _dlLibAt = 0;
          // 立刻把这张卡片的左下角角标刷成「下载中」，别等手动刷新页面
          refreshDlLib().then(() => { applyDlMarks(); if (!dup && !bad.length) startDlMarkPoll(); });
        }).catch(err => toast('加入失败：' + err.message, 5200));
      };
    });
    placeCardCtxSub();
    return;
  }
  sub.innerHTML = `<div class="ctx-head">加入哪个清单</div>` + cardCtxListButtons();
  wireCardCtxListBtns(sub, info);
  const retry = sub.querySelector('[data-retry-lists]');
  if (retry) retry.onclick = e => {
    e.stopPropagation();
    if (!cardCtxInfo) return;
    cardCtxInfo.listsErr = '';
    cardCtxInfo.lists = undefined;
    fillCardCtxSub();
    paintCardCtx();
  };
  placeCardCtxSub();
}

function placeCardCtxSub() {
  const box = cardCtxEl;
  const sub = cardCtxSubEl;
  if (!box || !sub) return;
  const row = box.querySelector('[data-act="' + (cardCtxSubKind === 'download' ? 'download' : 'lists') + '"]');
  if (!row) return;
  const r = row.getBoundingClientRect();
  const mr = box.getBoundingClientRect();
  const sr = sub.getBoundingClientRect();
  // 默认贴在主菜单右缘外面；右边放不下就翻到左边，最后兜底夹进视口
  let left = mr.right + 2;
  if (left + sr.width > window.innerWidth - 6) left = mr.left - sr.width - 2;
  if (left < 6) left = Math.max(6, Math.min(r.right - 4, window.innerWidth - 6 - sr.width));
  let top = r.top - 6;
  if (top + sr.height > window.innerHeight - 6) top = Math.max(6, window.innerHeight - 6 - sr.height);
  if (top < 6) top = 6;
  sub.style.left = Math.round(left) + 'px';
  sub.style.top = Math.round(top) + 'px';
}

function openCardCtxSub(kind = 'lists') {
  cardCtxSubKind = kind;
  const box = cardCtxEl;
  if (!box) return;
  if (cardCtxSubTimer) { clearTimeout(cardCtxSubTimer); cardCtxSubTimer = 0; }
  if (!cardCtxSubEl) {
    const el = document.createElement('div');
    el.className = 'dl-ctx card-ctx ctx-sub';
    el.id = 'cardCtxSub';
    el.setAttribute('role', 'menu');
    document.body.appendChild(el);
    cardCtxSubEl = el;
    el.addEventListener('mouseenter', () => {
      if (cardCtxSubTimer) { clearTimeout(cardCtxSubTimer); cardCtxSubTimer = 0; }
    });
    el.addEventListener('mouseleave', subDelayClose);
  }
  fillCardCtxSub();
  if (kind === 'download' && cardCtxInfo && !cardCtxInfo.sources) {
    const code = cardCtxInfo.code;
    api('/api/video/' + code).then(v => {
      if (cardCtxInfo && cardCtxInfo.code === code) {
        cardCtxInfo.sources = (v && v.sources) || [];
        if (cardCtxSubEl && cardCtxSubKind === 'download') fillCardCtxSub();
      }
    }).catch(() => {});
  }
}

function cardCtxRow(act, label, opts = {}) {
  const { off = '', tip = '', cls = '', on = false } = opts;
  return `<button class="dl-ctx-i${on ? ' on' : ''}${cls ? ' ' + cls : ''}" data-act="${act}"`
    + ` role="menuitem"${off ? ' disabled' : ''}${tip ? ` title="${esc(tip)}"` : ''}>${label}</button>`;
}

// 主菜单。状态位先用「未勾选」渲染，paintCardCtx() 拿到接口结果后原地改文字，
// 不让「等两秒才知道自己收没收藏」这种事挡住右键。
function cardCtxHtml(st) {
  const lib = dlLibFor(st.code, st.title);
  const hasLocal = lib.done.size > 0;
  const rows = [
    cardCtxRow('play', '▶ 播放', { tip: '打开详情页（同左键点一下）' }),
  ];
  if (st.listId) {
    rows.push(cardCtxRow('list-remove', '🗑 从此清单移除（不删文件）',
      { tip: '只从当前这个清单里移出，本地文件、下载记录和标签都不动', cls: 'danger' }));
  }
  rows.push(
    '<div class="ctx-sep"></div>',
    cardCtxRow('save', '＋ 稍后观看', { tip: '存进本机的「稍后观看」；再点一下移出' }),
    cardCtxRow('fav', st.fav ? '★ 已收藏' : '☆ 收藏',
      { tip: '加进本机收藏（侧栏那颗星）；再点一下取消', on: !!st.fav }),
    cardCtxRow('like', '👍 赞', { tip: '给这一部投票' }),
    cardCtxRow('dislike', '👎 踩', { tip: '给这一部投反对票' }),
    cardCtxRow('lists', '📚 加入清单 ›', { tip: '鼠标放上去就展开清单；点一下也可以' }),
    '<div class="ctx-sep"></div>',
    cardCtxRow('download', '⬇ 下载（选画质） ›', { tip: '鼠标放上去选画质；最高一档排最前' }),
  );
  if (hasLocal) {
    rows.push(cardCtxRow('local', `▶ 本地播放 ${esc([...lib.done].filter(Boolean).map(k => String(k).toUpperCase())[0] || '')}`
      .trim(), { tip: '本机已经有这个文件，跳到下载页看这一条' }));
  }
  rows.push('<div class="ctx-sep"></div>');
  rows.push(cardCtxRow('site', '🌐 原界面', { tip: '在应用里打开这部片子的界面' }));
  rows.push(cardCtxRow('copy', '🔗 复制链接', { tip: '复制这一部的原始页面地址' }));
  return rows.join('');
}

function showCardCtx(code, title, ev, listId = '') {
  closeDlCtx();
  closeCardCtx();
  // 收藏是本机 records.json 里的 set，/api/actions 不管这一项；
  // 但卡片上那颗星自己知道（data-fav + on），直接读它。
  const star = [...view.querySelectorAll('[data-fav]')].find(b => b.dataset.fav === String(code));
  const listEl = listId ? document.getElementById('plTitle') : null;
  cardCtxInfo = { code: String(code), title: title || '', listId: String(listId || ''),
    listTitle: listEl ? listEl.textContent.trim() : '',
    fav: !!(star && star.classList.contains('on')) };
  const box = document.createElement('div');
  box.className = 'dl-ctx card-ctx';
  box.id = 'cardCtxBox';
  box.setAttribute('role', 'menu');
  box.innerHTML = `<div class="ctx-head">${esc(title || '视频 ' + code)}</div>` + cardCtxHtml(cardCtxInfo);
  document.body.appendChild(box);
  cardCtxEl = box;
  placeCardCtx(ev.clientX, ev.clientY);
  wireCardCtx();
  document.addEventListener('mousedown', cardCtxOutside, true);
  document.addEventListener('keydown', cardCtxKey, true);
  document.addEventListener('scroll', cardCtxScroll, true);
  window.addEventListener('blur', closeCardCtx);
  window.addEventListener('resize', closeCardCtx);
  // 状态（稍后观看 / 赞踩 / 收藏 / 本机有没有文件）异步补齐
  paintCardCtx();
  // 画质子菜单的档位提前预取，鼠标一放上去就有
  const ctxCode = cardCtxInfo.code;
  api('/api/video/' + ctxCode).then(v => {
    if (cardCtxInfo && cardCtxInfo.code === ctxCode) {
      cardCtxInfo.sources = (v && v.sources) || [];
      if (cardCtxSubEl && cardCtxSubKind === 'download') fillCardCtxSub();
    }
  }).catch(() => {});
}

function placeCardCtx(x, y) {
  const box = cardCtxEl;
  if (!box) return;
  const r = box.getBoundingClientRect();
  if (x + r.width > window.innerWidth - 6) x = Math.max(6, x - r.width);
  if (y + r.height > window.innerHeight - 6) y = Math.max(6, y - r.height);
  box.style.left = `${Math.round(x)}px`;
  box.style.top = `${Math.round(y)}px`;
}

function wireCardCtx() {
  const box = cardCtxEl;
  if (!box) return;
  box.querySelectorAll('[data-act]').forEach(btn => {
    btn.onclick = e => {
      e.stopPropagation();
      cardCtxAct(btn.dataset.act, btn);
    };
  });
  // 「加入清单」不点也能用：鼠标上去就展开，挪进子面板就留着
  const lrow = box.querySelector('[data-act="lists"]');
  if (lrow) lrow.addEventListener('mouseenter', () => openCardCtxSub('lists'));
  const drow = box.querySelector('[data-act="download"]');
  if (drow) drow.addEventListener('mouseenter', () => openCardCtxSub('download'));
  box.addEventListener('mouseleave', subDelayClose);
}

// 把接口结果写回菜单上的几行文字；菜单已经被关掉就什么都不做
async function paintCardCtx() {
  const box = cardCtxEl;
  const info = cardCtxInfo;
  if (!box || !info) return;
  const code = info.code;
  const set = (act, label, on) => {
    if (cardCtxEl !== box) return;
    const b = box.querySelector(`[data-act="${act}"]`);
    if (!b) return;
    if (label !== null) b.textContent = label;
    b.classList.toggle('on', !!on);
  };
  try {
    const a = await api(`/api/actions/${code}`);
    if (cardCtxEl !== box) return;
    const lists = a.playlists || [];
    const inSave = lists.some(p => p.id === 'save' && p.checked);
    set('save', inSave ? '✓ 已在稍后观看' : '＋ 稍后观看', inSave);
    set('like', a.liked ? '👍 已赞' : '👍 赞', a.liked);
    set('dislike', a.disliked ? '👎 已踩' : '👎 踩', a.disliked);
    cardCtxInfo.lists = lists;
    cardCtxInfo.listsErr = '';
    if (cardCtxSubEl) fillCardCtxSub();
  } catch (err) {
    // 站点没登录 / 网络不给：别把「没读到」说成「没有清单」，留个重试入口
    if (cardCtxEl === box && cardCtxInfo === info) {
      cardCtxInfo.listsErr = (err && err.message) ? String(err.message).slice(0, 80) : '读取失败';
      if (cardCtxSubEl) fillCardCtxSub();
    }
  }
  try {
    const v = await api('/api/video/' + code);
    if (cardCtxEl === box && cardCtxInfo) {
      cardCtxInfo.sources = v.sources || [];
      if (cardCtxSubEl && cardCtxSubKind === 'download') fillCardCtxSub();
    }
  } catch (_) {}
  try {
    await refreshDlLib();
    if (cardCtxEl !== box) return;
    const lib = dlLibFor(code, cardCtxInfo && cardCtxInfo.title);
    const hasLocal = lib.done.size > 0;
    const nowLocal = box.querySelector('[data-act="local"]');
    if (hasLocal && !nowLocal) {
      const btn = document.createElement('button');
      btn.className = 'dl-ctx-i';
      btn.dataset.act = 'local';
      const q = [...lib.done].filter(Boolean).map(k => String(k).toUpperCase())[0] || '本地';
      btn.textContent = `▶ 本地播放 ${q}`;
      const dl = box.querySelector('[data-act="download"]');
      if (dl) dl.insertAdjacentElement('afterend', btn);
      btn.onclick = e => { e.stopPropagation(); cardCtxAct('local', btn); };
    } else if (!hasLocal && nowLocal) {
      nowLocal.remove();
    }
  } catch (_) {}
}

async function cardCtxAct(act, btn) {
  const info = cardCtxInfo;
  if (!info) return;
  const code = info.code;
  if (act === 'list-remove') {
    const lid = info.listId;
    const listName = info.listTitle;
    closeCardCtx();
    if (!lid) { toast('没有认出当前清单，请重进清单后再试', 3600); return; }
    await removeFromOpenList(lid, code, listName);
    return;
  }
  if (act === 'lists') { openCardCtxSub('lists'); return; }
  if (act === 'download') { openCardCtxSub('download'); return; }
  if (act === 'play') { closeCardCtx(); openVideo(code); return; }
  if (act === 'site') { closeCardCtx(); openVideo(code); return; }
  if (act === 'copy') { closeCardCtx(); copyText(siteWatchUrl(code), '链接已复制'); return; }
  if (act === 'local') { closeCardCtx(); goDlForCode(code, info.title); return; }
  // 下面几个都是开关，动作完了就地改文字，不重开菜单
  const flip = (b, on, onTxt, offTxt) => {
    if (!b) return;
    b.classList.toggle('on', !!on);
    b.textContent = on ? onTxt : offTxt;
  };
  if (act === 'save' || act === 'fav' || act === 'like' || act === 'dislike') btn.disabled = true;
  try {
    if (act === 'save') {
      const on = !btn.classList.contains('on');
      const d = await api(`/api/save/${code}?list_id=save&checked=${on}`, { method: 'POST' });
      if (!d.ok) throw new Error('站点没确认');
      const real = !!d.checked;
      flip(btn, real, '✓ 已在稍后观看', '＋ 稍后观看');
      if (cardCtxInfo.lists) {
        const row = cardCtxInfo.lists.find(p => p.id === 'save');
        if (row) row.checked = real;
      }
      toast(real ? '已加入稍后观看' : '已移出稍后观看', 2200);
    } else if (act === 'fav') {
      const d = await api(`/api/favorite/${code}`, { method: 'POST' });
      if (cardCtxInfo) cardCtxInfo.fav = !!d.favorite;
      flip(btn, d.favorite, '★ 已收藏', '☆ 收藏');
      // 卡片上那颗星跟着变色，别让菜单和卡片说法不一致
      view.querySelectorAll(`[data-fav="${CSS.escape(code)}"]`).forEach(s => s.classList.toggle('on', !!d.favorite));
      toast(d.favorite ? '已收藏' : '已取消收藏', 2000);
    } else if (act === 'like') {
      const on = !btn.classList.contains('on');
      await api(`/api/like/${code}?positive=true`, { method: 'POST' });
      flip(btn, on, '👍 已赞', '👍 赞');
      const dj = cardCtxEl && cardCtxEl.querySelector('[data-act="dislike"]');
      if (on) flip(dj, false, '👎 已踩', '👎 踩');
    } else if (act === 'dislike') {
      const on = !btn.classList.contains('on');
      await api(`/api/like/${code}?positive=false`, { method: 'POST' });
      flip(btn, on, '👎 已踩', '👎 踩');
      const lk = cardCtxEl && cardCtxEl.querySelector('[data-act="like"]');
      if (on) flip(lk, false, '👍 已赞', '👍 赞');
    }
  } catch (e) {
    toast('操作失败：' + e.message, 4200);
  } finally {
    if (btn) btn.disabled = false;
  }
}

// 全局右键委托：卡片（.card）、清单列表行（.pl-row）、批量选择格子（.pl-item）
// 都在里面；下载页那几种有自己的菜单，命中就放行给它们。
document.addEventListener('contextmenu', ev => {
  const t = ev.target;
  if (!t || !t.closest) return;
  if (t.closest('input, textarea, [contenteditable="true"]')) return;
  if (t.closest('.dl-card, .dlq-row, .dl-row, .dl-ctx, .stage, .pc')) return;
  const tile = t.closest('.dl-tile[data-tile]');
  if (tile) {
    ev.preventDefault();
    ev.stopPropagation();
    showTileCtx(tile.dataset.tile, ev);
    return;
  }
  const pl = t.closest('.pl-card[data-list], .pls-row[data-list]');
  if (pl) {
    ev.preventDefault();
    ev.stopPropagation();
    showListCtx(pl, ev);
    return;
  }
  const hit = t.closest('.card[data-code], .pl-row[data-code], .pl-item[data-code]');
  if (!hit) return;
  const code = hit.dataset.code;
  if (!code) return;
  ev.preventDefault();
  ev.stopPropagation();
  const titleEl = hit.querySelector('.card-title, .pl-row-title');
  const inList = hit.closest('[data-pl-open]');
  showCardCtx(code, titleEl ? titleEl.textContent.trim() : (hit.dataset.title || ''), ev,
    inList ? inList.dataset.plOpen : '');
}, true);

// 播放清单方块/行右键：同样用深色菜单，不弹浏览器的存图菜单
function showListCtx(pl, ev) {
  closeDlCtx();
  const name = (pl.querySelector('[data-pl-title]') || {}).textContent || pl.dataset.list;
  const rows = [
    ['open', '▶ 打开清单'],
    ['rename', '✎ 改名'],
    ['share', '📤 分享导出'],
    ['copy', '🔗 复制清单名'],
  ];
  const localList = pl.dataset.local === '1';
  if (localList) rows.push(['delete', '🗑 删除清单（不删文件）', 'danger']);
  const box = document.createElement('div');
  box.className = 'dl-ctx card-ctx';
  box.setAttribute('role', 'menu');
  box.innerHTML = `<div class="ctx-head">${esc(name)}</div>` + rows.map(([act, text, cls]) =>
    (act === 'delete' ? '<div class="ctx-sep"></div>' : '')
    + `<button class="dl-ctx-i${cls ? ' ' + cls : ''}" data-act="${act}" role="menuitem">${esc(text)}</button>`
  ).join('');
  document.body.appendChild(box);
  dlCtxEl = box;
  const r = box.getBoundingClientRect();
  let x = ev.clientX, y = ev.clientY;
  if (x + r.width > window.innerWidth - 6) x = Math.max(6, x - r.width);
  if (y + r.height > window.innerHeight - 6) y = Math.max(6, y - r.height);
  box.style.left = Math.round(x) + 'px';
  box.style.top = Math.round(y) + 'px';
  box.querySelectorAll('[data-act]').forEach(btn => {
    btn.onclick = e => {
      e.stopPropagation();
      const act = btn.dataset.act;
      closeDlCtx();
      if (act === 'copy') {
        (navigator.clipboard ? navigator.clipboard.writeText(name) : Promise.resolve()).then(() => toast('已复制：' + name)).catch(() => {});
        return;
      }
      if (act === 'delete') {
        if (pl.dataset.local !== '1') return;
        const lid = String(pl.dataset.list || '');
        askConfirm({
          title: `删除清单「${name}」？`,
          body: '只删除这个清单本身，不会删除里面的影片、下载记录或任何本地文件。',
          okText: '删除清单', cancelText: '先留着', danger: true,
        }).then(async ok => {
          if (!ok) return;
          try {
            const d = await api(`/api/playlist/${encodeURIComponent(lid)}/delete`, { method: 'POST' });
            if (!d || !d.ok) throw new Error((d && d.detail) || '服务端没有确认');
            try {
              const mine = JSON.parse(localStorage.getItem('myPls_v1') || '[]');
              if (Array.isArray(mine)) {
                localStorage.setItem('myPls_v1', JSON.stringify(mine.filter(x => String(x.id) !== lid)));
              }
            } catch (e) {}
            _plsCache = { page: 0, d: null };
            _plCache = { id: '', d: null };
            await showPlaylists(1, true);
            toast(`已删除清单「${name}」，里面的影片和本地文件都还在`, 5200);
          } catch (err) { toast('删除失败：' + apiErr(err), 5000); }
        });
        return;
      }
      const b = pl.querySelector(act === 'rename' ? '[data-ren-list]' : act === 'share' ? '[data-share-list]' : '[data-pl-title]');
      if (b) b.click();
    };
  });
  document.addEventListener('mousedown', dlCtxOutside, true);
  document.addEventListener('keydown', dlCtxKey, true);
  document.addEventListener('scroll', closeDlCtx, true);
  window.addEventListener('blur', closeDlCtx);
  window.addEventListener('resize', closeDlCtx);
}

// 合集方块右键：跟影片右键同款深色菜单，不再弹浏览器的「将图像另存为」
function showTileCtx(key, ev) {
  closeDlCtx();
  const tile = [...view.querySelectorAll('.dl-tile[data-tile]')].find(x => x.dataset.tile === key);
  const label = gFolderShort(key) || gFolder(key) || '未归类';
  const rows = [
    ['play', '▶ 播放全部', '从这个合集第一条开始连着播'],
    ['folder', '📂 打开文件夹', '在资源管理器里打开这个合集的目录'],
    ['rename', '✎ 改名', '给这个合集改名（文件夹一起改）'],
  ];
  if ((state.covers || {})[key]) rows.push(['cover', '↺ 恢复自动封面', '用组里第一个有封面的']);
  rows.push(['copy', '🔗 复制合集名', '']);
  const box = document.createElement('div');
  box.className = 'dl-ctx card-ctx';
  box.setAttribute('role', 'menu');
  box.innerHTML = `<div class="ctx-head">${esc(label)}</div>` + rows.map(([act, text, tip]) =>
    `<button class="dl-ctx-i" data-act="${act}" role="menuitem"${tip ? ` title="${esc(tip)}"` : ''}>${esc(text)}</button>`
  ).join('');
  document.body.appendChild(box);
  dlCtxEl = box;
  const r = box.getBoundingClientRect();
  let x = ev.clientX, y = ev.clientY;
  if (x + r.width > window.innerWidth - 6) x = Math.max(6, x - r.width);
  if (y + r.height > window.innerHeight - 6) y = Math.max(6, y - r.height);
  box.style.left = Math.round(x) + 'px';
  box.style.top = Math.round(y) + 'px';
  box.querySelectorAll('[data-act]').forEach(btn => {
    btn.onclick = e => {
      e.stopPropagation();
      const act = btn.dataset.act;
      closeDlCtx();
      if (act === 'copy') {
        (navigator.clipboard ? navigator.clipboard.writeText(label) : Promise.resolve()).then(() => toast('已复制：' + label)).catch(() => {});
        return;
      }
      const sel = act === 'play' ? '[data-play-tile]' : act === 'folder' ? '[data-folder-of]'
        : act === 'rename' ? '[data-ren-group]' : '[data-cover-reset]';
      const b = tile && tile.querySelector(sel);
      if (b) b.click();
    };
  });
  document.addEventListener('mousedown', dlCtxOutside, true);
  document.addEventListener('keydown', dlCtxKey, true);
  document.addEventListener('scroll', closeDlCtx, true);
  window.addEventListener('blur', closeDlCtx);
  window.addEventListener('resize', closeDlCtx);
}

function showDlCtx(rec, ev) {
  closeDlCtx();
  const busy = typeof rec.status === 'string'
    && (rec.status.startsWith('downloading') || rec.status === 'queued' || rec.status === 'paused');
  const ready = !!rec.exists && !busy;
  const st = dlTaskState(rec);
  const busyAll = st.live || st.queued || st.paused;
  const items = [
    ['play', `▶ 播放`, !ready],
    ['tags', `🏷 标签`, false, '查看 / 添加 / 删除这个视频的标签'],
    ['site', `🌐 原界面`, !rec.code, '打开这部影片的详情页'],
    ['folder', `📂 文件夹`, false, '打开所在文件夹'],
    ['open', `打开`, !ready, '用系统默认播放器打开'],
    ['copy', `复制路径`, false],
  ];
  if (busyAll) {
    // 在下的才需要暂停 / 继续 / 取消；已完成的那三个键点了全是同一个删除，别摆出来
    items.push(['pause', `⏸ 暂停`, !(st.live || st.queued), '暂停这条，已下的分片留着']);
    items.push(['resume', `▶ ${st.failed ? '重下' : '继续'}`, !(st.paused || st.failed), '接着下']);
    items.push(['cancel', `✕ 取消下载`, false, '取消这条下载，已下的分片一起删掉']);
  } else {
    items.push(['del', `🗑 删除文件`, false, '把这个视频文件和下载记录一起删掉']);
  }
  const box = document.createElement('div');
  box.className = 'dl-ctx';
  box.setAttribute('role', 'menu');
  box.innerHTML = items.map(([act, label, off, tip]) =>
    `<button class="dl-ctx-i${act === 'del' ? ' danger' : ''}" data-act="${act}" role="menuitem"${
      off ? ' disabled' : ''}${tip ? ` title="${esc(tip)}"` : ''}>${esc(label)}</button>`
  ).join('');
  document.body.appendChild(box);
  dlCtxEl = box;

  // 贴着鼠标弹，右/下越界就翻到另一侧
  const r = box.getBoundingClientRect();
  let x = ev.clientX;
  let y = ev.clientY;
  if (x + r.width > window.innerWidth - 6) x = Math.max(6, x - r.width);
  if (y + r.height > window.innerHeight - 6) y = Math.max(6, y - r.height);
  box.style.left = `${Math.round(x)}px`;
  box.style.top = `${Math.round(y)}px`;

  box.querySelectorAll('[data-act]').forEach(btn => {
    btn.onclick = e => {
      e.stopPropagation();
      dlCtxAct(btn.dataset.act, rec, btn);
    };
  });
  document.addEventListener('mousedown', dlCtxOutside, true);
  document.addEventListener('keydown', dlCtxKey, true);
  document.addEventListener('scroll', closeDlCtx, true);
  window.addEventListener('blur', closeDlCtx);
  window.addEventListener('resize', closeDlCtx);
}

// 暂停 / 继续 / 取消：所有视图共用。cancel 在非活跃任务上等于「删记录 + 删文件」，
// 所以先问一句，别让人一键把片子删了。
async function dlTaskAct(act, rec, btn) {
  const st = dlTaskState(rec);
  const busy = st.live || st.queued || st.paused;
  if (act === 'cancel') {
    const ok = await askConfirm({
      title: busy ? '取消这条下载？' : '移除这条记录？',
      body: busy
        ? `已经下好的部分会被删掉。<br><b>${esc(rec.title || rec.name || rec.path)}</b>`
        : `这条已经下完了，点确定会把记录和磁盘上的文件一起删掉。<br><b>${esc(rec.title || rec.name || rec.path)}</b>`,
      okText: busy ? '取消下载' : '删除文件',
      cancelText: busy ? '继续下' : '先不动',
      danger: true, anchor: btn || undefined,
    });
    if (!ok) return false;
  }
  if (btn) btn.disabled = true;
  const ep = act === 'pause' ? '/api/downloads/pause'
    : act === 'resume' ? '/api/downloads/resume' : '/api/downloads/cancel';
  try {
    const r = await api(ep, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: rec.path }),
    });
    if (r && r.ok === false) toast(r.why || '这条现在动不了');
    dlqSig = ''; dlSig = '';
    await renderDownloads();
    return true;
  } catch (e) {
    toast(e.message);
    if (btn) btn.disabled = false;
    return false;
  }
}

async function dlCtxAct(act, rec, btn) {
  const post = (url, body) => api(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (act === 'play') { closeDlCtx(); playLocal(rec); return; }
  if (act === 'tags') {
    closeDlCtx();
    const after = (window.__soloPath === rec.path && typeof window.__refreshSoloTags === 'function')
      ? window.__refreshSoloTags : null;
    openDlTagPop(rec, btn, after);
    return;
  }
  if (act === 'site') {
    closeDlCtx();
    if (rec.code) openVideo(rec.code); else toast('这条下载没有记录影片编号');
    return;
  }
  if (act === 'folder') {
    closeDlCtx();
    try { await post('/api/open-folder', { path: rec.path }); } catch (e) { toast(e.message); }
    return;
  }
  if (act === 'open') {
    closeDlCtx();
    try { await post('/api/open-file', { path: rec.path }); } catch (e) { toast(e.message); }
    return;
  }
  if (act === 'copy') {
    closeDlCtx();
    copyText(rec.path, '路径已复制');
    return;
  }
  if (act === 'pause' || act === 'resume' || act === 'cancel') {
    closeDlCtx();
    await dlTaskAct(act, rec, null);
    return;
  }
  if (act === 'del') {
    // 跟列表视图一样两段式确认：先变「确认删除？」，3.2 秒内再点才真删
    if (btn.dataset.armed !== '1') {
      btn.dataset.armed = '1';
      btn.textContent = '确认删除？';
      btn.classList.add('armed');
      setTimeout(() => {
        if (btn.dataset.armed === '1' && btn.isConnected) {
          btn.dataset.armed = '';
          btn.textContent = '删除';
          btn.classList.remove('armed');
        }
      }, 3200);
      return;
    }
    btn.textContent = '删除中…';
    try {
      releasePlayerFile(); await post('/api/downloads/delete', { path: rec.path });
      closeDlCtx();
      toast('已删除');
      renderDownloads();
    } catch (e) {
      btn.textContent = '删除';
      btn.dataset.armed = '';
      toast('删除失败：' + e.message, 5000);
    }
  }
}

// 下钻到某个合集后，「方块」视图里每个文件一张方块
function fileTileHtml(x, flat = false) {
  const cover = x.cover
    ? `<img loading="lazy" src="${esc(imgSrc(x.cover))}" alt="" onerror="this.style.display='none';this.parentElement.classList.add('noimg')" />`
    : `<span class="dl-tile-ph">🎬</span>`;
  const busy = typeof x.status === 'string' && (x.status.startsWith('downloading') || x.status === 'queued' || x.status === 'paused');
  const picked = (state.covers || {})[gkey(x)] === x.path;
  const sub = [x.exists ? sizeText(x.size || 0) : '未就绪', busy ? (x.pct ? `${x.pct.toFixed(0)}%` : '下载中') : '', flat ? `📁 ${gFolder(gkey(x))}` : ''].filter(Boolean).join(' · ');
  return `<div class="dl-tile dl-file${picked ? ' picked' : ''}" data-file="${esc(x.path)}" title="${esc(x.title || x.name || '')}">
    <div class="dl-tile-thumb">
      ${busy ? '' : `<button class="dl-tile-tagbtn" data-act="tags" title="打标签">🏷</button>`}
      ${dlSelBox(x)}
      ${cover}
      ${busy ? '<i class="dl-tile-busy"></i>' : ''}
      ${x.quality ? `<i class="dl-tile-kind">${esc(x.quality)}</i>` : ''}
      ${picked ? '<i class="dl-covertag">封面</i>' : ''}
      ${x.exists && !busy ? `<button class="dl-coverbtn${picked ? ' on' : ''}" data-cover-path="${esc(x.path)}" title="${picked ? '这张是这个合集的封面，点一下恢复自动' : '设为这个合集的封面'}">${picked ? '★' : '🖼'}</button>` : ''}
    </div>
    <div class="dl-tile-name" title="${esc(x.title || x.name || '')}">${esc(x.title || x.name || '')}${x.quality ? ` <i class="dl-qtag">${esc(dlQcn(x.quality))}</i>` : ''}
      ${x.exists && !busy ? `<button class="dl-pen" data-ren="${esc(x.path)}" data-ren-cur="${esc(x.title || x.name)}" title="给这个视频改名（磁盘文件一起改）">✎</button>` : ''}
    </div>
    <div class="dl-tile-sub">${esc(sub)}</div>
  </div>`;
}

function dlqRowHtml(x) {
  const live = typeof x.status === 'string' && x.status.startsWith('downloading');
  const paused = x.status === 'paused';
  const pct = (live || paused) ? Math.max(0, Math.min(100, x.pct || 0)) : 0;
  const bits = [x.quality, x.genre, x.author && x.author !== '未归类' ? `👤 ${x.author}` : ''].filter(Boolean);
  const cs = x.cover ? esc(imgSrc(x.cover)) : '';
  const thumb = cs
    ? `<img src="${cs}" alt="" loading="lazy" onerror="this.style.display='none';this.parentElement.classList.add('noimg')">`
    : '<i class="dlq-ph">🎬</i>';
  const bar = (live || paused)
    ? `<div class="dlq-bar${paused ? ' paused' : ''}"><i style="width:${pct || 1}%"></i></div>`
    : '<div class="dlq-bar idle"></div>';
  const fragTxt = (live || paused) && Array.isArray(x.frag) ? ` · 片段 ${x.frag[0]}/${x.frag[1]}` : '';
  const sizeLine = (live || paused) && x.total ? ` · ${sizeText(x.written || 0)} / ${sizeText(x.total)}${fragTxt}` : fragTxt;
  const right = live
    ? `<b>${x.pct ? `${x.pct.toFixed(1)}%` : '…'}</b><span>${
      [fmtSpeed(x.speed), fmtEta(x.eta) ? `剩 ${fmtEta(x.eta)}` : ''].filter(Boolean).join(' · ') || (x.stage === 'merge' ? '拼接中…' : '连接中')}</span>`
    : paused
      ? `<b class="pause">暂停</b><span>${x.pct ? `${x.pct.toFixed(1)}%` : '等继续'}</span>`
      : `<b class="wait">排队</b><span>第 ${x.queue || 1} 位</span>`;
  const acts = `<div class="dlq-acts">
      ${live || x.status === 'queued' ? `<button class="mini${live ? ' on' : ''}" data-act="pause" title="暂停这条，已下的分片留着">⏸</button>` : ''}
      ${paused ? `<button class="mini on" data-act="resume" title="接着下（已下的分片接着用）">▶</button>` : ''}
      <button class="mini" data-act="cancel" title="${live || paused ? '取消这条下载' : '从列表里删掉这条记录'}">✕</button>
      <button class="mini" data-act="folder" title="打开所在文件夹">📂</button>
    </div>`;
  return `<article class="dlq-row${live ? ' live' : paused ? ' paused' : ' que'}" data-path="${esc(x.path)}">
    <div class="dlq-thumb">${thumb}</div>
    <div class="dlq-main">
      <div class="dlq-title">${esc(x.title || x.name || '')}${x.quality ? `<i class="dl-qtag">${esc(dlQcn(x.quality))}</i>` : ''}</div>
      <div class="dlq-meta">${esc(bits.join(' · '))}${sizeLine}</div>
      ${bar}
    </div>
    <div class="dlq-num">${right}</div>
    ${acts}
  </article>`;
}

// 队列的「方块」视图：一张任务一个方块，进度条压在方块底下
function dlqTileHtml(x) {
  const live = typeof x.status === 'string' && x.status.startsWith('downloading');
  const paused = x.status === 'paused';
  const pct = (live || paused) ? Math.max(0, Math.min(100, x.pct || 0)) : 0;
  const cs = x.cover ? esc(imgSrc(x.cover)) : '';
  const thumb = cs
    ? `<img src="${cs}" alt="" loading="lazy" onerror="this.style.display='none';this.parentElement.classList.add('noimg')">`
    : '<i class="dlq-ph">🎬</i>';
  const sizeLine = (live || paused) && x.total ? ` · ${sizeText(x.written || 0)} / ${sizeText(x.total)}` : '';
  const fragTxt = (live || paused) && Array.isArray(x.frag) ? `片段 ${x.frag[0]}/${x.frag[1]}` : '';
  const spd = live
    ? [fmtSpeed(x.speed), fmtEta(x.eta) ? `剩 ${fmtEta(x.eta)}` : '', fragTxt].filter(Boolean).join(' · ') || (x.stage === 'merge' ? '拼接中…' : '连接中')
    : paused ? (x.pct ? `已下 ${x.pct.toFixed(1)}%` : (fragTxt || '等继续')) : `第 ${x.queue || 1} 位`;
  return `<article class="dlq-tile${live ? ' live' : paused ? ' paused' : ' que'}" data-path="${esc(x.path)}" title="${esc(x.title || x.name || '')}\n${esc(spd)}">
    <div class="dlq-tile-thumb">
      ${thumb}
      ${x.quality ? `<i class="dlq-tile-kind">${esc(x.quality)}</i>` : ''}
      ${live ? '' : `<i class="dlq-tile-que">${paused ? '暂停' : '排队'}</i>`}
      <div class="dlq-tile-acts">
        ${live || x.status === 'queued' ? `<button class="mini${live ? ' on' : ''}" data-act="pause" title="暂停这条">⏸</button>` : ''}
        ${paused ? `<button class="mini on" data-act="resume" title="接着下">▶</button>` : ''}
        <button class="mini" data-act="cancel" title="${live || paused ? '取消这条下载' : '删掉这条记录'}">✕</button>
        <button class="mini" data-act="folder" title="打开所在文件夹">📂</button>
      </div>
    </div>
    <div class="dlq-tile-bar${paused ? ' paused' : ''}"><i style="width:${(live || paused) ? (pct || 1) : 0}%"></i></div>
    <div class="dlq-tile-name">${esc(x.title || x.name || '')}</div>
    <div class="dlq-tile-num">${live
      ? `<b>${x.pct ? `${x.pct.toFixed(1)}%` : '…'}</b><span>${esc(spd)}</span>`
      : paused
        ? `<b class="pause">暂停</b><span>${esc(spd)}</span>`
        : `<b class="wait">排队</b><span>${esc(spd)}</span>`}</div>
    <div class="dlq-tile-meta">${esc(sizeLine.replace(/^ · /, ''))}</div>
  </article>`;
}

// 下载页面顶部的队列区：只换这一块的内容，不动整页（1.2 秒一刷，重绘会让进度条和 hover 闪）
// 队列排序：正在下的排最前，其次暂停，最后排队（序号小的先下）。
// 首次重画和 1.2 秒一次的就地刷新都要用它；以前刷新那处直接吃 API 原始顺序
// （排队倒序、下载中沉底），把刚排好的顺序冲掉，看着就是「下载中的沉到下面、第 55 位在最上面」。
function dlqSortItems(list) {
  const rank = x => (typeof x.status === 'string' && x.status.startsWith('downloading') ? 0
    : x.status === 'paused' ? 1 : 2);
  return [...list].sort((a, b) => rank(a) - rank(b) || (a.queue || 0) - (b.queue || 0));
}

async function refreshDlQueue(d) {
  // 队列只列本页 scope 的任务：链接下载页别显示站内下载，反之亦然
  const inScope = x => (state.dlScope === 'link'
    ? (x.genre || '').trim() === '链接下载'
    : (x.genre || '').trim() !== '链接下载');
  const all = (d.items || []).filter(inScope);
  const busy = all.filter(x => typeof x.status === 'string'
    && (x.status.startsWith('downloading') || x.status === 'queued' || x.status === 'paused'));
  // 标题旁的常驻胶囊跟着一起刷
  const chip = document.getElementById('dlLiveChip');
  if (chip) {
    const liveN = all.filter(x => typeof x.status === 'string' && x.status.startsWith('downloading')).length;
    const pauseN = all.filter(x => x.status === 'paused').length;
    chip.classList.toggle('on', busy.length > 0);
    chip.innerHTML = `<i></i>${busy.length ? `下载中 ${liveN}${pauseN ? ` · 暂停 ${pauseN}` : ''} · 排队 ${d.queue || 0}` : '下载中 0'}`;
    chip.title = busy.length ? '点一下跳到下面的队列' : '现在没有在下载的任务';
  }
  const box = document.getElementById('dlqInline');
  if (!box) return;
  const items = dlqSortItems(busy);
  const sec = document.getElementById('dlqSec');
  if (!items.length) { if (sec) sec.remove(); box.remove(); return; }
  // 收起状态下也要把抬头上的数字刷新一遍
  const sum = document.getElementById('dlqSum');
  if (sum) sum.innerHTML = dlqSumHtml(d, all);
  // 只认「队列里有哪些任务、各自什么阶段、排队第几」：进度和速度由 refreshDlDyn 就地改，
  // 塞进签名就会每 1.2 秒整块重画一次队列区，进度条闪、鼠标 hover 也会被冲断。
  const sig = JSON.stringify([queueIsTiles(), items.map(x => {
    const s = typeof x.status === 'string' ? x.status : '';
    return [x.path, s.startsWith('downloading') ? 'downloading' : s, s === 'queued' ? (x.queue || 0) : 0];
  })]);
  if (sig === dlqSig && box.querySelector('.dlq-row, .dlq-tile')) return;
  dlqSig = sig;
  box.innerHTML = items.map(queueIsTiles() ? dlqTileHtml : dlqRowHtml).join('');
  bindDlqRows(box);
}

// 队列抬头那行统计：正在下载 / 暂停 / 排队，三种都可能是 0
function dlqSumHtml(d, all) {
  const liveN = all.filter(x => typeof x.status === 'string' && x.status.startsWith('downloading')).length;
  const pauseN = all.filter(x => x.status === 'paused').length;
  const waitN = d.queue || 0;
  const bits = [`正在下载 ${liveN}`];
  if (pauseN) bits.push(`暂停 ${pauseN}`);
  bits.push(`排队 ${waitN}`);
  const c = parseInt((d && d.conc) || 0, 10);
  if (c > 0) bits.push(`同时 ${c} 部`);
  return `<i class="dlq-dot"></i>${bits.join(' · ')}`;
}

function bindDlqRows(scope) {
  (scope || document).querySelectorAll('.dlq-folder, .dlq-acts button, .dlq-tile-acts button').forEach(b => {
    if (b.dataset.bound) return;
    b.dataset.bound = '1';
    b.onclick = async ev => {
      ev.stopPropagation();
      const row = b.closest('.dlq-row, .dlq-tile');
      const path = row ? row.dataset.path : '';
      const act = b.dataset.act || 'folder';
      if (!path) return;
      if (act === 'folder') {
        api('/api/open-folder', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path }),
        }).catch(() => {});
        return;
      }
      if (act === 'cancel') {
        const ok = await askConfirm({
          title: '取消这条下载？',
          body: `已经下好的部分会被删掉。<br><b>${esc((row.querySelector('.dlq-title, .dlq-tile-name') || {}).textContent || '这条')}</b>`,
          okText: '取消下载', cancelText: '继续下', danger: true, anchor: b,
        });
        if (!ok) return;
      }
      b.disabled = true;
      const ep = act === 'pause' ? '/api/downloads/pause'
        : act === 'resume' ? '/api/downloads/resume' : '/api/downloads/cancel';
      try {
        await api(ep, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ path }) });
        dlqSig = ''; dlSig = '';
        await renderDownloads();
      } catch (e) {
        toast(e.message);
        b.disabled = false;
      }
    };
  });
}

// 结构签名：只认「会影响这一屏怎么排」的字段（任务在不在、阶段、成败、排队序号……）。
// 进度（pct / written / frag / speed）不算结构：下载中每 1.2 秒都会变，
// 以前把它们也塞进签名，导致每次轮询都整页重画，正在粘贴的链接框被新节点冲掉、焦点也没了。
function dlStructSig(items) {
  return JSON.stringify(items.map(x => {
    const s = typeof x.status === 'string' ? x.status : '';
    // 分片全下完、正在拼成品（stage='merge'）要变一次：那一段界面从「99% 连接中」跳成「拼接中…」
    const phase = s.startsWith('downloading')
      ? 'downloading' + (x.stage ? ':' + x.stage : '')
      : s;
    // 封面也算结构：下载中是空（占位块），下完换成带 v= 版本号的抽帧地址，
    // 这一下必须整页重画，灰块才会换成真图（v526）。
    return [x.path, phase, !!x.exists, x.cover || '', phase === 'paused' ? (x.resumed ? 'r' : '') : '',
      phase === 'failed' ? (x.error || '') : '', phase === 'queued' ? (x.queue || 0) : 0];
  }));
}

// 页面这一屏用哪些任务（renderDownloads 和 refreshDlDyn 必须用同一份，不然签名永远对不上）
function dlScopeItems(d) {
  const scope = state.dlScope === 'link' ? 'link' : 'all';
  const allItems = d.items || [];
  const linkItems = allItems.filter(x => (x.genre || '').trim() === '链接下载');
  const localItems = (d.local_colls || []).reduce((acc, c) => acc.concat(c.items || []), []);
  const items = scope === 'link' ? linkItems.concat(localItems) : allItems.filter(x => (x.genre || '').trim() !== '链接下载');
  return { scope, allItems, linkItems, localItems, items };
}

// 有任务在跑时的轻量刷新：结构没变就只更新进度条，结构变了才整页重画
async function refreshDlDyn() {
  if (!document.querySelector('.dl-top')) { if (dlTimer) { clearInterval(dlTimer); dlTimer = null; } return; }
  let d;
  try { d = await api('/api/downloads'); } catch (e) { return; }
  const { items } = dlScopeItems(d);
  // 结构签名只含任务集合 / 阶段 / 成败：进度怎样涨都不触发整页重画（见 dlStructSig）
  const sig = dlStructSig(items);
  if (sig !== dlSig) {
    dlSig = sig;
    // 标签合集这一页跟下载进度没关系：以前有任务在跑就每 1.2 秒整页重画一次，
    // 分组条的横向滚动、正在填的合集名、刚展开的面板全被冲掉。这里只改页签上的数字
    if (state.dlPage === 'tagcoll') {
      const busyOf2 = x => typeof x.status === 'string'
        && (x.status.startsWith('downloading') || x.status === 'queued' || x.status === 'paused');
      const dEl = document.querySelector('[data-dlpage="done"] small');
      const bEl = document.querySelector('[data-dlpage="busy"] small');
      if (dEl) dEl.textContent = items.filter(x => x.status === 'done').length;
      if (bEl) bEl.textContent = items.filter(busyOf2).length;
      await refreshDlQueue(d);
      return;
    }
    renderDownloads(d);   // 刚拉到的最新数据直接画，别再吃一次缓存
    return;
  }
  dlSig = sig;
  await refreshDlQueue(d);
  // 卡片上的进度条 / 百分比 / 状态字就近更新，不重画整页
  items.forEach(x => {
    if (!(typeof x.status === 'string' && x.status.startsWith('downloading'))) return;
    const escPath = CSS.escape(x.path);
    const card = document.querySelector(`.dl-card[data-path="${escPath}"]`);
    if (card) {
      const bar = card.querySelector('.dl-bar i');
      if (bar) bar.style.width = (x.pct || 35) + '%';
      const meta = card.querySelector('.dl-meta');
      if (meta) meta.textContent = [sizeText(x.size), dlStatusText(x), x.genre].filter(Boolean).join(' · ');
      const rmeta = card.querySelector('.dl-row-meta');
      if (rmeta) rmeta.textContent = [sizeText(x.size), dlStatusText(x), x.genre,
        state.dlFlat ? `📁 ${gFolder(gkey(x))}` : ''].filter(Boolean).join(' · ');
    }
    const fTile = document.querySelector(`.dl-tile[data-file="${escPath}"] .dl-tile-sub`);
    if (fTile) fTile.textContent = [x.exists ? sizeText(x.size || 0) : '未就绪', x.pct ? `${x.pct.toFixed(0)}%` : '下载中',
      state.dlFlat ? `📁 ${gFolder(gkey(x))}` : ''].filter(Boolean).join(' · ');
  });
  // 队列区就地更新：进度条宽度、百分比、已下字节数、速度——别整块重画（闪烁）
  items.forEach(x => {
    const live = typeof x.status === 'string' && x.status.startsWith('downloading');
    const paused = x.status === 'paused';
    if (!live && !paused) return;
    const row = document.querySelector(`.dlq-row[data-path="${CSS.escape(x.path)}"], .dlq-tile[data-path="${CSS.escape(x.path)}"]`);
    if (!row) return;
    const pct = Math.max(0, Math.min(100, x.pct || 0));
    const bar = row.querySelector('.dlq-bar i');
    if (bar) bar.style.width = (pct || 1) + '%';
    const num = row.querySelector('.dlq-num b');
    if (num) num.textContent = live ? (pct ? pct.toFixed(1) + '%' : '…') : '暂停';
    // 暂停时右侧小字显示「已下 x%」，方块视图是「x%」；这里一起改，免得停在暂停那一刻的数字
    if (paused) {
      const sp0 = row.querySelector('.dlq-num span');
      if (sp0) sp0.textContent = pct ? `已下 ${pct.toFixed(1)}%` : (sp0.textContent || '等继续');
      const meta0 = row.querySelector('.dlq-tile-meta');
      if (meta0 && x.total) meta0.textContent = `${sizeText(x.written || 0)} / ${sizeText(x.total)}`;
    }
    const meta = row.querySelector('.dlq-meta');
    if (meta && (x.total || Array.isArray(x.frag))) {
      const base = meta.textContent.split(' · ')[0] || '';
      const fragTxt = Array.isArray(x.frag) ? ` · 片段 ${x.frag[0]}/${x.frag[1]}` : '';
      meta.textContent = x.total
        ? `${base} · ${sizeText(x.written || 0)} / ${sizeText(x.total)}${fragTxt}`
        : `${base}${fragTxt}`;
    }
    const spd = row.querySelector('.dlq-num span');
    if (spd && live) spd.textContent = [fmtSpeed(x.speed),
      fmtEta(x.eta) ? `剩 ${fmtEta(x.eta)}` : ''].filter(Boolean).join(' · ') || (x.stage === 'merge' ? '拼接中…' : '连接中');
  });
}

async function showQueue() {
  state.dlPage = 'busy';
  state.dlMultiOnly = false;
  state._dlMultiSaved = null;
  showDownloads(undefined, undefined, true);
}

// 「＃2」「第2集」这类序号从标题里剥掉，用来给一个系列取共同的基础名
function baseTitle(t) {
  let s = String(t || '');
  s = s.replace(/\s*[＃#]\s*[0-9０-９]+\s*/g, ' ');
  s = s.replace(/\s*第\s*[0-9０-９一二三四五六七八九十百零两]+\s*[集話话季期章回部]\s*/g, ' ');
  s = s.replace(/\s*\(\s*[0-9]+\s*\)\s*$/g, ' ');
  s = s.replace(/\s*[-–—]\s*(?:EP?\.?|Part|Vol\.?)\s*[0-9]+\s*$/gi, ' ');
  return s.replace(/\s{2,}/g, ' ').replace(/^[\s\-–—·]+|[\s\-–—·]+$/g, '').trim();
}

// 一组影片共同的系列名：各自去序号后都一样就用它，不然取最长公共前缀（太短就不要）
function commonTitle(list) {
  const names = list.map(x => baseTitle(x.title || x.name || '')).filter(Boolean);
  if (!names.length) return '';
  if (names.every(n => n === names[0])) return names[0];
  let p = names[0];
  for (const n of names.slice(1)) {
    let i = 0;
    while (i < p.length && i < n.length && p[i] === n[i]) i++;
    p = p.slice(0, i);
  }
  p = p.replace(/[\s\-–—·（(【\[]+$/g, '').trim();
  // 只剩 [作者] / （制作组） 这种括号壳的前缀没有意义，当作取不到系列名
  const core = p.replace(/[\[【（(].*?[\]】）)]/g, '').replace(/[\s\-–—·]+/g, '');
  return p.length >= 4 && core.length >= 2 ? p : '';
}

// ── v335：下载视频标签弹框 + 标签本地合集（第三页面）─────────────────────
// v488：把下面弹出的 .dl-vs-pop 夹回视口：下面放不下就往上翻，太高就限高滚动，太靠边就往里挪
function _fitDlVsPop(box) {
  if (!box || !box.classList.contains('open')) return;
  const pop = box.querySelector('.dl-vs-pop');
  const tog = box.querySelector('.dl-vs-toggle');
  if (!pop || !tog) return;
  const fixed = getComputedStyle(pop).position === 'fixed';
  box.classList.remove('up');
  pop.style.maxHeight = '';
  pop.style.maxWidth = '';
  pop.style.left = '';
  pop.style.right = '';
  if (fixed) { pop.style.top = ''; pop.style.bottom = ''; }
  const tr = tog.getBoundingClientRect();
  const br = box.getBoundingClientRect();
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  const gap = 6, margin = 8;
  const natural = pop.scrollHeight;
  const below = vh - tr.bottom - gap - margin;
  const above = tr.top - gap - margin;
  if (natural > below && above > below) {
    box.classList.add('up');
    pop.style.maxHeight = Math.max(72, Math.floor(above)) + 'px';
    if (fixed) { pop.style.bottom = Math.round(vh - tr.top + gap) + 'px'; pop.style.top = 'auto'; }
  } else {
    pop.style.maxHeight = Math.max(72, Math.floor(below)) + 'px';
    if (fixed) { pop.style.top = Math.round(tr.bottom + gap) + 'px'; pop.style.bottom = 'auto'; }
  }
  if (fixed) {
    // v489：标签筛选栏在 overflow 滚动容器里，弹框改 fixed 后按视口坐标定位，避免被栏底裁掉
    pop.style.right = 'auto';
    pop.style.left = '0px';
    let pr = pop.getBoundingClientRect();
    if (pr.width > vw - margin * 2) pop.style.maxWidth = Math.max(80, vw - margin * 2) + 'px';
    const w = pop.getBoundingClientRect().width;
    let left = Math.round(tr.right - w);
    left = Math.min(left, Math.max(margin, vw - margin - w));
    left = Math.max(margin, left);
    pop.style.left = left + 'px';
    const now = pop.getBoundingClientRect();
    if (now.top < margin) { pop.style.top = margin + 'px'; pop.style.bottom = 'auto'; }
    if (now.bottom > vh - margin) {
      pop.style.maxHeight = Math.max(72, Math.floor(vh - margin * 2)) + 'px';
      const h2 = pop.getBoundingClientRect().height;
      pop.style.top = Math.max(margin, Math.round(vh - margin - h2)) + 'px';
      pop.style.bottom = 'auto';
    }
    return;
  }
  const pr = pop.getBoundingClientRect();
  let left = pr.left;
  if (pr.right > vw - margin) left -= (pr.right - (vw - margin));
  if (left < margin) left = margin;
  if (pr.width > vw - margin * 2) pop.style.maxWidth = Math.max(80, vw - margin * 2) + 'px';
  left = Math.min(left, Math.max(margin, vw - margin - pr.width));
  pop.style.left = Math.round(left - br.left) + 'px';
  pop.style.right = 'auto';
}
function _fitOpenDlVsPops() {
  document.querySelectorAll('.dl-vswbox.open').forEach(b => _fitDlVsPop(b));
}
if (!window.__dlVsFitBound) {
  window.__dlVsFitBound = true;
  let fitRaf = 0;
  const refit = (ev) => {
    if (ev && ev.target && ev.target.closest && ev.target.closest('.dl-vs-pop')) return;
    if (fitRaf) return;
    fitRaf = requestAnimationFrame(() => { fitRaf = 0; _fitOpenDlVsPops(); });
  };
  window.addEventListener('resize', refit);
  document.addEventListener('scroll', refit, true);
}
let _dlTagPop = null;
let _dlTagSeq = 0;
let _dlTagPopShut = null;
// 连点打标签按钮时，前一次还在异步读标签库：用序号让它自动作废，并且一次清掉所有残留弹框
function clearDlTagPops() { document.querySelectorAll('.dl-tagpop').forEach(el => el.remove()); _dlTagPop = null; }
let _tagLibCache = null;
function _tagLabel(v) {
  const g = _tagLibCache || { groups: [] };
  for (const grp of (g.groups || [])) {
    const t = (grp.tags || []).find(x => x.value === v);
    if (t) return t.label || v;
  }
  return v;
}
async function _loadTagLib() {
  if (_tagLibCache) return _tagLibCache;
  try { _tagLibCache = await api('/api/tags'); } catch (e) { _tagLibCache = { groups: [] }; }
  return _tagLibCache;
}
function closeDlTagPop() { ++_dlTagSeq; clearDlTagPops(); }
async function openDlTagPop(x, btn, afterSave) {
  if (!x || !x.path) return;
  const seq = ++_dlTagSeq;
  clearDlTagPops();
  const lib = await _loadTagLib();
  if (seq !== _dlTagSeq) return;
  const allTags = [];
  (lib.groups || []).forEach(g => (g.tags || []).forEach(t => { if (!allTags.some(a => a.value === t.value)) allTags.push(t); }));
  // 官方标签库之外，下载视频自己带的第三方标签（作品名/角色名/作者自建标签等）也要能点选
  const officialValues = new Set();
  const officialLabels = new Set();
  (lib.groups || []).forEach(g => (g.tags || []).forEach(t => {
    officialValues.add(String(t.value));
    officialLabels.add(String(t.label || t.value));
  }));
  const extraCount = new Map();
  try {
    const dl = await dlApiGet();
    (dl.items || []).forEach(i => (i.tags || []).forEach(t => {
      const v = String(t);
      if (!officialValues.has(v) && !officialLabels.has(v)) extraCount.set(v, (extraCount.get(v) || 0) + 1);
    }));
  } catch (e) {}
  if (seq !== _dlTagSeq) return;
  const extraTags = [...extraCount.entries()]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .map(([value, n]) => ({ value, label: value, n }));
  let sel = (x.tags || []).slice();
  // 原来那份标签：记录里带快照就用快照，没有就去后端要（后端会顺手补存一份）
  let orig = Array.isArray(x.tags_orig) ? x.tags_orig.slice() : [];
  const pop = document.createElement('div');
  pop.className = 'dl-tagpop';
  pop.innerHTML = `<div class="dl-tagpop-hd"><b>🏷 给这个视频打标签</b><button class="dl-tagpop-x" title="关闭">✕</button></div>
    <div class="dl-tagpop-sub">${esc(x.title || x.name || '')}</div>
    <div class="dl-tagpop-cur"></div>
    <input class="dl-tagpop-search" placeholder="搜标签名…" />
    <div class="dl-tagpop-list"></div>
    <div class="dl-tagpop-ft"><input class="dl-tagpop-new" placeholder="自定义标签名" /><button class="mini" data-act="newtag">＋</button><button class="mini" data-act="restore" disabled title="改回这个视频最初带的标签">↺ 改回原来</button><button class="mini on" data-act="save">保存</button></div>`;
  document.body.appendChild(pop);
  _dlTagPop = pop;
  const curEl = pop.querySelector('.dl-tagpop-cur');
  const listEl = pop.querySelector('.dl-tagpop-list');
  const drawCur = () => {
    curEl.innerHTML = sel.length
      ? sel.map(t => `<span class="dl-tagchip on" data-t="${esc(t)}" title="点一下去掉">${esc(_tagLabel(t))} ✕</span>`).join('')
      : '<span class="hint">还没打标签 · 下面点选</span>';
    curEl.querySelectorAll('[data-t]').forEach(el => el.onclick = () => { sel = sel.filter(t => t !== el.dataset.t); drawCur(); drawList(); syncRestore(); });
  };
  const drawList = () => {
    if (!_dlTagPopShut) {
      try {
        _dlTagPopShut = {
          of: localStorage.getItem('dlTagPopOf') === '1',
          ex: localStorage.getItem('dlTagPopEx') === '1',
        };
      } catch (e) { _dlTagPopShut = { of: false, ex: false }; }
    }
    const kw = (pop.querySelector('.dl-tagpop-search').value || '').trim().toLowerCase();
    const hit = t => !kw || String(t.label || t.value).toLowerCase().includes(kw) || String(t.value).toLowerCase().includes(kw);
    const offic = allTags.filter(hit);
    const extra = extraTags.filter(hit);
    const chip = t => `<span class="dl-tagchip${sel.includes(t.value) ? ' on' : ''}" data-v="${esc(t.value)}">${esc(t.label || t.value)}</span>`;
    const group = (k, title, sub, arr) => {
      const shut = !!_dlTagPopShut[k];
      return `<div class="dl-tagpop-group${shut ? ' shut' : ''}"><span class="dl-tagpop-gname">${title}${sub ? ` <small>${sub}</small>` : ''}</span><button type="button" class="dl-tagpop-gbtn" data-popgrp="${k}" title="${shut ? '展开这组标签' : '收起这组标签'}">${shut ? '▼ 展开' : '▲ 收起'}</button></div>`
        + (shut ? '' : arr.map(chip).join(''));
    };
    const parts = [];
    if (offic.length) parts.push(group('of', '🏷 官方标签', '', offic));
    if (extra.length) parts.push(group('ex', '📺 非官方标签', '来自下载视频', extra));
    listEl.innerHTML = parts.length ? parts.join('')
      : (kw ? '<span class="hint">没有匹配的标签，下面可以自己加一个</span>' : '<span class="hint">标签库为空，可直接在下面自定义</span>');
    listEl.querySelectorAll('[data-popgrp]').forEach(el => el.onclick = () => {
      const k = el.dataset.popgrp;
      _dlTagPopShut[k] = !_dlTagPopShut[k];
      try { localStorage.setItem(k === 'of' ? 'dlTagPopOf' : 'dlTagPopEx', _dlTagPopShut[k] ? '1' : '0'); } catch (e) {}
      drawList();
    });
    listEl.querySelectorAll('[data-v]').forEach(el => el.onclick = () => {
      const v = el.dataset.v;
      if (sel.includes(v)) sel = sel.filter(t => t !== v); else sel.push(v);
      drawCur(); drawList(); syncRestore();
    });
  };
  const restoreBtn = pop.querySelector('[data-act="restore"]');
  const syncRestore = () => {
    const same = orig.length && orig.length === sel.length && orig.every(t => sel.includes(t));
    restoreBtn.disabled = !orig.length || same;
    restoreBtn.title = orig.length
      ? (same ? '现在就是原来那份标签' : `改回最初那份标签（${orig.length} 个）`)
      : '这条没有留原来的标签快照';
  };
  const paintAll = () => { drawCur(); drawList(); syncRestore(); };
  pop.querySelector('.dl-tagpop-search').oninput = drawList;
  pop.querySelector('.dl-tagpop-x').onclick = closeDlTagPop;
  pop.querySelector('[data-act="newtag"]').onclick = () => {
    const inp = pop.querySelector('.dl-tagpop-new');
    const v = (inp.value || '').trim().replace(/^#/, '');
    if (!v) return;
    if (!sel.includes(v)) sel.push(v);
    inp.value = ''; paintAll();
  };
  pop.querySelector('[data-act="restore"]').onclick = async (ev) => {
    const b = ev.currentTarget;
    if (!orig.length) return;
    sel = orig.slice(); paintAll();
    b.disabled = true; b.textContent = '改回中…';
    try {
      const r = await api('/api/download-tags', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: x.path, restore: true }) });
      x.tags = r.tags || orig.slice();
      x.tags_orig = (r.orig || orig).slice();
      // 改回后弹窗留着不动，方便接着再调；只把外面列表刷新一遍
      sel = (r.tags || orig).slice();
      orig = (r.orig || orig).slice();
      b.textContent = '↺ 改回原来'; b.disabled = false; paintAll();
      toast('已改回原来的标签');
      if (afterSave) afterSave(); else renderDownloads();
    } catch (e) {
      toast('改回失败：' + e.message, 5000); b.textContent = '↺ 改回原来'; syncRestore();
    }
  };
  pop.querySelector('[data-act="save"]').onclick = async (ev) => {
    const b = ev.currentTarget; b.disabled = true; b.textContent = '保存中…';
    try {
      const r = await api('/api/download-tags', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: x.path, tags: sel }) });
      x.tags = r.tags || sel;
      toast('标签已保存'); closeDlTagPop(); if (afterSave) afterSave(); else renderDownloads();
    } catch (e) { toast('保存失败：' + e.message, 5000); b.disabled = false; b.textContent = '保存'; }
  };
  // 没带快照的老记录：去后端要一份（后端会顺手回详情页补存）
  if (!orig.length) {
    api('/api/download-tags?path=' + encodeURIComponent(x.path)).then(r => {
      if (!_dlTagPop || _dlTagPop !== pop) return;
      orig = (r.orig || []).slice();
      if (orig.length) { x.tags_orig = orig.slice(); syncRestore(); }
    }).catch(() => {});
  }
  paintAll();
  // 内容填完后再量尺寸定位（量早了高度偏小、弹框会溢出画面外）
  // 右键菜单点进来时原按钮已经被关掉，这时居中弹，别贴到左上角
  // 窗口缩小/最大化时也重新夹回视口，弹框不会停在旧位置跑出屏幕外
  pop._anchor = btn && btn.isConnected ? btn : null;
  pop._place = () => {
    const r = pop._anchor && pop._anchor.isConnected ? pop._anchor.getBoundingClientRect() : null;
    const pw = pop.offsetWidth, ph = pop.offsetHeight;
    const gap = 6, edge = 8;
    let left, top;
    if (r) {
      // 横向：优先贴按钮左边，右边放不下就往左挪，最后夹回视口
      left = r.left;
      if (left + pw > window.innerWidth - edge) left = window.innerWidth - pw - edge;
      left = Math.max(edge, Math.min(left, window.innerWidth - pw - edge));
      // 纵向：下方空间够就放下面，不够就翻到按钮上方，再夹回视口
      top = r.bottom + gap;
      if (top + ph > window.innerHeight - edge && r.top - gap - ph >= edge) top = r.top - gap - ph;
      top = Math.max(edge, Math.min(top, Math.max(edge, window.innerHeight - ph - edge)));
    } else {
      left = Math.max(edge, Math.round((window.innerWidth - pw) / 2));
      top = Math.max(edge, Math.round((window.innerHeight - ph) / 2));
    }
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
  };
  pop._place();
}
window.addEventListener('resize', () => {
  document.querySelectorAll('.dl-tagpop').forEach(p => { if (p._place) p._place(); });
});
document.addEventListener('click', (ev) => {
  const pops = [...document.querySelectorAll('.dl-tagpop')];
  if (pops.length && !pops.some(p => p.contains(ev.target)) && !ev.target.closest('.dl-tagbtn, .dl-tile-tagbtn, [data-act="tags"]')) closeDlTagPop();
}, true);

async function renderTagCollPage(allItems, force) {
  const myView = viewSeq;
  if (_tcGroupIO) { _tcGroupIO.disconnect(); _tcGroupIO = null; }
  // force === 'local'：只是切换合集内分类、方块/列表、点开/返回等界面操作，
  // 列表数据没变，直接复用内存里的一份，不再每次点一下都重拉几 MB。
  const localOnly = force === 'local';
  let d = localOnly && _tcCache.data
    ? _tcCache.data
    : ((!force && _tcCache.data && Date.now() - _tcCache.at < 10000) ? _tcCache.data : null);
  if (!d) {
    try { d = await warmTagCollCache(!!force); }
    catch (e) { view.innerHTML = `<h1>🗂 按标签组合集</h1><div class="empty">读取失败：${esc(e.message)}</div>`; return; }
  }
  if (myView !== viewSeq) return;
  const lib = await _loadTagLib();
  if (myView !== viewSeq) return;
  const allTags = [];
  (lib.groups || []).forEach(g => (g.tags || []).forEach(t => { if (!allTags.some(a => a.value === t.value)) allTags.push(t); }));
  // 官方标签库之外，下载视频自己带的标签（作品名/角色名，如「鸣潮」「拉米尔」）也让它能建合集
  const officialValues = new Set();
  const officialLabels = new Set();
  (lib.groups || []).forEach(g => (g.tags || []).forEach(t => {
    officialValues.add(String(t.value));
    officialLabels.add(String(t.label || t.value));
  }));
  const extraCount = new Map();
  allItems.forEach(i => (i.tags || []).forEach(t => {
    const v = String(t);
    if (!officialValues.has(v) && !officialLabels.has(v)) extraCount.set(v, (extraCount.get(v) || 0) + 1);
  }));
  const extraTags = [...extraCount.entries()]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .map(([value, n]) => ({ value, label: value, n }));
  const colls = d.colls || [];
  if (state.tcCollQ === undefined) state.tcCollQ = '';
  // 标签匹配别名：官方标签的 value/label 可能不同（如 無碼/无码），视频 tags 里存的是其中一种
  const alias = new Map();
  const putAlias = (k, ...vals) => {
    const s = new Set([...vals].filter(Boolean).map(String));
    alias.set(String(k), s);
  };
  (lib.groups || []).forEach(g => (g.tags || []).forEach(t => {
    const v = String(t.value), l = String(t.label || t.value);
    putAlias(v, v, l); putAlias(l, v, l);
  }));
  extraTags.forEach(t => putAlias(t.value, t.value));
  const hasAllTags = (videoTags, wanted) => {
    const set = new Set((videoTags || []).map(String));
    for (const w of wanted) {
      const alts = alias.get(String(w)) || new Set([String(w)]);
      let ok = set.has(String(w));
      if (!ok) for (const a of alts) { if (set.has(a)) { ok = true; break; } }
      if (!ok) return false;
    }
    return true;
  };
  if (!state.tcFilterTags) state.tcFilterTags = new Set();
  if (!state.tcFilterView) state.tcFilterView = 'tiles';
  if (state.tcFilterShut === undefined) state.tcFilterShut = false;
  if (state.tcCollGenre === undefined) state.tcCollGenre = '';
  // 两栏标签（官方/非官方）各自的收纳状态，记住到 localStorage
  const colShut = (k) => { try { return localStorage.getItem(k) === '1'; } catch (e) { return false; } };
  if (state.tcfColShutOf === undefined) state.tcfColShutOf = colShut('tcfColOf');
  if (state.tcfColShutEx === undefined) state.tcfColShutEx = colShut('tcfColEx');
  // 标签面板拆成两栏：官方标签 / 视频自带的非官方标签（互不混排）
  const officialPickHtml = (attr, isOn) => {
    const groups = (lib.groups || []).map(g => {
      const tags = (g.tags || []);
      if (!tags.length) return '';
      return `<div class="tc-group"><h4>${esc(g.title)}</h4><div class="tc-tags">${tags.map(t =>
        `<span class="dl-tagchip${isOn(String(t.value)) ? ' on' : ''}" ${attr}="${esc(t.value)}">${esc(t.label || t.value)}</span>`).join('')}</div></div>`;
    }).filter(Boolean).join('');
    return groups || '<div class="hint">官方标签库为空</div>';
  };
  const extraPickHtml = (attr, isOn) => extraTags.length
    ? `<div class="tc-group"><h4>📺 视频自带标签（非官方）</h4><div class="tc-tags">${extraTags.map(t =>
        `<span class="dl-tagchip${isOn(String(t.value)) ? ' on' : ''}" ${attr}="${esc(t.value)}" title="${t.n} 个视频带这个标签">${esc(t.label)} <i class="tc-n">${t.n}</i></span>`).join('')}</div></div>`
    : '<div class="hint">下载视频里没有非官方标签</div>';
  const tcfRowHtml = (x, sel) => {
    const cover = x.cover
      ? `<img loading="lazy" src="${esc(imgSrc(x.cover))}" alt="" onerror="this.style.display='none'"/>`
      : '<i>🎬</i>';
    const tags = (x.tags || []).slice(0, 10).map(t =>
      `<span class="tcf-tag${state.tcFilterTags.has(String(t)) ? ' hit' : ''}">${esc(_tagLabel(t))}</span>`).join('');
    const on = sel && sel.has(x.path);
    return `<div class="tcf-row${on ? ' sel' : ''}" data-file="${esc(x.path)}">
      <button class="tcf-check${on ? ' on' : ''}" data-sel="${esc(x.path)}" title="${on ? '取消选中' : '选中这个视频'}">✓</button>
      <div class="tcf-thumb">${cover}</div>
      <div class="tcf-info"><b title="${esc(x.title || x.name || '')}">${esc(x.title || x.name || '')}</b><span>${x.exists ? sizeText(x.size || 0) : '未就绪'}</span></div>
      <div class="tcf-tags">${tags}</div>
      <button class="mini tcf-tagbtn" title="打标签">🏷</button>
    </div>`;
  };
  // 官方 / 非官方两栏并排，非官方标签不再挤在官方分组下面
  const pickListHtml = (attr, isOn) => `<div class="tc-picks">
    <div class="tcf-col${state.tcfColShutOf ? ' col-shut' : ''}"><div class="tcf-colhd">🏷 官方标签 <button class="tcf-colbtn" data-tcfcol="of" title="往上收起 / 放下来">${state.tcfColShutOf ? '▼ 展开' : '▲ 收起'}</button></div><input class="tcf-q" data-q="of" type="search" placeholder="🔎 搜官方标签" /><div class="tc-pick">${officialPickHtml(attr, isOn)}</div></div>
    <div class="tcf-col tcf-col-extra${state.tcfColShutEx ? ' col-shut' : ''}"><div class="tcf-colhd">📺 非官方标签 <small style="font-weight:400;opacity:.7">（来自下载视频，${extraTags.length} 个）</small> <button class="tcf-colbtn" data-tcfcol="ex" title="往上收起 / 放下来">${state.tcfColShutEx ? '▼ 展开' : '▲ 收起'}</button></div><input class="tcf-q" data-q="ex" type="search" placeholder="🔎 搜非官方标签" /><div class="tc-pick">${extraPickHtml(attr, isOn)}</div></div>
  </div>`;
  // ── 合集样式对齐「📥 下载 → 已下载合集」：方块视图一个合集一块、列表视图一行一个可折叠 ──
  // 列表 / 方块各记各的（tcCollView），每个合集里「点开以后视频怎么排」也各记一份（tcCollInner）
  if (!state.tcCollView) { try { state.tcCollView = localStorage.getItem('tcCollView') === 'list' ? 'list' : 'tiles'; } catch (e) { state.tcCollView = 'tiles'; } }
  if (!state.tcCollShut) { try { state.tcCollShut = new Set(JSON.parse(localStorage.getItem('tcCollShut') || '[]')); } catch (e) { state.tcCollShut = new Set(); } }
  if (!state.tcCollInner) { try { state.tcCollInner = JSON.parse(localStorage.getItem('tcCollInner') || '{}') || {}; } catch (e) { state.tcCollInner = {}; } }
  if (state.tcCollOpen === undefined) state.tcCollOpen = '';
  const innerViewOf = (id) => (state.tcCollInner[id] === 'list' ? 'list' : 'tiles');
  const tcPlayable = (c, itemsOverride) => (itemsOverride || c.items || []).filter(it => it.exists && it.path);
  const tcBytes = (c, itemsOverride) => (itemsOverride || c.items || []).reduce((s, it) => s + (it.size || 0), 0);
  // 视频卡片直接复用下载页那两张（.dl-card / .dl-card.dl-row），操作条最前面补一颗「✕ 移出」
  const withRm = (it) => dlCardHtml(it).replace('<div class="dl-acts">',
    '<div class="dl-acts"><button class="mini danger" data-act="tcrm" title="从这个合集移出（视频文件一个字节都不动）">✕ 移出</button>');
  const withRmRow = (it) => fileRowHtml(it).replace('<div class="dl-row-acts">',
    '<div class="dl-row-acts"><button class="mini danger" data-act="tcrm" title="从这个合集移出（视频文件一个字节都不动）">✕ 移出</button>');
  const tcItemOf = (c, itemsOverride) => {
    const items = itemsOverride || c.items || [];
    if (!items.length) return '<div class="hint">还没有视频命中这些标签</div>';
    return innerViewOf(c.id) === 'list'
      ? `<div class="dl-rows">${items.map(withRmRow).join('')}</div>`
      : `<div class="dl-grid">${items.map(withRm).join('')}</div>`;
  };
  // 方块：一个合集一块，点整块进详情；底下一排跟下载页的 .dl-tile-vsw 一样
  const collTile = (c) => {
    const items = c.items || [];
    const playable = tcPlayable(c);
    const cover = (items.find(it => it.cover) || {}).cover || '';
    return `<div class="dl-tile tc-tile" data-coll-open="${esc(c.id)}" title="点开看这个合集里的视频">
      <div class="dl-tile-thumb">
        ${cover ? `<img loading="lazy" src="${esc(imgSrc(cover))}" onerror="this.style.display='none'" />` : '<span class="dl-tile-ph">🗂</span>'}
        <i class="dl-tile-kind">${items.length} 个</i>
        ${playable.length ? '' : '<i class="tc-tile-warn" title="这个合集里还没有能播的视频">空</i>'}
      </div>
      <div class="dl-tile-name">${esc(c.name)}</div>
      <div class="dl-tile-sub">${items.length} 个 · ${sizeText(tcBytes(c))}</div>
      <div class="dl-tile-vsw">
        <button class="dl-tile-folder" data-coll-play="${esc(c.id)}" title="从这个合集的第一个视频开始连播">▶ 播放</button>
        <button data-coll-iview="tiles" data-coll-id="${esc(c.id)}" class="${innerViewOf(c.id) === 'tiles' ? 'on' : ''}" title="点进去一张小方块一个">▦ 方块</button>
        <button data-coll-iview="list" data-coll-id="${esc(c.id)}" class="${innerViewOf(c.id) === 'list' ? 'on' : ''}" title="点进去一行一个">≡ 列表</button>
      </div>
      <button class="dl-pen" data-coll-edit="${esc(c.id)}" title="给这个合集改名 / 重选标签">✎</button>
    </div>`;
  };
  // 列表：一行一个合集，抬头能折叠、能展开直接在里面看视频（跟下载页的 .dl-group 同一套）
  const collGroup = (c) => {
    const items = c.items || [];
    const shut = state.tcCollShut.has(c.id);
    // 外层列表可能有几百个自动合集、几千张卡片：展开的组先放估算等高占位，
    // 滚到附近再填真正的卡片，避免点一下「列表」就生成整页几千个 DOM。
    const inner = innerViewOf(c.id);
    let estH = 88;
    if (!shut && items.length) {
      if (inner === 'list') estH = Math.min(60000, Math.max(0, items.length * 145 - 8));
      else {
        const cols = Math.max(1, Math.floor((Math.max(260, view.clientWidth - 52) + 16) / 276));
        const rows = Math.ceil(items.length / cols);
        estH = Math.min(60000, 331 + (rows - 1) * 333);
      }
    }
    return `<section class="dl-group tc-group-card${shut ? ' shut' : ''}" data-coll-id="${esc(c.id)}">
      <div class="dl-ghead" data-coll-shut="${esc(c.id)}" title="${shut ? '展开' : '收起'}这个合集">
        <i class="dl-caret">▾</i>
        <span class="dl-who">🗂 ${esc(c.name)}</span>
        <small>${items.length} 个 · ${sizeText(tcBytes(c))}</small>
        <button class="mini" data-coll-open="${esc(c.id)}" title="点开看这个合集（一整屏都是它）">↗ 打开</button>
        <button class="mini dl-playall" data-coll-play="${esc(c.id)}" title="按当前的排序，从这个合集的第一条开始连着播">▶ 播放全部</button>
        <button class="mini" data-coll-edit="${esc(c.id)}" title="给这个合集改名 / 重选标签">✎ 改名/标签</button>
        <button class="mini danger" data-coll-del="${esc(c.id)}" title="删掉这个合集（视频文件不动）">🗑 删合集</button>
        <div class="dl-viewsw dl-viewsw-mini">
          <button data-coll-iview="tiles" data-coll-id="${esc(c.id)}" class="${innerViewOf(c.id) === 'tiles' ? 'on' : ''}" title="这个合集的视频按封面卡片排">▦ 方块</button>
          <button data-coll-iview="list" data-coll-id="${esc(c.id)}" class="${innerViewOf(c.id) === 'list' ? 'on' : ''}" title="这个合集的视频一行一个">≡ 列表</button>
        </div>
      </div>
      <div class="tc-group-body tc-group-lazy${shut ? ' hidden' : ''}"${(!shut && items.length) ? ` style="min-height:${estH}px"` : ''}></div>
    </section>`;
  };
  // 详情：点开某个合集以后，一整屏都是它的视频（仍是同一套卡片 / 行）
  const collDetail = (c) => {
    const items = c.items || [];
    const shownItems = innerItems;
    const shownPlayable = tcPlayable(c, shownItems);
    const sizeInfo = state.tcCollGenre
      ? `显示 ${shownItems.length} / ${items.length} 个 · ${sizeText(tcBytes(c, shownItems))}`
      : `${items.length} 个 · ${sizeText(tcBytes(c))}`;
    const innerTypeBar = innerGenreChips.length
      ? `<div class="dl-types tc-types tc-detail-types" role="group" aria-label="按视频类型筛选当前合集">
          <button class="dl-type${!state.tcCollGenre ? ' on' : ''}" data-tcgenre="">全部<small>${items.length}</small></button>
          ${innerGenreChips.map(([g, n]) => `<button class="dl-type${state.tcCollGenre === g ? ' on' : ''}" data-tcgenre="${esc(g)}">${esc(g)}<small>${n}</small></button>`).join('')}
        </div>`
      : '';
    return `<div class="tc-detail" data-coll-id="${esc(c.id)}">
      <div class="tc-detail-hd">
        <button class="mini" data-coll-back title="回到全部合集">← 全部合集</button>
        <b class="dl-who-big">🗂 ${esc(c.name)}</b>
        <small class="hint">${sizeInfo} · 能播 ${shownPlayable.length}</small>
        <span class="tc-sp"></span>
        <button class="mini dl-playall" data-coll-play="${esc(c.id)}" title="按当前的排序和筛选，把这些视频从头连着播">▶ 播放全部</button>
        <button class="mini" data-coll-edit="${esc(c.id)}" title="给这个合集改名 / 重选标签">✎ 改名/标签</button>
        <button class="mini danger" data-coll-del="${esc(c.id)}" title="删掉这个合集（视频文件不动）">🗑 删合集</button>
        <div class="dl-viewsw dl-viewsw-mini">
          <button data-coll-iview="tiles" data-coll-id="${esc(c.id)}" class="${innerViewOf(c.id) === 'tiles' ? 'on' : ''}" title="这个合集的视频按封面卡片排">▦ 方块</button>
          <button data-coll-iview="list" data-coll-id="${esc(c.id)}" class="${innerViewOf(c.id) === 'list' ? 'on' : ''}" title="这个合集的视频一行一个">≡ 列表</button>
        </div>
      </div>
      <div class="tc-bind">${(c.tags || []).map(t => `<span class="tc-bindchip">${esc(_tagLabel(t))}</span>`).join('') || '<span class="hint">没有绑定标签（成员全靠手勾）</span>'}</div>
      <div class="tc-detail-tools">${innerTypeBar}<span class="tc-sp"></span>${innerSortHtml}</div>
      ${items.length ? (shownItems.length ? tcItemOf(c, shownItems) : '<div class="empty">这个类型下还没有视频。</div>') : '<div class="empty">这个合集里还没有视频。</div>'}
    </div>`;
  };
  const openColl = state.tcCollOpen ? colls.find(c => c.id === state.tcCollOpen) : null;
  if (state.tcCollOpen && !openColl) state.tcCollOpen = '';
  // 合集名字搜索：外层只按合集名筛选，不再给合集贴视频类型；
  // 视频类型（2D / 3D / 里番 / 2.5D …）只在点进某个合集后，按里面实际视频统计。
  const tcNorm = (s) => String(s || '').normalize('NFKC').toLowerCase();
  const tcTerms = (s) => [...new Set(tcNorm(s).split(/\s+/).filter(Boolean))];
  const tcCollHit = (c, terms) => { const n = tcNorm((c && c.name) || ''); return terms.every(t => n.includes(t)); };
  const tcQTerms = tcTerms(state.tcCollQ || '');
  // 名字搜索在下方 bind 后用 applyCollFilter() 就地显隐，打字不会重拉接口/丢焦点
  // 下方标签合集排序：默认按接口顺序，也可按视频数 / 总大小 / 创建时间 / 名称排（方块与列表共用）
  const TC_COLL_SORTS = [
    ['default', '默认顺序'],
    ['countDesc', '视频数 多→少'], ['countAsc', '视频数 少→多'],
    ['sizeDesc', '总大小 大→小'], ['sizeAsc', '总大小 小→大'],
    ['timeDesc', '时间 新→旧'], ['timeAsc', '时间 旧→新'],
    ['nameAsc', '名称 A→Z'], ['nameDesc', '名称 Z→A'],
  ];
  if (state.tcCollSort === undefined) {
    try { state.tcCollSort = localStorage.getItem('tcCollSort') || 'default'; } catch (e) { state.tcCollSort = 'default'; }
  }
  if (!TC_COLL_SORTS.some(x => x[0] === state.tcCollSort)) state.tcCollSort = 'default';
  const collsShown = (() => {
    const m = state.tcCollSort;
    if (m === 'default') return colls;
    const d = m.endsWith('Desc') ? -1 : 1;
    const cmp = m.startsWith('count') ? (a, b) => (a.items || []).length - (b.items || []).length
      : m.startsWith('size') ? (a, b) => tcBytes(a) - tcBytes(b)
      : m.startsWith('time') ? (a, b) => Number(a.at || 0) - Number(b.at || 0)
      : (a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
    return [...colls].sort((a, b) => cmp(a, b) * d || String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN'));
  })();
  const tcAllShut = colls.length > 0 && colls.every(c => state.tcCollShut.has(c.id));
  const tcItemGenre = (it) => String((it && it.genre) || '').trim() || '未分类';
  const tcInnerGenreCounts = new Map();
  ((openColl && openColl.items) || []).forEach(it => {
    const g = tcItemGenre(it);
    tcInnerGenreCounts.set(g, (tcInnerGenreCounts.get(g) || 0) + 1);
  });
  if (!openColl) state.tcCollGenre = '';
  if (state.tcCollGenre && !tcInnerGenreCounts.has(state.tcCollGenre)) state.tcCollGenre = '';
  const tcGenreOrder = (typeof genreList !== 'undefined' ? genreList : []).map(g => g.label);
  const innerGenreChips = [];
  tcGenreOrder.forEach(g => { if (tcInnerGenreCounts.has(g)) innerGenreChips.push([g, tcInnerGenreCounts.get(g)]); });
  [...tcInnerGenreCounts.entries()].filter(([g]) => g !== '未分类' && !tcGenreOrder.includes(g))
    .sort((a, b) => b[1] - a[1]).forEach(([g, n]) => innerGenreChips.push([g, n]));
  if (tcInnerGenreCounts.has('未分类')) innerGenreChips.push(['未分类', tcInnerGenreCounts.get('未分类')]);
  const innerBase = openColl
    ? (openColl.items || []).filter(it => !state.tcCollGenre || tcItemGenre(it) === state.tcCollGenre)
    : [];
  const tcInnerSortOpts = collectionSortOptions(innerBase);
  const tcInnerKey = 'tcInnerSort:' + String(openColl ? openColl.id : '');
  const tcInnerSort = collectionSortMode(tcInnerKey, tcInnerSortOpts);
  const innerItems = collectionSortItems(innerBase, tcInnerSort);
  const innerSortHtml = collectionSortControlHtml('tcInner', tcInnerSort, tcInnerSortOpts);
  const collHtml = !colls.length
    ? '<div class="empty">还没有标签合集。在上面勾几个视频，点「＋ 用勾选建合集」就能建。</div>'
    : openColl
      ? collDetail(openColl)
      : (state.tcCollView === 'list'
        ? `<div class="tc-groups">${collsShown.map(collGroup).join('')}</div>`
        : `<div class="dl-tiles tc-tiles">${collsShown.map(collTile).join('')}</div>`);
  const collCollapseBtn = (!openColl && state.tcCollView === 'list' && colls.length)
    ? `<button class="mini" id="tcCollapseAll" data-shut="${tcAllShut ? 1 : 0}" title="${tcAllShut ? '把所有合集都展开' : '把所有合集都收起来，只看抬头'}">${tcAllShut ? '▸ 列表全部展开' : '▾ 列表全部收起'}</button>`
    : '';
  const collViewSw = openColl ? ''
    : `<div class="dl-actions tc-coll-actions">
        <div class="dl-viewsw dl-viewsw-main tc-collsw">
          <button data-coll-view="tiles" class="${state.tcCollView === 'tiles' ? 'on' : ''}" title="一个合集一块方块，封面是里面第一个视频">▦ 方块</button>
          <button data-coll-view="list" class="${state.tcCollView === 'list' ? 'on' : ''}" title="一个合集一行，抬头能折叠、能直接展开看视频">≡ 列表</button>
        </div>
        ${colls.length > 1 ? `<div class="dl-vswbox${state.tcCollSortOpen ? ' open' : ''}" id="tcCollSortBox">
          <button class="dl-vs-toggle${state.tcCollSortOpen ? ' open' : ''}" id="tcCollSortToggle" title="按视频数、总大小、创建时间或名称排这些标签合集"><span>排序</span><i class="dl-vs-cur">${esc(TC_COLL_SORTS.find(x => x[0] === state.tcCollSort)[1])}</i><b class="dl-vs-caret">▾</b></button>
          <div class="dl-vs-pop" id="tcCollSortPop" role="menu">${TC_COLL_SORTS.map(([v, label]) => `<button data-tcsort="${v}" class="${state.tcCollSort === v ? 'on' : ''}">${esc(label)}</button>`).join('')}</div>
        </div>` : ''}
        ${collCollapseBtn}
      </div>`;
  // 合集名字搜索栏：外层只搜合集名；类型胶囊已经挪进合集详情里
  const tcSearch = (!openColl && colls.length)
    ? `<div class="tc-coll-search" role="search">
        <span class="tc-coll-qico" aria-hidden="true">🔎</span>
        <input id="tcCollQ" type="search" placeholder="搜合集名字…" value="${esc(state.tcCollQ || '')}" autocomplete="off" spellcheck="false" maxlength="60" aria-label="搜索合集名字" title="按合集名字筛选；多个词用空格隔开（全部命中）" />
        <button type="button" class="tc-coll-qclear" id="tcCollQClear" title="清空搜索" aria-label="清空搜索"${state.tcCollQ ? '' : ' hidden'}>✕</button>
      </div>`
    : '';
  // 名字搜索 + 视图切换：外层不再放视频类型分类
  const tcTopRow = openColl ? ''
    : `<div class="tc-toprow"><span class="tc-sp"></span>${tcSearch}${collViewSw}</div>`;
  view.innerHTML = `<div class="dl-top"><h1>🗂 按标签组合集 <small style="font-size:12px;color:var(--muted)">按下载视频的标签自动归堆，也能手工挑视频建；不占下载页其它位置</small></h1></div>
    <div class="dl-pages tc-pages">
      <button class="dl-page" data-dlpage="done">✓ 已完成<small>${allItems.filter(x => x.status === 'done').length}</small></button>
      <button class="dl-page" data-dlpage="busy">⏬ 下载中<small>${allItems.filter(x => typeof x.status === 'string' && (x.status.startsWith('downloading') || x.status === 'queued' || x.status === 'paused')).length}</small></button>
      <button class="dl-page on" data-dlpage="tagcoll" title="按视频的标签自动归堆，也可以手工挑视频建">🗂 按标签组合集</button>
    </div>
    <div class="tcf-filter${state.tcFilterShut ? ' shut' : ''}" id="tcfFilter">
      <div class="tcf-hd" id="tcfHd">
        <b>🔎 标签筛选 <small style="font-weight:400;opacity:.7">选几个标签，列出同时带这些标签的视频（交集）</small></b>
        <span class="tc-sp"></span>
        <span id="tcfCount" class="hint"></span>
        <button class="mini" id="tcfClear">清空</button>
        <button class="mini" id="tcfToggle">${state.tcFilterShut ? '展开' : '收起'}</button>
      </div>
      <div class="tcf-body">
        <div class="tcf-results" id="tcfResults"></div>
        <div class="tcf-splitter" id="tcfSplitter" title="拖动调节左右栏宽"></div>
        <div class="tcf-tagcols">
          <div class="tcf-col${state.tcfColShutOf ? ' col-shut' : ''}"><div class="tcf-colhd">🏷 官方标签 <button class="tcf-colbtn" data-tcfcol="of" title="往上收起 / 放下来">${state.tcfColShutOf ? '▼ 展开' : '▲ 收起'}</button></div><input class="tcf-q" data-q="of" type="search" placeholder="🔎 搜官方标签" /><div class="tc-pick tcf-pick">${officialPickHtml('data-ft', v => state.tcFilterTags.has(v))}</div></div>
          <div class="tcf-col tcf-col-extra${state.tcfColShutEx ? ' col-shut' : ''}"><div class="tcf-colhd">📺 非官方标签 <small style="font-weight:400;opacity:.7">（来自下载视频，${extraTags.length} 个）</small> <button class="tcf-colbtn" data-tcfcol="ex" title="往上收起 / 放下来">${state.tcfColShutEx ? '▼ 展开' : '▲ 收起'}</button></div><input class="tcf-q" data-q="ex" type="search" placeholder="🔎 搜非官方标签" /><div class="tc-pick tcf-pick">${extraPickHtml('data-ft', v => state.tcFilterTags.has(v))}</div></div>
        </div>
      </div>
    </div>
    ${tcTopRow}
    <div class="tc-list"><div id="tcCollEdit" class="tc-colledit"></div>${collHtml}${(!openColl && colls.length && collsShown.length) ? `<div class="empty tc-coll-nores tc-coll-hide" id="tcCollNoRes" hidden>没找到名字含「<b id="tcCollNoResQ"></b>」的合集。<button class="mini" id="tcCollNoResClear">清空搜索</button></div>` : ''}</div>
    </div>`;

  // ===== 标签交集筛选 =====
  const tcfRoot = document.getElementById('tcfFilter');
  const tcfPick = tcfRoot;   // 两栏（官方/非官方）里的标签都在这里绑定
  const tcfResults = document.getElementById('tcfResults');
  const tcfCount = document.getElementById('tcfCount');
  // v489：筛选结果（含手工挑视频池、已勾选区）也能排序；时间取下载项 at（文件落盘修改时间，没落盘取开跑时间）
  const TCF_SORTS = [
    ['default', '默认顺序'],
    ['timeDesc', '时间 新→旧'], ['timeAsc', '时间 旧→新'],
    ['nameAsc', '名称 A→Z'], ['nameDesc', '名称 Z→A'],
  ];
  if (state.tcfSort === undefined) {
    try { state.tcfSort = localStorage.getItem('tcfSort') || 'default'; } catch (e) { state.tcfSort = 'default'; }
  }
  if (!TCF_SORTS.some(x => x[0] === state.tcfSort)) state.tcfSort = 'default';
  const tcfTitleOf = x => String((x && (x.title || x.name)) || '');
  const tcfSortItems = (arr) => {
    const m = state.tcfSort || 'default';
    if (m === 'default') return arr;
    const d = m.endsWith('Desc') ? -1 : 1;
    const cmp = m.startsWith('time')
      ? (a, b) => Number((a && a.at) || 0) - Number((b && b.at) || 0)
      : (a, b) => tcfTitleOf(a).localeCompare(tcfTitleOf(b), 'zh-CN');
    return [...arr].sort((a, b) => cmp(a, b) * d || tcfTitleOf(a).localeCompare(tcfTitleOf(b), 'zh-CN'));
  };
  const drawTcf = () => {
    const wanted = [...state.tcFilterTags];
    state.tcfSortOpen = false;
    // 结果栏里可以自由勾选想要的视频（全选/清空/点一下切换都行），勾中的能直接建成合集
    if (!state.tcfSel) state.tcfSel = new Set();
    if (state.tcfPoolAll === undefined) state.tcfPoolAll = false;
    if (state.tcfManQ === undefined) state.tcfManQ = '';
    if (state.tcfHitQ === undefined) state.tcfHitQ = '';
    const sel = state.tcfSel;
    // 只清理硬盘上已经不存在的视频；换标签、取消标签时之前勾的一律保留，方便跨标签凑合集
    const livePaths = new Set(allItems.map(x => x.path));
    [...sel].forEach(p => { if (!livePaths.has(p)) sel.delete(p); });
    // 同步 chip 选中态
    tcfPick.querySelectorAll('[data-ft]').forEach(el => el.classList.toggle('on', state.tcFilterTags.has(el.dataset.ft)));
    const hits = wanted.length ? allItems.filter(x => hasAllTags(x.tags, wanted)) : [];
    // 「＋ 手工挑视频」：一个标签都不选也能把全部下载列出来勾，建的就是纯手选合集
    const manual = state.tcfPoolAll === true;
    const manQ = manual ? String(state.tcfManQ || '').trim() : '';
    // v492：标签筛选出来的结果也能再搜；只在当前命中集合里过滤，不离开已选标签
    const hitQ = manual ? '' : String(state.tcfHitQ || '').trim();
    // v490：手工挑视频池按标题/文件名/作者/番号/类型/文件夹/标签搜索，空格分隔多个词全部命中
    const manHay = x => {
      const tags = Array.isArray(x.tags) ? x.tags : [];
      return [x.title, x.name, x.code, x.author, x.genre, x.folder, ...tags, ...tags.map(t => _tagLabel(t))]
        .filter(Boolean).join(' ').toLowerCase();
    };
    const qWords = manQ ? manQ.toLowerCase().split(/\s+/).filter(Boolean) : [];
    const manPool = qWords.length ? allItems.filter(x => { const hay = manHay(x); return qWords.every(w => hay.includes(w)); }) : allItems;
    const hitWords = hitQ ? hitQ.toLowerCase().split(/\s+/).filter(Boolean) : [];
    const hitPool = hitWords.length ? hits.filter(x => { const hay = manHay(x); return hitWords.every(w => hay.includes(w)); }) : hits;
    // 先对完整结果排序再截断 300，保证「时间 新→旧」排出来的就是最新的那些，而不是最早 300 个里再排
    const pool = tcfSortItems(manual ? manPool : hitPool);
    const shown = pool.length > 300 ? pool.slice(0, 300) : pool;
    const viewTiles = state.tcFilterView === 'tiles';
    tcfCount.textContent = manual
      ? (manQ ? `手工挑视频 · 找到 ${manPool.length} 个（共 ${allItems.length} 个）` : `手工挑视频 · 全部下载 ${allItems.length} 个`)
      : (wanted.length
        ? (hitQ ? `筛选结果中找到 ${hitPool.length} 个（共命中 ${hits.length} 个）` : `命中 ${hits.length} 个视频 · 同时含 ${wanted.length} 个标签`)
        : '还没选标签');
    // 已勾选的视频固定显示在结果栏最上面，下面接着显示当前筛选出来的视频
    const tagCollOf = new Map();        // path -> [标签合集名...]，只在视频确实进了手工合集时才有
    (colls || []).forEach(cl => (cl.items || []).forEach(it => {
      const a = tagCollOf.get(it.path) || [];
      if (!a.includes(cl.name)) a.push(cl.name);
      tagCollOf.set(it.path, a);
    }));
    const tileOf = x => {
      const on = sel.has(x.path);
      const multi = (tagCollOf.get(x.path) || []);
      return `<div class="tcf-tile${on ? ' sel' : ''}" data-file="${esc(x.path)}" title="${esc(x.title || x.name || '')}">
         <button class="tcf-check${on ? ' on' : ''}" data-sel="${esc(x.path)}" title="${on ? '取消选中' : '选中这个视频'}">✓</button>
         ${multi.length > 1 ? `<i class="tcf-multi" title="也在别的合集里：${esc(multi.join(' / '))}">🗂</i>` : ''}
         <div class="tcf-thumb">${x.cover ? `<img loading="lazy" src="${esc(imgSrc(x.cover))}" alt="" onerror="this.style.display='none'"/>` : '<i>🎬</i>'}</div>
         <div class="tcf-name" title="${esc(x.title || x.name || '')}">${esc(x.title || x.name || '')}</div>
       </div>`;
    };
    const selItems = tcfSortItems([...sel].map(p => allItems.find(x => x.path === p)).filter(Boolean));
    const selHtml = selItems.length ? `<div class="tcf-selzone" id="tcfSelZone">
      <div class="tcf-selhd"><b>✅ 已勾选 ${selItems.length} 个视频</b><span class="hint">跨标签保留 · 换标签继续勾，能把不同标签的视频合在一起</span><span class="tc-sp"></span><button class="mini" id="tcfSelZoneClear" title="清掉所有已勾选的视频">✕ 清空勾选</button></div>
      ${viewTiles ? `<div class="tcf-tiles">${selItems.map(tileOf).join('')}</div>`
        : `<div class="tcf-list">${selItems.map(x => tcfRowHtml(x, sel)).join('')}</div>`}
    </div>` : '';
    const bindSelClear = () => {
      const b = document.getElementById('tcfSelZoneClear');
      if (b) b.onclick = (ev) => { ev.stopPropagation(); sel.clear(); drawTcf(); };
    };
    if (!wanted.length && !manual) {
      tcfResults.classList.toggle('empty', !selItems.length);
      tcfResults.innerHTML = selHtml + `<div class="tcf-empty-tip"><div class="tcf-empty-ico">🏷️</div>
        <div class="tcf-empty-tx">点右边的标签，可多选<br/>列出的视频会<b>同时含有</b>所有选中的标签</div>
        <div class="tcf-manbar"><button class="mini on" id="tcfPoolAll" title="不按标签，直接把全部下载列出来，自由勾选想进合集的视频">＋ 手工挑视频</button></div></div>`;
      const pb0 = document.getElementById('tcfPoolAll');
      if (pb0) pb0.onclick = (ev) => { ev.stopPropagation(); state.tcfPoolAll = true; drawTcf(); };
      bindSelClear();
      return;
    }
    const keepToolbar = manual ? !!manQ : !!hitQ;   // 搜索没结果也保留搜索框和工具条，方便改关键词
    tcfResults.classList.toggle('empty', !shown.length && !selItems.length && !keepToolbar);
    if (!shown.length && !keepToolbar) {
      tcfResults.innerHTML = selHtml + `<div class="tcf-empty-tip"><div class="tcf-empty-ico">🔍</div>
        <div class="tcf-empty-tx">${manual ? '下载库里还没有能挑的视频' : `没有视频同时带这 ${wanted.length} 个标签<br/>去掉一两个再看看`}</div></div>`;
      bindSelClear();
      return;
    }
    const selN = sel.size;
    const viewBtnsHtml = `<button class="${viewTiles ? 'on' : ''}" data-tcfview="tiles">▦ 方块</button>
      <button class="${!viewTiles ? 'on' : ''}" data-tcfview="list">≡ 列表</button>`;
    const sortBoxHtml = `<div class="dl-vswbox tcf-sortbox" id="tcfSortBox">
        <button class="dl-vs-toggle" id="tcfSortToggle" title="给这里列出的视频排序（时间按文件修改时间，新下载的排在前面）"><span>排序</span><i class="dl-vs-cur">${esc(TCF_SORTS.find(x => x[0] === state.tcfSort)[1])}</i><b class="dl-vs-caret">▾</b></button>
        <div class="dl-vs-pop" id="tcfSortPop" role="menu">${TCF_SORTS.map(([v, label]) => `<button data-tcfsort="${v}" class="${state.tcfSort === v ? 'on' : ''}">${esc(label)}</button>`).join('')}</div>
      </div>`;
    const poolBtnHtml = `<button class="mini${manual ? ' on' : ''}" id="tcfPoolAll" title="${manual ? '回到只列标签命中的视频' : '不按标签，把全部下载列出来自由勾'}">${manual ? '◀ 只看命中' : '＋ 手工挑视频'}</button>`;
    const selBtnsHtml = `${poolBtnHtml}
        <button class="mini" id="tcfSelAll" title="把结果里的视频全勾上">☑ 全选</button>
        <button class="mini" id="tcfSelInv" title="已选的取消、没选的勾上">⇄ 反选</button>
        <button class="mini" id="tcfSelNone" title="全部取消勾选"${selN ? '' : ' disabled'}>✕ 清空勾选</button>
        <span class="hint" id="tcfSelCnt">已选 <b id="tcfSelNum">${selN}</b> 个 · 继续点视频可多选</span>`;
    const makeBtnHtml = `<button class="mini on" id="tcfSelMake" title="用勾选的视频新建一个本地合集"${selN ? '' : ' disabled'}>＋ 用勾选建合集</button>`;
    const playAllHtml = `<button class="tcf-playall" id="tcfPlayAll" title="按当前顺序连续播放这里的全部视频">▶ 播放全部（${shown.filter(x => x.exists).length}）</button>`;
    // v490：手工挑视频时顶行放搜索框（红框位置），底行放「建合集 + 排序 + 播放全部」
    const switcher = manual
      ? `<div class="tcf-viewsw dl-viewsw tcf-manview">
        <div class="tcf-vrow tcf-vrow-top">
          ${viewBtnsHtml}
          <div class="dl-search tcf-mansearch${manQ ? ' on' : ''}" id="tcfManSearch" title="搜索手工挑选池：标题、标签、作者、番号、文件名，空格分隔多个词">
            <i class="dl-search-ico">🔍</i>
            <input id="tcfManQ" type="search" spellcheck="false" autocomplete="off" placeholder="搜索视频标题 / 标签 / 作者 / 番号…" value="${esc(state.tcfManQ || '')}" />
            ${manQ ? `<button type="button" class="dl-search-clear" id="tcfManQClear" title="清空搜索，显示全部下载">✕</button>` : ''}
          </div>
        </div>
        <div class="tcf-selbar tcf-vrow tcf-vrow-acts">${selBtnsHtml}</div>
        <div class="tcf-vrow tcf-vrow-bot">${makeBtnHtml}${sortBoxHtml}${playAllHtml}</div>
      </div>`
      : `<div class="tcf-viewsw dl-viewsw tcf-hitsw">
        <div class="tcf-vrow tcf-vrow-top">
          ${viewBtnsHtml}
          <div class="dl-search tcf-mansearch tcf-hitsearch${hitQ ? ' on' : ''}" id="tcfHitSearch" title="搜索当前标签筛选结果：标题、标签、作者、番号、文件名，空格分隔多个词">
            <i class="dl-search-ico">🔍</i>
            <input id="tcfHitQ" type="search" spellcheck="false" autocomplete="off" placeholder="在当前筛选结果里搜索：标题 / 标签 / 作者 / 番号…" value="${esc(state.tcfHitQ || '')}" />
            ${hitQ ? `<button type="button" class="dl-search-clear" id="tcfHitQClear" title="清空搜索，显示全部筛选结果">✕</button>` : ''}
          </div>
          ${sortBoxHtml}
        </div>
        <div class="tcf-selbar tcf-vrow tcf-vrow-acts">${selBtnsHtml}</div>
        <div class="tcf-vrow tcf-vrow-bot">${makeBtnHtml}${playAllHtml}</div>
      </div>`;
    // 手工挑视频时按「这个视频本来属于哪个合集」分组 —— 用下载页那套 类型|||文件夹 当合集，
    // 不是手工建过的标签合集（那个可能是空的）。点合集名能整组勾上／取消
    let groups = null;
    // v490：默认顺序下保留按原文件夹分组；选了时间/名称排序就平铺，避免分组把全局排序顺序打乱
    if (manual && shown.length && state.tcfSort === 'default') {
      const map = new Map();            // gkey -> items[]
      shown.forEach(x => {
        const k = gkey(x);
        if (!map.has(k)) map.set(k, []);
        map.get(k).push(x);
      });
      groups = [...map.entries()]
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
        .map(([k, items]) => ({ id: k, name: gGenre(k) + ' · ' + gFolder(k), genre: gGenre(k), folder: gFolder(k), items }));
    }
    const gbar = groups
      ? `<div class="tcf-gbar"><span class="hint">按它本来属于的 ${groups.length} 个合集分组：</span>${groups
          .map(g => `<button class="mini" data-csel="${esc(g.id)}" title="${esc(g.name)} · 把这个合集的 ${g.items.length} 个视频一起勾上／取消">🗂 ${esc(g.folder)} ${g.items.length}</button>`).join('')}</div>`
      : '';
    // 已勾选的视频固定显示在上面红框区，下面只显示还没勾的，避免同一个视频出现两次
    const rest = shown.filter(x => !sel.has(x.path));
    const restEmpty = shown.length > 0 && (groups ? groups.every(g => g.items.every(x => sel.has(x.path))) : rest.length === 0);
    const restHint = restEmpty ? `<div class="hint" style="margin:8px 0">筛选出来的视频已经全部勾上，都在上面了</div>` : '';
    const noResHtml = (((manual && manQ) || (!manual && hitQ)) && !shown.length)
      ? `<div class="tcf-noresult"><div class="tcf-noresult-ico">🔎</div><div>没找到含「<b>${esc(manual ? manQ : hitQ)}</b>」的视频<br/><span class="hint">${manual ? '换个关键词试试；可搜标题、文件名、标签、作者、番号、类型和文件夹' : '只在当前标签筛选结果里搜；换个关键词试试，或清空搜索看全部筛选结果'}</span></div><button type="button" class="mini on" id="${manual ? 'tcfManQClear2' : 'tcfHitQClear2'}">清空搜索</button></div>`
      : '';
    const body = noResHtml || (groups
      ? gbar + restHint + groups.map(g => {
          const restItems = g.items.filter(x => !sel.has(x.path));
          if (!restItems.length) return '';
          return `<div class="tcf-gsec">
          <div class="tcf-ghd">${g.id
            ? `<button class="mini" data-csel="${esc(g.id)}" title="整组勾上／取消">🗂 ${esc(g.name)}</button>`
            : `<span class="tcf-gnm">${esc(g.name)}</span>`}<span class="hint">${restItems.length} 个</span></div>
          ${viewTiles
            ? `<div class="tcf-tiles">${restItems.map(tileOf).join('')}</div>`
            : `<div class="tcf-list">${restItems.map(x => tcfRowHtml(x, sel)).join('')}</div>`}
        </div>`;
        }).join('')
      : restHint + (viewTiles
        ? `<div class="tcf-tiles">${rest.map(tileOf).join('')}</div>`
        : `<div class="tcf-list">${rest.map(x => tcfRowHtml(x, sel)).join('')}</div>`));
    const moreHint = pool.length > shown.length
      ? `<div class="hint" style="margin:6px 0 0">还有 ${pool.length - shown.length} 个没列出来，${manual ? '用上面的搜索缩小范围，或换个排序看看' : '用右边的标签缩一下范围'}</div>`
      : '';
    // 「用勾选建合集」的面板：状态存在 state 里跟着重画 —— 以前是临时插一段 DOM，
    // 这页只要被重画一次（切视图、改标签、焦点/滚动引起的重绘都算）它就当场没了
    if (!(state.tcfMkTags instanceof Set)) state.tcfMkTags = new Set();
    const mkOn = state.tcfMkOpen === true && sel.size > 0;
    if (!mkOn && state.tcfMkOpen) state.tcfMkOpen = false;
    let mkTagsAll = [];
    if (mkOn) {
      const set = new Set();
      sel.forEach(p => { const it = allItems.find(i => i.path === p); (it && it.tags || []).forEach(t => set.add(String(t))); });
      mkTagsAll = [...set];
    }
    const mkHtml = mkOn ? `<div class="tcf-mk" id="tcfMakeBox">
        <div class="tcf-mk-hd"><b>＋ 用勾选的 ${sel.size} 个视频建合集</b>
          <small>勾中的视频一定进合集${mkTagsAll.length ? '；下面是从它们身上带的标签，点一下才一起绑定（不点就只按勾选建档）' : '；这些视频没有标签，只按勾选建档'}</small></div>
        <div class="tcf-mk-row"><input id="tcfMkName" placeholder="合集名字（例：本季最爱）" maxlength="60" value="${esc(state.tcfMkName || '')}" /></div>
        <div class="tcf-mk-tags" id="tcfMkTags">${mkTagsAll.map(t =>
          `<span class="dl-tagchip" data-mk="${esc(t)}" title="点一下把这个标签也绑进合集">${esc(_tagLabel(t))}</span>`).join('')
          || '<span class="hint">勾选的视频身上没有标签，只按勾选建档</span>'}</div>
        <div class="tcf-mk-row"><button class="mini on" id="tcfMkGo">创建合集</button>
          <button class="mini" id="tcfMkNo">取消</button>
          <span class="hint" id="tcfMkTip">名字起好点「创建合集」</span></div>
      </div>` : '';
    // 重画会把节点全换掉，横向滚到哪、纵向滚到哪都得自己记住再还回去
    const keepFocus = document.activeElement && document.activeElement.id && document.activeElement.id.startsWith('tcfMk')
      ? document.activeElement.id : '';
    const keepGSL = (() => { const g = document.querySelector('.tcf-gbar'); return g ? g.scrollLeft : 0; })();
    const keepTop = tcfResults.scrollTop;
    tcfResults.innerHTML = switcher + selHtml + mkHtml + body + moreHint;
    bindSelClear();
    if (keepFocus) { const el = document.getElementById(keepFocus); if (el) el.focus(); }
    if (keepGSL) { const g = document.querySelector('.tcf-gbar'); if (g) g.scrollLeft = keepGSL; }
    if (keepTop) tcfResults.scrollTop = keepTop;
    // v490：手工挑视频搜索框：边打边筛，输入法组合期间绝不重画；清空/ESC 恢复全部下载
    const clearManQ = () => {
      state.tcfManQ = '';
      drawTcf();
      tcfResults.scrollTop = 0;
      const el = document.getElementById('tcfManQ');
      if (el) el.focus();
    };
    const manQEl = document.getElementById('tcfManQ');
    if (manQEl) {
      let composing = false;
      const applyManQ = () => {
        const next = manQEl.value;
        if ((state.tcfManQ || '') === next) return;
        state.tcfManQ = next;
        drawTcf();
        tcfResults.scrollTop = 0;
        const el = document.getElementById('tcfManQ');
        if (el) {
          el.focus();
          const L = el.value.length;
          try { el.setSelectionRange(L, L); } catch (e) {}
        }
      };
      manQEl.addEventListener('compositionstart', () => { composing = true; });
      manQEl.addEventListener('compositionend', () => { composing = false; applyManQ(); });
      manQEl.oninput = (ev) => {
        if (composing || (ev && ev.isComposing)) return;
        applyManQ();
      };
      manQEl.onkeydown = (ev) => {
        if (ev.isComposing) return;
        if (ev.key === 'Enter') ev.preventDefault();
        if (ev.key === 'Escape' && state.tcfManQ) { ev.preventDefault(); clearManQ(); }
      };
    }
    const manClear1 = document.getElementById('tcfManQClear');
    if (manClear1) manClear1.onclick = (ev) => { ev.stopPropagation(); clearManQ(); };
    const manClear2 = document.getElementById('tcfManQClear2');
    if (manClear2) manClear2.onclick = (ev) => { ev.stopPropagation(); clearManQ(); };
    // v492：标签筛选结果的再搜索：同样边打边筛、保留输入焦点，ESC/清空按钮恢复全部筛选结果
    const clearHitQ = () => {
      state.tcfHitQ = '';
      drawTcf();
      tcfResults.scrollTop = 0;
      const el = document.getElementById('tcfHitQ');
      if (el) el.focus();
    };
    const hitQEl = document.getElementById('tcfHitQ');
    if (hitQEl) {
      let composing = false;
      const applyHitQ = () => {
        const next = hitQEl.value;
        if ((state.tcfHitQ || '') === next) return;
        state.tcfHitQ = next;
        drawTcf();
        tcfResults.scrollTop = 0;
        const el = document.getElementById('tcfHitQ');
        if (el) {
          el.focus();
          const L = el.value.length;
          try { el.setSelectionRange(L, L); } catch (e) {}
        }
      };
      hitQEl.addEventListener('compositionstart', () => { composing = true; });
      hitQEl.addEventListener('compositionend', () => { composing = false; applyHitQ(); });
      hitQEl.oninput = (ev) => {
        if (composing || (ev && ev.isComposing)) return;
        applyHitQ();
      };
      hitQEl.onkeydown = (ev) => {
        if (ev.isComposing) return;
        if (ev.key === 'Enter') ev.preventDefault();
        if (ev.key === 'Escape' && state.tcfHitQ) { ev.preventDefault(); clearHitQ(); }
      };
    }
    const hitClear1 = document.getElementById('tcfHitQClear');
    if (hitClear1) hitClear1.onclick = (ev) => { ev.stopPropagation(); clearHitQ(); };
    const hitClear2 = document.getElementById('tcfHitQClear2');
    if (hitClear2) hitClear2.onclick = (ev) => { ev.stopPropagation(); clearHitQ(); };
    tcfResults.querySelectorAll('[data-tcfview]').forEach(b => b.onclick = () => {
      state.tcFilterView = b.dataset.tcfview; drawTcf();
    });
    const tcfSortBox = document.getElementById('tcfSortBox');
    const tcfSortToggle = document.getElementById('tcfSortToggle');
    if (tcfSortBox && tcfSortToggle) {
      tcfSortToggle.onclick = (ev) => {
        ev.stopPropagation();
        state.tcfSortOpen = !state.tcfSortOpen;
        tcfSortBox.classList.toggle('open', state.tcfSortOpen);
        tcfSortToggle.classList.toggle('open', state.tcfSortOpen);
        if (state.tcfSortOpen) {
          // v490：先同步定位一次，再在下一帧复核；后台/headless 页 rAF 不跑时也不会退回默认的 fixed 右下角
          _fitDlVsPop(tcfSortBox);
          requestAnimationFrame(() => _fitDlVsPop(tcfSortBox));
          const closer = (e) => {
            if (tcfSortBox.contains(e.target)) return;
            state.tcfSortOpen = false;
            tcfSortBox.classList.remove('open');
            tcfSortToggle.classList.remove('open');
            document.removeEventListener('mousedown', closer, true);
          };
          document.addEventListener('mousedown', closer, true);
        }
      };
      tcfSortBox.querySelectorAll('[data-tcfsort]').forEach(b => b.onclick = (ev) => {
        ev.stopPropagation();
        state.tcfSort = b.dataset.tcfsort;
        state.tcfSortOpen = false;
        try { localStorage.setItem('tcfSort', state.tcfSort); } catch (e) {}
        drawTcf();
      });
    }
    // 点合集（分组标题或顶部那排按钮）：整组勾上；已经全勾了就整组取消
    tcfResults.querySelectorAll('[data-csel]').forEach(b => b.onclick = (ev) => {
      ev.stopPropagation();
      const g = (groups || []).find(x => x.id === b.dataset.csel);
      if (!g) return;
      const paths = g.items.map(x => x.path);
      const allOn = paths.every(p => sel.has(p));
      paths.forEach(p => { if (allOn) sel.delete(p); else sel.add(p); });
      drawTcf();
    });
    const playable = shown.filter(x => x.exists);
    tcfResults.querySelectorAll('[data-sel]').forEach(b => {
      b.onclick = (ev) => {
        ev.stopPropagation(); ev.preventDefault();
        const p = b.dataset.sel;
        if (sel.has(p)) sel.delete(p); else sel.add(p);
        drawTcf();
      };
      b.onmousedown = ev => ev.stopPropagation();
    });
    const bindMini = (id, fn) => { const b = document.getElementById(id); if (b) b.onclick = fn; };
    bindMini('tcfPoolAll', (ev) => { ev.stopPropagation(); if (manual) state.tcfManQ = ''; state.tcfPoolAll = !manual; drawTcf(); });
    bindMini('tcfSelAll', (ev) => { ev.stopPropagation(); shown.forEach(x => sel.add(x.path)); drawTcf(); });
    bindMini('tcfSelInv', (ev) => {
      ev.stopPropagation();
      const cur = new Set(sel);
      shown.forEach(x => { if (cur.has(x.path)) sel.delete(x.path); else sel.add(x.path); });
      drawTcf();
    });
    bindMini('tcfSelNone', (ev) => { ev.stopPropagation(); sel.clear(); drawTcf(); });
    // 勾完之后直接建合集：勾中的视频强制进合集（pinned），标签默认拿它们身上的标签。
    // 打开/关掉只改 state，面板本身由上面那段模板画出来，重画不会把它冲掉
    bindMini('tcfSelMake', (ev) => {
      ev.stopPropagation();
      if (!sel.size) return;
      state.tcfMkOpen = !state.tcfMkOpen;
      if (!state.tcfMkOpen) { state.tcfMkName = ''; state.tcfMkTags = new Set(); }
      drawTcf();
    });
    const mkBox = document.getElementById('tcfMakeBox');
    if (mkBox) {
      const paths = [...sel];
      const mkPicked = state.tcfMkTags;
      const tip = mkBox.querySelector('#tcfMkTip');
      const syncTip = () => {
        tip.textContent = mkPicked.size
          ? `勾选 ${paths.length} 个视频 + 绑定 ${mkPicked.size} 个标签`
          : `只按勾选 ${paths.length} 个视频建档（不绑标签）`;
      };
      mkBox.querySelectorAll('[data-mk]').forEach(ch => {
        const v = ch.dataset.mk;
        ch.classList.toggle('on', mkPicked.has(v));
        ch.onclick = () => {
          if (mkPicked.has(v)) { mkPicked.delete(v); ch.classList.remove('on'); } else { mkPicked.add(v); ch.classList.add('on'); }
          syncTip();
        };
      });
      syncTip();
      const nm = mkBox.querySelector('#tcfMkName');
      if (nm) { nm.oninput = () => { state.tcfMkName = nm.value; }; nm.focus(); }
      mkBox.querySelector('#tcfMkNo').onclick = () => {
        state.tcfMkOpen = false; state.tcfMkName = ''; state.tcfMkTags = new Set(); drawTcf();
      };
      mkBox.querySelector('#tcfMkGo').onclick = async (e2) => {
        const name = (nm ? nm.value : '').trim();
        if (!name) { toast('先给合集起个名字'); if (nm) nm.focus(); return; }
        if (!mkPicked.size && !paths.length) { toast('至少选一个标签或勾一个视频'); return; }
        const b2 = e2.currentTarget; b2.disabled = true; b2.textContent = '创建中…';
        try {
          const cr = await api('/api/tag-colls', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, tags: [...mkPicked], pinned: paths }) });
          toast(`合集「${name}」已创建（${paths.length} 个视频），已在下方合集列表里高亮定位`);
          state.tcfMkOpen = false; state.tcfMkName = ''; state.tcfMkTags = new Set();
          state.tcfSortOpen = false;
          sel.clear();
          // v489：强制拉最新合集列表，并退出旧合集详情/搜索/分类过滤后定位到新建的那个（修「创了找不到」）
          state.tcCollOpen = ''; state.tcCollGenre = ''; state.tcCollQ = '';
          await renderTagCollPage(allItems, true);
          const newId = cr && cr.id;
          if (newId) {
            requestAnimationFrame(() => {
              let hit = null;
              view.querySelectorAll('.tc-list .tc-tile[data-coll-open], .tc-list .tc-group-card[data-coll-id]').forEach(el => {
                if (!hit && (el.dataset.collOpen === newId || el.dataset.collId === newId)) hit = el;
              });
              if (hit) {
                hit.scrollIntoView({ block: 'center', behavior: 'smooth' });
                hit.classList.add('tc-new-hit');
                setTimeout(() => hit.classList.remove('tc-new-hit'), 3200);
              }
            });
          }
        } catch (err) {
          toast('创建失败：' + err.message, 5000);
          b2.disabled = false; b2.textContent = '创建合集';
        }
      };
    }
    const playAllBtn = document.getElementById('tcfPlayAll');
    if (playAllBtn) playAllBtn.onclick = () => {
      if (!playable.length) { toast('这里的视频都不在磁盘上了'); return; }
      if (typeof playLocal === 'function') playLocal(playable[0], { queue: playable, index: 0, keepOrder: true, autoplay: true });
    };
    tcfResults.querySelectorAll('[data-file]').forEach(el => {
      const it = shown.find(x => x.path === el.dataset.file);
      if (!it) return;
      // 筛选结果里的视频只负责勾选：点整张方块或整行切换选中，可连续点多选；
      // 播放统一走工具栏的「▶ 播放全部」，避免想挑几个视频时一点就跳进播放器。
      el.onclick = (ev) => {
        if (ev.target.closest('.tcf-tagbtn')) return;
        const p = it.path;
        if (sel.has(p)) sel.delete(p); else sel.add(p);
        drawTcf();
      };
      el.ondblclick = ev => ev.preventDefault();
      const tagBtn = el.querySelector('.tcf-tagbtn');
      if (tagBtn) tagBtn.onclick = (ev) => { ev.stopPropagation(); openDlTagPop(it, tagBtn); };
    });
  };
  // 标签太多不好找：每栏顶上给一个搜索框，输入即时过滤（无命中给提示）
  if (!state.tcfQ) state.tcfQ = {};
  const bindTagSearch = (root, key) => {
    if (!root) return;
    root.querySelectorAll('.tcf-q').forEach(inp => {
      const col = inp.closest('.tcf-col');
      if (!col) return;
      const k = key + (inp.dataset.q || '');
      inp.value = state.tcfQ[k] || '';
      // 搜索框右边挂一个一键清空的叉，输入为空的时候藏起来
      let wrap = inp.parentElement;
      if (!wrap || !wrap.classList.contains('tcf-qwrap')) {
        wrap = document.createElement('div');
        wrap.className = 'tcf-qwrap';
        inp.parentElement.insertBefore(wrap, inp);
        wrap.appendChild(inp);
      }
      let clr = wrap.querySelector('.tcf-qclr');
      if (!clr) {
        clr = document.createElement('button');
        clr.type = 'button';
        clr.className = 'tcf-qclr';
        clr.title = '清除搜索';
        clr.textContent = '✕';
        wrap.appendChild(clr);
      }
      const kick = () => { clr.hidden = !inp.value; };
      clr.hidden = !inp.value;
      const apply = () => {
        const q = inp.value.trim().toLowerCase();
        const box = col.querySelector('.tc-pick');
        if (!box) return;
        let shown = 0;
        box.querySelectorAll('.dl-tagchip').forEach(ch => {
          // 只按标签名匹配，别把后面那个「出现次数」的数字也算进去
          let label = ch.textContent;
          const n = ch.querySelector('.tc-n');
          if (n) label = label.replace(n.textContent, '');
          const ok = !q || label.trim().toLowerCase().includes(q);
          ch.hidden = !ok;
          if (ok) shown++;
        });
        box.querySelectorAll('.tc-group').forEach(g => {
          g.hidden = ![...g.querySelectorAll('.dl-tagchip')].some(c => !c.hidden);
        });
        let none = box.querySelector('.tcf-qnone');
        if (!none) {
          none = document.createElement('div');
          none.className = 'tcf-qnone hint';
          none.textContent = '没有匹配的标签，换个词试试';
          box.appendChild(none);
        }
        none.hidden = !q || shown > 0;
        kick();
      };
      inp.oninput = () => { state.tcfQ[k] = inp.value; apply(); };
      clr.onclick = (ev) => {
        ev.stopPropagation();
        inp.value = '';
        state.tcfQ[k] = '';
        apply();
        inp.focus();
      };
      // 点搜索框不要把整栏的点击事件带跑，也不让空格翻页
      inp.onclick = (ev) => ev.stopPropagation();
      inp.onkeydown = (ev) => ev.stopPropagation();
      apply();
    });
  };
  bindTagSearch(tcfRoot, 'f');
  tcfPick.querySelectorAll('[data-ft]').forEach(el => el.onclick = () => {
    const v = el.dataset.ft;
    if (state.tcFilterTags.has(v)) state.tcFilterTags.delete(v); else state.tcFilterTags.add(v);
    drawTcf();
  });
  document.getElementById('tcfClear').onclick = () => { state.tcFilterTags.clear(); drawTcf(); };
  // 官方 / 非官方两栏的收纳按钮：只切换本栏 .tc-pick 的显隐，不重画整个页面。
  // v493：编辑合集时动态塞进来的标签栏也要绑定（之前只绑了页面初始节点，编辑框里的收起按钮点不动）。
  const bindTagCols = (root) => {
    if (!root) return;
    root.querySelectorAll('[data-tcfcol]').forEach(b => {
      b.onclick = (ev) => {
        ev.stopPropagation();
        const ex = b.dataset.tcfcol === 'ex';
        const shut = ex ? !state.tcfColShutEx : !state.tcfColShutOf;
        if (ex) state.tcfColShutEx = shut; else state.tcfColShutOf = shut;
        try { localStorage.setItem(ex ? 'tcfColEx' : 'tcfColOf', shut ? '1' : '0'); } catch (e) {}
        const col = b.closest('.tcf-col');
        col.classList.toggle('col-shut', shut);
        // 两套标签栏现在都是「往上收」的横条，统一用上下箭头
        b.textContent = shut ? '▼ 展开' : '▲ 收起';
        // 非官方栏收起后官方栏要占满剩余宽度：用容器 class 让 CSS 重分配列宽
        const colsBox = col.closest('.tcf-tagcols, .tc-picks');
        if (!colsBox) return;
        const shutCount = colsBox.querySelectorAll('.tcf-col.col-shut').length;
        colsBox.classList.toggle('one-shut', shutCount === 1);
        colsBox.classList.toggle('both-shut', shutCount >= 2);
      };
    });
  };
  bindTagCols(tcfRoot);
  document.getElementById('tcfToggle').onclick = (ev) => {
    state.tcFilterShut = !state.tcFilterShut;
    tcfRoot.classList.toggle('shut', state.tcFilterShut);
    ev.currentTarget.textContent = state.tcFilterShut ? '展开' : '收起';
  };
  drawTcf();
  // 左右栏宽自由拖拽：记住比例，下次进来还是你调的宽度
  const splitter = document.getElementById('tcfSplitter');
  if (splitter) {
    const body = splitter.parentElement;
    const applyRatio = () => {
      let r = 0.48;
      try { r = parseFloat(localStorage.getItem('tcfSplit') || '0.48') || 0.48; } catch (e) {}
      r = Math.max(0.2, Math.min(0.8, r));
      body.style.gridTemplateColumns = `${(r * 100).toFixed(2)}% 10px ${((1 - r) * 100 - 2).toFixed(2)}%`;
    };
    applyRatio();
    splitter.onpointerdown = ev => {
      ev.preventDefault();
      try { splitter.setPointerCapture(ev.pointerId); } catch (e) {}   // 合成事件 / 指针已释放时静默跳过
      splitter.classList.add('drag');
      // 灵敏度：指针位移直接映射成栏宽变化，不再被「比例 = 位移/总宽」稀释；
      // 再按 1.6 倍放大，轻轻一拖就能拉开明显距离。
      const rect = body.getBoundingClientRect();
      let r0 = 0.48;
      try { r0 = parseFloat(localStorage.getItem('tcfSplit') || '0.48') || 0.48; } catch (e) {}
      r0 = Math.max(0.2, Math.min(0.8, r0));
      const x0 = ev.clientX;
      const move = e => {
        let r = r0 + (e.clientX - x0) / rect.width * 1.6;
        r = Math.max(0.2, Math.min(0.8, r));
        body.style.gridTemplateColumns = `${(r * 100).toFixed(2)}% 10px ${((1 - r) * 100 - 2).toFixed(2)}%`;
      };
      const up = e => {
        splitter.classList.remove('drag');
        splitter.onpointermove = null; splitter.onpointerup = null; splitter.onpointercancel = null;
        const rect2 = body.getBoundingClientRect();
        let r = r0 + (e.clientX - x0) / rect2.width * 1.6;
        r = Math.max(0.2, Math.min(0.8, r));
        try { localStorage.setItem('tcfSplit', String(r)); } catch (err) {}
      };
      splitter.onpointermove = move; splitter.onpointerup = up; splitter.onpointercancel = up;
    };
  }
  const refresh = () => renderTagCollPage(allItems, true);
  view.querySelectorAll('.tc-pages .dl-page').forEach(b => b.onclick = () => {
    const p = b.dataset.dlpage || 'done';
    if (state.dlPage !== p) { state.dlPage = p; state.dlGenre = ''; renderDownloads(_dlApiCache.data || undefined); }
  });
  // ── 合集交互：视图切换 / 点开 / 折叠 / 内视图 / 播放 / 改名 / 删 / 卡片操作 ──
  const saveCollShut = () => { try { localStorage.setItem('tcCollShut', JSON.stringify([...state.tcCollShut])); } catch (e) {} };
  const saveCollInner = () => { try { localStorage.setItem('tcCollInner', JSON.stringify(state.tcCollInner)); } catch (e) {} };
  // 纯界面切换（合集内分类、方块/列表、打开/返回）只重画本地，不把 /api/tag-colls 再拖进来
  const refreshKeep = async () => {
    const y = view.scrollTop;
    await renderTagCollPage(allItems, 'local');
    view.scrollTop = y;
  };
  wireCollectionSortControl('tcInner', tcInnerKey, () => refreshKeep());
  const sortBox = document.getElementById('tcCollSortBox');
  const sortToggle = document.getElementById('tcCollSortToggle');
  if (sortToggle && sortBox) {
    sortToggle.onclick = (ev) => {
      ev.stopPropagation();
      state.tcCollSortOpen = !state.tcCollSortOpen;
      sortBox.classList.toggle('open', state.tcCollSortOpen);
      sortToggle.classList.toggle('open', state.tcCollSortOpen);
      if (state.tcCollSortOpen) {
        _fitDlVsPop(sortBox);
        requestAnimationFrame(() => _fitDlVsPop(sortBox));
        const closer = (e) => {
          if (sortBox.contains(e.target)) return;
          state.tcCollSortOpen = false;
          sortBox.classList.remove('open');
          sortToggle.classList.remove('open');
          document.removeEventListener('mousedown', closer, true);
        };
        document.addEventListener('mousedown', closer, true);
      }
    };
    sortBox.querySelectorAll('[data-tcsort]').forEach(b => b.onclick = async (ev) => {
      ev.stopPropagation();
      state.tcCollSort = b.dataset.tcsort;
      state.tcCollSortOpen = false;
      try { localStorage.setItem('tcCollSort', state.tcCollSort); } catch (e) {}
      await refreshKeep();
    });
  }
  const collOf = (id) => colls.find(c => c.id === id);
  // v491：标签合集自己的右键菜单（方块 / 列表抬头 / 合集详情都能用），
  // 操作对象是这个合集；别再弹浏览器那套「将图像另存为」图片菜单。
  const showTcCollCtx = (host, ev) => {
    closeDlCtx();
    const id = host.dataset.collOpen || host.dataset.collId || '';
    const c = collOf(id);
    if (!c) return;
    const inDetail = host.classList.contains('tc-detail');
    const q = (openColl && openColl.id === c.id) ? tcPlayable(c, innerItems) : tcPlayable(c);
    const curInner = innerViewOf(c.id);
    const rows = [];
    if (!inDetail) rows.push(['open', '↗ 打开合集', '点开看这个合集里的视频']);
    rows.push(['sync', c.playlist_id ? '🔄 同步到清单页' : '📋 添加到清单页', '把合集同步成侧边栏「清单」里的播放清单，以后成员变化会跟着更新', false, false]);
    rows.push(['play', '▶ 播放全部', q.length ? '从这个合集的第一条开始连着播' : '这个合集里还没有能播的视频', !q.length, false]);
    rows.push(['iview', curInner === 'list' ? '▦ 合集内改用方块显示' : '≡ 合集内改用列表显示', '只改这个合集里视频的排法', false, false]);
    rows.push(['edit', '✎ 改名 / 重选标签', '给这个合集改名、重选绑定的标签', false, false]);
    rows.push(['copy', '🔗 复制合集名', '只复制名字，不动任何文件', false, false]);
    rows.push(['del', '🗑 删除合集', '只删合集记录，视频文件一个都不动', false, true]);
    const box = document.createElement('div');
    box.className = 'dl-ctx card-ctx';
    box.setAttribute('role', 'menu');
    box.innerHTML = `<div class="ctx-head">🗂 ${esc(c.name)} · ${(c.items || []).length} 个</div>` + rows.map(([act, text, tip, off, danger]) =>
      `<button class="dl-ctx-i${danger ? ' danger' : ''}" data-act="${act}" role="menuitem"${off ? ' disabled' : ''}${tip ? ` title="${esc(tip)}"` : ''}>${esc(text)}</button>`
    ).join('');
    document.body.appendChild(box);
    dlCtxEl = box;
    const r = box.getBoundingClientRect();
    let x = ev.clientX, y = ev.clientY;
    x = Math.max(6, Math.min(x, window.innerWidth - 6 - r.width));
    y = Math.max(6, Math.min(y, window.innerHeight - 6 - r.height));
    box.style.left = Math.round(x) + 'px';
    box.style.top = Math.round(y) + 'px';
    box.querySelectorAll('[data-act]').forEach(btn => {
      btn.onclick = async e => {
        e.stopPropagation();
        const act = btn.dataset.act;
        if (act === 'del') {
          const ok = await askConfirm({
            title: `删除合集「${c.name}」？`,
            body: '只会删掉这个合集（视频文件一个字节都不动）。',
            okText: '删合集', cancelText: '先留着', danger: true, anchor: btn,
          });
          closeDlCtx();
          if (!ok) return;
          try {
            await api('/api/tag-colls/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
            toast('合集已删');
            if (state.tcCollOpen === id) { state.tcCollOpen = ''; state.tcCollGenre = ''; }
            await refresh();
          } catch (err) {
            toast('删除失败：' + err.message, 5000);
          }
          return;
        }
        closeDlCtx();
        if (act === 'open') {
          const b = host.matches('[data-coll-open]') ? host : host.querySelector('[data-coll-open]');
          if (b) b.click();
        } else if (act === 'sync') {
          try {
            const r = await api('/api/tag-colls/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
            c.playlist_id = r.playlist_id || '';
            toast((r.created ? '已添加到清单页：' : '已同步到清单页：') + `${r.title}（${r.count} 部影片）`);
            await refresh();
          } catch (err) {
            toast('同步失败：' + apiErr(err), 5000);
          }
        } else if (act === 'play') {
          if (!q.length) { toast('这个合集里还没有能播的视频'); return; }
          if (typeof playLocal === 'function') playLocal(q[0], { queue: q, index: 0, keepOrder: true, autoplay: true });
        } else if (act === 'iview') {
          state.tcCollInner[c.id] = curInner === 'list' ? 'tiles' : 'list';
          saveCollInner();
          refreshKeep();
        } else if (act === 'edit') {
          const b = host.querySelector('[data-coll-edit]');
          if (b) b.click();
        } else if (act === 'copy') {
          copyText(c.name, '已复制：' + c.name);
        }
      };
    });
    document.addEventListener('mousedown', dlCtxOutside, true);
    document.addEventListener('keydown', dlCtxKey, true);
    document.addEventListener('scroll', closeDlCtx, true);
    window.addEventListener('blur', closeDlCtx);
    window.addEventListener('resize', closeDlCtx);
  };
  // 合集名搜索：只隐藏不匹配的卡片，不重拉接口，边打边筛不掉输入焦点
  const applyCollFilter = () => {
    const terms = tcTerms(state.tcCollQ || '');
    const vis = [];
    view.querySelectorAll('.tc-list .tc-group-card[data-coll-id], .tc-list .tc-tile[data-coll-open]').forEach(el => {
      const id = el.dataset.collId || el.dataset.collOpen || '';
      const c = collOf(id);
      const hit = !terms.length || tcCollHit(c, terms);
      el.classList.toggle('tc-coll-hide', !hit);
      if (hit) vis.push(id);
    });
    const noRes = document.getElementById('tcCollNoRes');
    if (noRes) {
      const showEmpty = !!terms.length && !vis.length;
      noRes.hidden = !showEmpty;
      noRes.classList.toggle('tc-coll-hide', !showEmpty);
      const qEl = document.getElementById('tcCollNoResQ');
      if (qEl) qEl.textContent = String(state.tcCollQ || '').trim();
    }
    // 全部收起/展开只作用在当前看得见的合集上；没结果时先藏起来
    const cbtn = document.getElementById('tcCollapseAll');
    if (cbtn) {
      const allShut = vis.length > 0 && vis.every(id => state.tcCollShut.has(id));
      cbtn.hidden = !vis.length;
      cbtn.classList.toggle('tc-coll-hide', !vis.length);
      cbtn.dataset.shut = allShut ? '1' : '0';
      cbtn.textContent = allShut ? '▸ 列表全部展开' : '▾ 列表全部收起';
      cbtn.title = allShut ? '把所有合集都展开' : '把所有合集都收起来，只看抬头';
    }
  };
  const qInput = document.getElementById('tcCollQ');
  const qClear = document.getElementById('tcCollQClear');
  const clearCollSearch = () => {
    state.tcCollQ = '';
    if (qInput) { qInput.value = ''; qInput.focus(); }
    if (qClear) qClear.hidden = true;
    applyCollFilter();
  };
  if (qInput) {
    qInput.oninput = () => {
      state.tcCollQ = qInput.value || '';
      if (qClear) qClear.hidden = !qInput.value;
      applyCollFilter();
    };
    qInput.onkeydown = (ev) => {
      if (ev.key === 'Escape' && qInput.value) { ev.preventDefault(); clearCollSearch(); }
    };
  }
  if (qClear) qClear.onclick = (ev) => { ev.preventDefault(); clearCollSearch(); };
  const noResClear = document.getElementById('tcCollNoResClear');
  if (noResClear) noResClear.onclick = () => clearCollSearch();
  view.querySelectorAll('[data-tcgenre]').forEach(b => b.onclick = () => {
    const g = b.dataset.tcgenre || '';
    state.tcCollGenre = (g && g === state.tcCollGenre) ? '' : g;
    refreshKeep();
  });
  const tcCollapseBtn = document.getElementById('tcCollapseAll');
  if (tcCollapseBtn) tcCollapseBtn.onclick = () => {
    // 搜索时只收起/展开当前看得见的合集，别把被搜索藏掉的一起改了
    const ids = [...view.querySelectorAll('.tc-list .tc-group-card[data-coll-id]:not(.tc-coll-hide)')].map(card => card.dataset.collId || '').filter(Boolean);
    if (!ids.length) return;
    const shut = !ids.every(id => state.tcCollShut.has(id));
    ids.forEach(id => { if (shut) state.tcCollShut.add(id); else state.tcCollShut.delete(id); });
    saveCollShut();
    view.querySelectorAll('.dl-group.tc-group-card').forEach(card => {
      const id = card.dataset.collId || '';
      if (!ids.includes(id)) return;
      card.classList.toggle('shut', shut);
      const bodyEl = card.querySelector('.tc-group-body');
      if (bodyEl) bodyEl.classList.toggle('hidden', shut);
      const hd = card.querySelector('[data-coll-shut]');
      if (hd) hd.title = (shut ? '展开' : '收起') + '这个合集';
    });
    tcCollapseBtn.dataset.shut = shut ? '1' : '0';
    tcCollapseBtn.textContent = shut ? '▸ 列表全部展开' : '▾ 列表全部收起';
    tcCollapseBtn.title = shut ? '把所有合集都展开' : '把所有合集都收起来，只看抬头';
  };
  view.querySelectorAll('[data-coll-view]').forEach(b => b.onclick = () => {
    state.tcCollView = b.dataset.collView === 'list' ? 'list' : 'tiles';
    try { localStorage.setItem('tcCollView', state.tcCollView); } catch (e) {}
    refreshKeep();
  });
  // 点合集（方块整块 / 列表的「↗ 打开」）= 进这个合集的详情，一整屏都是它的视频
  view.querySelectorAll('[data-coll-open]').forEach(el => el.onclick = (ev) => {
    ev.stopPropagation();
    state.tcCollOpen = el.dataset.collOpen || '';
    state.tcCollGenre = '';
    refreshKeep();
  });
  view.querySelectorAll('[data-coll-back]').forEach(b => b.onclick = () => { state.tcCollOpen = ''; state.tcCollGenre = ''; refreshKeep(); });
  // 列表视图里抬头折叠：只切 DOM，不整页重画，滚动位置不动
  view.querySelectorAll('[data-coll-shut]').forEach(el => el.onclick = (ev) => {
    if (ev.target.closest('button')) return;
    const id = el.dataset.collShut || '';
    const card = el.closest('.dl-group');
    const shut = !state.tcCollShut.has(id);
    if (shut) state.tcCollShut.add(id); else state.tcCollShut.delete(id);
    saveCollShut();
    if (card) {
      card.classList.toggle('shut', shut);
      const bodyEl = card.querySelector('.tc-group-body');
      if (bodyEl) bodyEl.classList.toggle('hidden', shut);
      if (bodyEl && !shut) fillCollBody(bodyEl, collOf(id));
      el.title = (shut ? '展开' : '收起') + '这个合集';
    }
  });
  // 合集内的视频怎么排（方块 / 列表），每个合集各记一份
  view.querySelectorAll('[data-coll-iview]').forEach(b => b.onclick = (ev) => {
    ev.stopPropagation();
    const id = b.dataset.collId || '';
    state.tcCollInner[id] = b.dataset.collIview === 'list' ? 'list' : 'tiles';
    saveCollInner();
    refreshKeep();
  });
  view.querySelectorAll('[data-coll-play]').forEach(b => b.onclick = (ev) => {
    ev.stopPropagation();
    const c = collOf(b.dataset.collPlay || '');
    if (!c) return;
    const q = (openColl && openColl.id === c.id) ? tcPlayable(c, innerItems) : tcPlayable(c);
    if (!q.length) { toast('这个合集里还没有能播的视频'); return; }
    if (typeof playLocal === 'function') playLocal(q[0], { queue: q, index: 0, keepOrder: true, autoplay: true });
  });
  // 改名 / 重选标签：统一渲染到合集区顶上那个空位（不塞进卡片里，卡片可以随时重画）
  view.querySelectorAll('[data-coll-edit]').forEach(b => b.onclick = async (ev) => {
    ev.stopPropagation();
    const c = collOf(b.dataset.collEdit || '');
    const host = document.getElementById('tcCollEdit');
    if (!c || !host) return;
    if (host.dataset.for === c.id) { host.innerHTML = ''; host.dataset.for = ''; return; }
    host.dataset.for = c.id;
    const cur = new Set(c.tags || []);
    host.innerHTML = `<div class="tc-editbox"><div class="tc-create-hd"><b>✎ 改「${esc(c.name)}」</b><span class="hint">改名字、重选标签；勾选进来的视频不受影响</span></div>
      <input class="tc-ename" value="${esc(c.name)}" maxlength="60" />
      ${pickListHtml('data-v', v => cur.has(v))}
      <div class="tc-row"><button class="mini on" data-act="tc-save">保存</button><button class="mini" data-act="tc-cancel">取消</button></div></div>`;
    const sel2 = new Set(cur);
    bindTagCols(host);
    bindTagSearch(host, 'e');
    host.querySelectorAll('[data-v]').forEach(el => el.onclick = () => {
      const v = el.dataset.v; if (sel2.has(v)) sel2.delete(v); else sel2.add(v); el.classList.toggle('on', sel2.has(v));
    });
    host.querySelector('[data-act="tc-cancel"]').onclick = () => { host.innerHTML = ''; host.dataset.for = ''; };
    host.querySelector('[data-act="tc-save"]').onclick = async () => {
      const nm = (host.querySelector('.tc-ename').value || '').trim();
      if (!nm) { toast('合集名字不能空着'); return; }
      try {
        await api('/api/tag-colls/edit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: c.id, name: nm, tags: [...sel2] }) });
        toast('已保存'); host.innerHTML = ''; host.dataset.for = ''; refresh();
      } catch (e) { toast('保存失败：' + e.message, 5000); }
    };
    try { host.scrollIntoView({ block: 'nearest' }); } catch (e) {}
  });
  view.querySelectorAll('[data-coll-del]').forEach(b => b.onclick = async (ev) => {
    ev.stopPropagation();
    const id = b.dataset.collDel || '';
    if (b.dataset.armed !== '1') {
      b.dataset.armed = '1'; b.textContent = '确认删？';
      setTimeout(() => { if (b.dataset.armed === '1') { b.dataset.armed = ''; b.textContent = '🗑 删合集'; } }, 3200);
      return;
    }
    try { await api('/api/tag-colls/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) }); toast('合集已删'); if (state.tcCollOpen === id) { state.tcCollOpen = ''; state.tcCollGenre = ''; } refresh(); }
    catch (e) { toast('删除失败：' + e.message, 5000); }
  });
  // 标签合集方块 / 列表抬头 / 合集详情：右键一律弹合集操作菜单。
  // 合集里具体某个视频的卡片（.dl-card/.dl-row）保持它们自己原来的行为，不被合集菜单抢走。
  view.querySelectorAll('.tc-list .tc-tile[data-coll-open], .tc-list .tc-group-card[data-coll-id], .tc-list .tc-detail[data-coll-id]').forEach(host => {
    host.oncontextmenu = ev => {
      if (ev.target.closest('.dl-card, .dl-row, .dlq-row')) return;
      ev.preventDefault();
      ev.stopPropagation();
      showTcCollCtx(host, ev);
    };
  });
  // 视频卡片（重画时用的就是下载页那两张）：操作条跟下载页同一套分发，外加「✕ 移出」
  const itemByPath = new Map();
  colls.forEach(c => (c.items || []).forEach(it => { if (it && it.path) itemByPath.set(it.path, it); }));
  // v493：合集里的视频卡片（方块 / 列表 / 合集详情共用 .dl-card）右键也走深色菜单，
  // 不再弹浏览器原生「返回 / 刷新 / 另存为 / 打印」。操作跟卡片上的按钮一致，外加「✕ 移出」。
  const showTcCardCtx = (card, it, hostEl, ev) => {
    closeDlCtx();
    const c0 = hostEl ? collOf(hostEl.dataset.collId || '') : null;
    const q = c0 ? ((openColl && openColl.id === c0.id) ? tcPlayable(c0, innerItems) : tcPlayable(c0)) : [it];
    const at = Math.max(0, q.findIndex(z => z.path === it.path));
    const ready = !!it.exists;
    const rows = [
      ['play', '▶ 播放', !ready, '就看这个视频'],
      ['tags', '🏷 标签', false, '查看 / 添加 / 删除这个视频的标签'],
    ];
    if (it.code) rows.push(['site', '🌐 原界面', false, '打开这部影片的详情页']);
    rows.push(['folder', '📂 文件夹', false, '打开所在文件夹']);
    rows.push(['open', '打开', !ready, '用系统默认播放器打开']);
    rows.push(['copy', '复制路径', false, '']);
    rows.push(['tcrm', '✕ 移出合集', false, '从这个合集移出（视频文件一个字节都不动）']);
    rows.push(['del', '🗑 删除文件', false, '把这个视频文件和下载记录一起删掉；点一下还会再确认一次']);
    const box = document.createElement('div');
    box.className = 'dl-ctx card-ctx';
    box.setAttribute('role', 'menu');
    box.innerHTML = `<div class="ctx-head">${esc(it.title || it.name || '视频')}</div>` + rows.map(([act, text, off, tip]) =>
      `<button class="dl-ctx-i${act === 'del' ? ' danger' : ''}" data-act="${act}" role="menuitem"${off ? ' disabled' : ''}${tip ? ` title="${esc(tip)}"` : ''}>${esc(text)}</button>`
    ).join('');
    document.body.appendChild(box);
    dlCtxEl = box;
    const r = box.getBoundingClientRect();
    let x = ev.clientX, y = ev.clientY;
    x = Math.max(6, Math.min(x, window.innerWidth - 6 - r.width));
    y = Math.max(6, Math.min(y, window.innerHeight - 6 - r.height));
    box.style.left = Math.round(x) + 'px';
    box.style.top = Math.round(y) + 'px';
    box.querySelectorAll('[data-act]').forEach(btn => btn.onclick = async e => {
      e.stopPropagation();
      const act = btn.dataset.act;
      if (act === 'del') {
        if (btn.dataset.armed !== '1') {
          btn.dataset.armed = '1';
          btn.textContent = '确认删除？';
          btn.classList.add('armed');
          setTimeout(() => {
            if (btn.dataset.armed === '1' && btn.isConnected) {
              btn.dataset.armed = '';
              btn.textContent = '🗑 删除文件';
              btn.classList.remove('armed');
            }
          }, 3200);
          return;
        }
        btn.textContent = '删除中…';
        try {
          releasePlayerFile();
          await api('/api/downloads/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: it.path }) });
          closeDlCtx();
          toast('已删除');
          refresh();
        } catch (err) {
          btn.textContent = '🗑 删除文件';
          btn.dataset.armed = '';
          toast('删除失败：' + err.message, 5000);
        }
        return;
      }
      closeDlCtx();
      if (act === 'play') {
        if (!ready) { toast('这个文件还没下好，先等它下完'); return; }
        if (typeof playLocal === 'function') playLocal(it, { queue: q, index: at, keepOrder: true, autoplay: true });
      } else if (act === 'tags') {
        openDlTagPop(it, btn);
      } else if (act === 'site') {
        if (it.code) openVideo(it.code); else toast('这条下载没有记录影片编号');
      } else if (act === 'folder') {
        try { await api('/api/open-folder', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: it.path }) }); } catch (err) { toast(err.message); }
      } else if (act === 'open') {
        try { await api('/api/open-file', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: it.path }) }); } catch (err) { toast(err.message); }
      } else if (act === 'copy') {
        copyText(it.path, '路径已复制');
      } else if (act === 'tcrm') {
        try {
          await api('/api/tag-colls/member', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: c0 ? c0.id : (openColl ? openColl.id : ''), path: it.path, add: false }) });
          refresh();
        } catch (err) { toast('移出失败：' + err.message, 5000); }
      }
    });
    document.addEventListener('mousedown', dlCtxOutside, true);
    document.addEventListener('keydown', dlCtxKey, true);
    document.addEventListener('scroll', closeDlCtx, true);
    window.addEventListener('blur', closeDlCtx);
    window.addEventListener('resize', closeDlCtx);
  };
  const bindCollCards = (root) => {
    if (!root) return;
    root.querySelectorAll('.dl-card').forEach(card => {
    if (card.dataset.tcBound === '1') return;
    card.dataset.tcBound = '1';
    const it = itemByPath.get(card.dataset.path);
    if (!it) return;
    const hostEl = card.closest('[data-coll-id]');
    const c0 = hostEl ? collOf(hostEl.dataset.collId || '') : null;
    const q = c0 ? ((openColl && openColl.id === c0.id) ? tcPlayable(c0, innerItems) : tcPlayable(c0)) : [it];
    const at = Math.max(0, q.findIndex(z => z.path === it.path));
    const playIt = () => { if (typeof playLocal === 'function') playLocal(it, { queue: q, index: at, keepOrder: true, autoplay: true }); };
    card.querySelectorAll('[data-act]').forEach(btn => btn.onclick = async (ev) => {
      ev.stopPropagation();
      const act = btn.dataset.act;
      if (act === 'play') playIt();
      else if (act === 'site') { if (it.code) openVideo(it.code); else toast('这条下载没有记录影片编号'); }
      else if (act === 'tags') openDlTagPop(it, btn);
      else if (act === 'folder') { try { await api('/api/open-folder', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: it.path }) }); } catch (e) { toast(e.message); } }
      else if (act === 'open') { try { await api('/api/open-file', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: it.path }) }); } catch (e) { toast(e.message); } }
      else if (act === 'copy') copyText(it.path, '路径已复制');
      else if (act === 'tcrm') {
        try { await api('/api/tag-colls/member', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: c0 ? c0.id : (openColl ? openColl.id : ''), path: it.path, add: false }) }); refresh(); }
        catch (e) { toast('移出失败：' + e.message, 5000); }
      } else if (act === 'del') {
        if (btn.dataset.armed !== '1') {
          btn.dataset.armed = '1'; btn.textContent = '确认删除？'; btn.classList.add('armed');
          setTimeout(() => { if (btn.dataset.armed === '1') { btn.dataset.armed = ''; btn.textContent = '🗑 删除'; btn.classList.remove('armed'); } }, 3200);
          return;
        }
        try { releasePlayerFile(); await api('/api/downloads/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: it.path }) }); toast('已删除'); refresh(); }
        catch (e) { toast('删除失败：' + e.message, 5000); }
      }
    });
    const th = card.querySelector('.dl-thumb');
    if (th) th.onclick = (ev) => { if (ev.target.closest('[data-act]') || ev.target.closest('[data-sel]')) return; playIt(); };
    card.oncontextmenu = ev => {
      if (ev.target.closest('.dl-ren')) return;
      ev.preventDefault();
      ev.stopPropagation();
      showTcCardCtx(card, it, hostEl, ev);
    };
    });
  };
  const fillCollBody = (bodyEl, c) => {
    if (!bodyEl || !c || bodyEl.classList.contains('hidden')) return;
    if (!bodyEl.classList.contains('tc-group-lazy')) return;
    bodyEl.innerHTML = tcItemOf(c);
    bodyEl.classList.remove('tc-group-lazy');
    bodyEl.style.minHeight = '';
    bindCollCards(bodyEl);
    if (innerViewOf(c.id) === 'list') fillRowMeta();
  };
  bindCollCards(view);
  applyCollFilter();
  fillRowMeta();
  // 只有滚到视口附近的外层列表分组才补卡片；撑开的高度先由等高占位保住滚动条
  const lazyBodies = [...view.querySelectorAll('.tc-list .tc-group-card .tc-group-body.tc-group-lazy')];
  if (lazyBodies.length) {
    if (typeof IntersectionObserver === 'function') {
      _tcGroupIO = new IntersectionObserver((entries) => {
        for (const ent of entries) {
          if (!ent.isIntersecting) continue;
          const bodyEl = ent.target;
          if (_tcGroupIO) _tcGroupIO.unobserve(bodyEl);
          const card = bodyEl.closest('.tc-group-card[data-coll-id]');
          const c = card ? collOf(card.dataset.collId || '') : null;
          if (c) fillCollBody(bodyEl, c);
        }
      }, { root: view, rootMargin: '300px 0px' });
      lazyBodies.forEach(el => _tcGroupIO.observe(el));
    } else {
      lazyBodies.forEach(bodyEl => {
        const card = bodyEl.closest('.tc-group-card[data-coll-id]');
        const c = card ? collOf(card.dataset.collId || '') : null;
        if (c) fillCollBody(bodyEl, c);
      });
    }
  }
}

// ── 抽帧封面 → 原站网页封面 ────────────────────────────────────────────────
// 目录扫描进来的老文件没有下载记录（code 为空），v386 起用视频第 8 秒抽帧当封面。
// 这里在抽帧图滚进视口时，用干净标题去 /api/search 找原站卡片，把它的网页封面
// 换上去（结果进 localStorage，下次直接命中）。纯前端改动，后端不动。
const WE_BCOV_KEY = 'webCoverCache_v1';
let _webCovCache = (() => {
  try { const o = JSON.parse(localStorage.getItem(WE_BCOV_KEY) || '{}'); return (o && typeof o === 'object') ? o : {}; } catch (e) { return {}; }
})();
function _webCovSave() { try { localStorage.setItem(WE_BCOV_KEY, JSON.stringify(_webCovCache)); } catch (e) {} }
const _webCovNorm = s => String(s || '').toLowerCase()
  .replace(/[\s\u3000]+/g, '')
  .replace(/[【】\[\]（）()·・\-—_，,。.！!？?：:；;「」『』]/g, '');
function _webCovQuery(x) {
  let s = String(x.title || x.name || '');
  s = s.replace(/\.(mp4|mkv|ts|avi|flv|webm|mov|m4v)$/i, '');
  s = s.replace(/^\s*\[[^\]]{1,60}\]\s*/, '');
  s = s.replace(/[_\s]*(2160p|1080p|720p|480p|360p|4k)$/i, '').trim();
  return s;
}
// v512：只有「目录扫描进来的老文件」（没有真实下载记录）才允许拿抽帧去原站找封面。
// B站等外链下载、真实站点下载都有自己的原始封面，绝不能按标题去换别的片的图；
// 同名视频很多，哪怕抽帧不好看，也比张冠李戴强。
function _webCovEligible(x) {
  if (!x || !x.path) return false;
  if (!String(x.cover || '').startsWith('/api/local-thumb')) return false;
  if (String(x.genre || '').trim() === '链接下载') return false;
  if (String(x.code || '').trim() || String(x.mode || '').trim()
      || String(x.src || '').trim() || String(x.referer || '').trim()) return false;
  return true;
}
const _webCovJobs = [];
let _webCovActive = 0;
const _WEBCOV_MAX = 2;
function _webCovPump() {
  while (_webCovActive < _WEBCOV_MAX && _webCovJobs.length) {
    const job = _webCovJobs.shift();
    _webCovActive++;
    Promise.resolve().then(job).catch(() => {}).finally(() => { _webCovActive--; _webCovPump(); });
  }
}
function _webCovSeek(q) {
  return new Promise(resolve => {
    _webCovJobs.push(async () => {
      let cover = '';
      try {
        const r = await api('/api/search?q=' + encodeURIComponent(q));
        const its = Array.isArray(r && r.items) ? r.items : [];
        const nq = _webCovNorm(q);
        const good = it => /^https?:\/\//.test(String((it && it.cover) || ''));
        let hit = its.find(it => good(it) && _webCovNorm(it.title) === nq);
        if (!hit) {
          hit = its.find(it => {
            if (!good(it)) return false;
            const nt = _webCovNorm(it.title);
            return nt && (nt.includes(nq) || (nq.includes(nt) && nt.length >= 8));
          });
        }
        if (hit) cover = String(hit.cover);
      } catch (e) { cover = ''; }
      if (cover) { _webCovCache[q] = { cover: cover, at: Date.now() }; _webCovSave(); }
      resolve(cover);
    });
    _webCovPump();
  });
}
let _webCovPend = [];
let _webCovScrollBound = false;
let _webCovTimer = null;
let _webCovInflight = new Set();
function _webCovSetImg(im, cover) {
  if (!cover) return;
  const orig = im.getAttribute('src') || '';
  im.dataset.webcov = '1';
  im.onerror = () => { im.onerror = null; im.style.display = ''; im.src = orig; };
  im.src = imgSrc(cover);
}
function _webCovScan() {
  if (!_webCovPend.length) { _stopWebCovTimer(); return; }
  const vr = view.getBoundingClientRect();
  const top = vr.top - 240, bottom = vr.bottom + 240;
  const keep = [];
  for (const e of _webCovPend) {
    const im = e.im;
    if (!im.isConnected || !view.contains(im)) continue;
    if (im.dataset.webcov === '1') continue;
    const r = im.getBoundingClientRect();
    const near = r.bottom >= top && r.top <= bottom;
    keep.push(e);
    if (!near) continue;
    const q = e.q;
    const hit = _webCovCache[q];
    if (hit && hit.cover) { _webCovSetImg(im, hit.cover); continue; }
    if (_webCovInflight.has(q)) continue;
    _webCovInflight.add(q);
    _webCovSeek(q).then(cover => {
      _webCovInflight.delete(q);
      if (!cover) return;
      for (const f of _webCovPend) {
        if (f.q === q && f.im.isConnected && view.contains(f.im) && f.im.dataset.webcov !== '1') _webCovSetImg(f.im, cover);
      }
      _webCovPend = _webCovPend.filter(f => f.im.isConnected && view.contains(f.im) && f.im.dataset.webcov !== '1');
    }).catch(() => { _webCovInflight.delete(q); });
  }
  // 剔除已处理/已离屏的（离屏保留也可以，但只保留已连接的，避免数组膨胀）
  _webCovPend = keep.filter(e => e.im.isConnected && view.contains(e.im) && e.im.dataset.webcov !== '1');
  if (_webCovPend.length) _startWebCovTimer(); else _stopWebCovTimer();
}
function _startWebCovTimer() {
  if (_webCovTimer) return;
  _webCovTimer = setInterval(_webCovScan, 600);
}
function _stopWebCovTimer() {
  if (_webCovTimer) { clearInterval(_webCovTimer); _webCovTimer = null; }
}
function applyWebCovers(items) {
  _webCovPend = [];
  _stopWebCovTimer();
  if (!_webCovScrollBound) {
    _webCovScrollBound = true;
    view.addEventListener('scroll', () => { _webCovScan(); }, { passive: true });
    window.addEventListener('resize', () => { _webCovScan(); });
  }
  const byThumb = new Map();
  (items || []).forEach(x => {
    if (_webCovEligible(x)) byThumb.set(String(x.cover || ''), x);
  });
  if (!byThumb.size) return;
  const imgs = Array.from(view.querySelectorAll('img')).filter(im => byThumb.has(im.getAttribute('src') || ''));
  if (!imgs.length) return;
  imgs.forEach(im => {
    const x = byThumb.get(im.getAttribute('src') || '');
    const q = _webCovQuery(x);
    if (!q) return;
    const hit = _webCovCache[q];
    if (hit && hit.cover) { _webCovSetImg(im, hit.cover); return; }
    _webCovPend.push({ im: im, q: q });
  });
  if (_webCovPend.length) { _webCovScan(); _startWebCovTimer(); }
}

async function renderDownloads(prefetched) {
  const mySeq = ++dlRenderSeq;
  const myView = viewSeq;   // 除了下载页自己的重画序号，还要认「整页已经切走了」
  let d = prefetched || null;
  let staleShown = false;
  // 从别的页面刚点进来时先给一个明确的过渡态，避免后端扫描目录的几秒里
  // 侧栏已经高亮「下载」但主内容仍停在上一页，看起来像「点了没反应」。
  if (!d && !document.querySelector('.dl-top')) {
    view.innerHTML = `<h1>${state.dlScope === 'link' ? '🔗 外部链接下载' : '📥 下载管理'}</h1><div class="loading">正在读取下载库…</div>`;
  }
  if (!d) {
    const c = _dlApiCache.data;
    const age = Date.now() - _dlApiCache.at;
    // 空闲时缓存已过期也先展示完整旧结果，不让「点下载」等目录扫描
    if (c && !_dlCacheLive(c) && age >= 20000) {
      d = c;
      staleShown = true;
    } else {
      try { d = await dlApiGet(); }
      catch (e) {
        if (mySeq !== dlRenderSeq || myView !== viewSeq) return;
        view.innerHTML = `<h1>下载管理</h1><div class="empty">读取失败：${esc(e.message)}</div>`;
        return;
      }
    }
  }
  // 这中间又发起过别的重画（边打字边搜就会出现），这次的结果已经过期，直接丢掉
  if (mySeq !== dlRenderSeq || myView !== viewSeq) return;
  // 两个页面（📥 下载 / 🔗 外部链接下载）共用这一套渲染：只有 scope 和数据范围不同，
  // 布局 / 搜索 / 排序 / 视图切换 / 队列 / 改名 / 封面 / 收起全部 / 右键菜单全是同一份代码，
  // 以后不会再出现「一边有、一边没有」的偏差。
  const scope = state.dlScope === 'link' ? 'link' : 'all';
  const allItems = d.items || [];
  if (state.dlPage === 'tagcoll') {
    // 首次进标签合集要走 3MB 接口：先把「正在加载」放出来，别让点按钮像没反应
    if (!document.querySelector('.tc-coll-search')) view.innerHTML = `<h1>🗂 按标签组合集</h1><div class="loading">正在加载标签合集…</div>`;
    renderTagCollPage(allItems);
    return;
  }
  if (staleShown) _scheduleDlRevalidate(d);
  const linkItems = allItems.filter(x => (x.genre || '').trim() === '链接下载');
  // 登记过的本地文件夹合集：条目由后端现扫（20 秒缓存），跟链接下载并排显示，
  // 封面就是本地抽帧图，能改封面 / 改名 / 整组连播 —— 走的还是同一套构件
  const localColls = d.local_colls || [];
  const localItems = localColls.reduce((acc, c) => acc.concat(c.items || []), []);
  state.localColls = localColls;
  const items = scope === 'link'
    ? linkItems.concat(localItems)
    : allItems.filter(x => (x.genre || '').trim() !== '链接下载');
  const scopeTitle = scope === 'link' ? '外部链接下载' : '下载管理';
  if (scope === 'link' && state.dlMultiOnly) { state.dlMultiOnly = false; state._dlMultiSaved = null; }
  const multiActive = scope !== 'link' && !!state.dlMultiOnly;
  const allMultiGroups = scope === 'link' ? [] : buildDlMultiGroups(items);
  const multiGroups = multiActive ? allMultiGroups : [];
  // 链接页按站点（文件夹）分筛选胶囊，下载页按影片类型分
  const genreOf = scope === 'link'
    ? (x => gFolder(gkey(x)) || '未归类')
    : (x => ((x.genre || '').trim() || '未分类'));
  state.covers = d.covers || {};
  const busyOf = x => typeof x.status === 'string'
    && (x.status.startsWith('downloading') || x.status === 'queued' || x.status === 'paused');
  const linkLive = scope === 'link' ? 0 : linkItems.filter(busyOf).length;
  const active = items.filter(busyOf).length;
  const pausedN = items.filter(x => x.status === 'paused').length;
  const live = items.filter(x => typeof x.status === 'string' && x.status.startsWith('downloading'));
  const livePct = live.length ? Math.max(0, Math.min(100, live[0].pct || 0)) : 0;
  // 筛选胶囊：下载页按影片类型，链接页按站点，都只显示已经下到的
  const pageBusy = state.dlPage !== 'done';
  const pageItems = pageBusy ? items.filter(busyOf) : items.filter(x => x.status === 'done');
  const counts = new Map();
  pageItems.forEach(x => {
    const g = genreOf(x);
    counts.set(g, (counts.get(g) || 0) + 1);
  });
  const order = scope === 'link' ? [] : (genreList || []).map(g => g.label);
  const doneN = items.filter(x => x.status === 'done').length;
  const chips = [];
  if (scope === 'link') {
    [...counts.entries()].sort((a, b) => b[1] - a[1]).forEach(([h, n]) => chips.push([h, h, n]));
  } else {
    order.forEach(l => { if (counts.has(l)) chips.push([l, l, counts.get(l)]); });
    [...counts.keys()].forEach(l => { if (l !== '未分类' && !order.includes(l)) chips.push([l, l, counts.get(l)]); });
    if (counts.has('未分类')) chips.push(['未分类', '未分类', counts.get('未分类')]);
  }
  if (state.dlGenre && !chips.some(c => c[0] === state.dlGenre)) state.dlGenre = '';
  // 分组键 = 视频类型 + 视频名（磁盘上的文件夹名），跟「类型/视频名」两级目录一一对应
  // （gkey / gFolder / gGenre 定义在模块级，dlCardHtml 也要用）
  // 「全部视频」摊平开关：必须在算 head / shown 之前就要有值
  if (state.dlFlat === undefined) {
    let fl = false;
    try { fl = localStorage.getItem('dlFlat') === '1'; } catch (e) {}
    state.dlFlat = fl;
  }
  // 作者下钻过滤（点方块进入）：只看这一组，抬头带「返回全部」
  const inAuthor = !multiActive && !state.dlFlat && state.dlAuthor && items.some(x => gkey(x) === state.dlAuthor || (x.subfolder && subKeyOf(x) === state.dlAuthor));
  if (!inAuthor && !multiActive) state.dlAuthor = '';
  // 搜索是在「全部下载」里搜 —— 不受当前类型胶囊 / 合集下钻的限制，
  // 不然在「里番」这一格搜 MMD 会得到 0 条，看着像没搜到
  const q = dlQuery();
  // 大合集内部自己的「全部视频」摊开：只摊开当前这个大合集及其子合集，跟顶部外层「全部视频」互不影响
  const collFlat = !!(inAuthor && state.dlCollFlatFor === state.dlAuthor && !q);
  const flatMode = !multiActive && !!(state.dlFlat || q || collFlat);
  const baseShown = multiActive ? multiGroups.reduce((acc, g) => acc.concat(g.items), []) : q ? items
    : inAuthor ? items.filter(x => gkey(x) === state.dlAuthor || (x.subfolder && subKeyOf(x) === state.dlAuthor))
    : (state.dlPage === 'done' ? items.filter(x => x.status === 'done') : items.filter(busyOf))
      .filter(x => state.dlGenre ? genreOf(x) === state.dlGenre : true);
  // 进到某个合集里时，用这个合集自己记的排序档位，不跟全局/别的合集同步
  const sortMode = (inAuthor && state.dlAuthor) ? dlCollSortOf(state.dlAuthor) : dlSortMode();
  // 名称排序按标题排；其余按时间/大小排，合集顺序跟着走（新下载的合集浮到最前）
  const shown = multiActive ? baseShown : dlSorted(q ? baseShown.filter(x => dlMatch(x, q)) : baseShown, sortMode);
  const hits = shown.length;
  const totalBytes = shown.reduce((s, x) => s + (x.size || 0), 0);
  // 「已完成」跟着当前这一屏走：下钻到某个站点后不能还报全库的完成数
  const done = shown.filter(x => x.status === 'done').length;
  const multiVersions = multiGroups.reduce((s, g) => s + g.items.length, 0);
  const multiBytes = multiGroups.reduce((s, g) => s + g.bytes, 0);
  const head = multiActive
    ? `🎞 多清晰度 · ${multiGroups.length} 部影片 · ${multiVersions} 个版本 · ${sizeText(multiBytes)}`
    : items.length
    ? (q ? `🔍 “${state.dlQ.trim()}” · ${scope === 'link' ? '命中' : '全库命中'} ${hits} 个 · ${sizeText(totalBytes)}`
      : scope === 'link' ? `🔗 ${shown.length} 个任务 · ${sizeText(totalBytes)} · ${done} 个已完成`
      : state.dlFlat ? `📄 全部视频 · ${shown.length} 个 · ${sizeText(totalBytes)} · ${new Set(shown.map(gkey)).size} 个合集`
      : inAuthor ? `🎬 ${gFolderShort(state.dlAuthor)} · ${shown.length} 个 · ${sizeText(totalBytes)}`
      : state.dlGenre ? `${state.dlGenre === '__busy__' ? '下载中' : state.dlGenre} · ${shown.length} 个 · ${sizeText(totalBytes)}`
      : `${done} 个文件 · 共 ${sizeText(totalBytes)}`)
    : '';
  if (!state.dlView) state.dlView = savedDlView;
  if (!state.dlInnerView) state.dlInnerView = savedDlInnerView;
  if (!state.dlTileViews) state.dlTileViews = { ...savedTileViews };
  if (!state.dlGroupViews) state.dlGroupViews = { ...savedGroupViews };
  if (!state.dlGroupViewAll) {
    let gAll = 'grid';
    try { gAll = localStorage.getItem('dlGroupViewAll') === 'rows' ? 'rows' : 'grid'; } catch (e) {}
    state.dlGroupViewAll = gAll;
  }
  // 顶层和合集里的视图各记各的：改了合集里的排法不影响下载页顶层
  // 搜索命中时强制摊平：只画合集方块的话，命中 24 个也只看到 1 个方块，跟「没列出来」一样
  const showTiles = multiActive ? true : collFlat ? innerViewOf(state.dlAuthor) === 'tiles'
    : (state.dlFlat || q) ? state.dlView === 'tiles'
    : (inAuthor ? innerViewOf(state.dlAuthor) === 'tiles' : state.dlView === 'tiles');
  // 标题右边常驻一个「下载中」小胶囊：有任务时红点呼吸，没任务时灰着显示 0
  const liveChip = `<span class="dl-livechip${active ? ' on' : ''}" id="dlLiveChip" title="${active ? '点一下跳到下面的队列' : '现在没有在下载的任务'}"><i></i>${active ? `下载中 ${live.length} · 排队 ${d.queue || 0}` : '下载中 0'}</span>`;
  // 合集抬头里不再放「方块 / 列表」：v302 起它挪到右上角那一排（合集里也显示），
  // 这里再来一颗就是同一页两个同样的切换器，还撞 id，看着像「多了一栏」
  const innerSwitch = '';
  const collFlatBtnHtml = inAuthor
    ? `<button class="mini${collFlat ? ' on' : ''}" id="dlCollFlat" title="${collFlat ? '回到按子合集分组' : '把这个大合集自己的视频和所有子合集视频全部摊开展示，不影响顶部外层的全部视频'}">${collFlat ? '← 按子合集分组' : '▤ 全部视频'}</button>`
    : '';
  const authorBar = inAuthor
    ? `<div class="dl-authorbar"><button class="mini" id="dlAuthorBack">← 全部</button><span class="dl-who-big">🎬 ${esc(gFolderShort(state.dlAuthor))}</span><i class="dl-gkind">${esc(gGenre(state.dlAuthor))}</i>${innerSwitch}${collFlatBtnHtml}</div>`
    : '';
  // 顶部的「正在下载」：任务列表直接铺在下载页里，一条一行，带进度 / 速度 / 剩余时间
  const liveItems = dlqSortItems(items.filter(busyOf));
  loadDlqPref();
  const shut = queueIsShut();
  const tiles = queueIsTiles();
  const sumTxt = dlqSumHtml(d, items);
  // 这条横条只属于「⏬ 下载中」这一页。「✓ 已完成」页要干净地翻列表，
  // 上面不许再压一条正在下载的横条；想看进度就点那颗「下载中」。
  const dlqBlock = state.dlPage !== 'done' ? `<section class="dlq-sec${shut ? ' shut' : ''}${tiles ? ' tiles' : ''}" id="dlqSec">
      <div class="dlq-sechead">
        <span class="dlq-secsum" id="dlqSum">${sumTxt}</span>
        <div class="dlq-batch">
          <label class="dlq-conc" title="同时下载几部：数字越大占带宽越多，1 就是一部一部来">同时
            <select id="dlqConc">${[1, 2, 3, 4, 5, 6, 7, 8].map(n =>
              `<option value="${n}"${(d.conc || 3) === n ? ' selected' : ''}>${n}</option>`).join('')}</select>
            部</label>
          <button class="mini" id="dlqPauseAll" title="把所有在下载 / 排队的任务一起暂停">⏸ 全部暂停</button>
          <button class="mini" id="dlqResumeAll" title="把暂停的任务一起接着下">▶ 全部继续</button>
          <button class="mini danger" id="dlqCancelAll" title="取消所有在下载 / 排队的任务（已下的分片一并删掉）">✕ 全部取消</button>
        
        </div>
        <div class="dl-viewsw dlq-viewsw">
          <button id="dlqVTiles" class="${tiles ? 'on' : ''}" title="一张任务一张方块，进度条在方块底下">▦ 方块</button>
          <button id="dlqVList" class="${!tiles ? 'on' : ''}" title="一条任务一行，带速度和剩余时间">≡ 列表</button>
        </div>
        <button class="mini" id="dlqShutBtn" title="${shut ? '展开正在下载的队列' : '把这一串任务收起来，只留抬头'}">${shut ? '展开' : '收起'}</button>
      </div>
      <div class="${tiles ? 'dlq-tiles' : 'dlq-inline'}" id="dlqInline">${liveItems.length ? liveItems.map(tiles ? dlqTileHtml : dlqRowHtml).join('') : '<div class="dlq-empty">现在没有在下载的任务——排队的和暂停的也会出现在这里</div>'}</div>
    </section>` : '';
  // 按「类型 → 作者」两级归类：同一作者不同类型算两组，跟磁盘目录一一对应
  const groups = new Map();
  shown.forEach(x => {
    const k = gkey(x);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(x);
  });
  // v503：合集方块的「N 个」要算这个合集里的全部视频，不能只算当前页筛选出来的。
  // 以前在「已完成」页只统计 status=done 的，合集里 5 个下好 + 1 个还在下，外面就显示「5 个」，
  // 点进去却看到 6 个。这里同一份 items 按 gkey 再归一次，给标题计数/大小/下载中标记用。
  const totalGroups = new Map();
  items.forEach(x => {
    const k = gkey(x);
    if (!totalGroups.has(k)) totalGroups.set(k, []);
    totalGroups.get(k).push(x);
  });
  // 一键收起 / 展开：列表视图下所有合集的展开状态。全收着就显示「列表全部展开」，否则显示「列表全部收起」
  const groupKeys = [...groups.keys()];
  const allShut = groupKeys.length > 0 && groupKeys.every(k => dlCollapsed.has(k));
  // v514：下载管理页的「列表全部展开/收起」和「全部播放」统一移到右侧控件列，
  // 左侧只保留搜索与功能按钮、页签，不再出现「全部播放」单独占一行或按钮横在右列左边。
  // v515：按用户要求，右列里「全部播放」在上、「列表全部展开/收起」在下。
  const compactDlTop = scope === 'all';
  const collapseAll = (!inAuthor && !state.dlFlat && !showTiles && groupKeys.length > 1)
    ? `<button class="mini" id="dlCollapseAll" data-shut="${allShut ? 1 : 0}" title="${allShut ? '把所有合集都展开' : '把所有合集都收起来，只看抬头'}">${allShut ? '▸ 列表全部展开' : '▾ 列表全部收起'}</button>`
    : '';
  const pageBar = !multiActive && !inAuthor && !q
    ? `<div class="dl-pages">
      <button class="dl-page${state.dlPage === 'done' ? ' on' : ''}" data-dlpage="done">✓ 已完成<small>${doneN}</small></button>
      <button class="dl-page${state.dlPage === 'busy' ? ' on' : ''}" data-dlpage="busy">⏬ 下载中<small>${active}</small></button>
      <button class="dl-page${state.dlPage === 'tagcoll' ? ' on' : ''}" data-dlpage="tagcoll" title="按视频的标签自动归堆，也可以手工挑视频建">🗂 按标签组合集</button>
      ${compactDlTop ? '' : collapseAll}
    </div>`
    : '';
  const selN = dlSel.size;
  const pageCount = baseShown.length;
  const selBar = dlSelMode ? `<div class="dl-selbar" id="dlSelBar">
      <span class="dl-selsum">☑ 已选 <b>${selN}</b> / 本页 ${pageCount}</span>
      <button class="mini" id="dlSelAll" title="把当前这一屏的片子全勾上">全选本页</button>
      <button class="mini" id="dlSelInv" title="勾的在去掉、没勾的勾上">反选</button>
      <button class="mini" id="dlSelNone" title="清空所有勾选">清空勾选</button>
      <span class="dl-selbar-sp"></span>
      <button class="mini danger" id="dlSelDel"${selN ? '' : ' disabled'} title="把勾中的下载记录和磁盘文件一起删掉">🗑 删除文件</button>
      ${pageBusy ? `<button class="mini danger" id="dlSelCancel"${selN ? '' : ' disabled'} title="只掐掉勾中那些还在下的任务，已完成的不碰">✕ 取消下载</button>
      <button class="mini" id="dlSelPause"${selN ? '' : ' disabled'} title="把勾中正在下的都暂停">⏸ 暂停</button>
      <button class="mini" id="dlSelResume"${selN ? '' : ' disabled'} title="把勾中暂停 / 失败的接着下">▶ 继续</button>` : ''}
      <button class="mini" id="dlSelExit" title="退出选择模式，勾选一起清掉">✕ 退出选择</button>
    </div>` : '';
  const typeBar = !multiActive && pageItems.length > 1 && !inAuthor && !q
    ? `<div class="dl-types">${chips.map(([v, label, n]) =>
      `<button class="dl-type${state.dlGenre === v ? ' on' : ''}" data-genre="${esc(v)}">${esc(label)}<small>${n}</small></button>`).join('')}</div>`
    : '';
  const groupHtml = [...groups.entries()].map(([key, list]) => {
    const totalList = totalGroups.get(key) || list;
    const folder = gFolder(key);
    const kind = gGenre(key);
    const bytes = totalList.reduce((s, x) => s + (x.size || 0), 0);
    const busy = totalList.some(x => typeof x.status === 'string' && (x.status.startsWith('downloading') || x.status === 'queued' || x.status === 'paused'));
    const shut = dlCollapsed.has(key);
    // 抬头就是文件夹名（= 视频名，序号已在后端去掉），作者只当小字标签
    const who = (list.find(x => x.author && x.author !== '未归类') || {}).author || '';
    const label = inAuthor ? gFolderShort(key) : (folder || who || '未归类');
    const isWho = !!who && label === who;
    const whoTag = who && who !== '未归类' && !isWho ? ` · 👤 ${esc(who)}` : '';
    return `<section class="dl-group${shut ? ' shut' : ''}" data-author="${esc(who)}" data-genre="${esc(kind)}" data-key="${esc(key)}">
      <div class="dl-ghead" data-collapse="${esc(key)}" title="${shut ? '展开' : '收起'}这一组">
        <i class="dl-caret">▾</i>
        <span class="dl-who${isWho ? '' : ' is-title'}">${isWho ? '👤' : '🎬'} ${esc(label)}</span>
        ${state.dlGenre ? '' : `<i class="dl-gkind">${esc(kind)}</i>`}
        <button class="dl-pen" data-ren-group="${esc(folder)}" data-ren-genre="${esc(kind)}" data-ren-key="${esc(key)}" title="${list.length === 1 ? '给这个视频改名（磁盘文件一起改）' : '给这个合集改名（文件夹一起改）'}">✎</button>
        ${(state.covers || {})[key] ? `<button class="dl-pen" data-cover-reset="${esc(key)}" title="恢复自动封面（用组里第一个有封面的）">↺</button>` : ''}
        <small>${totalList.length} 个 · ${sizeText(bytes)}${whoTag}${busy ? ' · 下载中' : ''}</small>
        ${groupselBox(key, list)}
        <button class="mini dl-playall" data-play-group="${esc(key)}" title="按当前的排序，从这个合集的第一条开始连着播">▶ 播放全部</button>
        <button class="mini" data-folder-of="${esc(key)}" title="打开这个合集的文件夹">📂 文件夹</button>
        <div class="dl-viewsw dl-viewsw-mini">
          <button data-group-view="grid" data-gkey="${esc(key)}" class="${groupViewOf(key) === 'grid' ? 'on' : ''}" title="这个合集的视频按封面卡片排">▦ 方块</button>
          <button data-group-view="rows" data-gkey="${esc(key)}" class="${groupViewOf(key) === 'rows' ? 'on' : ''}" title="这个合集的视频一行一个">≡ 列表</button>
        </div>
      </div>
      ${groupViewOf(key) === 'rows'
        ? `<div class="dl-rows dl-rows-in-group${shut ? ' hidden' : ''}">${list.map(x => fileRowHtml(x)).join('')}</div>`
        : `<div class="dl-grid${shut ? ' hidden' : ''}">${list.map(x => dlCardHtml(x)).join('')}</div>`}
    </section>`;
  }).join('');
  // 文件夹方块视图：每个「类型/作者」一个方块，封面取这一组最新的文件，点进去过滤到这一组
  const tileHtmlOf = (key, list) => {

    const totalList = totalGroups.get(key) || list;
    const folder = gFolder(key);
    const who = (list.find(x => x.author && x.author !== '未归类') || {}).author || '';
    const kind = gGenre(key);
    const bytes = totalList.reduce((s, x) => s + (x.size || 0), 0);
    const covs = pickCovers(key, totalList);
    const latest = covs[0];
    const busy = totalList.some(x => typeof x.status === 'string' && (x.status.startsWith('downloading') || x.status === 'queued' || x.status === 'paused'));
    // 子合集是三段 key「类型|||外层文件夹|||子合集名」，方块标题必须取最后一段，
    // 不然外层文件夹一改名，里面每个子合集的标题也跟着变成外层的名字
    const label = gFolderShort(key) || folder || who || '未归类';
    return `<div class="dl-tile" data-tile="${esc(key)}" title="查看 ${esc(label)}">
      <div class="dl-tile-thumb">
        ${groupselBox(key, list)}
        ${latest && latest.cover ? `<img loading="lazy" src="${esc(imgSrc(latest.cover))}" data-covs="${esc(covs.map(c => imgSrc(c.cover)).join('|'))}" onerror="var a=(this.dataset.covs||'').split('|'),i=+this.dataset.ci||0;if(++i<a.length){this.dataset.ci=i;this.src=a[i];}else this.style.display='none';" />` : `<span class="dl-tile-ph">📁</span>`}
        ${busy ? '<i class="dl-tile-busy"></i>' : ''}
        ${state.dlGenre ? '' : `<i class="dl-tile-kind">${esc(kind)}</i>`}
        ${(state.covers || {})[key] ? `<button class="dl-coverbtn on" data-cover-reset="${esc(key)}" title="恢复自动封面（用组里第一个有封面的）">↺</button>` : ''}
      </div>
      <div class="dl-tile-name">${esc(label)}</div>
      <div class="dl-tile-sub">${totalList.length} 个 · ${sizeText(bytes)}${busy ? ' · 下载中' : ''}</div>
      <div class="dl-tile-vsw" title="点进这个合集以后，里面的视频怎么显示（不改别的合集）">
        <button class="dl-tile-folder" data-play-tile="${esc(key)}" title="按当前的排序，从这个合集的第一条开始连着播">▶ 播放</button>
        <button data-tile-view="tiles" data-tkey="${esc(key)}" class="${innerViewOf(key) === 'tiles' ? 'on' : ''}" title="点进去一张小方块一个">▦ 方块</button>
        <button data-tile-view="list" data-tkey="${esc(key)}" class="${innerViewOf(key) === 'list' ? 'on' : ''}" title="点进去一行一个">≡ 列表</button>
        ${kind === '本地文件夹' ? `<button class="dl-tile-folder" data-coll-remove="${esc(key)}" title="从这个列表里拿掉（磁盘上的文件一个都不动）">✕ 移除</button>` : ''}
        <button class="dl-tile-folder" data-folder-of="${esc(key)}" title="在资源管理器里打开这个合集的目录">📂 文件夹</button>
      </div>
      <button class="dl-pen" data-ren-group="${esc(label)}" data-ren-genre="${esc(kind)}" data-ren-key="${esc(key)}" title="${list.length === 1 ? '给这个视频改名（磁盘文件一起改）' : '给这个合集改名（文件夹一起改）'}">✎</button>
    </div>`;

  };
  const tileHtml = [...groups.entries()].map(([key, list]) => tileHtmlOf(key, list)).join('');
  // 顶层用顶部那排按钮，合集里用抬头条最右边那排，两边各记各的
  // 「合集内视图」平时只是一个按钮，点开才把「全部方块 / 全部列表」露出来
  const vsRows = state.dlGroupViewAll === 'rows';
  const vsOpen = !!state.dlVsOpen;
  const groupSwitch = !multiActive && !inAuthor && !state.dlFlat && items.length
    ? `<div class="dl-vswbox${vsOpen ? ' open' : ''}" id="dlVsBox">
        <button id="dlVsToggle" class="dl-vs-toggle${vsOpen ? ' open' : ''}" title="点开改「≡ 列表」这一屏里合集展开后的视频排法（不影响上面的列表 / 方块切换）"><span>合集内视图</span><i class="dl-vs-cur">${vsRows ? '≡ 列表' : '▦ 方块'}</i><b class="dl-vs-caret">▾</b></button>
        <div class="dl-vs-pop" id="dlVsPop" role="menu">
          <button id="dlAllGrid" class="${vsRows ? '' : 'on'}" title="列表视图里，所有合集的视频按封面卡片排">▦ 全部方块</button>
          <button id="dlAllRows" class="${vsRows ? 'on' : ''}" title="列表视图里，所有合集的视频一行一个">≡ 全部列表</button>
        </div>
      </div>`
    : '';
  // 「全部视频」：把所有合集打散，一个文件一张卡 / 一行，不再按类型和合集分组
  const flatBtn = !multiActive && items.length
    ? `<button class="mini${state.dlFlat ? ' on' : ''}" id="dlFlat" title="${state.dlFlat ? '回到按类型 / 合集归类' : '所有视频摊平，不分类型和合集'}">${state.dlFlat ? '← 按合集分组' : '▤ 全部视频'}</button>`
    : '';
  // v506：下载页专属的「多清晰度」按钮，只列同一部影片已下好的不同清晰度版本。
  const dlMultiBtn = scope !== 'link' && (allMultiGroups.length || multiActive)
    ? `<button class="mini dl-multi-btn${multiActive ? ' on' : ''}" id="dlMultiBtn" title="${multiActive ? '退出多清晰度视图，回到普通下载列表' : '只列出同一部影片下载了多个清晰度版本的片子'}">🎞 多清晰度${allMultiGroups.length ? `（${allMultiGroups.length} 部）` : ''}</button>`
    : '';
  // 「已完成」页一键连播：外层大合集没摊平时，只连播这个大合集直属的视频，不把子合集塞进队列；
  // 进入子合集 / 点了合集内「全部视频」/ 外层「全部视频」/ 搜索时，才按当前屏的 shown 全连播。
  const directOnlyPlayAll = !!(inAuthor && !state.dlFlat && !q && !collFlat
    && (state.dlAuthor || '').split('|||').length === 2
    && shown.some(x => x.subfolder));
  const playAllQueue = (directOnlyPlayAll ? shown.filter(x => !x.subfolder) : shown).filter(x => x.exists);
  const playAllDoneBtn = !multiActive && state.dlPage === 'done' && playAllQueue.length
    ? `<button class="mini dl-playall" id="dlPlayAllDone" title="${directOnlyPlayAll ? '按当前的排序，只把当前这个大合集自己的视频从头连着播（不含子合集）' : '按当前的排序，把这一屏所有下好的片子从头连着播'}">▶ 全部播放（${playAllQueue.length}）</button>`
    : '';
  const playAllInActions = compactDlTop ? '' : playAllDoneBtn;
  // 「列表 / 方块」统一放在每行的最右端：顶层在「📂 下载目录」右边、合集抬头在「📂 文件夹」右边
  const viewSwitch = !multiActive && items.length
    ? `<div class="dl-viewsw dl-viewsw-main">
        <button id="dlViewTiles" class="${showTiles ? 'on' : ''}" title="${inAuthor ? '这个合集里的视频一张一张排' : '作者文件夹方块'}">▦ 方块</button>
        <button id="dlViewList" class="${!showTiles ? 'on' : ''}" title="${inAuthor ? '这个合集里的视频一行一个' : '按作者分组列表'}">≡ 列表</button>
      </div>`
    : '';
  // 进合集以后，右上角先给一颗「▶ 播放合集」：不用退回全部也能从头连播
  const playCollBtn = !multiActive && inAuthor && items.length
    ? `<button class="mini dl-playall" id="dlPlayColl" title="按当前的排序，把这个合集从头连着播">▶ 播放合集</button>`
    : '';
  const sortOpen = !!state.dlSortOpen;
  const sortBar = !multiActive && items.length > 1 ? `<div class="dl-vswbox${sortOpen ? ' open' : ''}" id="dlSortBox">
      <button id="dlSortToggle" class="dl-vs-toggle${sortOpen ? ' open' : ''}" title="排当前这一页；每个合集各自记自己的排序，不跟别的合集同步"><span>排序</span><i class="dl-vs-cur">${esc(dlSortLabel(sortMode))}</i><b class="dl-vs-caret">▾</b></button>
      <div class="dl-vs-pop" id="dlSortPop" role="menu">
        ${DL_SORTS.map(([v, label]) => `<button data-sort="${v}" class="${sortMode === v ? 'on' : ''}">${esc(label)}</button>`).join('')}
      </div>
    </div>` : '';
  // 「合集内视图」和「方块 / 列表」是一回事（都只改这一屏怎么排），
  // 所以摞成一列贴最右：第一行方块 / 列表，第二行合集内视图，第三行排序，右缘对齐。
  const rightStack = viewSwitch
    ? `<div class="dl-right"><div class="dl-right-v">${playCollBtn}${viewSwitch}</div>${groupSwitch}${sortBar}${compactDlTop ? playAllDoneBtn + (q ? '' : collapseAll) : ''}</div>`
    : '';
  // 摊平列表：同一个合集的文件挨在一起，但不画抬头、不分类型
  const flatList = flatMode ? dlSorted(shown, sortMode) : [];
  const emptyTxt = scope === 'link'
    ? '还没有从外部链接下过东西。在上面粘一个链接试试。'
    : '还没有下载。在影片页点「⬇ 下载」，或用顶栏「☑ 批量下载」勾一批。';
  // 进到「www.bilibili.com」这层时，里面带子文件夹的片子收成一张「子合集方块」，
  // 点它才展开里面的视频；没子文件夹的片子照常铺着
  const subCollHtml = (() => {
    if (!inAuthor || !showTiles || collFlat || (state.dlAuthor || '').split('|||').length > 2) return '';
    const subMap = new Map();
    shown.forEach(x => { if (x.subfolder) {
      const k = subKeyOf(x);
      if (!subMap.has(k)) subMap.set(k, []);
      subMap.get(k).push(x);
    }});
    if (!subMap.size) return '';
    const direct = shown.filter(x => !x.subfolder).map(x => fileTileHtml(x)).join('');
    const cards = [...subMap.entries()].map(([k, list]) => tileHtmlOf(k, list)).join('');
    return `<div class="dl-tiles">${direct}${cards}</div>`;
  })();
  // v506：只列「同一部影片下载了多个清晰度版本」的独立视图；复用普通下载卡片，右键/改名/删除/打开等仍走原逻辑。
  const multiHtml = multiActive ? (multiGroups.length
    ? `<div class="dl-multi-list">${multiGroups.map(g => {
        const qlabels = [...g.qualities].sort((a, b) => _dlQualityRank(b) - _dlQualityRank(a))
          .map(q => `<span class="dl-mg-q">${esc(_dlQualityLabel(q))}</span>`).join('');
        return `<section class="dl-mg" data-multi-key="${esc(g.key)}">
          <div class="dl-mg-head">
            <div class="dl-mg-title"><span class="dl-mg-name">🎞 ${esc(g.title)}</span><i class="dl-gkind">${esc(g.genre)}</i>${qlabels}</div>
            <div class="dl-mg-meta"><span>👤 ${esc(g.who)}</span><span>${g.items.length} 个版本 · ${sizeText(g.bytes)}</span>
              <button class="mini dl-playall" data-play-multi="${esc(g.key)}" title="按清晰度从高到低，连着播这一组里的版本">▶ 播放本组</button></div>
          </div>
          <div class="dl-grid dl-multi-grid">${g.items.map(x => dlCardHtml(x)).join('')}</div>
        </section>`;
      }).join('')}</div>`
    : `<div class="empty">还没有同一部影片下载了两个及以上清晰度的版本。<br />这里只统计已经下好、文件还在的「相同作者 + 相同标题」视频。</div>`) : '';
  const bodyHtml = multiActive ? multiHtml
    : !items.length
    ? `<div class="empty">${emptyTxt}</div>`
    : (q && !shown.length)
      ? `<div class="empty dl-nores">在全部 ${items.length} 个${scope === 'link' ? '链接任务' : '下载'}里没找到跟 <b>${esc(state.dlQ.trim())}</b> 有关的片子。<br />
         能搜标题、${scope === 'link' ? '站点' : '作者、类型'}、文件夹名，多个词用空格隔开（要全部命中）。<br />
         <button class="mini" id="dlSearchReset">清掉搜索，看全部 ${items.length} 个</button></div>`
    : (flatMode
      ? (flatList.length
        ? (showTiles
          ? `<div class="dl-tiles">${flatList.map(x => fileTileHtml(x, true)).join('')}</div>`
          : `<div class="dl-rows">${flatList.map(x => fileRowHtml(x, true)).join('')}</div>`)
        : '<div class="empty">这里没有匹配的视频。</div>')
      : inAuthor
      ? (subCollHtml || (showTiles
        ? `<div class="dl-tiles">${shown.map(x => fileTileHtml(x)).join('')}</div>`
        : `<div class="dl-rows">${shown.map(x => fileRowHtml(x)).join('')}</div>`))
      : (showTiles
        ? (groups.size ? `<div class="dl-tiles">${tileHtml}</div>` : `<div class="empty">这个类型下还没有下载。</div>`)
        : (groups.size ? groupHtml : `<div class="empty">这个类型下还没有下载。</div>`)));
  const searchBar = multiActive ? '' : `<div class="dl-search${q ? ' on' : ''}" id="dlSearchBox">
      <i class="dl-search-ico">🔍</i>
      <input id="dlSearchInput" type="search" spellcheck="false" autocomplete="off"
             placeholder="${scope === 'link' ? '搜标题 / 站点 / 文件名…' : '搜标题 / 作者 / 类型 / 文件名…'}" value="${esc(state.dlQ || '')}"
             title="在这个下载页里找片子：空格分隔多个词，全部命中才算" />
      ${q ? `<button class="dl-search-clear" id="dlSearchClear" title="清掉搜索，显示全部">✕</button>` : ''}
    </div>`;
  // 链接页下面那两块：粘链接直接下、底部支持网站清单
  const lkInputBox = `<div class="lk-box" id="lkBox">
      <div class="lk-row">
        <input id="lkUrl" placeholder="粘影片链接，或 missav 番号（例 SLK-001）；B站合集先点「列出分集」" />
        <button class="mini lk-clear" id="lkClear" title="清空输入框里的网址" aria-label="清空网址输入框" disabled>清空</button>
        <button class="mini on" id="lkGo">开始下载</button>
        <button class="mini" id="lkList" title="列出 B站 / YouTube 等站点的合集分集，再一键全部下载">📋 列出分集</button>
      </div>
      <div class="lk-tips">直链 mp4 / m3u8 也行；页面链接先走 yt-dlp，认不出时自动从页面里抠直链。合集 / 多 P 视频点「📋 列出分集」，再一键全部下载。</div>
      <div id="lkListBox"></div>
    </div>`;
  // 本地文件夹当合集：挑一个装着视频的文件夹，扫出来直接丢给播放器连播
  const lkfBox = scope === 'link' ? `<div class="lk-box lkf-box" id="lkfBox">
      <div class="lk-row">
        <input id="lkfPath" placeholder="本地文件夹路径（例 D:\\video\\某个合集）" />
        <button class="mini" id="lkfPick" title="弹系统的选文件夹框">📁 选文件夹</button>
        <button class="mini on" id="lkfGo" title="扫这个文件夹里的视频，登记成一个合集并开播；之后它就跟下面的合集并排显示">加入合集并开播</button>
      </div>
      <div class="lk-tips">本地文件夹也能当合集：扫到 mp4 / mkv / webm 就丢进播放器，下方就是整份清单，能换排序、能 ↑↓ 调顺序、播完自动接下一个。
        <label class="lkf-deep"><input type="checkbox" id="lkfDeep" /> 连子文件夹一起扫</label>
      </div>
    </div>` : '';
  // 链接页的「📂 下载目录」落到 data\downloads\链接下载 这一层（不是某个站点文件夹里面）
  const rootDir = scope === 'link'
    ? String((items[0] || {}).path || '').replace(/[\\/][^\\/]+$/, '').replace(/[\\/][^\\/]+$/, '')
    : '';
  // 整页重画前先把用户正在粘的链接 / 填的本地目录带走，重画后放回原处，焦点和光标位置也一并还原
  // （以前 1.2 秒一次的下载进度刷新把整页重写，输入框被新节点替换，打到一半的链接直接没了）
  const dlKeepInputs = {};
  ['lkUrl', 'lkfPath'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    const on = document.activeElement === el;
    if (el.value) dlKeepInputs[id] = { v: el.value, on, s: el.selectionStart, e: el.selectionEnd };
  });
  // v513：下载管理页（非外链页）把右侧视图列与左侧按钮/页签分成两列。
  // 以前右侧三行撑高了整条工具栏，左边按钮和下方「已完成 / 下载中」之间空出一大块。
  view.innerHTML = `<div class="dl-top${compactDlTop ? ' dl-top-compact' : ''}"><h1>${scopeTitle} ${head ? `<small style="font-size:12px;color:var(--muted)">${esc(head)}</small>` : ''}</h1>
    <div class="dl-actions">
    ${searchBar}
    <button class="mini" id="dlRoot" title="打开 data\\downloads 总目录">📂 下载目录</button>
    <button class="mini" id="dlCleanupTop" title="扫一遍下载目录，把失败/中断残留的分片缓存（.pN 等）删掉；正在下载的不碰">🧹 清缓存</button>
    ${items.length ? `<button class="mini${dlSelMode ? ' on' : ''}" id="dlSelToggle" title="${dlSelMode ? '退出选择模式' : '打开后每张卡左上角有勾选框，可以一次删掉 / 取消一批'}">☑ 批量选择</button>` : ''}
    ${linkLive ? `<button class="mini on" id="dlGoLink" title="外部链接下载有任务在跑，点一下去那一页看">🔗 外部链接下载 下载中 ${linkLive}</button>` : ''}
    ${flatBtn}
    ${dlMultiBtn}
    ${playAllInActions}
    ${compactDlTop ? '' : rightStack}</div>
    ${compactDlTop ? rightStack + pageBar : ''}
    </div>`
    + (scope === 'link' ? lkInputBox + lkfBox + pageBar : '')
    + dlqBlock
    + typeBar
    + selBar
    + authorBar
    + bodyHtml
    + (scope === 'link' ? lkSitesHtml() : '');
  Object.keys(dlKeepInputs).forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    const k = dlKeepInputs[id];
    el.value = k.v;
    if (k.on && el.value === k.v) { try { el.focus({ preventScroll: true }); el.setSelectionRange(k.s, k.e); } catch (e) {} }
  });
  // 从详情页跳过来的那一条：滚到它并闪一下（state.dlFocus 4.5 秒后自己失效）
  if (state.dlFocus) {
    const all = [...view.querySelectorAll('[data-path], [data-file]')];
    const hit = all.find(el => (el.dataset.path || el.dataset.file) === state.dlFocus);
    if (hit) {
      hit.classList.add('dl-focus');
      try { hit.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
      catch (e) { hit.scrollIntoView(); }
    }
  }
  // 勾过的路径如果已经不在列表里（被删 / 换了范围），顺手剔掉
  if (dlSel.size) {
    const alive = new Set(items.map(x => x.path));
    [...dlSel].forEach(p => { if (!alive.has(p)) dlSel.delete(p); });
  }
  const selRail = document.getElementById('dlSelBar');
  if (selRail) {
    const re = () => { dlSig = ''; renderDownloads(); };
    const toggleSel = p => {
      if (dlSel.has(p)) dlSel.delete(p); else dlSel.add(p);
    };
    view.querySelectorAll('[data-sel]').forEach(b => {
      b.onclick = ev => {
        ev.preventDefault();
        ev.stopPropagation();
        toggleSel(b.dataset.sel);
        b.classList.toggle('on');
        renderDownloads();
      };
    });
    // 合集那一层的勾：整组进 / 整组出
    view.querySelectorAll('[data-sel-group]').forEach(b => {
      b.onclick = ev => {
        ev.preventDefault();
        ev.stopPropagation();
        const list = (groups.get(b.dataset.selGroup) || []).filter(x => x.exists);
        if (!list.length) return;
        const allOn = list.every(x => dlSel.has(x.path));
        list.forEach(x => { if (allOn) dlSel.delete(x.path); else dlSel.add(x.path); });
        renderDownloads();
      };
    });
    const pick = flatMode ? flatList : shown;
    const bAll = document.getElementById('dlSelAll');
    if (bAll) bAll.onclick = () => { pick.forEach(x => dlSel.add(x.path)); renderDownloads(); };
    const bInv = document.getElementById('dlSelInv');
    if (bInv) bInv.onclick = () => {
      pick.forEach(x => toggleSel(x.path));
      renderDownloads();
    };
    const bNone = document.getElementById('dlSelNone');
    if (bNone) bNone.onclick = () => { dlSel.clear(); renderDownloads(); };
    const bDel = document.getElementById('dlSelDel');
    if (bDel) bDel.onclick = () => dlBatchAct('delete', dlSel);
    const bCan = document.getElementById('dlSelCancel');
    if (bCan) bCan.onclick = () => dlBatchAct('cancel', dlSel);
    const bPau = document.getElementById('dlSelPause');
    if (bPau) bPau.onclick = () => dlBatchAct('pause', dlSel);
    const bRes = document.getElementById('dlSelResume');
    if (bRes) bRes.onclick = () => dlBatchAct('resume', dlSel);
    const bExit = document.getElementById('dlSelExit');
    if (bExit) bExit.onclick = () => { dlSelMode = false; dlSel.clear(); renderDownloads(); };
  }
  const selTog = document.getElementById('dlSelToggle');
  if (selTog) selTog.onclick = () => {
    dlSelMode = !dlSelMode;
    if (!dlSelMode) dlSel.clear();
    // 不再顺手摊平全库：屏幕上是什么就勾什么，合集方块本身也能整组勾
    renderDownloads();
  };
  const flatEl = document.getElementById('dlFlat');
  if (flatEl) flatEl.onclick = () => {
    state.dlFlat = !state.dlFlat;
    if (state.dlFlat) state.dlAuthor = '';
    try { localStorage.setItem(scope === 'link' ? 'dlFlatLink' : 'dlFlat', state.dlFlat ? '1' : '0'); } catch (e) {}
    renderDownloads();
  };
  // v506：下载页「多清晰度」开关。进入时记住原来在哪个下载页签/类型/合集/搜索词，退出时原样恢复。
  const multiEl = document.getElementById('dlMultiBtn');
  if (multiEl) multiEl.onclick = () => {
    if (multiActive) {
      const saved = state._dlMultiSaved || { dlPage: 'done', dlGenre: '', dlAuthor: '', dlQ: '' };
      state.dlMultiOnly = false;
      state._dlMultiSaved = null;
      state.dlPage = saved.dlPage || 'done';
      state.dlGenre = saved.dlGenre || '';
      state.dlAuthor = saved.dlAuthor || '';
      state.dlQ = saved.dlQ || '';
    } else {
      state._dlMultiSaved = { dlPage: state.dlPage || 'done', dlGenre: state.dlGenre || '', dlAuthor: state.dlAuthor || '', dlQ: state.dlQ || '' };
      state.dlMultiOnly = true;
      state.dlPage = 'done';
      state.dlGenre = '';
      state.dlAuthor = '';
      state.dlQ = '';
      state.dlVsOpen = false;
      state.dlSortOpen = false;
    }
    renderDownloads(_dlApiCache.data || undefined);
  };
  const playColl = document.getElementById('dlPlayColl');
  if (playColl) playColl.onclick = () => playGroup(state.dlAuthor);
  const goLink = document.getElementById('dlGoLink');
  if (goLink) goLink.onclick = () => showLinkDl();
  // 排序：点开选项 → 选一项 → 存住 → 重画（选完自动收起）
  if (sortDocCloser) { document.removeEventListener('mousedown', sortDocCloser, true); sortDocCloser = null; }
  const sortToggle = document.getElementById('dlSortToggle');
  if (sortToggle) sortToggle.onclick = ev => {
    ev.stopPropagation();
    state.dlSortOpen = !state.dlSortOpen;
    renderDownloads();
  };
  document.querySelectorAll('#dlSortPop [data-sort]').forEach(b => {
    b.onclick = () => {
      try {
        if (inAuthor && state.dlAuthor) localStorage.setItem('dlCollSort:' + state.dlAuthor, b.dataset.sort);
        else localStorage.setItem('dlSort', b.dataset.sort);
      } catch (e) {}
      state.dlSortOpen = false;
      renderDownloads();
    };
  });
  if (state.dlSortOpen) {
    sortDocCloser = ev => {
      const box = document.getElementById('dlSortBox');
      if (box && box.contains(ev.target)) return;
      state.dlSortOpen = false;
      renderDownloads();
    };
    document.addEventListener('mousedown', sortDocCloser, true);
  }
  // 搜索：边打边筛，250ms 防抖；只重画列表，不重取接口
  const sBox = document.getElementById('dlSearchBox');
  const sInp = document.getElementById('dlSearchInput');
  const sClr = document.getElementById('dlSearchClear');
  const sReset = document.getElementById('dlSearchReset');
  if (sInp) {
    // 直接筛，不要防抖：一次重画只要几毫秒，加了延迟反而会觉得卡
    // 但中文输入法组合期间绝不重画 —— 重画会把 <input> 整个换掉，拼音就打不进去了
    let composing = false;
    const applySearch = () => {
      const next = sInp.value;
      if ((state.dlQ || '') === next) return;
      state.dlQ = next;
      // 搜索时不要再强制 dlFlat=false：那会让命中结果缩成合集方块。视图是否摊平交给渲染层按 q 判断，
      // 也不改用户的 dlFlat 偏好，清空搜索后自然回到原来的排法
      if (state.dlQ) { state.dlAuthor = ''; }
      renderDownloads().then(() => {
        const el = document.getElementById('dlSearchInput');
        if (!el) return;
        el.focus();
        const L = el.value.length;
        try { el.setSelectionRange(L, L); } catch (e) {}
      });
    };
    sInp.addEventListener('compositionstart', () => { composing = true; });
    sInp.addEventListener('compositionend', () => { composing = false; applySearch(); });
    sInp.oninput = ev => {
      if (composing || (ev && ev.isComposing)) return;
      applySearch();
    };
    sInp.onkeydown = ev => {
      if (ev.isComposing) return;
      if (ev.key === 'Enter') { ev.preventDefault(); }
      if (ev.key === 'Escape') { ev.preventDefault(); if (sInp.value) { sInp.value = ''; sInp.oninput(); } }
    };
  }
  const clearQ = () => {
    state.dlQ = '';
    renderDownloads().then(() => { const el = document.getElementById('dlSearchInput'); if (el) el.focus(); });
  };
  if (sClr) sClr.onclick = clearQ;
  if (sReset) sReset.onclick = clearQ;
  if (sBox) sBox.onclick = ev => { if (!ev.target.closest('input') && !ev.target.closest('button')) sInp && sInp.focus(); };
  const chip = document.getElementById('dlLiveChip');
  if (chip) chip.onclick = () => {
    if (queueIsShut()) { state.dlqShut = false; saveDlqPref(); renderDownloads(); return; }
    const q = document.getElementById('dlqInline');
    if (q) q.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  const dlqShutBtn = document.getElementById('dlqShutBtn');
  if (dlqShutBtn) dlqShutBtn.onclick = () => {
    state.dlqShut = !queueIsShut();
    saveDlqPref();
    // 只切这一块，不整页重绘（队列还会 1.2 秒刷新一次）
    const sec = document.getElementById('dlqSec');
    if (sec) {
      sec.classList.toggle('shut', queueIsShut());
      dlqShutBtn.textContent = queueIsShut() ? '展开' : '收起';
      dlqShutBtn.title = queueIsShut() ? '展开正在下载的队列' : '把这一串任务收起来，只留抬头';
    }
    dlqSig = '';
  };
  const dlqTilesBtn = document.getElementById('dlqVTiles');
  const dlqListBtn = document.getElementById('dlqVList');
  if (dlqTilesBtn) dlqTilesBtn.onclick = () => {
    state.dlqView = 'tiles'; saveDlqPref(); dlqSig = ''; renderDownloads();
  };
  if (dlqListBtn) dlqListBtn.onclick = () => {
    state.dlqView = 'rows'; saveDlqPref(); dlqSig = ''; renderDownloads();
  };
  // 队列抬头三个批量按钮：全部暂停 / 全部继续 / 全部取消
  const dlqConc = document.getElementById('dlqConc');
  if (dlqConc) dlqConc.onchange = async () => {
    const n = parseInt(dlqConc.value, 10) || 3;
    dlqConc.disabled = true;
    try {
      await api('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                  body: JSON.stringify({ dl_conc: n }) });
      toast(`以后同时下 ${n} 部`);
      dlqSig = ''; dlSig = '';
      await renderDownloads();
    } catch (e) { toast(e.message); dlqConc.disabled = false; }
  };
  const dlqPauseAll = document.getElementById('dlqPauseAll');
  const dlqResumeAll = document.getElementById('dlqResumeAll');
  const dlqCancelAll = document.getElementById('dlqCancelAll');
  const batchHit = async (ep, btn, msg) => {
    if (!btn) return;
    btn.disabled = true;
    try {
      const r = await api(ep, { method: 'POST' });
      if (r && r.count) toast(`${msg} ${r.count} 个任务`);
      else toast('没有可操作的任务');
      dlqSig = ''; dlSig = '';
      await renderDownloads();
    } catch (e) {
      toast(e.message);
      if (btn) btn.disabled = false;
    }
  };
  if (dlqPauseAll) dlqPauseAll.onclick = () => batchHit('/api/downloads/pause-all', dlqPauseAll, '已暂停');
  if (dlqResumeAll) dlqResumeAll.onclick = () => batchHit('/api/downloads/resume-all', dlqResumeAll, '已继续');
  if (dlqCancelAll) dlqCancelAll.onclick = async () => {
    const n = items.filter(busyOf).length;
    const ok = await askConfirm({
      title: '取消全部下载？',
      body: `现在有 <b>${n}</b> 个任务在下载 / 排队，取消后已下的部分都会删掉，要重下得从头来。`,
      okText: '全部取消', cancelText: '先不动', danger: true, anchor: dlqCancelAll,
    });
    if (!ok) return;
    batchHit('/api/downloads/cancel-all', dlqCancelAll, '已取消');
  };
  const dlqCleanup = document.getElementById('dlqCleanup');
  if (dlqCleanup) dlqCleanup.onclick = async () => {
    dlqCleanup.disabled = true;
    try {
      const r = await api('/api/downloads/cleanup', { method:'POST', headers:{'Content-Type':'application/json'}, body:'{}' });
      const mb = r.freed >= 1048576 ? (r.freed / 1048576).toFixed(1) + ' MB' : Math.round(r.freed / 1024) + ' KB';
      toast(r.removed ? `清掉了 ${r.removed} 个残留分片，释放 ${mb}` : '很干净，没有残留分片');
      dlqSig = ''; dlSig = '';
      await renderDownloads();
    } catch (e) { toast('清理失败：' + e.message); }
    dlqCleanup.disabled = false;
  };
  const dlCleanupTop = document.getElementById('dlCleanupTop');
  if (dlCleanupTop) dlCleanupTop.onclick = async () => {
    dlCleanupTop.disabled = true;
    try {
      const r = await api('/api/downloads/cleanup', { method:'POST', headers:{'Content-Type':'application/json'}, body:'{}' });
      const mb = r.freed >= 1048576 ? (r.freed / 1048576).toFixed(1) + ' MB' : Math.round(r.freed / 1024) + ' KB';
      toast(r.removed ? `清掉了 ${r.removed} 个残留分片，释放 ${mb}` : '很干净，没有残留分片');
      dlqSig = ''; dlSig = '';
      await renderDownloads();
    } catch (e) { toast('清理失败：' + e.message); }
    dlCleanupTop.disabled = false;
  };
  const backBtn = document.getElementById('dlAuthorBack');
  if (backBtn) backBtn.onclick = () => {
    state.dlCollFlatFor = '';
    navBackOr(() => showDownloads('', scope));
  };
  const collFlatEl = document.getElementById('dlCollFlat');
  if (collFlatEl) collFlatEl.onclick = () => {
    state.dlCollFlatFor = collFlat ? '' : state.dlAuthor;
    renderDownloads();
  };
  view.querySelectorAll('.dl-type').forEach(b => {
    b.onclick = () => {
      const g = b.dataset.genre || '';
      state.dlGenre = g === state.dlGenre ? '' : g;
      // 纯前端筛选：直接用已经拉到的内存数据同步画，不等 /api/downloads
      renderDownloads(_dlApiCache.data || undefined);
    };
  });
  view.querySelectorAll('.dl-page').forEach(b => {
    b.onclick = () => {
      const p = b.dataset.dlpage || 'busy';
      if (state.dlPage !== p) { state.dlPage = p; state.dlGenre = ''; renderDownloads(_dlApiCache.data || undefined); }
    };
  });
  const vList = document.getElementById('dlViewList');
  const vTiles = document.getElementById('dlViewTiles');
  if (vList) vList.onclick = () => {
    if (inAuthor) {
      state.dlTileViews = { ...(state.dlTileViews || {}) };
      const fb = state.dlGroupViewAll === 'rows' ? 'list' : 'tiles';
      if (fb === 'list') delete state.dlTileViews[state.dlAuthor];
      else state.dlTileViews[state.dlAuthor] = 'list';
      saveTileViews();
    }
    else { state.dlView = 'list'; saveDlView(); }
    renderDownloads(_dlApiCache.data || undefined);
  };
  if (vTiles) vTiles.onclick = () => {
    if (inAuthor) {
      state.dlTileViews = { ...(state.dlTileViews || {}) };
      const fb2 = state.dlGroupViewAll === 'rows' ? 'list' : 'tiles';
      if (fb2 === 'tiles') delete state.dlTileViews[state.dlAuthor];
      else state.dlTileViews[state.dlAuthor] = 'tiles';
      saveTileViews();
    }
    else { state.dlView = 'tiles'; saveDlView(); }
    renderDownloads(_dlApiCache.data || undefined);
  };
  const allGrid = document.getElementById('dlAllGrid');
  if (allGrid) allGrid.onclick = () => {
    state.dlGroupViewAll = 'grid';
    state.dlGroupViews = {};
    state.dlVsOpen = false;
    saveGroupViewAll(); saveGroupViews();
    renderDownloads(_dlApiCache.data || undefined);
  };
  // 「▶ 全部播放」：按当前这一屏的排序，把所有存在的片子串成一个队列从第一集连播
  const playAllDone = document.getElementById('dlPlayAllDone');
  if (playAllDone) playAllDone.onclick = () => {
    const okList = playAllQueue.slice();
    if (!okList.length) { toast('这一页还没有下好的片子'); return; }
    playLocal(okList[0], { queue: okList, index: 0, autoplay: true });
  };
  const allRows = document.getElementById('dlAllRows');
  if (allRows) allRows.onclick = () => {
    state.dlGroupViewAll = 'rows';
    state.dlGroupViews = {};
    state.dlVsOpen = false;
    saveGroupViewAll(); saveGroupViews();
    renderDownloads(_dlApiCache.data || undefined);
  };
  const vsToggle = document.getElementById('dlVsToggle');
  if (vsToggle) vsToggle.onclick = ev => {
    ev.stopPropagation();
    state.dlVsOpen = !state.dlVsOpen;
    renderDownloads(_dlApiCache.data || undefined);
  };
  // 展开着的时候点别处就收回去（toggle 自己在 dlVsBox 里，不受影响）
  if (vsDocCloser) { document.removeEventListener('mousedown', vsDocCloser, true); vsDocCloser = null; }
  if (vsOpen) {
    vsDocCloser = ev => {
      if (ev.target.closest('#dlVsBox')) return;
      document.removeEventListener('mousedown', vsDocCloser, true);
      vsDocCloser = null;
      state.dlVsOpen = false;
      renderDownloads(_dlApiCache.data || undefined);
    };
    document.addEventListener('mousedown', vsDocCloser, true);
  }
  // 一键收起 / 展开所有合集：全收着就展开，否则全部收起
  const caBtn = document.getElementById('dlCollapseAll');
  if (caBtn) caBtn.onclick = () => {
    const keys = [...view.querySelectorAll('.dl-group')].map(s => s.dataset.key).filter(Boolean);
    const shutNow = keys.length > 0 && keys.every(k => dlCollapsed.has(k));
    if (shutNow) keys.forEach(k => dlCollapsed.delete(k));
    else keys.forEach(k => dlCollapsed.add(k));
    saveDlCollapsed();
    renderDownloads(_dlApiCache.data || undefined);
  };
  view.querySelectorAll('[data-tile-view]').forEach(b => {
    b.onclick = ev => {
      ev.stopPropagation();
      const k = b.dataset.tkey;
      const v = b.dataset.tileView;
      state.dlTileViews = { ...(state.dlTileViews || {}) };
      const fallback = state.dlGroupViewAll === 'rows' ? 'list' : 'tiles';
      if (v === fallback) delete state.dlTileViews[k];
      else state.dlTileViews[k] = v;
      saveTileViews();
      renderDownloads(_dlApiCache.data || undefined);
    };
  });
  view.querySelectorAll('[data-group-view]').forEach(b => {
    b.onclick = ev => {
      ev.stopPropagation();
      const k = b.dataset.gkey;
      const v = b.dataset.groupView;
      state.dlGroupViews = { ...(state.dlGroupViews || {}) };
      if (v === (state.dlGroupViewAll === 'rows' ? 'rows' : 'grid')) delete state.dlGroupViews[k];
      else state.dlGroupViews[k] = v;
      saveGroupViews();
      renderDownloads(_dlApiCache.data || undefined);
    };
  });
  view.querySelectorAll('.dl-tile[data-tile]').forEach(t => {
    t.onclick = ev => {
      if (ev.target.closest('.dl-ren') || ev.target.closest('.dl-pen')) return;
      if (ev.target.closest('[data-folder-of]') || ev.target.closest('[data-play-tile]')) return;
      if (ev.target.closest('[data-sel-group]')) return;
      state.dlQ = '';  // 进合集就把搜索清掉，不然合集里对不上会一片空
      showDownloads(t.dataset.tile, scope);
    };
  });
  // 「▶ 播放全部」：合集抬头和合集方块上都有一颗，按当前排序把整组串起来放
  const playGroup = key => {
    // 外层合集只连播自己的直属视频，子合集里的内容留到子合集自己的「播放」里；
    // 进了某个子合集（列表视图里分组键仍是外层 key）时，抬头那颗「播放全部」只播这个子合集。
    let list;
    if (key.split('|||').length > 2) {
      list = shown.filter(x => x.subfolder && subKeyOf(x) === key);
    } else {
      const raw = groups.get(key) || [];
      const subOnly = raw.length > 0 && raw.every(x => x.subfolder && subKeyOf(x) === state.dlAuthor);
      list = subOnly ? raw : raw.filter(x => !x.subfolder);
    }
    // 合集自己记过排序档位（扫文件夹时落的是 custom = 文件名自然序）就用它，
    // 别让全局的「按时间」把这个顺序打乱
    const own = soloSortOf(key);
    const okList = soloOrdered(list.filter(x => x.exists), key, own);
    if (!okList.length) { toast('这个合集里还没有下好的片子'); return; }
    playLocal(okList[0], { queue: okList, index: 0, autoplay: true });
  };
  view.querySelectorAll('[data-play-group]').forEach(b => {
    b.onclick = ev => {
      ev.preventDefault();
      ev.stopPropagation();
      playGroup(b.dataset.playGroup);
    };
  });
  view.querySelectorAll('[data-play-tile]').forEach(b => {
    b.onclick = ev => {
      ev.preventDefault();
      ev.stopPropagation();
      playGroup(b.dataset.playTile);
    };
  });
  // 方块底下的「📂 文件夹」：和列表视图合集抬头那个按钮一样，打开这一组的目录
  view.querySelectorAll('.dl-tile[data-tile] [data-folder-of]').forEach(fb => {
    fb.onclick = async ev => {
      ev.stopPropagation();
      const k = fb.dataset.folderOf;
      const rec = items.find(i => gkey(i) === k) ||
        (k.split('|||').length > 2 ? items.find(i => i.subfolder && subKeyOf(i) === k) : null);
      if (!rec) return;
      const target = rec.path.replace(/[\\/][^\\/]+$/, '');
      try { await api('/api/open-folder', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: target }) }); }
      catch (e) { toast(e.message); }
    };
  });
  view.querySelectorAll('[data-coll-remove]').forEach(b => {
    b.onclick = async ev => {
      ev.preventDefault();
      ev.stopPropagation();
      const k = b.dataset.collRemove;
      b.disabled = true;
      try {
        await api('/api/local-coll/remove', { method: 'POST', body: JSON.stringify({ key: k }) });
        toast('已从这个列表里拿掉，磁盘上的文件没动');
        renderDownloads().catch(e => toast('刷新失败：' + e.message));
      } catch (e) {
        b.disabled = false;
        toast('移除失败：' + e.message);
      }
    };
  });
  // 单个视频也用当前这一屏的队列：进合集时只带这个合集的片子，
  // 搜索 / 筛选 / 展开全部时才按当前结果走；不能直接拿 scope 里的所有 items，
  // 否则点合集里的一个视频，播放清单会塞进整座下载库。
  // playAllQueue 已按当前排序筛出存在的条目，并对带子合集的外层大合集只取直属视频。
  // v506：多清晰度视图里，点某一个版本只把「同一部影片的那几个清晰度版本」放进播放队列，
  // 不把整个下载库/整个多清晰度页其他影片混进来；普通视图仍按当前这一屏的队列。
  const playFromList = x => {
    let src = playAllQueue;
    if (multiActive) {
      const g = multiGroups.find(grp => grp.items.some(i => i.path === x.path));
      src = g ? g.items.filter(i => i.exists) : [x];
    }
    const qlist = src.filter(i => !/\.ts$/i.test(i.name || i.path || ''));
    playLocal(x, { queue: qlist, index: Math.max(0, qlist.findIndex(i => i.path === x.path)), keepOrder: true });
  };
  // 多清晰度分组抬头的「▶ 播放本组」：按质量从高到低连播这一部影片的全部版本。
  view.querySelectorAll('[data-play-multi]').forEach(b => {
    b.onclick = ev => {
      ev.preventDefault();
      ev.stopPropagation();
      if (dlSelMode) return;
      const g = multiGroups.find(grp => grp.key === b.dataset.playMulti);
      const glist = g ? g.items.filter(i => i.exists && !/\.ts$/i.test(i.name || i.path || '')) : [];
      if (!glist.length) { toast('这一组里还没有可以播放的视频'); return; }
      playLocal(glist[0], { queue: glist, index: 0, autoplay: true });
    };
  });
  view.querySelectorAll('.dl-tile[data-file]').forEach(t => {
    t.onclick = ev => {
      if (ev.target.closest('.dl-ren') || ev.target.closest('.dl-pen')) return;
      if (ev.target.closest('[data-act]') || ev.target.closest('[data-sel]')) return;
      const rec = items.find(x => x.path === t.dataset.file);
      if (!rec) return;
      if (dlSelMode) {
        if (dlSel.has(rec.path)) dlSel.delete(rec.path); else dlSel.add(rec.path);
        renderDownloads();
        return;
      }
      if (!rec.exists) { toast('这个文件还没下好，先等它下完'); return; }
      playFromList(rec);
    };
    // 右键 = 列表视图那一排操作（方块上放不下六个按钮）
    t.oncontextmenu = ev => {
      if (ev.target.closest('.dl-ren')) return;
      const rec = items.find(x => x.path === t.dataset.file);
      if (!rec) return;
      ev.preventDefault();
      ev.stopPropagation();
      showDlCtx(rec, ev);
    };
    t.querySelectorAll('[data-act]').forEach(btn => {
      btn.onclick = async ev => {
        ev.preventDefault();
        ev.stopPropagation();
        const rec = items.find(x => x.path === t.dataset.file);
        if (!rec) return;
        await dlTaskAct(btn.dataset.act, rec, btn);
      };
    });
  });
  // 合集封面：卡片封面上那张「🖼」把当前视频的封面设成整组的封面
  view.querySelectorAll('[data-cover-path]').forEach(b => {
    b.onclick = async ev => {
      ev.stopPropagation();
      const p = b.dataset.coverPath;
      const wasOn = b.classList.contains('on');
      b.disabled = true;
      try {
        if (wasOn) {
          const r = await api('/api/downloads/cover-reset', { method: 'POST', body: JSON.stringify({ path: p }) });
          state.covers = { ...(state.covers || {}) };
          delete state.covers[r.key];
          toast('已恢复自动封面');
        } else {
          const r = await api('/api/downloads/cover-pick', { method: 'POST', body: JSON.stringify({ path: p }) });
          state.covers = { ...(state.covers || {}), [r.key]: p };
          toast('已把这个视频的封面设成这一组的封面');
        }
        renderDownloads().catch(e => toast('刷新失败：' + e.message));
      } catch (e) {
        b.disabled = false;
        toast('设置封面失败：' + e.message);
      }
    };
  });
  view.querySelectorAll('[data-cover-reset]').forEach(b => {
    b.onclick = async ev => {
      ev.stopPropagation();
      const k = b.dataset.coverReset;
      b.disabled = true;
      try {
        await api('/api/downloads/cover-reset', { method: 'POST', body: JSON.stringify({ key: k }) });
        state.covers = { ...(state.covers || {}) };
        delete state.covers[k];
        toast('已恢复自动封面');
        renderDownloads().catch(e => toast('刷新失败：' + e.message));
      } catch (e) {
        b.disabled = false;
        toast('恢复失败：' + e.message);
      }
    };
  });
  // 改名：视频改磁盘文件名，合集改作者文件夹名
  const inlineRename = (el, value, onDone) => {
    const inp = document.createElement('input');
    inp.className = 'dl-ren';
    inp.value = value;
    inp.spellcheck = false;
    el.style.display = 'none';
    el.parentNode.insertBefore(inp, el.nextSibling);
    // 输入框在 .dl-tile / .dl-ghead 里面：点它的时候别让点击冒上去（不然方块视图会跳进合集、整块重绘，输入框当场消失）
    const swallow = ev => { ev.stopPropagation(); };
    inp.onclick = swallow;
    inp.onmousedown = swallow;
    inp.onpointerdown = swallow;
    inp.focus();
    inp.select();
    let done = false;
    const finish = (commit) => {
      if (done) return;
      done = true;
      const v = inp.value.trim();
      inp.remove();
      el.style.display = '';
      if (commit && v && v !== value) onDone(v);
    };
    inp.onkeydown = e => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    };
    inp.onblur = () => finish(true);
  };
  const renameVideo = async (path, name) => {
    try {
      const r = await api('/api/downloads/rename', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                                     body: JSON.stringify({ path, name }) });
      toast(`已改名：「${r.title || name}」`);
    } catch (e) { toast(e.message); }
    renderDownloads();
  };
  const renameLocalColl = async (key, name) => {
    try {
      const r = await api('/api/local-coll/rename', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                                       body: JSON.stringify({ key, name }) });
      toast(`已改名：「${r.folder || name}」`);
    } catch (e) { toast(e.message); }
    renderDownloads();
  };
  const renameGroup = async (folder, name, genre) => {
    try {
      const r = await api('/api/downloads/rename-group', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                                            body: JSON.stringify({ folder, name, genre }) });
      toast(`已改名：「${r.folder || name}」`);
    } catch (e) { toast(e.message); }
    renderDownloads();
  };
  view.querySelectorAll('[data-ren]').forEach(b => {
    b.onclick = e => {
      e.stopPropagation();
      e.preventDefault();
      const card = b.closest('.dl-card');
      const tile = b.closest('.dl-tile');
      const group = b.closest('.dl-group');
      const el = card ? card.querySelector('.dl-title')
        : tile ? tile.querySelector('.dl-tile-name')
        : group ? group.querySelector('.dl-ghead .dl-who')
        : null;
      if (!el) return;
      inlineRename(el, b.dataset.renCur || el.textContent.trim(), v => renameVideo(b.dataset.ren, v));
    };
  });
  view.querySelectorAll('[data-ren-group]').forEach(b => {
    b.onclick = e => {
      e.stopPropagation();
      e.preventDefault();
      const group = b.closest('.dl-group');
      const el = group ? group.querySelector('.dl-ghead .dl-who')
        : b.closest('.dl-tile') ? b.closest('.dl-tile').querySelector('.dl-tile-name') : null;
      if (!el) return;
      const rk = b.dataset.renKey || '';
      inlineRename(el, b.dataset.renGroup, v => (rk && gGenre(rk) === '本地文件夹')
        ? renameLocalColl(rk, v)
        : renameGroup(b.dataset.renGroup, v, b.dataset.renGenre));
    };
  });
  const rootBtn = document.getElementById('dlRoot');
  if (rootBtn) rootBtn.onclick = () => api('/api/open-folder', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: rootDir }) }).catch(e => toast(e.message));
  if (scope === 'link') {
    // 粘链接直接下（这一块是链接页独有的，其余功能两页共用）
    const lkInput = document.getElementById('lkUrl');
    const lkGoBtn = document.getElementById('lkGo');
    const lkClearBtn = document.getElementById('lkClear');
    // v529：空输入时禁用；有内容（包括只粘了一半的网址）点一下清空，焦点留在输入框方便接着粘下一条。
    const syncLkClear = () => { if (lkClearBtn) lkClearBtn.disabled = !(lkInput && lkInput.value); };
    if (lkClearBtn && lkInput) lkClearBtn.onclick = () => {
      lkInput.value = '';
      syncLkClear();
      lkInput.focus();
    };
    const fireLink = async () => {
      const rawUrl = (lkInput && lkInput.value || '').trim();
      if (!rawUrl) { toast('先粘一个链接'); if (lkInput) lkInput.focus(); return; }
      if (lkGoBtn) { lkGoBtn.disabled = true; lkGoBtn.textContent = '解析中…'; }
      try {
        const r = await api('/api/download-link', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: rawUrl })
        });
        if (lkInput) lkInput.value = '';
        syncLkClear();
        if (r && (r.count || 0) > 1) {
          // 一页多集：明确告诉用户排进去几集、有几集已在库里跳过，别让静默去重看起来像漏下
          const addN = r.enqueued_count != null ? r.enqueued_count : (r.enqueued ? 1 : 0);
          const skipN = (r.skipped || []).length;
          toast(`已排进队列 ${addN} 集` + (skipN ? `，已在库里跳过 ${skipN} 集` : ''), 4500);
        } else {
          toast(r && r.duplicate ? '已经下过了：' + r.title : '已排进队列：' + ((r && r.title) || rawUrl));
        }
        renderDownloads();
      } catch (e) {
        toast('下载失败：' + (e.message || e), 5000);
        if (lkGoBtn) { lkGoBtn.disabled = false; lkGoBtn.textContent = '开始下载'; }
      }
    };
    if (lkGoBtn) lkGoBtn.onclick = fireLink;
    const lkListBtn = document.getElementById('lkList'), lkListBox = document.getElementById('lkListBox');
    if (lkListBtn && lkListBox) lkListBtn.onclick = async () => {
      const u = (lkInput && lkInput.value || '').trim();
      if (!u) { toast('先粘一个合集 / 频道地址'); if (lkInput) lkInput.focus(); return; }
      lkListBtn.disabled = true;
      lkListBox.innerHTML = '<p class="cs-empty">正在列出分集…</p>';
      try {
        const list = await api('/api/site-list?url=' + encodeURIComponent(u));
        if (!list.length) { lkListBox.innerHTML = '<p class="cs-empty">这个地址没有列出分集，换个合集页地址试试。</p>'; return; }
        const dlOne = it => api('/api/download', { method:'POST', headers:{'Content-Type':'application/json'},
          body:JSON.stringify({ url: it.url, title: it.title, cover: it.thumbnail || it.cover || '', mode: 'ytdlp', referer: u,
                                author: it.album || it.uploader || '', album: it.album || '',
                                playlist_id: it.playlist_id || '', playlist_title: it.playlist_title || it.album || '' }) });
        lkListBox.innerHTML = `<div class="cs-bulk"><button class="btn" id="lkDlAll">📥 全部下载（${list.length} 集）</button><button class="mini" id="lkGoQueue">📋 去下载页看队列</button><span class="hint" id="lkBulkTip"></span></div><div class="cs-grid">` + list.map(it => `
          <div class="cs-tile" data-url="${esc(it.url || '')}" data-title="${esc(it.title || '')}">
            <div class="cs-thumb">${it.thumbnail ? `<img loading="lazy" src="${esc(imgSrc(it.thumbnail))}">` : ''}<span class="cs-dur">${it.duration ? esc(fmtDur(it.duration)) : ''}</span></div>
            <div class="cs-title" title="${esc(it.title || '')}">${esc(it.title || '')}</div>
            <div class="cs-ops"><button class="mini b-play">▶ 播放</button><button class="mini b-dl">📥 下载</button></div>
          </div>`).join('') + '</div>';
        const gq = document.getElementById('lkGoQueue');
        // navDispatch 收的是侧栏按钮节点（要读 dataset.nav），这里传字符串会直接报错、点不动；
        // 用 showQueue 进入「下载管理」的下载中页签，真正落在队列上。
        if (gq) gq.onclick = () => showQueue();
        lkListBox.querySelectorAll('.cs-tile').forEach(tile => {
          tile.querySelector('.b-play').onclick = () => openCustomVideo({ url: tile.dataset.url, title: tile.dataset.title }, u);
          tile.querySelector('.b-dl').onclick = async () => {
            try { const it = list.find(x => (x.url || '') === tile.dataset.url) || { url: tile.dataset.url, title: tile.dataset.title };
              await dlOne(it); toast('已排进队列'); }
            catch (e) { toast('下载失败：' + e.message); }
          };
        });
        const allBtn = document.getElementById('lkDlAll'), tip = document.getElementById('lkBulkTip');
        allBtn.onclick = async () => {
          allBtn.disabled = true;
          let idx = 0, ok = 0, bad = 0;
          const worker = async () => {
            while (idx < list.length) {
              const it = list[idx++];
              try { await dlOne(it); ok++; } catch (e) { bad++; }
              tip.textContent = `已排 ${ok + bad}/${list.length}${bad ? '（失败 ' + bad + '）' : ''}`;
            }
          };
          await Promise.all([worker(), worker(), worker()]);
          allBtn.disabled = false;
          tip.textContent = `完成：已排 ${ok} 集${bad ? '，失败 ' + bad : ''}`;
          toast(`已排进队列 ${ok} 集${bad ? '，失败 ' + bad : ''}`);
          let timer = null;
          const titles = new Set(list.map(it => String(it.title || '').trim()));
          timer = setInterval(async () => {
            try {
              const d = await api('/api/downloads');
              const mine = (d.items || []).filter(x => titles.has(String(x.title || '').trim()));
              const done = mine.filter(x => x.status === 'done' || x.exists).length;
              const busy = mine.filter(x => /downloading|queued|paused/.test(x.status || '')).length;
              const fail = mine.filter(x => /fail|error/.test(x.status || '')).length;
              tip.textContent = `已下 ${done}/${list.length} · 下载中 ${busy}${fail ? ' · 失败 ' + fail : ''}`;
              if (!busy && done + fail >= list.length) { clearInterval(timer); timer = null; }
            } catch (e) {}
          }, 3000);
        };
      } catch (e) { lkListBox.innerHTML = '<p class="cs-err">列出失败：' + esc(e.message) + '</p>'; }
      lkListBtn.disabled = false;
    };
    if (lkInput) {
      lkInput.onkeydown = ev => { if (ev.key === 'Enter') fireLink(); };
      lkInput.oninput = syncLkClear;
      syncLkClear();
      if (!active && !state.lkAutoFocused) { state.lkAutoFocused = true; setTimeout(() => { const el = document.getElementById('lkUrl'); if (el) el.focus(); }, 0); }
    }
    // 底部「支持的网站」清单：默认收起，点标题就地开合，不整页重画（滚动位置不动）
    const sitesToggle = document.getElementById('lkSitesToggle');
    if (sitesToggle) sitesToggle.onclick = () => {
      state.lkSitesOpen = !state.lkSitesOpen;
      const box = document.getElementById('lkSites');
      const body = document.getElementById('lkSitesBody');
      if (box) box.classList.toggle('open', state.lkSitesOpen);
      if (body) body.style.display = state.lkSitesOpen ? 'block' : 'none';
      const caret = sitesToggle.querySelector('.lk-sites-caret');
      if (caret) caret.textContent = state.lkSitesOpen ? '▾' : '▸';
    };
  }
  // 本地文件夹合集：选目录 / 粘路径 → 扫 → 直接开播
  const lkfGo = document.getElementById('lkfGo');
  if (lkfGo) {
    const lkfPath = document.getElementById('lkfPath');
    const lkfDeep = document.getElementById('lkfDeep');
    const lkfPick = document.getElementById('lkfPick');
    const setBusy = (b, on, txt) => { if (!b) return; b.disabled = on; if (txt) b.textContent = txt; };
    if (lkfPick) lkfPick.onclick = async () => {
      setBusy(lkfPick, true, '等你选…');
      try {
        const r = await api('/api/pick-folder', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        if (r && r.path && lkfPath) lkfPath.value = r.path;
      } catch (e) {
        toast('没选到文件夹：' + (e.message || e), 5200);
      } finally {
        setBusy(lkfPick, false, '📁 选文件夹');
      }
    };
    let lkfScanning = false;
    const lkfRun = async () => {
      if (lkfScanning) return;
      const dir = (lkfPath && lkfPath.value || '').trim();
      if (!dir) { toast('先挑一个文件夹，或者把路径粘进去'); if (lkfPath) lkfPath.focus(); return; }
      lkfScanning = true;
      setBusy(lkfGo, true, '扫…');
      try {
        // 登记成持久合集：之后它就跟下面那些链接下载的合集并排出现，
        // 一样能设封面、改名、整组连播
        const r = await api('/api/local-coll/save', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dir, deep: !!(lkfDeep && lkfDeep.checked) })
        });
        if (!r || !r.ok) { toast((r && r.reason) || '这个文件夹扫不到东西', 5200); return; }
        const list = (r.items || []).filter(x => x && x.path);
        if (!list.length) { toast(r.reason || '这个文件夹里没有能放的视频', 5200); return; }
        // 扫出来的顺序就是文件名自然序：落成这个合集的自定义顺序，别让上一轮的时间排序把它打乱
        const fkey = gkey(list[0]);
        soloOrderSet(fkey, list.map(x => x.path));
        soloSortSave(fkey, 'custom');
        toast(`已加入合集：${list.length} 个视频，按名字排好了，直接开播`);
        playLocal(list[0], { queue: list, index: 0, autoplay: true });
      } catch (e) {
        toast('扫文件夹失败：' + (e.message || e), 5200);
      } finally {
        lkfScanning = false;
        setBusy(lkfGo, false, '加入合集并开播');
      }
    };
    lkfGo.onclick = lkfRun;
    if (lkfPath) lkfPath.onkeydown = ev => { if (ev.key === 'Enter') lkfRun(); };
  }
  // 老下载没有封面：后台补一张，补到就地换掉占位块
  items.filter(x => !x.cover && x.exists).forEach(x => {
    if (coverTried.has(x.path)) return;
    coverTried.add(x.path);
    api('/api/downloads/cover', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: x.path }) })
      .then(r => {
        if (!r || !r.ok) {
          // 补不到要说清楚为什么，不然用户只看到「怎么还是没封面」
          const why = (r && r.reason) || '这个文件补不到封面';
          if (!coverNagged.has(x.path)) { coverNagged.add(x.path); toast(why, 5200); }
          return;
        }
        const esc2 = CSS.escape(x.path);
        // 卡片 / 列表行 / 方块，三种视图都能换掉占位块
        [`.dl-card[data-path="${esc2}"] .dl-thumb`, `.dl-tile[data-file="${esc2}"] .dl-tile-thumb`].forEach(sel => {
          const box = view.querySelector(sel);
          if (!box) return;
          const ph = box.querySelector('.dl-nocover') || box.querySelector('.dl-tile-ph');
          if (!ph) return;
          const img = document.createElement('img');
          img.loading = 'lazy';
          img.src = imgSrc(r.cover);
          img.onerror = () => img.remove();
          box.insertBefore(img, box.firstChild);
          ph.remove();
        });
        const t = view.querySelector(`.dl-card[data-path="${esc2}"] .dl-title`);
        if (t && r.title) t.textContent = r.title;
        if (r.title) {
          const tt = view.querySelector(`.dl-tile[data-file="${esc2}"] .dl-tile-name`);
          if (tt) tt.textContent = r.title;
        }
      })
      .catch(e => {
        if (coverNagged.has(x.path)) return;
        coverNagged.add(x.path);
        toast('补封面失败：' + ((e && e.message) || '网络不通'), 5200);
      });
  });
  view.querySelectorAll('.dl-group').forEach(sec => {
    const fb = sec.querySelector('[data-folder-of]');
    const head = sec.querySelector('.dl-ghead');
    // 组内容可能是卡片网格（.dl-grid），也可能被切成一行一个（.dl-rows），两种都要能收起
    const grid = sec.querySelector('.dl-grid') || sec.querySelector('.dl-rows');
    const who = sec.dataset.key || sec.dataset.author;
    // 点抬头就收起/展开这一组（不停刷新重画，所以状态记在 dlCollapsed 里）
    if (head && grid) {
      head.onclick = ev => {
        if (ev.target.closest('[data-folder-of]')) return;
        if (ev.target.closest('.dl-ren')) return;
        const shut = !grid.classList.contains('hidden');
        grid.classList.toggle('hidden', shut);
        sec.classList.toggle('shut', shut);
        if (shut) dlCollapsed.add(who); else dlCollapsed.delete(who);
        saveDlCollapsed();
        head.title = `${shut ? '展开' : '收起'}这位作者的分组`;
      };
    }
    if (!fb) return;
    const first = sec.querySelector('.dl-card');   // .dl-row 也带 dl-card 类
    fb.onclick = async () => {
      const x = first ? items.find(i => i.path === first.dataset.path) : null;
      const target = x ? x.path.replace(/[\\/][^\\/]+$/, '') : '';
      try { await api('/api/open-folder', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: target }) }); }
      catch (e) { toast(e.message); }
    };
  });
  view.querySelectorAll('.dl-tile [data-act="tags"]').forEach(btn => {
    const own = btn.closest('[data-file]');
    const x = own ? items.find(i => i.path === own.dataset.file) : null;
    if (x) btn.onclick = (ev) => { ev.stopPropagation(); openDlTagPop(x, btn); };
  });
  view.querySelectorAll('.dl-card').forEach(card => {
    const x = items.find(i => i.path === card.dataset.path);
    if (!x) return;
    card.querySelectorAll('[data-act]').forEach(btn => btn.onclick = async (ev) => {
      ev.stopPropagation();
      const act = btn.dataset.act;
      if (act === 'play') playFromList(x);
      else if (act === 'site') { if (x.code) openVideo(x.code); else toast('这条下载没有记录影片编号'); }
      else if (act === 'tags') { openDlTagPop(x, btn); }
      else if (act === 'folder') { try { await api('/api/open-folder', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: x.path }) }); } catch (e) { toast(e.message); } }
      else if (act === 'open') { try { await api('/api/open-file', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: x.path }) }); } catch (e) { toast(e.message); } }
      else if (act === 'copy') { copyText(x.path, '路径已复制'); }
      else if (act === 'pause' || act === 'resume' || act === 'cancel') { await dlTaskAct(act, x, btn); }
      else if (act === 'del') {
        if (btn.dataset.armed !== '1') {
          btn.dataset.armed = '1';
          btn.textContent = '确认删除？';
          btn.classList.add('armed');
          setTimeout(() => { if (btn.dataset.armed === '1') { btn.dataset.armed = ''; btn.textContent = '删除'; btn.classList.remove('armed'); } }, 3200);
          return;
        }
        btn.textContent = '删除中…';
        try { releasePlayerFile(); await api('/api/downloads/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: x.path }) }); toast('已删除'); renderDownloads(); }
        catch (e) { toast('删除失败：' + e.message, 5000); btn.textContent = '删除'; }
      }
    });
    const tileTagBtn = card.querySelector('.dl-tile-tagbtn');
  if (tileTagBtn) tileTagBtn.onclick = (ev) => { ev.stopPropagation(); openDlTagPop(x, tileTagBtn); };
  card.querySelector('.dl-thumb').onclick = (ev) => {
      if (ev.target.closest('[data-act]') || ev.target.closest('[data-sel]')) return;
      if (dlSelMode) {
        if (dlSel.has(x.path)) dlSel.delete(x.path); else dlSel.add(x.path);
        renderDownloads();
        return;
      }
      playFromList(x);
    };
  });
  // 队列行按钮（📂 打开文件夹）在这里绑一次；之后 1.2 秒只局部刷新，不重绘整页
  bindDlqRows(document.getElementById('dlqInline'));
  fillRowMeta();
  applyWebCovers(items);
  if (dlTimer) { clearInterval(dlTimer); dlTimer = null; }
  dlSig = dlStructSig(items);
  if (active) dlTimer = setInterval(refreshDlDyn, 1200);
  requestAnimationFrame(_fitOpenDlVsPops);
}

// ── 详情页：照原站 watch 页的骨架排 —— 左「播放器 / 标题 / 作者·订阅 / 动作条 / 描述面板 / 标签 / 相关影片·评论」，右 396px 系列清单 ──
function watchTagsHtml(v) {
  const items = v.tag_items && v.tag_items.length ? v.tag_items : (v.tags || []).map(t => ({kind:'query', value:t, label:t}));
  if (!items.length) return '';
  return items.map(t => `<a class="watch-tag" data-tag="${esc(t.value)}" data-kind="${esc(t.kind)}" title="${t.kind === 'tag' ? '标签筛选' : '关键词搜索'}">${esc(t.label)}</a>`).join('');
}

function sideListHtml(v) {
  const isPlaylist = !!(v.playlist && v.playlist.length);
  const items = isPlaylist ? v.playlist : (v.related || []);
  if (!items.length) return '';
  // 当前正在看的这一集在顺序列表里高亮，免得「播到第几集了」得自己数
  const curCode = String((v && v.code) || '');
  // 连播开关跟播放器那颗 pcAuto 共用 localStorage.pcAuto，两边状态永远一致
  let autoOn = true;
  try { autoOn = localStorage.getItem('pcAuto') !== '0'; } catch (e) {}
  return `<section class="side-block">
    <div class="side-head"><span>${isPlaylist ? '播放清单' : '相关推荐'}</span>${isPlaylist ? `<label class="pl-qwrap" title="整个清单按哪一档清晰度下；某部没有这一档就取它最接近的一档">画质
        <select id="plQuality" class="pl-q">
          <option value="">最高</option>
          <option value="2160">2160P</option>
          <option value="1080">1080P</option>
          <option value="720">720P</option>
          <option value="480">480P</option>
          <option value="360">360P</option>
        </select></label><button class="mini side-dlall" id="plDlAll" title="把这一整个播放清单都排进下载队列">⬇ 全部下载</button><label class="pl-autowrap" title="连播：这一集播完自动接下一集"><input type="checkbox" id="plAuto"${autoOn ? ' checked' : ''} /> 连播</label><button class="mini pl-more" id="plMore" title="展开显示全部清单">⋯ 更多</button>` : ''}</div>
    <ol class="pl-list">${items.map((it, i) => `<li class="pl-item${String(it.code) === curCode ? ' active' : ''}" data-code="${esc(it.code)}" title="${esc(it.title || '')}">
      <button class="pick pl-pick" data-pick="${esc(it.code)}" title="选择这条"></button>
      <span class="pl-no">${i + 1}</span>
      <div class="pl-thumb">${it.cover ? `<img loading="lazy" src="${esc(imgSrc(it.cover))}" alt="" />` : ''}${it.duration ? `<span class="pl-dur">${esc(it.duration)}</span>` : ''}</div>
      <div class="pl-txt">
        <div class="pl-title">${esc(it.title)}</div>
        <div class="pl-meta">${esc(it.subtitle || it.views || (isPlaylist ? '系列影片' : ''))}</div>
      </div>
    </li>`).join('')}</ol>
  </section>`;
}

// 清单栏「⋯ 更多」：浮层里按原来的竖排样式展开整份清单。
// 条目 click 走和横滑条同一条换集路径（带队列 + 起播），close 只做清理。
function openFullPlaylist(v) {
  const items = (v && (v.playlist || v.related)) || [];
  if (!items.length) { toast('这里没有清单'); return; }
  document.getElementById('plFullMask')?.remove();
  const host = document.createElement('div');
  host.id = 'plFullMask';
  host.className = 'pl-full-mask';
  host.innerHTML = `<div class="pl-full-box" role="dialog" aria-modal="true">
    <div class="pl-full-head"><span>播放清单 · ${items.length} 部</span><button class="pl-full-x" id="plFullX" title="关闭">×</button></div>
    <ol class="pl-list pl-full-list">${items.map((it, i) => `<li class="pl-item${String(it.code) === String(v.code) ? ' active' : ''}" data-code="${esc(it.code)}" title="${esc(it.title || '')}">
      <span class="pl-no">${i + 1}</span>
      <div class="pl-thumb">${it.cover ? `<img loading="lazy" src="${esc(imgSrc(it.cover))}" alt="" />` : ''}${it.duration ? `<span class="pl-dur">${esc(it.duration)}</span>` : ''}</div>
      <div class="pl-txt"><div class="pl-title">${esc(it.title)}</div><div class="pl-meta">${esc(it.subtitle || it.views || '系列影片')}</div></div>
    </li>`).join('')}</ol>
  </div>`;
  document.body.appendChild(host);
  const close = () => {
    document.removeEventListener('keydown', onKey, true);
    host.remove();
  };
  const onKey = e => { if (e.key === 'Escape') close(); };
  host.querySelector('#plFullX').onclick = close;
  host.addEventListener('click', e => { if (e.target === host) close(); });
  document.addEventListener('keydown', onKey, true);
  host.querySelectorAll('.pl-item').forEach(el => {
    el.onclick = () => {
      close();
      openVideo(el.dataset.code, { queue: v._plQueue || v.playlist || [], autoplay: true });
    };
  });
  // 用 setTimeout 而不是 rAF：后台标签页/WebView 里 rAF 会被节流甚至停掉，
  // 那会让浮层永远停在 opacity:0（DOM 在、看不见）。
  setTimeout(() => host.classList.add('on'), 0);
}

function avatarHtml(url, name, extra = '') {
  const ch = esc((name || '?').slice(0, 1));
  return `<span class="av ${extra}"><b>${ch}</b>${url ? `<img loading="lazy" src="${esc(imgSrc(url))}" alt="" />` : ''}</span>`;
}

// 站点的默认头像很多是 1x1 占位图，加载成功也看不出东西：太小就摘掉，露出首字母
function fixAvatars(scope) {
  (scope || document).querySelectorAll('.av img').forEach(img => {
    const drop = () => img.remove();
    if (img.complete && img.naturalWidth < 8) drop();
    else img.addEventListener('load', () => { if (img.naturalWidth < 8) drop(); });
    img.addEventListener('error', drop);
  });
}

// 站点 commentLike 回的 comment-likes-count 是模板里的 1，不是真实总数（实测一条 15 赞的评论
// 点完返回 1），所以只信 liked 状态，数字在本地 +1/-1。
function paintLike(btn, d) {
  const was = btn.classList.contains('on');
  const on = !!d.liked;
  btn.classList.toggle('on', on);
  const n = btn.querySelector('span');
  if (n && on !== was) {
    const cur = parseInt(n.textContent, 10) || 0;
    n.textContent = Math.max(0, cur + (on ? 1 : -1));
  }
}

function commentHtml(c) {
  return `<div class="cm-item" data-cid="${esc(c.id)}">
    ${avatarHtml(c.avatar, c.user, 'cm-avatar')}
    <div class="cm-body">
      <div class="cm-head"><span class="cm-user">${esc(c.user)}</span><span class="cm-time">${esc(c.time)}</span></div>
      <div class="cm-text">${esc(c.text)}</div>
      <div class="cm-tools">
        <button class="cm-like ${c.liked ? 'on' : ''}" data-cmlike="${esc(c.id)}" title="赞">👍 <span>${c.likes || 0}</span></button>
        <button class="cm-reply" data-cmreply="${esc(c.id)}">回复</button>
        ${c.replies ? `<button class="cm-more" data-cmmore="${esc(c.id)}">查看 ${c.replies} 则回复</button>` : ''}
      </div>
      <div class="cm-replies" id="cmr-${esc(c.id)}" hidden></div>
      <div class="cm-slot" id="cms-${esc(c.id)}"></div>
    </div>
  </div>`;
}

// 回复预取缓存：code:cid -> 数据或进行中的 promise
const _rpre = new Map();

async function renderComments(code) {
  const box = document.getElementById('cmBox');
  if (!box) return;
  let d = null;
  try { d = await api(`/api/comments/${code}`); } catch (e) { box.innerHTML = `<div class="empty">评论读取失败：${esc(e.message)}</div>`; return; }
  const total = d.items.length;
  const cnt = document.getElementById('cmCount');
  if (cnt && total) cnt.textContent = total;
  box.innerHTML = (d.logged_in
      ? `<div class="cm-new"><input id="cmNewText" placeholder="新增一则公开评论…" maxlength="600" /><button id="cmSend">送出</button></div>`
      : `<div class="cm-new cm-new-off">登录后可以在这里发表评论</div>`)
    + `<div class="cm-list">${d.items.length ? d.items.map(commentHtml).join('') : '<div class="empty">还没有评论</div>'}</div>`;
  fixAvatars(box);
  bindComments(code);
}

function bindComments(code) {
  const box = document.getElementById('cmBox');
  if (!box) return;
  const send = document.getElementById('cmSend');
  if (send) send.onclick = async () => {
    const input = document.getElementById('cmNewText');
    const text = (input.value || '').trim();
    if (!text) { toast('先写点什么'); return; }
    send.disabled = true; send.textContent = '送出中…';
    try {
      await api(`/api/comments/${code}`, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({text})});
      input.value = '';
      toast('评论已发表');
      await renderComments(code);
    } catch (e) {
      toast('发表失败：' + e.message);
      send.disabled = false; send.textContent = '送出';
    }
  };
  box.querySelectorAll('[data-cmlike]').forEach(btn => btn.onclick = async () => {
    try {
      // 站点不 toggle：positive=1 是点赞、=0 是取消，所以按当前状态取反
      const want = !btn.classList.contains('on');
      const d = await api(`/api/comments/${code}/like/${btn.dataset.cmlike}?positive=${want}`, {method:'POST'});
      paintLike(btn, d);
    } catch (e) { toast('投票失败：' + e.message); }
  });
  box.querySelectorAll('[data-cmreply]').forEach(btn => btn.onclick = () => {
    const cid = btn.dataset.cmreply;
    const slot = document.getElementById(`cms-${cid}`);
    if (!slot) return;
    if (slot.dataset.open === '1') { slot.innerHTML = ''; slot.dataset.open = ''; return; }
    slot.dataset.open = '1';
    slot.innerHTML = `<div class="cm-new cm-new-sub"><input id="cmR-${esc(cid)}" placeholder="回复这则评论…" maxlength="600" /><button data-cmrsend="${esc(cid)}">送出</button><button data-cmrcancel="${esc(cid)}" class="ghost-mini">取消</button></div>`;
    const input = document.getElementById(`cmR-${cid}`);
    input.focus();
    slot.querySelector('[data-cmrsend]').onclick = async (e) => {
      const text = (input.value || '').trim();
      if (!text) return;
      e.currentTarget.disabled = true;
      try {
        await api(`/api/comments/${code}/reply/${cid}`, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({text})});
        slot.innerHTML = ''; slot.dataset.open = '';
        toast('回复已送出');
        const moreBtn = box.querySelector(`[data-cmmore="${cid}"]`);
        if (moreBtn) moreBtn.click();
      } catch (err) { toast('回复失败：' + err.message); e.currentTarget.disabled = false; }
    };
    slot.querySelector('[data-cmrcancel]').onclick = () => { slot.innerHTML = ''; slot.dataset.open = ''; };
  });
  // 回复预取：评论列表画完就悄悄把带回复的那几条 loadReplies 拉好，
  // 点「查看回复」的瞬间直接上屏，不再等站点那一秒。
  box.querySelectorAll('[data-cmmore]').forEach(btn => {
    if (!btn.dataset.prefetched) {
      btn.dataset.prefetched = '1';
      const cid = btn.dataset.cmmore;
      const p = api(`/api/comments/${code}/replies/${cid}`).then(d => { _rpre.set(`${code}:${cid}`, d); }).catch(() => {});
      _rpre.set(`${code}:${cid}`, p);
      if (_rpre.size > 60) { const k = _rpre.keys().next().value; _rpre.delete(k); }
    }
  });
  box.querySelectorAll('[data-cmmore]').forEach(btn => btn.onclick = async () => {
    const cid = btn.dataset.cmmore;
    const wrap = document.getElementById(`cmr-${cid}`);
    if (!wrap) return;
    if (wrap.dataset.loaded === '1') { wrap.hidden = !wrap.hidden; btn.textContent = wrap.hidden ? `查看 ${btn.dataset.count || wrap.dataset.count || ''} 则回复` : '收起回复'; return; }
    btn.disabled = true;
    try {
      let d = _rpre.get(`${code}:${cid}`);
      if (d && typeof d.then === 'function') d = await d;
      if (!d) d = await api(`/api/comments/${code}/replies/${cid}`);
      _rpre.set(`${code}:${cid}`, d);
      wrap.innerHTML = d.items.length ? d.items.map(commentHtml).join('') : '<div class="hint">没有回复</div>';
      fixAvatars(wrap);
      wrap.dataset.loaded = '1';
      wrap.dataset.count = d.items.length;
      wrap.hidden = false;
      btn.textContent = '收起回复';
      wrap.querySelectorAll('[data-cmlike]').forEach(b => b.onclick = async () => {
        try {
          // 回复的赞要带 kind=reply，否则站点当成给整条评论点赞
          const want = !b.classList.contains('on');
          const r = await api(`/api/comments/${code}/like/${b.dataset.cmlike}?positive=${want}&kind=reply`, {method:'POST'});
          paintLike(b, r);
        } catch (e) { toast('投票失败：' + e.message); }
      });
    } catch (e) { toast('读取回复失败：' + e.message); }
    btn.disabled = false;
  });
}

const ICON = (d, w) => `<svg viewBox="0 0 24 24" width="${w || 16}" height="${w || 16}" fill="currentColor" aria-hidden="true">${d}</svg>`;
const IC_PLAY = ICON('<path d="M8 5v14l11-7z"/>', 18);
const IC_PAUSE = ICON('<path d="M6 5h4v14H6zM14 5h4v14h-4z"/>', 18);
const IC_REW = ICON('<path d="M11.5 6v12L3 12zM21.5 6v12L13 12z"/>', 15);
const IC_PREV = ICON('<path d="M7.5 5h2.2v14H7.5zM19.5 5v14L9.9 12z"/>', 15);
const IC_NEXT = ICON('<path d="M14.3 5h2.2v14h-2.2zM4.5 5v14L14.1 12z"/>', 15);
const IC_FWD = ICON('<path d="M12.5 6v12L21 12zM2.5 6v12L11 12z"/>', 15);
const IC_VOL = ICON('<path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7l-1.2-1.3a3.2 3.2 0 0 0 0-4.4zM18.8 6a8 8 0 0 1 0 12l-1.2-1.3a6.2 6.2 0 0 0 0-9.4z"/>', 17);
const IC_VOL_HALF = ICON('<path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7l-1.2-1.3a3.2 3.2 0 0 0 0-4.4z"/>', 17);
const IC_MUTE = ICON('<path d="M4 9v6h4l5 4V5L8 9H4z"/><path d="M15.6 9.4l1.4 1.4 2.1-2.1 1.4 1.4L18.4 12l2.1 2.1-1.4 1.4-2.1-2.1-1.4 1.4-1.4-1.4 1.4-1.4-1.4-1.4z"/>', 17);
// v519：旧的简化齿轮路径本身缺瓣且不对称，换成完整的 Material 设置齿轮。
const IC_GEAR = ICON('<path d="M19.43 12.98c.04-.32.07-.64.07-.98s-.02-.66-.07-.98l2.11-1.65c.19-.15.24-.42.12-.64l-2-3.46c-.12-.22-.39-.3-.61-.22l-2.49 1c-.52-.4-1.08-.73-1.69-.98l-.38-2.65C14.46 2.18 14.25 2 14 2h-4c-.25 0-.46.18-.49.42l-.38 2.65c-.61.25-1.17.59-1.69.98l-2.49-1c-.23-.09-.49 0-.61.22l-2 3.46c-.13.22-.07.49.12.64l2.11 1.65c-.04.32-.07.65-.07.98s.02.66.07.98l-2.11 1.65c-.19.15-.24.42-.12.64l2 3.46c.12.22.39.3.61.22l2.49-1c.52.4 1.08.73 1.69.98l.38 2.65c.03.24.24.42.49.42h4c.25 0 .46-.18.49-.42l.38-2.65c.61-.25 1.17-.59 1.69-.98l2.49 1c.23.09.49 0 .61-.22l2-3.46c.12-.22.07-.49-.12-.64l-2.11-1.65zM12 15.5c-1.93 0-3.5-1.57-3.5-3.5s1.57-3.5 3.5-3.5 3.5 1.57 3.5 3.5-1.57 3.5-3.5 3.5z"/>', 15);
const IC_FS = ICON('<path d="M4 9V4h5v2H6v3zm16 0h-2V6h-3V4h5zm0 6h-2v3h-3v2h5zM4 15h2v3h3v2H4z"/>', 16);
const IC_FS_EXIT = ICON('<path d="M9 4v5H4V7h3V4zm6 0h2v3h3v2h-5zm6 11v2h-3v3h-2v-5zM4 15h5v5H7v-3H4z"/>', 16);

// 播放器舞台的唯一出处：详情页和「下载管理 → 播放」都用它，保证控制条一模一样
function stageHtml(o) {
  const srcs = o.sources || [];
  const cover = o.cover || '';
  const qOpts = srcs.map((s, i) => `<option value="${i}">${esc(s.quality)}</option>`).join('');
  const chip = o.chip != null ? o.chip : (srcs.length ? (srcs[0].quality || 'HD') : '暂无片源');
  return `<div class="stage" id="stage" data-cover="${esc(cover)}">
          <img class="stage-poster" id="stagePoster" src="${esc(cover)}" alt=""${cover ? '' : ' hidden'} onerror="this.hidden=true" />
          <div class="stage-mask"></div>
          <video id="detailVideo" preload="none" playsinline webkit-playsinline></video>
          <div class="dm-layer" id="dmLayer" style="display:none"></div>
          <button class="stage-dmbtn" id="pcDm" hidden title="弹幕开关">💬 弹幕开</button>
          <div class="stage-center"><button class="stage-play" id="stagePlay" aria-label="播放">${IC_PLAY}</button></div>
          <div class="stage-meta"><span class="stage-chip" id="stageChip">${esc(chip)}</span><span class="stage-hint" id="stageHint">点中间播放</span></div>
          ${o.closeable ? `<button class="stage-close" id="stageClose" title="关闭视频">✕</button>` : ''}
          <div class="pc" id="pcWrap">
            <div class="pc-prog" id="pcProg"><div class="pc-buf" id="pcBuf"></div><div class="pc-cur" id="pcCur"><i></i></div></div>
            <div class="pc-row">
              <button class="pc-b pc-qnav" id="pcPrev" title="上一个视频（合集里的前一条）">${IC_PREV}</button>
              <button class="pc-b" data-pc="back10" title="后退 10 秒">${IC_REW}</button>
              <button class="pc-b" id="pcPlay" title="播放 / 暂停">${IC_PLAY}</button>
              <button class="pc-b" data-pc="fwd10" title="前进 10 秒">${IC_FWD}</button>
              <button class="pc-b pc-qnav" id="pcNext" title="下一个视频（合集里的下一条）">${IC_NEXT}</button>
              <span class="pc-time" id="pcTime">00:00 / 00:00</span>
              <span class="pc-jump" id="pcJump" title="时间跳跃：左键单击跳转，右键单击改秒数">
                ${[0,1,2].map(i => `<button data-jump-i="${i}" title="${esc(jumpTitle(i))}">${esc(jumpLabel(i))}</button>`).join('')}
                <button class="pc-b pc-jpause" id="pcJPause" title="播放 / 暂停">${IC_PAUSE}</button>
                ${[3,4,5].map(i => `<button data-jump-i="${i}" title="${esc(jumpTitle(i))}">${esc(jumpLabel(i))}</button>`).join('')}
              </span>
              <span class="pc-volwrap" id="pcVolWrap">
                <button class="pc-b" id="pcMute" title="静音">${IC_VOL}</button>
                <input type="range" class="pc-vol" id="pcVol" min="0" max="1" step="0.02" value="1" title="音量" />
                <span class="pc-volv" id="pcVolv">
                  <input type="range" class="pc-volv-in" id="pcVolV" min="0" max="1" step="0.02" value="1" title="音量：上下拖" />
                  <span class="pc-volv-num" id="pcVolVNum">100</span>
                </span>
              </span>
              <button class="pc-b pc-tb" id="pcAuto" title="连播：这一集播完自动接合集里的下一集">连播</button>
              <button class="pc-b pc-tb" id="pcSpeed" title="播放速度：点一下换下一档（右键打开菜单）">1x</button>
              <button class="pc-b pc-tb" id="pcLoop" title="循环：关 → 单集 → 整个清单">关</button>
              <button class="pc-b pc-fitb" id="pcFit" title="画面铺满 / 适应">铺满</button>
              <button class="pc-b pc-gear" id="pcGear" title="画质 / 速度">${IC_GEAR}</button>
              <button class="pc-b" id="pcFs" title="全屏">${IC_FS}</button>
            </div>
          </div>
          <div class="pc-menu hidden" id="pcMenu">
            <div class="pc-mi" data-act="quality"><span>画质</span><b id="pcQVal">—</b><i>▸</i></div>
            <div class="pc-mi" data-act="speed"><span>速度</span><b id="pcSVal">正常</b><i>▸</i></div>
          </div>
          <div class="pc-sub hidden" id="pcSub"></div>
          <div class="pc-jump-edit hidden" id="pcJumpEdit">
            <div class="pje-t" id="pjeTitle">自定义跳跃秒数</div>
            <div class="pje-row"><input type="number" id="pjeSec" min="1" max="86400" step="1" /><span>秒</span></div>
            <div class="pje-presets" id="pjePresets">
              <button data-sec="5">5s</button><button data-sec="10">10s</button><button data-sec="30">30s</button>
              <button data-sec="60">1m</button><button data-sec="300">5m</button><button data-sec="600">10m</button>
              <button data-sec="1800">30m</button><button data-sec="3600">1h</button>
            </div>
            <div class="pje-acts"><button id="pjeCancel">取消</button><button id="pjeOk">确定</button></div>
          </div>
          <select id="fsQuality" class="hidden">${qOpts}</select>
        </div>`;
}

// 顺序播放用：给定队列和当前 code，返回上一集（没有就 null）
function plQueuePrev(queue, code) {
  const list = Array.isArray(queue) ? queue : [];
  const i = list.findIndex(x => x && String(x.code) === String(code));
  return (i > 0) ? list[i - 1] : null;
}

// 顺序播放用：给定队列和当前 code，返回下一集（没有下一集就 null）
function plQueueNext(queue, code) {
  const list = Array.isArray(queue) ? queue : [];
  const i = list.findIndex(x => x && String(x.code) === String(code));
  return (i >= 0 && i + 1 < list.length) ? list[i + 1] : null;
}

// ── 详情页预取：点卡片的瞬间（甚至悬停时）就把 /api/video 拉起来，
// openVideo 只等同一个 promise —— 网络那一秒藏在用户还不需要数据的时刻。
const _vpre = new Map();
const prefetchVideo = code => {
  if (!code || _vpre.has(code)) return _vpre.get(code);
  const p = api(`/api/video/${code}`).catch(() => { _vpre.delete(code); return null; });
  _vpre.set(code, p);
  if (_vpre.size > 40) { const k = _vpre.keys().next().value; _vpre.delete(k); }
  return p;
};
// opts.queue：从哪个顺序清单进来的（播放清单 / 站内系列），右栏就按这个顺序列
// opts.autoplay：进来直接起播（从第一集播放、点顺序列表换集都走这条）
// 换片时保住播放器全屏：openVideo / playLocal 会整块替换 view.innerHTML，
// 旧 #stage 一被移除，浏览器就把 DOM 全屏连带退出，新 stage 也没带上 .fs/.pseudofs。
// 重画前先读一次「是不是待在播放器全屏里」，新 stage 绑好后由 enterFs() 补回去。
function stageFsWantedNow() {
  const s = document.getElementById('stage');
  return !!s && (s.classList.contains('fs') || s.classList.contains('pseudofs'));
}

// v517：播放器的全屏只在应用窗口内部铺满网页视口，绝不切换外壳窗口/桌面全屏。
// v516 曾靠原生窗口全屏跨换集保留画面，但这会把整个桌面全屏，不符合播放器全屏的含义。
// 现在只用固定定位的 .pseudofs；换集后新 stage 补回这个类，窗口本身始终不动。
// 异步换集失败或别的路径直接换页时，没有 stage 就清掉页面滚动锁，避免留下空锁。
(function watchStageFullscreenLock() {
  if (!window.MutationObserver) return;
  const box = document.getElementById('view');
  if (!box) return;
  new MutationObserver(() => {
    if (document.getElementById('stage')) return;
    document.body.classList.remove('fs-lock');
  }).observe(box, { childList: true });
})();

async function openVideo(code, opts) {
  opts = opts || {};
  const keepFs = stageFsWantedNow();
  stopDlBtnPoll();
  const mySeq = ++viewSeq;   // 换片即换代：让上一部片残留的 ended/onNext 闭包当场失效
  const pickedCode = String(code || '');   // 用户点的就是这一集；绝不允许渲染成别的集
  view.innerHTML = `<div class="loading">加载视频详情…</div>`;
  try {
    const v = await prefetchVideo(code);
    if (mySeq !== viewSeq) return;
    if (!v || String(v.code || code) !== pickedCode) {
      view.innerHTML = `<div class="loading">打开失败：这一部暂时拿不到详情，请点左侧首页重试</div>`;
      toast('这一部暂时打不开，请稍后重试', 3600);
      return;
    }
    state.current = v;
    // 从本机清单点进来的：右栏用清单自己的顺序（站内的 playlist-scroll 是另一套系列）
    if (Array.isArray(opts.queue) && opts.queue.length) v.playlist = opts.queue;
    v._plQueue = (Array.isArray(opts.queue) && opts.queue.length) ? opts.queue : (v.playlist || []);
    // 换片先把上一部片的清单勾选清掉：state.playlists 是全局的，
    // 不清的话新片的面板会先按旧数据画出「+ 3D」这种假的未勾状态。
    state.playlists = [];
    const cover = v.cover ? imgSrc(v.cover) : '';
    const src0 = (v.sources && v.sources[0]) || null;
    const qOpts = (v.sources || []).map((s, i) => `<option value="${i}">${esc(s.quality)}</option>`).join('');
    const hasSrc = (v.sources || []).length > 0;
    // 结构：第 1 行 = 播放器 + 右侧「播放清单」（清单高度跟播放器齐平，自己内部滚，
    // 谁也不 sticky —— 下滑页面时两者一起滚走，清单不会孤零零吊在上面）。
    // 第 2 行 = 标题/操作/简介/标签/相关/评论，通栏往右铺，占掉清单原先挤着的那块宽度。
    view.innerHTML = `<div class="watch">
      <div class="watch-main">
        ${stageHtml({ sources: v.sources, cover })}
      </div>

      <div class="watch-info">
        <h1 class="watch-title">${esc(v.title)}</h1>

        <div class="watch-byline">
          ${v.artist ? `<a class="artist" id="artistLink" title="搜索这位作者的作品">
            ${avatarHtml(v.artist_avatar, v.artist, 'artist-av')}
            <span class="artist-name">${esc(v.artist)}</span>
          </a>` : ''}
          ${v.genre ? `<span class="genre">${esc(v.genre)}</span>` : ''}
          ${v.artist ? `<button class="subscribe${v.subscribed ? ' on' : ''}" id="subBtn" title="${v.subscribed ? '点一下取消订阅这个作者' : '订阅这个作者'}">${v.subscribed ? '已订阅' : '订阅'}</button>` : ''}
        </div>

        <div class="watch-actions">
          <div class="vote">
            <button class="vote-like" id="likeBtn" title="赞"><span class="ic">👍</span><b id="likePct">${esc(v.like_pct || '')}</b><span class="vote-cnt" id="likeCnt">${v.like_count ? `(${esc(v.like_count)})` : ''}</span></button>
            <span class="vote-split"></span>
            <button class="vote-unlike" id="dislikeBtn" title="不喜欢"><span class="ic">👎</span></button>
          </div>
          <button id="saveBtn" title="点开选择要存入的清单"><span class="save-label" id="saveBtnLabel">＋ 储存</span></button>
          <button id="favBtn">${v.favorite ? '★ 已收藏' : '☆ 收藏'}</button>
          <button id="shareBtn">↗ 分享</button>
          <button id="tagSearch">🔍 搜索同名</button>
          <button id="goSite">🔗 原页地址</button>
          <span class="qdl-group">
            <span class="qdl-pick">
              <span class="qdl-label" id="qdlLabel" title="这里只决定下载哪一档；播放画质在播放器右下齿轮里改">下载画质：</span>
              <select id="detailQuality" class="qsel"${hasSrc ? '' : ' disabled'} title="这里只决定下载哪一档；播放画质在播放器右下齿轮里改。同一部片可以同时下多个画质，每档各存一份">${qOpts || '<option value="">暂无片源</option>'}</select>
            </span>
            <button id="detailDl" title="按左边选的清晰度下载这部（已下过的会标出来）"${hasSrc ? '' : ' disabled'}>⬇ 下载</button>
            <span class="qdl-tip" id="qdlTip" title="同一部片可以同时下多个画质，每档各存一份；已下载的档位会变成「✓ 已下载」">可同时下多档</span>
          </span>
        </div>
        <div id="savePanel" class="tagpanel hidden"></div>

        <div class="desc-panel">
          <div class="desc-meta">观看次数：${esc(v.views || '—')}　${esc(v.upload_time)}</div>
          ${v.chinese_title ? `<div class="desc-cn">${esc(v.chinese_title)}</div>` : ''}
          <div class="desc-text">${esc(v.introduction || '（这部没有简介）')}</div>
        </div>

        <div class="watch-tags">${watchTagsHtml(v)}</div>

        <div class="tabbar">
          <button class="tablink on" data-tab="related">相关影片</button>
          <button class="tablink" data-tab="comments">评论 <span class="tabcount" id="cmCount">${v.comments_count || 0}</span></button>
          <span class="tab-hint" id="tabHint" role="note"
                title="下面的影片、以及左侧清单里的每一条，右键都能直接出菜单">右键影片：收藏 · 稍后观看 · 下载 · 原界面</span>
        </div>
        <div class="tabpane" id="tab-related">
          ${v.related && v.related.length ? `<div class="grid grid-4">${v.related.map(cardHtml).join('')}</div>` : `<div class="empty">没有相关影片</div>`}
        </div>
        <div class="tabpane" id="tab-comments" hidden>
          <div id="cmBox"><div class="loading">读取评论…</div></div>
        </div>
      </div>

      <aside class="watch-side">
        ${sideListHtml(v)}
      </aside>
      ${v.playlist && v.playlist.length ? `<button class="side-peek peek-fixed" id="watchPeek" title="展开播放清单">›</button>` : ''}
    </div>`;
    bindCards();
    syncWatchSide(view);
    // 右侧「播放清单」也能收起来：透明按钮骑在栏间缝隙上，状态记在 localStorage
    const wWrap = view.querySelector('.watch');
    const wPeek = document.getElementById('watchPeek');
    if (wWrap && wPeek) {
      // 详情页很高，按钮用 fixed 钉在视口中间，横向位置按播放器右缘算
      const placePeek = () => {
        if (!document.body.contains(wPeek)) return;
        // 页面缩放时 fixed 元素的 px 也会被乘一次，算完要除回去
        const z = ZOOM || 1;
        const sideEl = wWrap.querySelector('.watch-side');
        const sr = sideEl ? sideEl.getBoundingClientRect() : null;
        const mEl = wWrap.querySelector('.watch-main');
        const mr = mEl ? mEl.getBoundingClientRect() : null;
        if (wWrap.classList.contains('side-shut')) {
          wPeek.style.width = '';
          wPeek.style.left = 'auto';
          wPeek.style.right = '14px';
          wPeek.style.top = Math.round(innerHeight / 2 / z) + 'px';
          return;
        }
        // 窗口窄到单列：右侧那一栏被挤到播放器下面去了，按钮就贴整个容器右缘、
        // 竖直跟着播放器走 —— 不能再按「栏的右缘」算，那样它会跑到第二行底下看不见。
        if (mr && sr && sr.top > mr.bottom + 4) {
          const wr = wWrap.getBoundingClientRect();
          wPeek.style.left = Math.round((wr.right - 16) / z) + 'px';
          wPeek.style.right = 'auto';
          wPeek.style.top = Math.round(Math.min(innerHeight - 70, Math.max(70, mr.top + mr.height / 2)) / z) + 'px';
          return;
        }
        // 竖直跟着右侧那一栏走（它是 sticky 的，滚动时会挪），栏收起来了就退回视口正中间
        // 跟本地那边一套算法：右栏自己的中线，再把整颗按钮夹回视口内
        let ty2 = (sr && sr.height > 40) ? sr.top + sr.height / 2 : innerHeight / 2;
        const half2 = (wPeek.getBoundingClientRect().height || 72 * z) / 2;
        ty2 = Math.min(innerHeight - half2 - 6, Math.max(half2 + 6, ty2));
        wPeek.style.top = Math.round(ty2 / z) + 'px';
        if (!mr || mr.width < 10) return;
        // 落在那道缝隙正中，缝隙窄就跟着缩 —— 绝不许压到右边清单上
        peekPlaceIn(wPeek, mr, sr, z, 0);
      };
      const setShut = shut => {
        wWrap.classList.toggle('side-shut', shut);
        wPeek.classList.toggle('shut', shut);
        wPeek.textContent = shut ? '‹' : '›';
        wPeek.title = shut ? '展开播放清单' : '收起播放清单';
        placePeek();
      };
      let savedShut = false;
      try { savedShut = localStorage.getItem('watchSideShut') === '1'; } catch (e) {}
      setShut(savedShut);
      wPeek.onclick = () => {
        const shut = !wWrap.classList.contains('side-shut');
        setShut(shut);
        try { localStorage.setItem('watchSideShut', shut ? '1' : '0'); } catch (e) {}
      };
      window.onresize = placePeek;
      peekPlacer = placePeek;   // 滚动条在 #view 上，靠模块级捕获监听来重算竖直居中点
      setTimeout(placePeek, 60);
      setTimeout(placePeek, 500);
    }
    // 清单栏的「连播」开关：跟播放器 pcAuto 共用 localStorage.pcAuto，
    // 直接点了就走播放器那颗按钮的同一套逻辑（toast + 状态同步 + 事件广播）。
    const plAuto = document.getElementById('plAuto');
    if (plAuto) {
      plAuto.onchange = () => {
        // 直接点播放器那颗，走它的同一套逻辑（读写 localStorage + 广播 + toast）
        const btn = document.getElementById('pcAuto');
        if (btn) btn.click();
      };
      // 播放器按钮切过之后把这边同步回来。监听器放模块级变量里，重进播放页时换掉，
      // 免得每次 openVideo 都往 document 上堆一个指向已销毁 DOM 的监听器。
      if (window.__plAutoListener) document.removeEventListener('pcautochange', window.__plAutoListener);
      window.__plAutoListener = ev => {
        const el = document.getElementById('plAuto');
        if (el) el.checked = !!ev.detail;
      };
      document.addEventListener('pcautochange', window.__plAutoListener);
    }
    // 「⋯ 更多」：展开整份清单的浮层，条目多了横滑放不下时用它看全
    const plMore = document.getElementById('plMore');
    if (plMore) plMore.onclick = () => openFullPlaylist(v);
    // 「⬇ 全部下载」：把整个播放清单一次性排进下载队列
    const plDlAll = document.getElementById('plDlAll');
    // 画质下拉：选中哪一档，整批就按那一档下；留「清晰度」= 每部各取最高
    const plQ = document.getElementById('plQuality');
    if (plQ) {
      try {
        const keep = localStorage.getItem('plQuality') || '';
        if (keep && [...plQ.options].some(o => o.value === keep)) plQ.value = keep;
      } catch (e) {}
      plQ.onchange = () => { try { localStorage.setItem('plQuality', plQ.value); } catch (e) {} };
    }
    if (plDlAll) plDlAll.onclick = async () => {
      const list = (v.playlist || []).filter(x => x.code);
      if (!list.length) return;
      const label = plDlAll.textContent;
      const qv = plQ ? plQ.value : '';
      const qtxt = qv ? qv + 'P' : '最高';
      // 一次点下去会把整个清单几十上百部都排进队列，先问一句再动
      const ok = await askConfirm({
        anchor: plDlAll,
        title: `把整个播放清单排进下载？`,
        body: `这一批 <b>${list.length}</b> 部影片都会按 <b>${esc(qtxt)}</b> 清晰度依次排队下载，队列里已经开始的任务不受影响。<br>某部没有这一档就自动退到最接近的一档；已经在库里或正在下载的会自动跳过。`,
        okText: `全部下载（${list.length}）· ${esc(qtxt)}`,
        cancelText: '先不动',
        danger: true
      });
      if (!ok) return;
      plDlAll.disabled = true;
      plDlAll.textContent = `提交中…`;
      try {
        const d = await api('/api/download/batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            codes: list.map(x => String(x.code)),
            items: list.map(x => ({ code: String(x.code), title: x.title || '' })),
            quality: qv,
            album: v.playlist_title || v.album || String(list[0].title || '').replace(/\s+[0-9０-９]{1,3}\s*$/, '').trim()
          })
        });
        const dup = d.duplicates || [];
        const bad = d.failed || [];
        let msg = `已加入 ${d.count} 个下载任务（${qtxt}）`;
        if (dup.length) msg += `，${dup.length} 个重复已跳过`;
        if (bad.length) msg += `，${bad.length} 个失败`;
        toast(msg, 5600);
        state.dlPage = 'busy';  // 只记状态，不跳走打断浏览

      } catch (e) {
        plDlAll.disabled = false;
        plDlAll.textContent = label;
        toast('提交失败：' + e.message, 5200);
      }
    };
    view.querySelectorAll('.pl-item').forEach(el => {
      el.onclick = e => {
        if (sel.on) { togglePick(el.dataset.code); return; }
        // 换集也带着同一个顺序，右栏高亮跟着挪，播完还能自动接下一集
        openVideo(el.dataset.code, { queue: v._plQueue, autoplay: true });
      };
    });
    view.querySelectorAll('.pl-item [data-pick]').forEach(b => b.onclick = e => {
      e.stopPropagation();
      togglePick(b.dataset.pick);
    });
    syncPick();

    // 作者：点名字按作者搜；订阅走站点的 /subscribe 表单（和收藏、点赞同一套 Cookie + _token）
    const artistLink = document.getElementById('artistLink');
    if (artistLink) artistLink.onclick = (e) => { e.preventDefault(); showSearch(v.artist, 1, [], '', '', { date: '', duration: '', stype: 'video' }); };
    // 站点的默认头像只有 1x1，加载成功也看不出东西：低于 8px 就直接摘掉，露出首字母
    fixAvatars(view);
    const subBtn = document.getElementById('subBtn');
    if (subBtn) {
      const paintSub = () => {
        subBtn.classList.toggle('on', !!v.subscribed);
        subBtn.textContent = v.subscribed ? '已订阅' : '订阅';
        subBtn.title = v.subscribed ? '点一下取消订阅这个作者' : '订阅这个作者';
      };
      paintSub();
      subBtn.onclick = async () => {
        const want = !v.subscribed;
        subBtn.disabled = true;
        subBtn.textContent = want ? '订阅中…' : '取消中…';
        try {
          const r = await api('/api/subscribe', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: v.code, on: want }),
          });
          v.subscribed = !!r.subscribed;
          paintSub();
          toast((v.subscribed ? `已订阅 ${v.artist}` : `已取消订阅 ${v.artist}`)
            + (r.local ? '（记在本机）' : ''));
        } catch (e) {
          paintSub();
          toast('订阅没成功：' + e.message);
        } finally {
          subBtn.disabled = false;
        }
      };
    }

    // 站点链接跟着当前设置走：后端会把 site_url 一起返回，没有就按 SITE_BASE 拼。
    // 镜像常把老片 302 到别的域名，所以按钮上直接标真实目标域名，
    // 免得用户点开看见一个陌生网站以为程序跳错了。
    const siteLink = code => (v.site_url && v.code === code ? v.site_url : (SITE_BASE || 'https://hanime1.me/') + `watch?v=${code}`);
    const siteHost = link => { try { return new URL(link).host; } catch (_) { return SITE_BASE || '站点'; } };
    document.getElementById('shareBtn').onclick = async () => {
      const url = siteLink(v.code);
      try { await navigator.clipboard.writeText(url); toast('站点链接已复制'); }
      catch (_) { toast(url); }
    };
    document.getElementById('goSite').onclick = () => {
      const link = siteLink(v.code);
      copyText(link, '站内的原始页面地址已复制；要看片子就在这个窗口里');
    };
    document.getElementById('goSite').title = `复制 ${siteHost(siteLink(v.code))} 上的原始页面地址`;

    // tab 切换：评论首次点开才拉数据
    let commentsLoaded = false;
    const tabHint = document.getElementById('tabHint');
    if (tabHint) {
      tabHint.onclick = () => toast('鼠标停在任意影片上按右键：播放 / 稍后观看 / 收藏 / 赞踩 / 加入清单 / 下载 / 原界面 / 复制链接', 4600);
    }
    view.querySelectorAll('.tablink').forEach(btn => btn.onclick = async () => {
      view.querySelectorAll('.tablink').forEach(b => b.classList.toggle('on', b === btn));
      const name = btn.dataset.tab;
      document.getElementById('tab-related').hidden = name !== 'related';
      document.getElementById('tab-comments').hidden = name !== 'comments';
      // 这句提示说的是「下面的影片」，评论页没有影片，跟着一起收起来
      if (tabHint) tabHint.hidden = name !== 'related';
      if (name === 'comments' && !commentsLoaded) { commentsLoaded = true; await renderComments(v.code); }
    });

    document.getElementById('favBtn').onclick = async e => {
      const d = await api(`/api/favorite/${v.code}`, {method:'POST'});
      e.target.textContent = d.favorite ? '★ 已收藏' : '☆ 收藏';
    };
    // 站点侧动作：赞/踩 与 存入清单（走账号 Cookie，不是本机记录）
    const paintSaveBtn = () => {
      const save = document.getElementById('saveBtn');
      if (!save) return;
      const lbl = save.querySelector('.save-label') || save;
      const checked = (state.playlists || [])
        .filter(p => p && p.id && p.checked)
        .map(p => String(p.title || p.id).trim() || String(p.id));
      save.classList.toggle('on', checked.length > 0);
      if (checked.length) {
        lbl.textContent = `✓ 已存：${checked.join('、')}`;
        save.title = `已在 ${checked.length} 个清单：${checked.join('、')}（点开可修改）`;
      } else {
        lbl.textContent = '＋ 储存';
        save.title = '点开选择要存入的清单';
      }
    };
    const refreshActions = async () => {
      try {
        const a = await api(`/api/actions/${v.code}`);
        if (a.logged_in === false) return;
        document.getElementById('likeBtn').classList.toggle('on', !!a.liked);
        document.getElementById('dislikeBtn').classList.toggle('on', !!a.disliked);
        state.playlists = a.playlists || [];
        paintSaveBtn();
        // 面板已经开着时要把新状态画出来：以前只在「点开按钮那一刻」画一次，
        // 请求后到的话面板永远停在上一部片的清单上。
        const p = document.getElementById('savePanel');
        if (p && !p.classList.contains('hidden')) renderSavePanel();
      } catch (_) {}
    };
    const doVote = async (positive) => {
      try {
        const d = await api(`/api/like/${v.code}?positive=${positive ? 'true' : 'false'}`, {method:'POST'});
        document.getElementById('likeBtn').classList.toggle('on', !!d.liked && positive);
        document.getElementById('dislikeBtn').classList.toggle('on', !!d.liked === false && !positive);
      } catch (e) { toast('投票失败：' + e.message); }
      setTimeout(refreshActions, 120);
    };
    document.getElementById('likeBtn').onclick = () => doVote(true);
    document.getElementById('dislikeBtn').onclick = () => doVote(false);
    const renderSavePanel = () => {
      const panel = document.getElementById('savePanel');
      const lists = (state.playlists || []).filter(p => p.id);
      if (!lists.length && !MIRROR) { panel.innerHTML = `<div class="hint">需要先登录账号才能选清单</div>`; return; }
      panel.innerHTML = `<div class="hint">点一下即存入 / 移出（${MIRROR ? '清单存在本机' : '清单来自你的账号'}）</div>` +
        `<div class="tagrow">${lists.map(p => `<span class="tag ${p.checked ? 'on' : ''}" data-list="${esc(p.id)}" data-checked="${p.checked ? '1' : '0'}">${p.checked ? '✓ ' : '+ '}${esc(p.title || p.id)}</span>`).join('')}</div>` +
        `<div class="newpl"><input id="newPlName" maxlength="80" placeholder="新建片单名，例如「周末看」" /><button id="newPlBtn" class="mini">＋ 新建片单</button></div>`;
      panel.querySelectorAll('[data-list]').forEach(el => el.onclick = async () => {
        if (el.dataset.busy === '1') return;   /* 连点同一个标签时只认第一次 */
        const willCheck = el.dataset.checked !== '1';
        /* 先立刻改界面：后端要绕一圈站点，等它回来才变色的话手感像卡住 */
        const paint = on => {
          el.dataset.checked = on ? '1' : '0';
          el.classList.toggle('on', on);
          el.textContent = (on ? '✓ ' : '+ ') + el.textContent.replace(/^[✓+]\s*/, '');
          /* 面板是照 state.playlists 画的，这里不跟着改的话，
             关掉面板再打开会退回「+ 稍后观看」——明明已经存进去了。 */
          const item = (state.playlists || []).find(p => String(p.id) === String(el.dataset.list));
          if (item) item.checked = on;
          paintSaveBtn();
        };
        paint(willCheck);
        el.dataset.busy = '1';
        try {
          const d = await api(`/api/save/${v.code}?list_id=${encodeURIComponent(el.dataset.list)}&checked=${willCheck}`, {method:'POST'});
          if (!d.ok) throw new Error('站点没确认');
          if (!!d.checked !== willCheck) paint(!!d.checked);
        } catch (e) {
          paint(!willCheck);                  /* 失败就弹回去，别留下假的勾 */
          toast('操作失败：' + e.message);
        } finally {
          el.dataset.busy = '';
        }
        /* paint() 已顺带刷新储存按钮，不再为一次点击重抓整张详情页 */
      });
      const input = panel.querySelector('#newPlName');
      const btn = panel.querySelector('#newPlBtn');
      const create = async () => {
        const title = (input.value || '').trim();
        if (!title) { toast('先给片单起个名字'); input.focus(); return; }
        btn.disabled = true;
        btn.textContent = '创建中…';
        try {
          const d = await api('/api/create-playlist', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: v.code, title })
          });
          if (!d.ok) throw new Error('站点没接受这个名字');
          await refreshActions();
          renderSavePanel();
          // 记一份本机清单，返回清单页时哪怕站点列表慢/没刷新也立刻显示
          try {
            const key = 'myPls_v1';
            let mine = JSON.parse(localStorage.getItem(key) || '[]');
            if (!mine.some(x => String(x.id) === String(d.id || ''))) {
              mine.unshift({ id: String(d.id || ('L' + Date.now())), title, code: v.code,
                             cover: (document.querySelector('#detailVideo') || {}).poster || '' });
              localStorage.setItem(key, JSON.stringify(mine.slice(0, 60)));
            }
          } catch (e) {}
          _plsCache = { page: 0, d: null };
          toast(`已新建片单「${title}」，这部已经在里面`);
        } catch (e) {
          toast('新建失败：' + e.message);
          btn.disabled = false;
          btn.textContent = '＋ 新建片单';
        }
      };
      btn.onclick = create;
      input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); create(); } });
    };
    document.getElementById('saveBtn').onclick = () => {
      const panel = document.getElementById('savePanel');
      panel.classList.toggle('hidden');
      if (!panel.classList.contains('hidden')) renderSavePanel();
    };
    refreshActions();
    // v518：自动连播且原来就在全屏里，静默起播，不把进度条闪出来；
    // 手动点下一集/上一条仍按原来的交互显示控制条。
    stageApi = bindStage(v, {
      quietStart: keepFs && !!opts.autoNext,
      onPrev: () => {
        if (mySeq !== viewSeq) return;   // 已经切到别的片了，这个旧 handler 作废
        const pv = plQueuePrev(v._plQueue, v.code);
        if (!pv) { toast('这已经是清单里的第一条了', 2600); return; }
        openVideo(pv.code, { queue: v._plQueue, autoplay: true });
      },
      onNext: () => {
        if (mySeq !== viewSeq) return;   // 已经切到别的片了，这个旧 handler 作废
        const nx = plQueueNext(v._plQueue, v.code);
        if (!nx) { toast('这已经是清单里的最后一条了', 2600); return; }
        openVideo(nx.code, { queue: v._plQueue, autoplay: true });
      },
      onEnded: o => {
        if (mySeq !== viewSeq) return;   // 移除旧 video 触发的假 ended 不许覆盖新点击
        const nx = plQueueNext(v._plQueue, v.code);
        if (!nx) {
          if (o && o.wrap && v._plQueue && v._plQueue.length) {   // 循环清单：从第一集重来
            openVideo(v._plQueue[0].code, { queue: v._plQueue, autoplay: true, autoNext: true });
            return;
          }
          toast('这一部播完了，后面没有下一集了', 3000);
          return;
        }
        openVideo(nx.code, { queue: v._plQueue, autoplay: true, autoNext: true });
      }
    });
    if (keepFs && stageApi) stageApi.enterFs();
    // 「▶ 从第一集播放」/ 点顺序列表换集：进来就直接起播，镜头也回到播放器上
    if (opts.autoplay && stageApi) {
      setTimeout(() => {
        if (mySeq !== viewSeq) return;
        view.scrollTop = 0;
        stageApi.play(0);
      }, 60);
    }
    refreshDlLib().then(() => syncDlBtn(v));
    startDlBtnPoll(v);
    const dlNow = async (btn) => {
      const s = (v.sources || [])[Number((document.getElementById('detailQuality') || {}).value) || 0];
      if (!s) { toast('没有可下载的片源'); return; }
      btn.disabled = true;
      btn.textContent = '加入中…';
      try {
        const r = await api('/api/download', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({url:s.url, title:v.title, quality:s.quality, code:v.code, cover:v.cover, author:v.artist, genre:v.genre, tags:v.tags || [], playlist_title:v.playlist_title || '', playlist_id:v.playlist_id || ''})});
        if (r && r.duplicate === false) {
          // 真入队了：先按真实状态写一遍，之后轮询接管到「✓ 已下载」
          btn.textContent = '⏬ 下载中…';
          btn.classList.add('dl-busy');
          btn.classList.remove('dl-done');
        }
        startDlBtnPoll(v);
        _dlLibAt = 0;
        await refreshDlLib();
        syncDlBtn(v);
        if (r && r.duplicate) {
          // 现在按「code + 清晰度」去重：别的清晰度下过不挡，只有这一档重复才会走到这里
          toast('这一档已经在下载库里了' + (s.quality ? '（' + s.quality + '）' : ''), 3000);
        }
      } catch (e) {
        btn.textContent = '失败';
        btn.disabled = false;
        console.error('download failed', e);
        setTimeout(() => syncDlBtn(v), 1800);
      }
    };
    document.getElementById('detailDl').onclick = e => {
      const b = e.currentTarget;
      // 已下载 / 下载中：点它跳到下载页并锁定这一条（goDlForCode 会摊平并闪烁定位）
      if (b.classList.contains('dl-done') || b.classList.contains('dl-busy')) {
        goDlForCode(v.code, v.title);
        return;
      }
      dlNow(b);
    };
    document.getElementById('tagSearch').onclick = () => showSearch(v.title, 1, [], '', '', { date: '', duration: '', stype: 'video' });
    view.querySelectorAll('[data-tag]').forEach(t => t.onclick = () => {
      if (t.dataset.kind === 'tag') showSearch('', 1, [t.dataset.tag], null, null, { date: '', duration: '', stype: 'video' });
      else showSearch(t.dataset.tag, 1, [], '', '', { date: '', duration: '', stype: 'video' });
    });
  } catch (e) {
    if (mySeq !== viewSeq) return;
    const raw = String(e.message || '');
    const netDown = /站点请求失败|502|站点已锁定|curl \d+/i.test(raw);
    view.innerHTML = `<div class="empty loadfail">
      <div class="loadfail-t">${netDown ? '这一步没抓到站点的页面' : '加载失败'}</div>
      <div class="loadfail-d">${esc(raw)}</div>
      ${netDown ? `<div class="loadfail-h">常见原因：代理没开、站点临时抽风，或者这一部当前站点上确实没有。</div>
      <div class="loadfail-b">
        <button id="lfRetry">重新试一次</button>
        <button id="lfSide">看看代理设置</button>
        <button id="lfNet">网络诊断</button>
      </div>` : ''}
    </div>`;
    const rb = document.getElementById('lfRetry');
    if (rb) rb.onclick = () => openVideo(code);
    const sb = document.getElementById('lfSide');
    if (sb) sb.onclick = () => {
      setSideCollapsed(false);
      const p = document.getElementById('proxyInput');
      if (p) { p.focus(); p.select(); }
    };
    const nb = document.getElementById('lfNet');
    if (nb) nb.onclick = () => { document.getElementById('netTest').click(); };
  }
}


let hls = null;
let stageHls = null;
// 当前详情页舞台的播放句柄（bindStage 返回），别处要「直接起播」时用它
let stageApi = null;

async function resolveSrc(url) {
  if (!/^https?:/i.test(url)) return url;
  if (url.includes('.m3u8')) {
    try {
      const r = await fetch('/api/proxy-video', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url})});
      if (r.ok) { const d = await r.json(); if (d.sources && d.sources.length) return d.sources[0].url; }
    } catch (_) {}
    return url;
  }
  return `/api/media?url=${encodeURIComponent(url)}`;
}

// 把地址挂到任意 <video> 上：HLS 用 hls.js，MP4 走 /api/media 转发（支持 Range 拖动）
// prev: 上一次的 Hls 实例（会被销毁）；返回新的实例或 null
async function attachSource(video, url, prev) {
  if (prev && prev.destroy) prev.destroy();
  video.removeAttribute('src');
  video.load();
  const src = await resolveSrc(url);
  if (src.includes('.m3u8')) {
    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = src;
      video.play().catch(()=>{});
      return null;
    }
    if (window.Hls && window.Hls.isSupported()) {
      const h = new Hls({ enableWorker: true, lowLatencyMode: false });
      h.loadSource(src);
      h.attachMedia(video);
      h.on(Hls.Events.MANIFEST_PARSED, () => video.play().catch(()=>{}));
      h.on(Hls.Events.ERROR, (_, data) => { if (data.fatal) h.startLoad(); });
      return h;
    }
  }
  video.src = src;
  video.play().catch(()=>{});
  return null;
}

async function loadSource(url) {
  hls = await attachSource(videoEl, url, hls);
}

// ── 播放器区域可以像窗口一样拖：右下角对角拖柄 = 宽 + 高，右缘竖条 = 只改宽度
//    （播放器与右侧栏的配比），下缘横条 = 只改高度。三块区域各存一份 localStorage。
const PL_KEYS = { watch: 'plLayout', solo: 'plLayoutSolo', cs: 'plLayoutCs' };
const PL_DEF = { side: 396, h: 0 };        // side=右侧栏宽 px（396 是原来的写死值）；h=0 表示跟 16:9
// 右栏上限跟着窗口算（给播放器留 320px 就够），不再写死 760 —— 以前
// 向左拖想把右栏拉宽，到 760 就被夹死，1600 宽的屏也只能用一半。
const PL_SIDE_MIN = 200, PL_SIDE_MAX = 1600;
const PL_H_MIN = 150, PL_H_MAX = 2000;

let plPlacer = null;                        // 窗口尺寸变了要重摆拖柄
window.addEventListener('resize', () => { if (plPlacer) plPlacer(); });

function plScopeOf(stage) {
  const solo = stage.closest('.watch-solo');
  if (solo) return { scope: 'solo', wrap: solo, sideSel: '.solo-side', shutCls: 'side-shut' };
  const w = stage.closest('.watch');
  if (w) return { scope: 'watch', wrap: w, sideSel: '.watch-side', shutCls: 'side-shut' };
  const c = stage.closest('.stage-wrap');
  if (c) return { scope: 'cs', wrap: c, sideSel: null, shutCls: null };
  return null;
}

// 画面比例（高度 h）按视频分别记：只有手动拖过的视频才存一份，没调过的一律走默认 16:9。
// 侧栏宽度仍是按 scope 的全局偏好；只有高度按视频隔离，避免一条调过把别的视频也带歪。
const PL_AR_KEY = 'plAr';
function plArMap() {
  try { return JSON.parse(localStorage.getItem(PL_AR_KEY) || '{}') || {}; } catch (e) { return {}; }
}

function plSaved(scope, videoKey) {
  const out = { side: PL_DEF.side, h: PL_DEF.h };
  try {
    const o = JSON.parse(localStorage.getItem(PL_KEYS[scope]) || '{}') || {};
    if (typeof o.side === 'number' && isFinite(o.side)) out.side = Math.round(o.side);
  } catch (e) {}
  // 高度只认当前视频自己存的那份；没有就保持默认（h=0 → 跟 16:9）
  if (videoKey) {
    const h = plArMap()[videoKey];
    if (typeof h === 'number' && isFinite(h) && h > 0) out.h = Math.round(h);
  }
  return out;
}

function plSave(scope, cfg, videoKey) {
  try {
    localStorage.setItem(PL_KEYS[scope], JSON.stringify({ side: Math.round(cfg.side), h: 0 }));
  } catch (e) {}
  if (videoKey) {
    try {
      const m = plArMap();
      if (cfg.h > 0) m[videoKey] = Math.round(cfg.h);
      else delete m[videoKey];                 // 双击复位 = 这个视频回到默认比例
      localStorage.setItem(PL_AR_KEY, JSON.stringify(m));
    } catch (e) {}
  }
}

// 播放器被拖成非 16:9 时，控制条（.pc）是浮在画面下沿的。
// 把它的高度写进 --pc-reserve，CSS 会让 <video> 只占上面那块，画面永远完整露出来。
function plReserve(stage) {
  if (!stage) return;
  const pc = stage.querySelector('.pc');
  if (!pc) return;
  const h = pc.offsetHeight || 0;
  // 不封顶：条多高就让多高。播放器拖得再矮，画面也只是变小，绝不会被条压住。
  stage.style.setProperty('--pc-reserve', h + 'px');
}

// 右栏宽度按容器现算：给播放器留够位置，右栏自己也有下限。
// 只夹「显示宽度」，用户拖的数值仍然照存，窗口拉开就恢复原样。
function plFitSide(info, want) {
  const w = info.wrap.getBoundingClientRect().width / (ZOOM || 1);
  if (!info.sideSel) return PL_DEF.side;
  if (info.shutCls && info.wrap.classList.contains(info.shutCls)) return PL_DEF.side;
  const floor = Math.min(PL_SIDE_MIN, Math.max(150, Math.round(w * 0.34)));
  const maxSide = Math.max(floor, Math.round(w - 340));
  return Math.max(floor, Math.min(want || PL_DEF.side, maxSide));
}

// 详情页右侧「播放清单」：高度跟播放器齐平，做成和播放器钉在一起的一整块。
// 高度靠 JS 贴（播放器是 16:9 算出来的，CSS 拿不到那个数）；条目多了在栏里自己滚，
// 页面下滑时它跟播放器一起滚走 —— 不 sticky，不会单独吊在视口里。
function syncWatchSide(view) {
  const wrap = view && view.querySelector ? view.querySelector('.watch') : null;
  if (!wrap || wrap.classList.contains('watch-solo')) return;
  const side = wrap.querySelector('.watch-side');
  const stage = wrap.querySelector('.stage');
  if (!side || !stage || !side.querySelector('.pl-list')) return;
  const fit = () => {
    if (!side.isConnected || !stage.isConnected) return;
    // 竖屏（或任何 CSS 把栏改成 overflow:visible 的场合）里，栏是「自动高度」的一段流式区块：
    // 这时再把高度钉成播放器高度，清单就会从盒子里溢出去，压住下面的标签页和相关影片。
    // 所以这里先问 CSS：只有栏自己会滚（overflow-y 不是 visible）才需要贴高度。
    const oy = getComputedStyle(side).overflowY;
    if (oy === 'visible') { side.style.maxHeight = ''; return; }
    const h = stage.offsetHeight || 0;
    side.style.maxHeight = h > 120 ? Math.round(h) + 'px' : '';
  };
  fit();
  if (wrap.__sideRO) wrap.__sideRO.disconnect();
  const ro = new ResizeObserver(fit);
  ro.observe(stage);
  ro.observe(side);
  wrap.__sideRO = ro;
}

function plApply(info, cfg) {
  if (!info) return;
  const { wrap } = info;
  const hasSide = !!info.sideSel && !(info.shutCls && wrap.classList.contains(info.shutCls));
  wrap.style.setProperty('--pl-side', Math.round(hasSide ? plFitSide(info, cfg.side) : PL_DEF.side) + 'px');
  const stage = wrap.querySelector('.stage');
  if (stage) {
    if (cfg.h > 0) { stage.style.aspectRatio = 'auto'; stage.style.height = Math.round(cfg.h) + 'px'; }
    else { stage.style.aspectRatio = ''; stage.style.height = ''; }
    // 拖过高度以后，播放器不再是 16:9：控制条会压在画面上。把控制条那块高度让出来，
    // 画面只排在它上面 → 任何比例下都完整可见，不会被条挡住。
    stage.classList.toggle('pl-fit', cfg.h > 0);
    if (cfg.w > 0) stage.style.width = Math.round(cfg.w) + 'px';
    else stage.style.width = '';
    plReserve(stage);
  }
  if (typeof peekPlacer === 'function' && peekPlacer) peekPlacer();
  if (plPlacer) plPlacer();
  // 播放器宽高都变了：本地页那颗收纳按钮的位置也跟着重量一遍
  if (typeof soloPeekPlacer === 'function' && soloPeekPlacer) soloPeekPlacer();
}

// 拖柄挂在播放器的外层（不能挂 .stage 里：那儿 overflow:hidden 会切掉），
// 位置每次按 stage 的 offset 现算，所以下方内容多长都不影响。
function bindPlGrips(stage) {
  const info = plScopeOf(stage);
  if (!info) return;
  const box = stage.parentElement;
  if (!box) return;
  if (box.querySelector(':scope > .pl-grip')) {                 // 同一块 DOM 只绑一次
    if (plPlacer) plPlacer();
    return;
  }
  // 当前视频的键：只有这个视频手动拖过的比例会被记住（见 plSaved/plSave）
  const videoKey = stage.dataset.plKey || '';
  const cfg = plSaved(info.scope, videoKey);

  const place = () => {
    if (!stage.isConnected || !box.contains(stage)) return;
    if (stage.classList.contains('pl-fit')) plReserve(stage);
    // 窗口一变，右栏宽度也得跟着夹，不然播放器会被挤成一条缝。
    // 注意读的是「当前正在显示的宽度」，不是 cfg.side：拖动时 cfg 还是按下那一刻的旧值，
    // 拿它写回去等于每帧把用户刚拖出来的值撤销一遍（右缘竖柄「拖了没反应」就是这个）。
    if (info.sideSel && !info.wrap.classList.contains('pl-show') && !document.body.classList.contains('pl-dragging')) {
      const live = parseFloat(info.wrap.style.getPropertyValue('--pl-side')) || cfg.side;
      info.wrap.style.setProperty('--pl-side', Math.round(plFitSide(info, live)) + 'px');
    }
    const grips = box.querySelectorAll(':scope > .pl-grip');
    if (!grips.length) return;
    // 用相对 box 的偏移而不是只靠 offsetLeft：侧栏折叠 / 页面缩放 / 窗口变形时
    // stage 的尺寸都会变，offsetLeft 却是相对定位祖先（box），必须按最新尺寸重算，
    // 否则拖柄会停在旧位置 —— 「跑偏」就是漏了这一步。
    const ox = stage.offsetLeft, oy = stage.offsetTop;
    const ow = stage.offsetWidth, oh = stage.offsetHeight;
    // 夹取按每颗柄自己的半径来：both 是 22×22 的对角柄，中心要落在画面右下角，
    // 所以允许伸出去一半（11px）；width / height 只要不整颗跑到容器外。
    const put = (g, x, y, hx, hy) => {
      const lx = Math.max(-hx, Math.min(box.clientWidth - hx, x));
      const ly = Math.max(-hy, Math.min(box.clientHeight - hy, y));
      g.style.left = Math.round(lx) + 'px';
      g.style.top = Math.round(ly) + 'px';
    };
    grips.forEach(g => {
      const k = g.dataset.pl;
      if (k === 'both') {
        put(g, ox + ow - 11, oy + oh - 11, 11, 11);
        g.style.width = ''; g.style.height = '';
      } else if (k === 'width') {
        // 整条右边框：高度铺满 stage，中心贴右缘（::before 白线只画中间一小段）
        g.style.height = Math.max(10, oh) + 'px';
        put(g, ox + ow - 5, oy, 5, 5);
      } else {
        // 整条底边框：宽度铺满 stage，中心贴底缘
        g.style.width = Math.max(10, ow) + 'px';
        put(g, ox, oy + oh - 5, 5, 5);
      }
    });
  };
  plPlacer = place;
  // stage 自己的尺寸变化（侧栏折叠、拖柄拖完、切清晰度后换比例）不会触发 window.resize，
  // 所以单独盯一块：ResizeObserver 一响就重摆，用 rAF 合并成一次。
  let placeRaf = 0;
  const placeSoon = () => {
    if (placeRaf) return;
    placeRaf = requestAnimationFrame(() => { placeRaf = 0; place(); });
  };
  if (window.ResizeObserver) {
    try {
      const ro = new ResizeObserver(placeSoon);
      ro.observe(stage);
      ro.observe(box);
    } catch (e) {}
  }
  stage.addEventListener('toggle', placeSoon, true);
  window.addEventListener('resize', placeSoon);
  placeSoon();

  const startDrag = (kind, e) => {
    // 这里不能 preventDefault：pointerdown 被取消后浏览器不再补 mousedown / click，
    // 双击复位就永远等不到 dblclick。禁选 / 禁拖拽交给 CSS 的 user-select / touch-action。
    e.stopPropagation();
    const z = ZOOM || 1;
    const st0 = stage.getBoundingClientRect();
    const baseH = st0.height / z;
    const wrapW = info.wrap.getBoundingClientRect().width / z;
    const hasSide = !!info.sideSel && !(info.shutCls && info.wrap.classList.contains(info.shutCls));
    // 跟 plFitSide 用同一条边界（给播放器留 340px），别让拖柄的夹取值和显示值差一截
    const sideMax = Math.max(PL_SIDE_MIN, Math.min(PL_SIDE_MAX, wrapW - 340));
    let side = cfg.side > 0 ? cfg.side : PL_DEF.side;
    const side0 = side;
    let h = cfg.h > 0 ? cfg.h : baseH;
    const h0 = h;
    let w = cfg.w > 0 ? cfg.w : 0;
    const w0 = w > 0 ? w : st0.width / z;
    document.body.classList.add('pl-dragging', 'pl-drag-' + kind);
    info.wrap.classList.add('pl-show');

    const move = ev => {
      const dx = (ev.clientX - e.clientX) / z;
      const dy = (ev.clientY - e.clientY) / z;
      if (kind !== 'height' && hasSide) {
        side = Math.max(PL_SIDE_MIN, Math.min(sideMax, side0 - dx));   // 往右拖 = 右侧栏变窄 = 播放器变宽
      }
      if (kind !== 'width') h = Math.max(PL_H_MIN, Math.min(PL_H_MAX, h0 + dy));
      if (kind !== 'height') w = Math.max(320, Math.min(info.wrap.clientWidth / z - 20, w0 + 2 * dx));
      plApply(info, { side, h, w: kind !== 'height' ? w : (cfg.w || 0) });
      place();
    };
    const up = () => {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', up, true);
      document.body.classList.remove('pl-dragging', 'pl-drag-width', 'pl-drag-height', 'pl-drag-both');
      cfg.side = side;
      if (kind !== 'width') cfg.h = h;      // 只拖宽度那一下，高度别被顺带钉死
      if (kind !== 'height') cfg.w = w;
      plSave(info.scope, cfg, videoKey);
      plApply(info, cfg);
      place();
      setTimeout(() => info.wrap.classList.remove('pl-show'), 800);
    };
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);
  };

  [['both', '按住对角拖：同时改播放器宽和高（双击复位）'],
   ['width', '按住左右拖：改播放器和右侧栏的宽窄（双击复位）'],
   ['height', '按住上下拖：改播放器高度（双击复位）']].forEach(([kind, title]) => {
    const g = document.createElement('div');
    g.className = 'pl-grip pl-grip-' + kind;
    g.dataset.pl = kind;
    g.title = title;
    g.addEventListener('pointerdown', ev => startDrag(kind, ev));
    g.addEventListener('dblclick', ev => {
      ev.preventDefault();
      ev.stopPropagation();
      plSave(info.scope, PL_DEF, videoKey);
      cfg.side = PL_DEF.side; cfg.h = PL_DEF.h; cfg.w = 0;
      plApply(info, PL_DEF);
      place();
      toast('播放器大小复位了');
    });
    g.addEventListener('click', ev => ev.stopPropagation());
    box.appendChild(g);
  });
  plApply(info, cfg);
  place();
  setTimeout(place, 60);
  setTimeout(place, 400);
}

// ── 详情页内嵌播放器（预览图做海报，点播放就地播放，不弹全屏层） ──
// 一个视频在「画面比例」里的身份：在线片用 code，本地片用文件路径，都没有就用标题。
function plVideoKey(v) {
  try {
    if (v && v.code) return 'c:' + v.code;
    if (v && v.sources && v.sources.length) {
      const u = v.sources[0].url || '';
      const m = u.match(/[?&]path=([^&]+)/);
      if (m) return 'p:' + decodeURIComponent(m[1]);
    }
    if (v && (v.title || v.name)) return 't:' + (v.title || v.name);
  } catch (e) {}
  return '';
}

function bindStage(v, opts) {
  opts = opts || {};
  // v501：只有这一集真正出过画面（playing）之后，它的 ended 才算数。
  // 换集/移除旧 <video> 时浏览器偶尔会补发假 ended，不能让它自动跳到下一集。
  let playedOnce = false;
  const stage = document.getElementById('stage');
  // 比例按视频隔离：把这个视频的键写到 stage 上，bindPlGrips 据此取它自己存的比例
  if (stage) stage.dataset.plKey = plVideoKey(v);
  const dv = document.getElementById('detailVideo');
  const poster = document.getElementById('stagePoster');
  const chip = document.getElementById('stageChip');
  const hint = document.getElementById('stageHint');
  const qsel = document.getElementById('detailQuality');
  if (!stage || !dv) return;
  // 每次打开 / 切换视频都按视频真实宽高比自适应播放器，不再固定 16:9 留黑边
  dv.addEventListener('loadedmetadata', () => {
    const w = dv.videoWidth, h = dv.videoHeight;
    if (!w || !h || stage.classList.contains('fs') || stage.classList.contains('pseudofs')) return;
    const ar = w / h;
    if (!isFinite(ar) || ar < 0.4 || ar > 4) return;
    stage.style.setProperty('--stage-ar', String(ar));
    stage.style.aspectRatio = '';
    stage.style.height = '';
    stage.classList.add('auto-ar');
    stage.classList.remove('pl-fit');
    try {
      const m = plArMap(), k = stage.dataset.plKey;
      if (k && m[k]) { delete m[k]; localStorage.setItem(PL_AR_KEY, JSON.stringify(m)); }
    } catch (e) {}
    plReserve(stage);
    if (typeof peekPlacer === 'function' && peekPlacer) peekPlacer();
    if (typeof plPlacer === 'function' && plPlacer) plPlacer();
  });
  const sources = v.sources || [];
  let started = false;
  // 播放画质：只由播放器自己决定（齿轮 / 全屏画质菜单），跟详情页那个「下载清晰度」下拉无关。
  // 0 = 片源列表第一档（最高）。换下载清晰度不会再跳播放。
  let playIdx = 0;
  // 音量跨片记住：在线播放和本地播放共用同一个值（localStorage），一次调好所有片子都按它来。
  let volSaved = 1, muteSaved = false;
  try {
    const raw = localStorage.getItem('plVol');
    if (raw !== null && raw !== '') { const n = Number(raw); if (isFinite(n)) volSaved = Math.max(0, Math.min(1, n)); }
    muteSaved = localStorage.getItem('plMute') === '1';
  } catch (e) {}
  dv.volume = volSaved;
  dv.muted = muteSaved;

  // 画面填充：铺满（cover，不留黑边但可能裁边）/ 适应（contain，完整但留黑边）。
  // 默认适应 —— 任何比例都完整显示，不裁切画面；想要填满可点「铺满」切过去。
  // 选择存 localStorage['plFit']，在线播放和本地播放共用一份。
  const fitBtn = document.getElementById('pcFit');
  let fitMode = 'contain';
  try { if (localStorage.getItem('plFit') === 'cover') fitMode = 'cover'; } catch (e) {}
  const applyFit = () => {
    stage.classList.toggle('fit-contain', fitMode === 'contain');
    if (fitBtn) {
      fitBtn.textContent = fitMode === 'contain' ? '适应' : '铺满';
      fitBtn.classList.toggle('on', fitMode === 'contain');
      fitBtn.title = fitMode === 'contain'
        ? '现在：适应（整幅画面都看得见，可能留黑边）· 点一下切铺满'
        : '现在：铺满（填满播放器，可能裁掉边缘）· 点一下切适应';
    }
    if (typeof plReserve === 'function') plReserve(stage);
  };
  const toggleFit = () => {
    fitMode = fitMode === 'contain' ? 'cover' : 'contain';
    try { localStorage.setItem('plFit', fitMode); } catch (e2) {}
    applyFit();
    // 拖柄 / 悬浮位置重算只是辅助：偶发异常不能把这次模式切换整个打断
    try { if (typeof peekPlacer === 'function' && peekPlacer) peekPlacer(); } catch (e3) {}
    try { if (plPlacer) plPlacer(); } catch (e4) {}
    toast(fitMode === 'contain' ? '画面：适应（完整、可能留黑边）' : '画面：铺满（填满播放器）', 2200);
  };
  applyFit();
  if (fitBtn) fitBtn.onclick = e => { e.stopPropagation(); toggleFit(); };

  // ── 连播 / 倍速 / 循环：三件都记住上次选了什么 ──
  // 连播默认开（合集就该顺着播）；循环默认关；倍速默认 1。
  let autoNext = true, loopMode = 'off', rateSaved = 1;
  try {
    autoNext = localStorage.getItem('pcAuto') !== '0';
    const lm = localStorage.getItem('pcLoop');
    if (lm === 'one' || lm === 'all' || lm === 'off') loopMode = lm;
    const r = Number(localStorage.getItem('pcRate'));
    if (isFinite(r) && r >= 0.25 && r <= 4) rateSaved = r;
  } catch (e) {}
  const PC_RATES = [1, 1.25, 1.5, 2, 0.75, 0.5];
  const rateLabel = r => (Math.abs(r - 1) < 0.001 ? '1x' : String(r).replace(/\.0+$/, '') + 'x');
  const btnAuto = document.getElementById('pcAuto');
  const btnSpeed = document.getElementById('pcSpeed');
  const btnLoop = document.getElementById('pcLoop');
  const syncTools = () => {
    if (btnAuto) {
      btnAuto.textContent = autoNext ? '连播' : '不连播';
      btnAuto.classList.toggle('on', autoNext);
      btnAuto.title = autoNext
        ? '连播：这一集播完自动接下一集（点一下关掉）'
        : '不连播：播完就停在这里（点一下打开）';
    }
    if (btnSpeed) {
      btnSpeed.textContent = rateLabel(dv.playbackRate || 1);
      btnSpeed.classList.toggle('on', Math.abs((dv.playbackRate || 1) - 1) > 0.001);
      btnSpeed.title = `播放速度 ${rateLabel(dv.playbackRate || 1)}：点一下换下一档，右键打开完整菜单`;
    }
    if (btnLoop) {
      const L = loopMode === 'one' ? '单集' : loopMode === 'all' ? '清单' : '关';
      btnLoop.textContent = L;
      btnLoop.classList.toggle('on', loopMode !== 'off');
      btnLoop.title = loopMode === 'off' ? '循环：关着（点一下：只循环这一集）'
        : loopMode === 'one' ? '循环：只重复这一集（点一下：循环整个清单）'
        : '循环：整个清单循环播（点一下：关掉）';
    }
  };
  dv.playbackRate = rateSaved;
  syncTools();
  // 上一个 / 下一个：调用方没给队列就把按钮压黑，别让人点了没反应
  const btnPrev = document.getElementById('pcPrev');
  const btnNext = document.getElementById('pcNext');
  const wireQNav = (btn, fn, tipOn, tipOff) => {
    if (!btn) return;
    const ok = typeof fn === 'function';
    btn.disabled = !ok;
    btn.classList.toggle('off', !ok);
    btn.title = ok ? tipOn : tipOff;
    btn.onclick = e => {
      e.stopPropagation();
      showUI();
      if (ok) fn();
    };
  };
  wireQNav(btnPrev, opts.onPrev, '上一个视频（合集里的前一条）', '这里没有上一个视频');
  wireQNav(btnNext, opts.onNext, '下一个视频（合集里的下一条）', '这里没有下一个视频');
  if (btnAuto) btnAuto.onclick = e => {
    e.stopPropagation();
    autoNext = !autoNext;
    try { localStorage.setItem('pcAuto', autoNext ? '1' : '0'); } catch (e2) {}
    syncTools();
    // 通知清单栏那颗连播开关跟着变（两处共用同一份状态）
    document.dispatchEvent(new CustomEvent('pcautochange', { detail: autoNext }));
    toast(autoNext ? '连播打开：播完接着下一集' : '连播关掉：播完就停', 2000);
  };
  if (btnSpeed) {
    btnSpeed.onclick = e => {
      e.stopPropagation();
      const cur = dv.playbackRate || 1;
      const i = PC_RATES.findIndex(r => Math.abs(r - cur) < 0.001);
      const nx = PC_RATES[(i + 1 + PC_RATES.length) % PC_RATES.length];
      dv.playbackRate = nx;
      try { localStorage.setItem('pcRate', String(nx)); } catch (e2) {}
      syncTools();
      toast('播放速度 ' + rateLabel(nx), 1500);
    };
    // 右键 = 打开齿轮里那个「速度」完整菜单，不用先去点齿轮
    btnSpeed.oncontextmenu = e => {
      e.preventDefault();
      e.stopPropagation();
      syncTools();
      pcMenu.classList.remove('hidden');
      openSub('speed');
    };
  }
  if (btnLoop) btnLoop.onclick = e => {
    e.stopPropagation();
    loopMode = loopMode === 'off' ? 'one' : loopMode === 'one' ? 'all' : 'off';
    try { localStorage.setItem('pcLoop', loopMode); } catch (e2) {}
    syncTools();
    toast(loopMode === 'off' ? '循环关掉' : loopMode === 'one' ? '循环：只重复这一集' : '循环：整个清单循环播', 2000);
  };

  // 只有真正出画面才压暗海报；缓冲/还没解出帧时一律保留预览图，别让用户看黑块
  const hasFrames = () => dv.videoWidth > 0 && dv.readyState >= 2;
  const markPlaying = on => {
    stage.classList.toggle('playing', on);
    stage.classList.toggle('hasframes', hasFrames());
    poster.classList.toggle('dim', hasFrames() && !dv.paused);
    if (!dv.paused && hasFrames()) hint.textContent = '';
    else if (dv.paused && !hasFrames() && started) hint.textContent = '这一档没出画面，点一下重试或换个清晰度';
    else if (dv.paused) hint.textContent = started ? '已暂停，点一下继续' : ((v.sources || []).length ? '点中间播放' : '暂无片源');
    else hint.textContent = started ? '缓冲中…' : '点中间播放';
  };
  const syncPoster = () => {
    const live = hasFrames() && !dv.paused;
    stage.classList.toggle('hasframes', hasFrames());
    poster.classList.toggle('dim', live);
    if (live) hint.textContent = '';
  };
  dv.addEventListener('playing', () => { playedOnce = true; stage.classList.add('ready', 'loaded'); markPlaying(true); });
  dv.addEventListener('loadeddata', () => {
    stage.classList.add('ready', 'loaded');
    syncPoster();
    // 换清晰度会重建 source，playbackRate 有时被打回 1，这里补回来
    if (Math.abs((dv.playbackRate || 1) - rateSaved) > 0.001) {
      dv.playbackRate = rateSaved;
      if (typeof syncTools === 'function') syncTools();
    }
  });
  dv.addEventListener('timeupdate', syncPoster);
  dv.addEventListener('canplay', syncPoster);
  dv.addEventListener('pause', () => markPlaying(false));
  dv.addEventListener('ended', () => {
    markPlaying(false);
    if (!playedOnce) return;
    if (loopMode === 'one') {                      // 只循环这一集：原地重来
      try { dv.currentTime = 0; dv.play().catch(() => {}); } catch (e) {}
      return;
    }
    if (typeof opts.onEnded !== 'function') return;
    // 不连播也没开清单循环 → 停在这里
    if (!autoNext && loopMode !== 'all') { hint.textContent = '播完了'; return; }
    opts.onEnded({ wrap: loopMode === 'all' });    // wrap=true 时由调用方绕回第一条
  });
  dv.addEventListener('waiting', () => { syncPoster(); if (!dv.paused) hint.textContent = '缓冲中…'; });
  dv.addEventListener('error', () => {
    if (dv.videoWidth > 0 && dv.readyState >= 2) return;   // 播到一半某段烂了，别把画面撤掉
    stage.classList.remove('ready', 'loaded', 'playing', 'hasframes');
    poster.classList.remove('dim');
    hint.textContent = '片源加载失败，换个清晰度试试';
  });
  // 看门狗：直链其实没回视频（只回了占位清单/空流）时，video 既不 error 也不 playing，
  // 光标一直停在「缓冲中…」、中间那个播放按钮也不消失。12 秒还不出画面就认输并说清楚。
  let stallTimer = null;
  const armStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      if (dv.videoWidth > 0 && dv.readyState >= 2) return;
      stage.classList.remove('ready', 'loaded', 'playing', 'hasframes');
      poster.classList.remove('dim');
      hint.textContent = '这一档缓冲不出来，点一下重试或换个清晰度';
    }, 8000);
  };
  const disarmStall = () => { clearTimeout(stallTimer); stallTimer = null; };
  dv.addEventListener('playing', disarmStall);
  dv.addEventListener('loadeddata', disarmStall);
  dv.addEventListener('canplay', disarmStall);

  const play = async (idx, at) => {
    const useIdx = typeof idx === 'number' ? idx : playIdx;
    playIdx = useIdx;
    const s = (v.sources || [])[useIdx];
    if (!s) { hint.textContent = '没有可播放的片源'; return; }
    if (chip) chip.textContent = s.quality || 'HD';
    {
      const qv = document.getElementById('pcQVal');
      if (qv) qv.textContent = s.quality || '—';
    }
    started = true;
    hint.textContent = '加载中…';
    // hasframes 一定要一起清掉：换清晰度时上一档已经有画面了，不清的话新片源还在
    // 缓冲、中间那个转圈却不显示，看着就像「按钮没了」。
    stage.classList.remove('ready', 'loaded', 'hasframes');
    stage.classList.add('playing');
    armStall();
    stageHls = await attachSource(dv, s.url, stageHls);
    if (typeof at === 'number' && at > 0.5) {
      const seek = () => { try { dv.currentTime = at; } catch (_) {} dv.removeEventListener('loadedmetadata', seek); };
      dv.addEventListener('loadedmetadata', seek);
      setTimeout(seek, 1500);
    }
    // 浏览器可能因缺少用户手势拒绝自动播放：此时保留海报并提示再点一次
    setTimeout(() => {
      if (dv.paused && dv.currentTime === 0 && !hasFrames()) {
        hint.textContent = dv.error ? '片源加载失败，换个清晰度试试' : '点中间播放';
        poster.classList.remove('dim');
        stage.classList.remove('ready', 'loaded', 'hasframes');
      }
    }, 2200);
  };
  // 这个下拉只决定「下载哪一档」，改它不重载播放器（播放画质在齿轮菜单里改）。
  qsel.onchange = () => { syncDlBtn(v); };

  document.getElementById('stagePlay').onclick = () => {
    if (!dv.src && !stageHls) return play();
    if (dv.paused) dv.play().catch(() => {
      hint.textContent = dv.error ? '片源加载失败，换个清晰度试试' : '点中间播放';
    });
    else dv.pause();
  };
  // ── 画面多击：单击显隐进度条 / 双击暂停继续 / 三击全屏 ──
  // 不用原生 dblclick（会和自定义计数打架，触屏上双击还是缩放）：
  // 自己数 300ms 内的连击，停手后再统一执行对应次数的动作。
  let tapCount = 0;
  let tapTimer = null;
  let uiManualHideUntil = 0; // 手动点隐后短暂压住 mousemove 唤醒，免得手一挪条又浮出来
  stage.addEventListener('click', e => {
    // 控制条沉下去时 .pc 是 pointer-events:none：点在记忆里「铺满 / 适应」的位置
    // 会穿透到画面、只把控制条唤出来而不切模式 —— 按按钮几何位置认领这次点击。
    if (fitBtn && !stage.classList.contains('ui') && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
      const fr = fitBtn.getBoundingClientRect();
      if (fr.width > 0 && fr.height > 0 && e.clientX >= fr.left - 4 && e.clientX <= fr.right + 4 &&
          e.clientY >= fr.top - 4 && e.clientY <= fr.bottom + 4) {
        e.preventDefault(); e.stopPropagation();
        showUI();
        toggleFit();
        return;
      }
    }
    if (e.target.closest('button') || e.target.closest('.pc') || e.target.closest('.pc-menu') ||
        e.target.closest('.pc-sub') || e.target.closest('select') || e.target.closest('input')) return;
    e.preventDefault();
    tapCount += 1;
    clearTimeout(tapTimer);
    tapTimer = setTimeout(() => {
      const n = tapCount;
      tapCount = 0;
      if (n === 1) {
        // 单击 = 显隐进度条（显出来就钉住，2.6s 后不再自己沉下去）
        if (stage.classList.contains('ui')) {
          stage.classList.remove('ui');
          uiPinned = false;
          pauseUIHidden = dv.paused;   // 暂停时单击也真收起：不再靠 paused 类强制显示
          clearTimeout(uiTimer);
          uiManualHideUntil = Date.now() + 900;
        } else {
          uiPinned = true;
          showUI();
        }
      } else if (n === 2) {
        // 双击 = 暂停 / 继续
        togglePlay();
      } else if (n >= 3) {
        // 三击 = 全屏 / 退出全屏
        if (document.fullscreenElement || stage.classList.contains('pseudofs')) exitFs();
        else enterFs();
      }
    }, 300);
  });
  // 全屏：优先浏览器原生全屏（只留播放器，零杂项）；被拒绝时退回 CSS 铺满
  const fsQ = document.getElementById('fsQuality');
  const pseudoFs = on => {
    stage.classList.toggle('pseudofs', on);
    document.body.classList.toggle('fs-lock', on);
    if (on) fsQ.value = String(playIdx);
    syncFsIcon();
  };
  function syncFsIcon() {
    const b = document.getElementById('pcFs');
    if (!b) return;
    const on = !!document.fullscreenElement || stage.classList.contains('pseudofs');
    b.innerHTML = on ? IC_FS_EXIT : IC_FS;
    b.title = on ? '退出全屏' : '全屏';
  }
  // 关键：requestFullscreen 必须先于 play() 调用。
  // play() 会消耗掉这次点击的「用户激活」，之后再请求全屏会被浏览器拒绝，只能退回 CSS 铺满。
  const enterFs = () => {
    // v518：全屏只改变显示范围，不代替用户按播放。调用时正暂停/已播完就保持原样；
    // 仅当原来在播、切换全屏的途中被浏览器暂停了，才把播放接回去。
    const wasPlaying = !dv.paused;
    const kick = () => {
      if (!wasPlaying || !dv.paused || !dv.src && !stageHls) return;
      dv.play().catch(() => {});
    };
    // v517：内嵌窗口只在应用内部用 CSS 铺满，不动外壳窗口大小，也不请求桌面全屏。
    if (window.pywebview && window.pywebview.api) {
      pseudoFs(true);
      kick();
      return;
    }
    const req = stage.requestFullscreen || stage.webkitRequestFullscreen;
    if (!req) { pseudoFs(true); kick(); return; }
    let p;
    try { p = req.call(stage); } catch (_) { pseudoFs(true); kick(); return; }
    if (p && p.then) p.then(kick, () => { pseudoFs(true); kick(); });
    else kick();
  };
  // 满屏就只剩画面：工具条只在鼠标动的时候浮出来，2.2 秒不动自己沉下去
  let fsIdle = null;
  const pokeTools = () => {
    if (!stage.classList.contains('fs') && !stage.classList.contains('pseudofs')) return;
    if (dv.paused && pauseUIHidden) return;   // 暂停时单击收起了画面：全屏工具条也别跟着鼠标浮出来
    stage.classList.add('tools-on');
    clearTimeout(fsIdle);
    fsIdle = setTimeout(() => stage.classList.remove('tools-on'), 2200);
  };
  // 控制条沉下去的那一刻，鼠标底下换了个元素，浏览器会补发一次同坐标的 mousemove，
  // 于是条刚收起来又浮出来 —— 看着就是「永远不消失」。只认真动了坐标的那种。
  const realMove = fn => {
    let lx = -1, ly = -1;
    return e => {
      if (e.clientX === lx && e.clientY === ly) return;
      lx = e.clientX; ly = e.clientY;
      fn();
    };
  };
  const pokeToolsMove = realMove(pokeTools);
  // 鼠标一动就解除钉住，回到自动隐藏。这里同时记住「唤醒前条是隐着的」——
  // 点击开合要用它：条沉下去后用户挪鼠标去点画面，mousemove 已把条唤醒，
  // 单看 ui 类会把这次点击误判成「已显示→收起」，条就永远点不开了。
  const wakeUI = realMove(() => {
    if (Date.now() < uiManualHideUntil) return; // 手动点隐后的短暂抑制
    if (dv.paused && pauseUIHidden) return;     // 暂停时单击收起后，挪鼠标不自动弹回来，再点一下才显示
    uiWokeHidden = !stage.classList.contains('ui'); uiPinned = false; showUI();
  });
  stage.addEventListener('mousemove', wakeUI);
  dv.addEventListener('mousemove', wakeUI);
  stage.addEventListener('mousemove', pokeToolsMove);
  dv.addEventListener('mousemove', pokeToolsMove);
  const exitFs = () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    pseudoFs(false);
  };
  // 原生 dblclick 全屏已移除：全屏改由画面三击触发（见上面的连击计数）。
  const fsExitBtn = document.getElementById('fsExit');
  if (fsExitBtn) fsExitBtn.onclick = exitFs;
  fsQ.onchange = () => {
    const i = Number(fsQ.value) || 0;
    play(i, dv.currentTime);
  };
  document.addEventListener('fullscreenchange', () => {
    const on = document.fullscreenElement === stage;
    stage.classList.toggle('fs', on);
    if (on) pseudoFs(false);
    fsQ.value = String(playIdx);
    syncFsIcon();
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (document.fullscreenElement) exitFs();
    else if (stage.classList.contains('pseudofs')) exitFs();
  });
  // ── 仿原站播放器：进度条、时间、音量、画质 / 速度菜单、全屏 ──
  const pc = document.getElementById('pcWrap');
  const pcPlay = document.getElementById('pcPlay');
  const pcProg = document.getElementById('pcProg');
  const pcBuf = document.getElementById('pcBuf');
  const pcCur = document.getElementById('pcCur');
  const pcTime = document.getElementById('pcTime');
  const pcMute = document.getElementById('pcMute');
  const pcVol = document.getElementById('pcVol');
  const pcVolv = document.getElementById('pcVolv');
  const pcVolV = document.getElementById('pcVolV');
  const pcVolVNum = document.getElementById('pcVolVNum');
  let volvTimer = 0;
  const pcGear = document.getElementById('pcGear');
  const pcFs = document.getElementById('pcFs');
  const pcMenu = document.getElementById('pcMenu');
  const pcSub = document.getElementById('pcSub');
  const pcQVal = document.getElementById('pcQVal');
  const pcSVal = document.getElementById('pcSVal');

  const fmt = t => {
    if (!isFinite(t) || t < 0) t = 0;
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = Math.floor(t % 60);
    const p2 = n => String(n).padStart(2, '0');
    return (h ? h + ':' + p2(m) : String(m)) + ':' + p2(s);
  };
  const setTime = () => {
    pcTime.textContent = fmt(dv.currentTime) + ' / ' + fmt(dv.duration);
    const d = dv.duration || 0;
    pcCur.style.width = (d ? (dv.currentTime / d) * 100 : 0) + '%';
    let buf = 0;
    try { if (dv.buffered.length) buf = dv.buffered.end(dv.buffered.length - 1); } catch (_) {}
    pcBuf.style.width = (d ? Math.min(100, (buf / d) * 100) : 0) + '%';
  };
  ['timeupdate', 'progress', 'durationchange', 'loadedmetadata', 'seeking', 'seeked'].forEach(t => dv.addEventListener(t, setTime));

  let uiTimer = null;
  // v518：全屏自动切到下一集时，第一次 play 事件只起播，不点亮控制条。
  // 之后用户移动鼠标、点击画面、暂停或手动播放都会回到正常的 showUI 流程。
  let quietUiStart = !!opts.quietStart;
  let uiHold = 0;
  let uiPinned = false;   // 画面单击把控制条钉住：此时不自动隐藏，再单击画面才收
  let pauseUIHidden = false; // 暂停时被单击收起：挪鼠标 / 离开画面都不自动弹出，再单击画面才显示
  let uiWokeHidden = false; // 这条是不是刚从「隐藏」被 mousemove 唤醒的：是的话下一次点击=展开（用户想看条），不是=收起
  // 指针压在控制条上（拖进度、调音量）时先别沉下去，但最多也就保 6 秒：
  // 手停在那儿看片不动，条同样要自己收起来，不能一直霸着画面。
  const hideUI = () => {
    if (uiPinned) return;
    const bar = document.getElementById('pcWrap');
    if (bar && bar.matches(':hover') && Date.now() < uiHold) {
      uiTimer = setTimeout(hideUI, 1200);
      return;
    }
    stage.classList.remove('ui');
  };
  const showUI = () => {
    quietUiStart = false;
    pauseUIHidden = false;
    stage.classList.add('ui');
    clearTimeout(uiTimer);
    if (dv.paused) return;
    uiHold = Date.now() + 6000;
    uiTimer = setTimeout(hideUI, 2600);
  };
  dv.addEventListener('play', () => {
    uiPinned = false;   // 播放恢复后控制条回归自动隐藏
    pcPlay.innerHTML = IC_PAUSE;
    stage.classList.add('playing');
    stage.classList.remove('paused');
    if (quietUiStart) {
      quietUiStart = false;
      clearTimeout(uiTimer);
      stage.classList.remove('ui');
    } else {
      showUI();
    }
  });
  dv.addEventListener('pause', () => {
    pcPlay.innerHTML = IC_PLAY;
    pauseUIHidden = false;   // 每次暂停先亮出控制条，想看干净的再单击画面收起
    stage.classList.add('paused', 'ui');
    clearTimeout(uiTimer);
  });
  dv.addEventListener('volumechange', () => {
    const volNow = dv.muted ? 0 : dv.volume;
    pcVol.value = String(volNow);
    pcMute.innerHTML = (dv.muted || dv.volume === 0) ? IC_MUTE : (dv.volume < 0.5 ? IC_VOL_HALF : IC_VOL);
    // 竖向那根跟横向同步；改音量时把它亮一下，松手一会儿再收起来
    if (pcVolV) {
      pcVolV.value = String(volNow);
      if (pcVolVNum) pcVolVNum.textContent = String(Math.round(volNow * 100));
      if (pcVolv) {
        pcVolv.classList.add('on');
        clearTimeout(volvTimer);
        volvTimer = setTimeout(() => { if (pcVolv) pcVolv.classList.remove('on'); }, 1500);
      }
    }
    // 调一次记一次：下一部片（在线 / 本地都算）直接从这个音量起
    try {
      localStorage.setItem('plVol', String(Math.round(dv.volume * 100) / 100));
      localStorage.setItem('plMute', dv.muted ? '1' : '0');
    } catch (e) {}
  });
  stage.addEventListener('mousemove', wakeUI);
  stage.addEventListener('mouseleave', () => { if (dv.paused) { if (!pauseUIHidden) stage.classList.add('ui'); } else stage.classList.remove('ui'); });

  const togglePlay = () => {
    if (!dv.src && !stageHls) return play();
    if (dv.paused) { quietUiStart = false; dv.play().catch(() => {}); }
    else dv.pause();
  };
  pcPlay.onclick = e => { e.stopPropagation(); togglePlay(); };
  const pcJPause = document.getElementById('pcJPause');
  if (pcJPause) {
    pcJPause.onclick = e => { e.stopPropagation(); togglePlay(); };
    dv.addEventListener('play', () => { pcJPause.innerHTML = IC_PAUSE; });
    dv.addEventListener('pause', () => { pcJPause.innerHTML = IC_PLAY; });
  }
  stage.querySelectorAll('[data-pc]').forEach(b => b.onclick = e => {
    e.stopPropagation();
    const k = b.dataset.pc;
    if (k === 'back10') dv.currentTime = Math.max(0, dv.currentTime - 10);
    if (k === 'fwd10') dv.currentTime = Math.min(dv.duration || 1e9, dv.currentTime + 10);
    showUI();
  });
  // 点时间显示直接输入时间跳转：00:00 / 00:00 点一下变成输入框，
  // 认 mm:ss / h:mm:ss / 纯秒数，Enter 跳、Esc 取消、失焦还原。
  const pcTimeEl = document.getElementById('pcTime');
  const parseClock = s => {
    s = String(s || '').trim();
    if (!s) return NaN;
    if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
    const m = s.match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:\.(\d+))?$/);
    if (!m) return NaN;
    return (Number(m[1]) || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + (Number(m[4] ? '0.' + m[4] : '0'));
  };
  const fmtClock = v => {
    v = Math.max(0, Math.floor(v));
    const h = Math.floor(v / 3600), m = Math.floor((v % 3600) / 60), s = v % 60;
    const two = n => String(n).padStart(2, '0');
    return h ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
  };
  if (pcTimeEl) pcTimeEl.onclick = e => {
    e.stopPropagation();
    if (pcTimeEl.tagName === 'INPUT' || !dv.duration) return;
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'pc-time pc-time-edit';
    inp.value = fmtClock(dv.currentTime);
    inp.title = '输入时间跳转：mm:ss / h:mm:ss / 秒数；Enter 跳转，Esc 取消';
    pcTimeEl.replaceWith(inp);
    inp.focus(); inp.select();
    const restore = () => inp.replaceWith(pcTimeEl);
    inp.onkeydown = ev => {
      ev.stopPropagation();
      if (ev.key === 'Enter') {
        ev.preventDefault();
        const v = parseClock(inp.value);
        if (isFinite(v)) { dv.currentTime = Math.min(dv.duration, Math.max(0, v)); showUI(); }
        else hint.textContent = '没认出来，格式是 mm:ss 或 h:mm:ss';
        restore();
      }
      if (ev.key === 'Escape') { ev.preventDefault(); restore(); }
    };
    inp.onblur = restore;
  };

  // 时间跳跃：六个按钮各自可自定义秒数（双击/右键改步长，存 localStorage）
  const jumpBtns = () => [...stage.querySelectorAll('[data-jump-i]')];
  const refreshJumpBtns = () => jumpBtns().forEach(b => {
    const i = Number(b.dataset.jumpI);
    b.textContent = jumpLabel(i);
    b.title = jumpTitle(i);
  });
  const pje = stage.querySelector('#pcJumpEdit');
  const pjeSec = stage.querySelector('#pjeSec');
  const pjeTitle = stage.querySelector('#pjeTitle');
  let editingJump = -1;
  const openJumpEdit = i => {
    editingJump = i;
    pjeTitle.textContent = '自定义' + (i < 3 ? '后退' : '前进') + ' ' + fmtStep(jumpSteps[i]) + ' 的步长';
    pjeSec.value = jumpSteps[i];
    pje.classList.remove('hidden');
    pjeSec.focus(); pjeSec.select();
  };
  const closeJumpEdit = () => { if (pje) { pje.classList.add('hidden'); } editingJump = -1; };
  const applyJumpEdit = () => {
    if (editingJump < 0) return;
    const n = parseInt(pjeSec.value, 10);
    if (!isFinite(n) || n < 1 || n > 86400) { toast('秒数要在 1~86400 之间'); return; }
    jumpSteps[editingJump] = n;
    try { localStorage.setItem(JUMP_KEY, JSON.stringify(jumpSteps)); } catch (_) {}
    refreshJumpBtns();
    closeJumpEdit();
    toast('已把' + (editingJump < 3 ? '后退' : '前进') + '按钮改成 ' + fmtStep(n));
  };
  stage.querySelector('#pjeOk').onclick = e => { e.stopPropagation(); applyJumpEdit(); };
  stage.querySelector('#pjeCancel').onclick = e => { e.stopPropagation(); closeJumpEdit(); };
  pjeSec.onkeydown = e => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); applyJumpEdit(); }
    if (e.key === 'Escape') { e.preventDefault(); closeJumpEdit(); }
  };
  stage.querySelectorAll('#pjePresets button').forEach(b => b.onclick = e => {
    e.stopPropagation(); pjeSec.value = b.dataset.sec;
  });
  stage.querySelectorAll('[data-jump-i]').forEach(b => {
    const i = Number(b.dataset.jumpI);
    b.onclick = e => {
      e.stopPropagation();
      if (!pje.classList.contains('hidden')) { closeJumpEdit(); return; }
      const end = dv.duration || 1e9;
      dv.currentTime = Math.min(end, Math.max(0, dv.currentTime + jumpStepValue(i)));
      showUI();
    };
    // 自定义秒数只认右键单击：左键单击、双击都只做跳转（双击那两下会被 onclick 吃掉，不会误开面板）
    b.ondblclick = e => { e.preventDefault(); e.stopPropagation(); };
    b.oncontextmenu = e => { e.preventDefault(); e.stopPropagation(); openJumpEdit(i); };
  });
  refreshJumpBtns();

  // 进度条：点一下或按住拖都能跳
  let dragging = false;
  const seekTo = clientX => {
    const r = pcProg.getBoundingClientRect();
    const p = Math.min(1, Math.max(0, (clientX - r.left) / (r.width || 1)));
    if (dv.duration) dv.currentTime = p * dv.duration;
    pcCur.style.width = (p * 100) + '%';
  };
  pcProg.addEventListener('pointerdown', e => {
    dragging = true;
    try { pcProg.setPointerCapture(e.pointerId); } catch (_) {}
    seekTo(e.clientX);
    e.stopPropagation();
  });
  pcProg.addEventListener('pointermove', e => { if (dragging) seekTo(e.clientX); });
  pcProg.addEventListener('pointerup', e => {
    dragging = false;
    try { pcProg.releasePointerCapture(e.pointerId); } catch (_) {}
  });

  // 进度条也能滚：鼠标停在条上滚滚轮，小幅前进 / 后退（±5 秒，按住 Shift 是 ±30 秒）
  pcProg.addEventListener('wheel', e => {
    if (e.ctrlKey) return;                   // Ctrl+滚轮留给整页缩放
    if (!dv.duration) return;
    e.preventDefault();
    e.stopPropagation();
    const stepSec = e.shiftKey ? 30 : 5;
    const dir = e.deltaY < 0 ? 1 : -1;
    dv.currentTime = Math.max(0, Math.min(dv.duration, dv.currentTime + dir * stepSec));
    setTime();
  }, { passive: false });

  // 音量图标上滚轮：上下滚就能调音量，不用先点开
  const volWrap = document.getElementById('pcVolWrap');
  const bumpVol = (dir, step) => {
    if (dv.muted && dir > 0) dv.muted = false;      // 静音时往上滚 = 解除静音
    const nx = Math.max(0, Math.min(1, Math.round((dv.volume + dir * step) * 100) / 100));
    dv.volume = nx;
    if (nx > 0 && dv.muted) dv.muted = false;
    if (nx === 0) dv.muted = true;
  };
  if (volWrap) {
    volWrap.addEventListener('wheel', e => {
      if (e.ctrlKey) return;                        // Ctrl+滚轮留给整页缩放
      e.preventDefault();
      e.stopPropagation();
      bumpVol(e.deltaY < 0 ? 1 : -1, e.shiftKey ? 0.01 : 0.04);
      showUI();
    }, { passive: false });
    volWrap.title = '音量：滚轮上下滚，或点一下静音';
  }
  pcMute.onclick = e => { e.stopPropagation(); dv.muted = !dv.muted; };
  pcVol.oninput = () => { dv.volume = Number(pcVol.value); dv.muted = dv.volume === 0; };
  pcVol.onclick = e => e.stopPropagation();
  // 竖向音量条：窄播放器里横向那条会被容器查询藏掉，这根顶上
  if (pcVolV) {
    pcVolV.oninput = () => { dv.volume = Number(pcVolV.value); dv.muted = dv.volume === 0; };
    pcVolV.onclick = e => e.stopPropagation();
    pcVolV.onpointerdown = e => e.stopPropagation();
    pcVolV.value = String(dv.muted ? 0 : dv.volume);
    if (pcVolVNum) pcVolVNum.textContent = String(Math.round((dv.muted ? 0 : dv.volume) * 100));
  }
  if (pcVolv) {
    pcVolv.addEventListener('click', e => e.stopPropagation());
    // 拖竖条时别让它中途收回去
    pcVolv.addEventListener('pointerenter', () => pcVolv.classList.add('on'));
    pcVolv.addEventListener('pointerleave', () => {
      if (!pcVolV || document.activeElement !== pcVolV) {
        clearTimeout(volvTimer);
        volvTimer = setTimeout(() => { if (pcVolv) pcVolv.classList.remove('on'); }, 500);
      }
    });
  }

  // 齿轮：画质 / 速度，二级菜单，仿原站那套
  const speeds = [['0.5', '0.5x'], ['0.75', '0.75x'], ['1', '正常'], ['1.25', '1.25x'], ['1.5', '1.5x'], ['2', '2x']];
  const closeMenus = () => { pcMenu.classList.add('hidden'); pcSub.classList.add('hidden'); };
  const openSub = kind => {
    pcSub.innerHTML = `<div class="pc-sub-t">${kind === 'quality' ? '画质' : '速度'}</div>` +
      (kind === 'quality'
        ? (v.sources || []).map((s, i) => `<button data-q="${i}" class="${String(i) === String(playIdx) ? 'on' : ''}">${esc(s.quality)}</button>`).join('')
        : speeds.map(([val, label]) => `<button data-sp="${val}" class="${Number(val) === dv.playbackRate ? 'on' : ''}">${label}</button>`).join(''));
    pcSub.classList.remove('hidden');
    pcSub.querySelectorAll('[data-q]').forEach(b => b.onclick = ev => {
      ev.stopPropagation();
      const i = Number(b.dataset.q);
      fsQ.value = String(i);
      pcQVal.textContent = (v.sources[i] || {}).quality || '—';
      closeMenus();
      play(i, dv.currentTime);
    });
    pcSub.querySelectorAll('[data-sp]').forEach(b => b.onclick = ev => {
      ev.stopPropagation();
      dv.playbackRate = Number(b.dataset.sp);
      pcSVal.textContent = (speeds.find(x => x[0] === b.dataset.sp) || [1, '正常'])[1];
      try { localStorage.setItem('pcRate', String(Number(b.dataset.sp))); } catch (e2) {}
      if (typeof syncTools === 'function') syncTools();
      closeMenus();
    });
  };
  pcGear.onclick = e => {
    e.stopPropagation();
    if (!pcMenu.classList.contains('hidden')) return closeMenus();
    pcMenu.classList.remove('hidden');
    pcSub.classList.add('hidden');
  };
  pcMenu.querySelectorAll('.pc-mi').forEach(mi => mi.onclick = e => { e.stopPropagation(); openSub(mi.dataset.act); });
  pcQVal.textContent = (sources[playIdx] || sources[0] || {}).quality || '—';
  pcFs.onclick = e => {
    e.stopPropagation();
    if (document.fullscreenElement || stage.classList.contains('pseudofs')) exitFs();
    else enterFs();
    syncFsIcon();
  };
  document.addEventListener('click', e => {
    if (!stage.isConnected) return;
    if (!e.target.closest('#pcMenu') && !e.target.closest('#pcSub') && !e.target.closest('#pcGear')) closeMenus();
    if (!e.target.closest('#pcJumpEdit') && !e.target.closest('[data-jump-i]')) closeJumpEdit();
  });

  // 键盘：空格播放/暂停、←→ 5 秒、↑↓ 音量（全屏里也能用）
  const keyHandler = e => {
    if (!stage.isConnected) { document.removeEventListener('keydown', keyHandler); return; }
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.code === 'Space' || e.key === ' ') { e.preventDefault(); togglePlay(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); dv.currentTime = Math.max(0, dv.currentTime - 5); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); dv.currentTime = Math.min(dv.duration || 1e9, dv.currentTime + 5); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); dv.volume = Math.min(1, dv.volume + 0.1); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); dv.volume = Math.max(0, dv.volume - 0.1); }
    showUI();
  };
  document.addEventListener('keydown', keyHandler);

  markPlaying(false);
  ['pointerenter', 'transitionend'].forEach(t => stage.addEventListener(t, () => plReserve(stage)));
  if (window.ResizeObserver) {
    try { new ResizeObserver(() => plReserve(stage)).observe(stage); } catch (e) {}
  }
  if (!v.sources || !v.sources.length) {
    hint.textContent = '暂无片源';
    if (chip) chip.textContent = '无源';
  }
  bindPlGrips(stage);        // 窗口式缩放：三个拖柄 + 记住上次的大小
  // 把「按第几档起播」交给调用方：从第一集播放 / 播完自动下一集都要用
  return { play: (idx) => play(idx), el: stage, idx: () => playIdx,
           enterFs: () => enterFs(), exitFs: () => exitFs() };
}

async function startPlayer(v) {
  if (!v.sources || !v.sources.length) { view.insertAdjacentHTML('beforeend', `<div class="empty">没有可用的播放地址</div>`); return; }
  player.classList.remove('hidden');
  document.getElementById('playerTitle').textContent = v.title;
  document.getElementById('downloadBtn').style.display = v.local ? 'none' : '';
  const seen = new Set(), list = [];
  for (const s of v.sources) {
    if (!s.url.includes('.m3u8')) { list.push(s); continue; }
    if (seen.has('hls')) continue;
    seen.add('hls');
    list.unshift({ quality: s.quality || 'HLS', url: s.url });
  }
  v.sources = list.length ? list : v.sources;
  qualitySelect.innerHTML = v.sources.map((s,i) => `<option value="${i}">${esc(s.quality)}</option>`).join('');
  const prefer = new URLSearchParams(location.search).get('q');
  let idx = 0;
  if (prefer) {
    const hit = v.sources.findIndex(s => s.quality.replace(/\D/g, '') === prefer);
    if (hit >= 0) idx = hit;
  }
  qualitySelect.value = String(idx);
  qualitySelect.onchange = () => loadSource(v.sources[qualitySelect.value].url);
  loadSource(v.sources[idx].url);
}
document.getElementById('closePlayer').onclick = () => { if (hls) { hls.destroy(); hls = null; } videoEl.pause(); videoEl.removeAttribute('src'); videoEl.load(); player.classList.add('hidden'); };
document.getElementById('downloadBtn').onclick = async () => {
  const v = state.current;
  if (!v) return;
  const s = v.sources[qualitySelect.value];
  const r = await api('/api/download', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({url:s.url,title:v.title,quality:s.quality,code:v.code,cover:v.cover,author:v.artist,genre:v.genre,tags:v.tags || [],playlist_title:v.playlist_title || '',playlist_id:v.playlist_id || ''}) });
  document.getElementById('downloadBtn').textContent = r.duplicate ? '已在下载库，跳过 ✓' : '已加入下载 ✓';
  setTimeout(() => document.getElementById('downloadBtn').textContent = '下载当前清晰度', 2000);
};

// ── 自定义站点（🌐 侧栏入口 + 站点管理 + 站内浏览 + 播放/弹幕/评论）──
function csiteHost(u) { try { return new URL(u).host; } catch (e) { return u; } }
function isBili(u) { return u.includes('bilibili.com'); }
function fmtDur(s) {
  s = Number(s) || 0;
  const m = Math.floor(s / 60), r = Math.floor(s % 60);
  return m + ':' + String(r).padStart(2, '0');
}
function renderCustomNav() {
  const box = document.getElementById('customNav');
  if (!box) return;
  const list = (state.settings && state.settings.custom_sites) || [];
  box.innerHTML = list.map(u => `<button data-csite="${esc(u)}" title="${esc(u)}">🌐 ${esc(csiteHost(u))}</button>`).join('');
  box.querySelectorAll('button').forEach(b => b.onclick = () => showCustomSite(b.dataset.csite));
}
async function showSites() {
  pushView('sites');
  const v = document.getElementById('view');
  const st = state.settings || {};
  const bases = st.bases || [];
  const cur = st.base || '';
  const cust = st.custom_sites || [];
  const row = (u, custom) => `
    <div class="site-row" data-u="${esc(u)}">
      <div class="site-name">${custom ? '🌐 ' : ''}${esc(csiteHost(u))}</div>
      ${u === cur ? '<span class="badge b-on">使用中</span>' : ''}
      ${u !== cur ? `<button class="mini b-switch">切换到这个</button>` : ''}
      ${custom ? `<button class="mini warn b-del">删除</button>` : ''}
    </div>`;
  v.innerHTML = `
    <div class="page-head"><h2>🌐 站点</h2></div>
    <div class="site-list">${bases.map(u => row(u, false)).join('')}${cust.map(u => row(u, true)).join('')}</div>
    <div class="site-add">
      <input id="siteUrl" type="text" placeholder="https://www.bilibili.com/">
      <button id="siteAddBtn" class="btn">添加站点</button>
    </div>
    <p class="site-tip">加站后侧栏出现 🌐 入口；把该站的频道 / 用户 / 合集页地址粘进站点页就能列出片单。支持 yt-dlp 认的站（B站、YouTube 等）；B站空间额外支持 ▶ 播放 / 🌀 弹幕 / 💬 评论。</p>`;
  v.querySelectorAll('.b-switch').forEach(b => b.onclick = async () => {
    const u = b.closest('.site-row').dataset.u;
    await api('/api/settings', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ base: u }) });
    toast('已切换到 ' + csiteHost(u));
    loadSettings().then(() => showSites());
  });
  v.querySelectorAll('.b-del').forEach(b => b.onclick = async () => {
    const u = b.closest('.site-row').dataset.u;
    await api('/api/settings', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ del_site: u }) });
    toast('已删除 ' + csiteHost(u));
    loadSettings().then(() => showSites());
  });
  document.getElementById('siteAddBtn').onclick = async () => {
    const inp = document.getElementById('siteUrl');
    const u = inp.value.trim();
    if (!u) return;
    try {
      await api('/api/settings', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ add_site: u }) });
      toast('已添加 ' + csiteHost(u));
      inp.value = '';
      loadSettings().then(() => showSites());
    } catch (e) { toast('添加失败：' + e.message); }
  };
}
async function showCustomSite(url) {
  pushView('csite');
  const v = document.getElementById('view');
  const host = csiteHost(url);
  const bili = isBili(url);
  const badge = bili ? '支持：浏览 / 播放 / 下载 / 🌀 弹幕 / 💬 评论' : '支持：浏览 / 播放 / 下载';
  v.innerHTML = `
    <div class="page-head"><h2>🌐 ${esc(host)}</h2><span class="badge">${esc(badge)}</span></div>
    ${bili ? '<div class="cs-toggles"><button id="dmToggle" class="mini">🌀 弹幕</button><button id="cmToggle" class="mini">💬 评论</button></div>' : ''}
    <div class="site-add">
      <input id="csUrl" type="text" placeholder="${bili ? '粘贴 UP 主空间地址（space.bilibili.com/数字）' : '粘贴该站频道 / 用户 / 合集页地址'}">
      <button id="csListBtn" class="btn">列出内容</button>
    </div>
    <div id="csResult"></div>`;
  if (bili) {
    let dmOn = true, cmOn = true;
    try { dmOn = localStorage.getItem('csDmOn') !== '0'; cmOn = localStorage.getItem('csCmOn') !== '0'; } catch (e) {}
    const dt = document.getElementById('dmToggle'), ct = document.getElementById('cmToggle');
    const sync = () => { dt.classList.toggle('off', !dmOn); ct.classList.toggle('off', !cmOn); };
    sync();
    dt.onclick = () => { dmOn = !dmOn; try { localStorage.setItem('csDmOn', dmOn ? '1' : '0'); } catch (e) {} sync(); };
    ct.onclick = () => { cmOn = !cmOn; try { localStorage.setItem('csCmOn', cmOn ? '1' : '0'); } catch (e) {} sync(); };
  }
  const run = async () => {
    const u = document.getElementById('csUrl').value.trim();
    const box = document.getElementById('csResult');
    if (!u) return;
    box.innerHTML = '<p class="cs-empty">正在列出…</p>';
    try {
      const list = await api('/api/site-list?url=' + encodeURIComponent(u));
      if (!list.length) { box.innerHTML = '<p class="cs-empty">这个地址没有列出任何内容，换个频道 / 用户 / 合集页试试。</p>'; return; }
      box.innerHTML = `<div class="cs-bulk"><button class="btn" id="csDlAllBtn">📥 全部下载（${list.length} 集）</button><span class="hint" id="csBulkTip"></span></div><div class="cs-grid">` + list.map(it => `
        <div class="cs-tile" data-url="${esc(it.url || '')}" data-title="${esc(it.title || '')}">
          <div class="cs-thumb">${it.thumbnail ? `<img loading="lazy" src="${esc(imgSrc(it.thumbnail))}">` : ''}<span class="cs-dur">${it.duration ? esc(fmtDur(it.duration)) : ''}</span></div>
          <div class="cs-title" title="${esc(it.title || '')}">${esc(it.title || '')}</div>
          <div class="cs-ops"><button class="mini b-play">▶ 播放</button><button class="mini b-dl">📥 下载</button></div>
        </div>`).join('') + '</div>';
      box.querySelectorAll('.cs-tile').forEach(tile => {
        tile.querySelector('.b-play').onclick = () => openCustomVideo({ url: tile.dataset.url, title: tile.dataset.title }, url);
        tile.querySelector('.b-dl').onclick = async () => {
          try {
            const it = list.find(x => (x.url || '') === tile.dataset.url) || {};
            await api('/api/download', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ url: tile.dataset.url, title: tile.dataset.title, cover: it.thumbnail || it.cover || '', mode: 'ytdlp', referer: url, author: it.album || it.uploader || '', album: it.album || '', playlist_id: it.playlist_id || '', playlist_title: it.playlist_title || it.album || '' }) });
            toast('已排进队列');
          } catch (e) { toast('下载失败：' + e.message); }
        };
      });
      const allBtn = document.getElementById('csDlAllBtn'), tip = document.getElementById('csBulkTip');
      allBtn.onclick = async () => {
        allBtn.disabled = true;
        let idx = 0, ok = 0, bad = 0;
        const worker = async () => {
          while (idx < list.length) {
            const it = list[idx++];
            try {
              await api('/api/download', { method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({ url: it.url, title: it.title, cover: it.thumbnail || it.cover || '', mode: 'ytdlp', referer: url,
                                      author: it.album || it.uploader || '', album: it.album || '',
                                      playlist_id: it.playlist_id || '', playlist_title: it.playlist_title || it.album || '' }) });
              ok++;
            } catch (e) { bad++; }
            tip.textContent = `已排 ${ok + bad}/${list.length}${bad ? '（失败 ' + bad + '）' : ''}`;
          }
        };
        await Promise.all([worker(), worker(), worker()]);
        allBtn.disabled = false;
        tip.textContent = `完成：已排 ${ok} 集${bad ? '，失败 ' + bad : ''}`;
        toast(`已排进队列 ${ok} 集${bad ? '，失败 ' + bad : ''}`);
      };
    } catch (e) { box.innerHTML = '<p class="cs-err">列出失败：' + esc(e.message) + '</p>'; }
  };
  document.getElementById('csListBtn').onclick = run;
  document.getElementById('csUrl').onkeydown = e => { if (e.key === 'Enter') run(); };
}
async function openCustomVideo(item, site) {
  const v = document.getElementById('view');
  const mySeq = viewSeq;
  v.innerHTML = '<p class="cs-empty">解析中…</p>';
  let meta;
  try { meta = await api('/api/resolve?url=' + encodeURIComponent(item.url)); }
  catch (e) {
    if (mySeq !== viewSeq) return;
    v.innerHTML = '<p class="cs-err">解析失败：' + esc(e.message) + '</p>'; return;
  }
  if (mySeq !== viewSeq) return;
  const formats = meta.formats || [];
  const combined = formats.find(f => f.vcodec && f.vcodec !== 'none' && f.acodec && f.acodec !== 'none');
  const vonly = formats.filter(f => f.vcodec && f.vcodec !== 'none' && (!f.acodec || f.acodec === 'none'));
  const aonly = formats.filter(f => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'));
  let src, isMux = false, br = 2000000;
  if (combined) {
    src = '/api/media?url=' + encodeURIComponent(combined.url) + '&referer=' + encodeURIComponent(site);
  } else if (vonly.length && aonly.length) {
    const vf = vonly[0], af = aonly.slice().sort((a, b) => (b.abr || 0) - (a.abr || 0))[0];
    const fs = vf.filesize || vf.filesize_approx || 0;
    if (fs && meta.duration) br = Math.round(fs / meta.duration);
    if (!br || br < 50000) br = 2000000;
    src = '/api/stream-mux?v=' + encodeURIComponent(vf.url) + '&a=' + encodeURIComponent(af.url) + '&ref=' + encodeURIComponent(site) + '&br=' + br;
    isMux = true;
  } else if (formats.length) {
    src = '/api/media?url=' + encodeURIComponent(formats[0].url) + '&referer=' + encodeURIComponent(site);
  } else {
    v.innerHTML = '<p class="cs-err">这一档播不出来，没有可用的流。</p>'; return;
  }
  const bili = isBili(site);
  pushView('csview');
  v.innerHTML = `
    <div class="stage-wrap">
      ${stageHtml({ sources: [{ quality: '自动', url: src }], cover: meta.thumbnail || '', title: meta.title || item.title, closeable: true })}
      <select id="detailQuality" hidden><option value="0">自动</option></select>
      <div class="watch-title">${esc(meta.title || item.title || '')}</div>
      <div class="byline">${esc(meta.uploader || '')}${meta.duration ? ' · ' + fmtDur(meta.duration) : ''}${isMux ? ' · 音视频混合流' : ''}</div>
      ${bili && meta.cid ? '<div id="csDmWrap" class="cs-extra"><h3>🌀 弹幕</h3><div id="dmList"></div></div>' : ''}
      ${bili && meta.aid ? '<div id="csCmWrap" class="cs-extra"><h3>💬 评论</h3><div id="cmList">加载中…</div></div>' : ''}
    </div>`;
  const video = document.getElementById('detailVideo');
  bindStage({ title: meta.title || item.title || '', sources: [{ quality: '自动', url: src }] });
  const dmLayer = document.getElementById('dmLayer');
  const dmBtnEl = document.getElementById('pcDm');
  if (dmLayer) dmLayer.style.display = bili && meta.cid ? '' : 'none';
  if (dmBtnEl) dmBtnEl.hidden = !(bili && meta.cid);
  video.src = src;
  video.play().catch(() => {});
  let dmData = null, dmOn = true;
  try { dmOn = localStorage.getItem('dmOn') !== '0'; } catch (e) {}
  if (bili && meta.cid) {
    const dmBtn = document.getElementById('pcDm');
    if (dmBtn) {
      const syncDm = () => dmBtn.textContent = dmOn ? '💬 弹幕开' : '💬 弹幕关';
      syncDm();
      dmBtn.onclick = () => { dmOn = !dmOn; try { localStorage.setItem('dmOn', dmOn ? '1' : '0'); } catch (e) {} syncDm(); };
    }
    api('/api/danmaku?cid=' + meta.cid).then(list => { dmData = list; }).catch(() => { dmData = []; });
  }
  if (bili && meta.aid) {
    api('/api/bili-comments?oid=' + meta.aid).then(list => {
      const box = document.getElementById('cmList');
      if (!box) return;
      box.innerHTML = list.length ? list.map(c => `
        <div class="cm-row">
          <div class="cm-ava">${esc((c.name || '?')[0].toUpperCase())}</div>
          <div class="cm-body">
            <div class="cm-head"><span class="cm-name">${esc(c.name)}</span><span class="cm-meta">👍 ${c.like || 0} · ${new Date((c.ctime || 0) * 1000).toLocaleString()}</span></div>
            <div class="cm-text">${esc(c.text)}</div>
          </div>
        </div>`).join('') : '<p class="cs-empty">暂无评论。</p>';
    }).catch(e => { const box = document.getElementById('cmList'); if (box) box.innerHTML = '<p class="cs-err">评论加载失败：' + esc(e.message) + '</p>'; });
  }
  const dmColors = ['#ffffff', '#ff6b6b', '#ffd93d', '#6bcbef', '#95ef4c'];
  const dmSizes = [18, 22, 26, 28];
  const spawnDm = d => {
    const layer = document.querySelector('.dm-layer');
    if (!layer) return;
    const span = document.createElement('span');
    span.className = 'dm';
    span.textContent = d.text;
    span.style.color = d.color || dmColors[Math.floor(Math.random() * dmColors.length)];
    span.style.fontSize = dmSizes[Math.floor(Math.random() * dmSizes.length)] + 'px';
    span.style.animationDuration = (d.mode === 4 || d.mode === 5 ? 4 : 8) + 's';
    span.style.animationName = d.mode === 5 ? 'dmTop' : d.mode === 4 ? 'dmBottom' : 'dmRoll';
    span.style.top = d.mode === 5 ? '8px' : d.mode === 4 ? 'calc(100% - 36px)' : Math.floor(Math.random() * 70 + 5) + '%';
    span.addEventListener('animationend', () => span.remove());
    layer.appendChild(span);
  };
  const fired = new Set();
  video.addEventListener('timeupdate', () => {
    if (!dmOn || !dmData || !dmData.length) return;
    const t = video.currentTime;
    for (const d of dmData) {
      if (d.t >= t - 1 && d.t <= t + 3 && !fired.has(d)) { fired.add(d); spawnDm(d); }
    }
    if (fired.size > 4000) fired.clear();
  });
}// 侧栏收起时，把同一组导航搬到顶栏搜索框后面（图标 + 文字，active 跟随当前页）
// 顶栏在窄窗口里只能横着滚：鼠标滚轮竖着滚时，把它转成横向滑，
// 不然滚轮一动页面整体上下跳，顶栏里后面的按钮永远够不着。
function bindTopNavWheel() {
  const bar = document.getElementById('topNav');
  if (!bar || bar.dataset.wheelBound) return;
  bar.dataset.wheelBound = '1';
  bar.addEventListener('wheel', e => {
    if (bar.scrollWidth <= bar.clientWidth) return;   // 装得下就不用转
    const d = Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    if (!d) return;
    e.preventDefault();
    bar.scrollLeft += d;
  }, { passive: false });
}

function buildTopNav() {
  const bar = document.getElementById('topNav');
  const src = document.querySelector('.sidebar nav');
  if (!bar || !src) return;
  bar.innerHTML = Array.from(src.querySelectorAll('button')).filter(b => b.dataset.nav).map(b => {
    const label = b.textContent.trim();
    const icon = label.split(/\s+/)[0] || label;
    const text = label.slice(icon.length).trim();
    return `<button data-nav="${b.dataset.nav}" title="${label}" aria-label="${label}"><i class="tn-ico">${icon}</i><span>${text}</span></button>`;
  }).join('');
  bindTopNavWheel();
}
buildTopNav();
// 导航点击用事件委托（侧栏按钮 + 顶栏镜像按钮共用一套映射）。
// 以前是逐按钮 onclick，顶栏 buildTopNav() 每次重建 innerHTML 后新按钮就没绑事件——
// 收起侧栏后顶栏按钮全变死按钮，就是这个原因。
function navDispatch(btn) {
  if (!btn) return;
  if (btn.dataset.csite) return;   // 自定义站按钮在 renderCustomNav 里自己绑了 onclick，委托别重复触发
  const m = {home:showHome,search:()=>showSearch('', 1, [], '', '', { date: '', duration: '', stype: 'video' }),account:showAccount,favorites:showFavorites,saves:showSaves,subscriptions:()=>showSubscriptions(1,'',null),playlists:showPlaylists,history:showHistory,downloads:showDownloads,linkdl:showLinkDl,sites:showSites};
  const f = m[btn.dataset.nav];
  if (f) f();
}
document.addEventListener('click', e => {
  const b = e.target.closest('button[data-nav]');
  if (b) navDispatch(b);
});document.getElementById('accChip').onclick = () => showAccount();
document.getElementById('loginBtn').onclick = () => showAccount();
document.getElementById('searchBtn').onclick = () => showSearch(document.getElementById('globalSearch').value.trim(), 1, [], '', '', { date: '', duration: '', stype: 'video' });
// 顶栏搜索框右边的一键清除叉：有内容才出现，点一下清空并把焦点交回输入框
(() => {
  const gs = document.getElementById('globalSearch');
  const gc = document.getElementById('searchClr');
  if (!gs || !gc) return;
  const syncClr = () => {
    gc.hidden = !gs.value;
    const fld = gs.closest('.searchbar-field');
    if (fld) fld.classList.toggle('has-clr', !!gs.value);
  };
  gs.addEventListener('input', syncClr);
  gs.addEventListener('change', syncClr);
  gc.onclick = () => {
    gs.value = '';
    syncClr();
    gs.focus();
  };
  gc.onmousedown = (ev) => ev.preventDefault();
  syncClr();
})();
loadGenres();

// ── 侧栏收起/展开：点左上角标志收起，顶栏左侧 ☰ 展开，状态记在 localStorage
function setSideCollapsed(on) {
  document.body.classList.toggle('side-collapsed', !!on);
  if (typeof plPlacer === 'function' && plPlacer) { setTimeout(plPlacer, 80); setTimeout(plPlacer, 320); }
  try { localStorage.setItem('sideCollapsed', on ? '1' : '0'); } catch (e) { /* 隐私模式忽略 */ }
  const b = document.getElementById('brandBtn');
  if (b) b.title = on ? '侧栏已收起（点顶栏 ☰ 展开）' : '点击收起侧栏';
}
(function initSide() {
  let saved = '0';
  try { saved = localStorage.getItem('sideCollapsed') || '0'; } catch (e) { /* ignore */ }
  setSideCollapsed(saved === '1');
  const brand = document.getElementById('brandBtn');
  const toggle = () => setSideCollapsed(!document.body.classList.contains('side-collapsed'));
  if (brand) {
    brand.onclick = toggle;
    brand.onkeydown = e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
    };
  }
  const sb = document.getElementById('sideBtn');
  if (sb) sb.onclick = () => setSideCollapsed(false);
  const stub = document.getElementById('sideStub');   /* 收起后左边缘那个透明标签 */
  if (stub) stub.onclick = () => setSideCollapsed(false);

  /* 侧栏内容区只用原生滚轮滚动（按下拖动的那一套已去掉，免得跟点导航打架）。
     但左边缘这个拖柄保留「点击收起 / 按住左右拖宽 / 双击复位」—— 拖宽和拖动滚动是两回事。 */
  /* 侧栏宽度：左右两个拖柄共用一套逻辑。
     左边那个贴屏幕左缘（老规矩：点一下收起），右边那个贴侧栏右缘（纯拉宽 / 缩小）。 */
  const root = document.documentElement;
  let savedW = 214;
  try { savedW = parseInt(localStorage.getItem('sideWidth') || '214', 10) || 214; } catch (e) {}
  const clampW = w => Math.max(168, Math.min(360, w));
  const applyW = (w, save) => {
    w = clampW(w);
    root.style.setProperty('--side-w', w + 'px');
    if (save) { try { localStorage.setItem('sideWidth', String(w)); } catch (e) {} }
  };
  applyW(savedW, false);

  const bindGrip = (el, collapseOnClick) => {
    el.tabIndex = 0;
    let drag = null, suppressClick = false, clickTimer = null;
    const curW = () => parseInt(root.style.getPropertyValue('--side-w'), 10) || savedW;
    el.addEventListener('pointerdown', ev => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      try { el.setPointerCapture(ev.pointerId); } catch (e) {}
      drag = { x: ev.clientX, w: curW(), moved: false };
      document.body.classList.add('side-resizing');
      el.classList.add('drag');
    });
    // 拖动过程统一走 window：WebView2 里 setPointerCapture 的 pointerup 有时不回到元素上，
    // 结果拖完宽度没存盘、body 还挂着 side-resizing。挂在 window 上就不会漏。
    const onMove = ev => {
      if (!drag) return;
      const dx = ev.clientX - drag.x;
      if (Math.abs(dx) > 3) drag.moved = true;
      applyW(drag.w + dx, false);
    };
    const onUp = () => {
      if (!drag) return;
      const moved = drag.moved;
      const finalW = clampW(curW() || drag.w);
      drag = null;
      document.body.classList.remove('side-resizing');
      el.classList.remove('drag');
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onUp, true);
      if (moved) { applyW(finalW, true); suppressClick = true; }
    };
    el.addEventListener('pointerdown', ev => {
      window.addEventListener('pointermove', onMove, true);
      window.addEventListener('pointerup', onUp, true);
      window.addEventListener('pointercancel', onUp, true);
    });
    window.addEventListener('blur', () => { if (drag) onUp(); });
    el.addEventListener('click', () => {
      if (suppressClick) { suppressClick = false; return; }
      if (!collapseOnClick) return;          // 右边那个：单击什么也不做，别误触
      clearTimeout(clickTimer);
      clickTimer = setTimeout(() => { setSideCollapsed(true); clickTimer = null; }, 220);
    });
    el.addEventListener('dblclick', ev => {
      ev.preventDefault();
      clearTimeout(clickTimer); clickTimer = null; suppressClick = false;
      applyW(214, true);
    });
    el.addEventListener('keydown', ev => {
      if (collapseOnClick && (ev.key === 'Enter' || ev.key === ' ')) { ev.preventDefault(); setSideCollapsed(true); }
      else if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') {
        ev.preventDefault();
        applyW(curW() + (ev.key === 'ArrowRight' ? 10 : -10), true);
      }
    });
  };

  const grip = document.getElementById('sideGrip');
  if (grip) {
    grip.title = '点一下收起侧栏；按住往右拖可以把侧栏加宽；双击恢复默认宽度';
    bindGrip(grip, true);
  }
  const gripR = document.getElementById('sideGripR');
  if (gripR) {
    bindGrip(gripR, false);
  }
})();
// 顶栏敲 Enter 是一次全新的关键词搜索：上一个列表带的 genre / sort 必须清掉，
// 否则「从首页查看更多进来 → 直接搜一个词」会带着 sort 和类型去搜，结果常常是 0 条。
document.getElementById('globalSearch').addEventListener('keydown', e => { if (e.key === 'Enter') showSearch(e.target.value.trim(), 1, [], '', '', { date: '', duration: '', stype: 'video' }); });
// ── 站内前进/后退 / 刷新当前页（不整页 reload）
const navStack = [];
const navFwd = [];
let navCur = null;
let navQuiet = 0;
['showHome','showSearch','openVideo','showFavorites','showSaves','showSubscriptions','showPlaylists',
 'openPlaylist','showHistory','showDownloads','showLinkDl','showAccount','playLocal'].forEach(name => {
  const orig = window[name];
  if (typeof orig !== 'function') return;
  window[name] = function (...args) {
    const key = name + '|' + args.map(a => (a && typeof a === 'object') ? JSON.stringify(a) : String(a)).join('|');
    const prev = navCur;
    navCur = { key, run: () => orig.apply(window, args) };
    if (!navQuiet && prev && prev.key !== key) {
      navStack.push(prev);
      navFwd.length = 0;
      if (navStack.length > 80) navStack.shift();
    }
    return orig.apply(window, args);
  };
});
function navBack() {
  if (!navStack.length) { toast('已经是最开始那一页'); return; }
  const t = navStack.pop();
  if (navCur) navFwd.push(navCur);
  navCur = t;
  navQuiet++;
  try { t.run(); } finally { navQuiet = 0; }
}
function navForward() {
  if (!navFwd.length) { toast('已经是最后一页'); return; }
  const t = navFwd.pop();
  if (navCur) navStack.push(navCur);
  navCur = t;
  navQuiet++;
  try { t.run(); } finally { navQuiet = 0; }
}
function navBackOr(fallback) {
  if (navStack.length) navBack();
  else if (typeof fallback === 'function') fallback();
}
function navRefresh() {
  if (!navCur) { location.reload(); return; }
  navQuiet++;
  try { navCur.run(); } finally { navQuiet = 0; }
}
document.getElementById('reloadBtn').onclick = navRefresh;
document.getElementById('backBtn').onclick = navBack;
// ── 系统返回键 / 侧滑返回：交给前端分级处理 ──────────────────────────────
// 安卓壳的 onBackPressed 先问这里一句，返回 true = 前端已经吃掉这次返回
// （退了全屏 / 关了浮层 / 关掉播放器 / 站内退了一页），壳就不要再动；
// 返回 false 才轮到壳自己退出应用。
// 必须同步返回：evaluateJavascript 拿到 Promise 只会是 "{}"，会被当成没处理。
window.__sysBack = function () {
  try {
    // 1. 视频全屏（原生全屏或 CSS 铺满）→ 先退出全屏
    const fsStage = document.querySelector('.stage.fs, .stage.pseudofs');
    if (document.fullscreenElement || fsStage) {
      const fsBtn = document.getElementById('pcFs');
      if (fsBtn) { fsBtn.click(); return true; }
      if (document.fullscreenElement && document.exitFullscreen) {
        document.exitFullscreen().catch(() => {});
      }
      if (fsStage) {
        fsStage.classList.remove('fs', 'pseudofs', 'tools-on');
        document.body.classList.remove('fs-lock');
      }
      return true;
    }
    // 2. 「整份播放清单」浮层
    const plFull = document.getElementById('plFullMask');
    if (plFull) {
      const x = plFull.querySelector('#plFullX');
      if (x) x.click();
      if (plFull.isConnected) plFull.remove();
      return true;
    }
    // 3. 确认框
    const ask = document.querySelector('.ask-host');
    if (ask) {
      const no = ask.querySelector('#askNo');
      if (no) no.click();
      if (ask.isConnected) ask.remove();
      return true;
    }
    // 4. 右键菜单 / 下载右键菜单 / 标签浮层
    if (document.getElementById('cardCtxBox') || document.querySelector('.dl-ctx')) {
      closeCardCtx();
      closeDlCtx();
      return true;
    }
    if (document.querySelector('.dl-tagpop')) { closeDlTagPop(); return true; }
    // 5. 老式播放器浮层
    const player = document.getElementById('player');
    if (player && !player.classList.contains('hidden')) {
      const x = document.getElementById('closePlayer');
      if (x) x.click();
      player.classList.add('hidden');
      return true;
    }
    // 6. 本地播放页整页 → 关掉它回上一级
    const v = document.getElementById('view');
    if (v && v.querySelector('.watch.watch-solo')) {
      const back = document.getElementById('stageClose') || document.getElementById('localBack');
      if (back) { back.click(); return true; }
      // 按钮还没渲染出来（页面还在拼）→ 直接按站内栈退，别让返回键白按
      if (navStack.length) { navBack(); return true; }
      showHome();
      return true;
    }
    // 7. 移动端抽屉
    if (document.documentElement.classList.contains('mobile-drawer-open')) {
      const mask = document.getElementById('mobileDrawerMask');
      if (mask) mask.click();
      document.documentElement.classList.remove('mobile-drawer-open');
      return true;
    }
    // 8. 站内历史栈
    if (navStack.length) { navBack(); return true; }
    // 9. 已经是最外层：回首页比直接退桌面更友好（安卓上再按一次才退）
    if (navCur && !/^showHome\|/.test(navCur.key)) {
      showHome();
      return true;
    }
  } catch (e) {}
  return false;
};
document.addEventListener('keydown', e => {
  if (e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); navBack(); }
  else if (e.altKey && e.key === 'ArrowRight') { e.preventDefault(); navForward(); }
  else if (e.key === 'F5' && !e.ctrlKey) { e.preventDefault(); navRefresh(); }
});
// 鼠标侧键：button 3 = 后退键，button 4 = 前进键（auxclick 与 mouseup 会各来一次，做个去抖）
let navBtnAt = 0;
function navMouseBtn(e) {
  if (e.button !== 3 && e.button !== 4) return;
  const now = Date.now();
  if (now - navBtnAt < 350) { e.preventDefault(); return; }
  navBtnAt = now;
  e.preventDefault();
  e.stopPropagation();
  if (e.button === 3) navBack();
  else navForward();
}
['auxclick', 'mouseup', 'pointerup'].forEach(t => document.addEventListener(t, navMouseBtn, true));
document.getElementById('selBtn').onclick = () => {
  if (!view.querySelector('.card[data-code], .pl-item[data-code]')) { toast('这个页面没有可选的影片'); return; }
  setSelectMode(!sel.on);
};

// ── 外观：黑 / 白 / 自定义图片背景 ────────────────────────────────────────────
const APPEAR = { theme: 'dark', dim: 45, has: false, ver: 0 };

function applyAppearance() {
  const root = document.documentElement;
  const mode = (APPEAR.theme === 'photo' && APPEAR.has) ? 'photo' : (APPEAR.theme === 'light' ? 'light' : 'dark');
  root.dataset.theme = mode === 'light' ? 'light' : 'dark';
  root.dataset.mode = mode;
  root.style.setProperty('--bg-dim', (APPEAR.dim / 100).toFixed(2));
  let layer = document.getElementById('bgLayer');
  if (mode === 'photo') {
    if (!layer) {
      layer = document.createElement('div');
      layer.id = 'bgLayer';
      document.body.prepend(layer);
    }
    const url = `/api/background?t=${APPEAR.ver || Date.now()}`;
    if (layer.dataset.url !== url) {
      layer.style.backgroundImage = `url("${url}")`;
      layer.dataset.url = url;
    }
  } else if (layer) {
    layer.remove();
  }
  document.querySelectorAll('#themeSw button').forEach(b => b.classList.toggle('on', b.dataset.mode === APPEAR.theme));
  // 黑白主题下滑块也生效：45% 是中性点，往上压暗、往下提亮（照片模式交给 --bg-dim 那层）
  let veil = document.getElementById('dimVeil');
  if (mode === 'photo') {
    if (veil) veil.remove();
  } else {
    if (!veil) {
      veil = document.createElement('div');
      veil.id = 'dimVeil';
      document.body.appendChild(veil);
    }
    const d = APPEAR.dim / 100, mid = 0.45;
    const capDark = mode === 'light' ? 0.30 : 0.45;
    const capLite = mode === 'light' ? 0.10 : 0.16;
    let op = 0, col = '#000';
    if (d > mid) { col = '#000'; op = (d - mid) / (1 - mid) * capDark; }
    else { col = '#fff'; op = (mid - d) / mid * capLite; }
    veil.style.background = col;
    veil.style.opacity = op.toFixed(3);
  }
  const dimEl = document.getElementById('bgDim');
  if (dimEl) dimEl.value = String(APPEAR.dim);
  const dimVal = document.getElementById('bgDimVal');
  if (dimVal && dimVal.tagName !== 'INPUT') dimVal.textContent = APPEAR.dim + '%';
  const clr = document.getElementById('bgClear');
  if (clr) clr.disabled = !APPEAR.has;
}

async function saveAppearance(patch) {
  Object.assign(APPEAR, patch);
  applyAppearance();
  try {
    await api('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
  } catch (e) { toast('外观没存上：' + e.message); }
}

// 选中的图片先缩到 2560 宽再传，避免几千万像素的截图把请求撑爆
function readImageAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读不了这个文件'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('这不是能打开的图片'));
      img.onload = () => {
        const maxW = 2560, maxH = 1440;
        let w = img.naturalWidth || 1920, h = img.naturalHeight || 1080;
        const scale = Math.min(1, maxW / w, maxH / h);
        w = Math.max(1, Math.round(w * scale));
        h = Math.max(1, Math.round(h * scale));
        const cv = document.createElement('canvas');
        cv.width = w; cv.height = h;
        cv.getContext('2d').drawImage(img, 0, 0, w, h);
        resolve({ url: cv.toDataURL('image/jpeg', 0.9), w, h });
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

/* 侧栏折叠：外观和字号、站点与连接各一份，默认收起（侧栏能少占一屏），
   选择分别记在 localStorage['appearFold'] / ['setFold'] */
const foldTimers = {};

function lsGet(k) {
  try { return localStorage.getItem(k) || ''; } catch (e) { return ''; }
}

function foldBox(btnId, boxId, open, save, key, hint) {
  const box = document.getElementById(boxId);
  const btn = document.getElementById(btnId);
  if (!box || !btn) return;
  clearTimeout(foldTimers[btnId]);
  if (open) {
    box.classList.remove('shut');
    box.style.maxHeight = 'none';                 /* 先放开，量真实高度 */
    const h = box.scrollHeight;
    box.style.maxHeight = h + 'px';
    // 动画结束后交回 auto，字号调大 / 换主题都不会被裁
    foldTimers[btnId] = setTimeout(() => { box.style.maxHeight = 'none'; }, 240);
  } else {
    box.style.maxHeight = box.scrollHeight + 'px';
    void box.offsetHeight;                        /* 强制回流，让 0 也能过渡 */
    box.classList.add('shut');
    box.style.maxHeight = '0px';
  }
  btn.setAttribute('aria-expanded', open ? '1' : '0');
  btn.title = (open ? '点击收起' : '点击展开') + hint;
  if (save) { try { localStorage.setItem(key, open ? '1' : '0'); } catch (e) {} }
}

function setAppearFold(open, save) {
  foldBox('appearFold', 'appearBox', open, save, 'appearFold',
    '外观和字号（主题、背景图、暗度、字号）');
}

function setSiteFold(open, save) {
  foldBox('setFold', 'setBox', open, save, 'setFold',
    '站点与连接（站点、Cookie、代理）');
}

(function initFolds() {
  [['appearFold', setAppearFold], ['setFold', setSiteFold]].forEach(([id, setter]) => {
    const btn = document.getElementById(id);
    if (!btn) return;
    setter(lsGet(id) === '1', false);
    btn.onclick = () => setter(btn.getAttribute('aria-expanded') !== '1', true);
  });
})();

document.getElementById('themeSw').onclick = e => {
  const b = e.target.closest('button[data-mode]');
  if (!b) return;
  if (b.dataset.mode === 'photo' && !APPEAR.has) {
    document.getElementById('bgFile').click();
    return;
  }
  saveAppearance({ theme: b.dataset.mode });
};

document.getElementById('bgPick').onclick = () => document.getElementById('bgFile').click();
document.getElementById('bgFile').onchange = async ev => {
  const f = ev.target.files && ev.target.files[0];
  ev.target.value = '';
  if (!f) return;
  try {
    const { url } = await readImageAsDataUrl(f);
    const r = await api('/api/background', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: url }) });
    APPEAR.has = true;
    APPEAR.ver = (r && r.bg && r.bg.ver) || Date.now();
    await saveAppearance({ theme: 'photo' });
    toast('背景图换好了');
  } catch (e) {
    toast('设背景失败：' + e.message);
  }
};

document.getElementById('bgClear').onclick = async () => {
  try {
    const r = await api('/api/background/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const bg = (r && r.bg) || {};
    APPEAR.has = !!bg.size;          /* 删掉自定义那张之后还有内置默认图，has 仍然是 true */
    APPEAR.ver = bg.ver || 0;
    if (APPEAR.theme === 'photo') APPEAR.theme = 'dark';
    applyAppearance();
    toast(APPEAR.has ? '已恢复成默认背景（点「照片」就能看到）' : '背景图已去掉');
  } catch (e) { toast('去掉失败：' + e.message); }
};

document.getElementById('bgDim').oninput = ev => {
  APPEAR.dim = Number(ev.target.value) || 0;
  document.documentElement.style.setProperty('--bg-dim', (APPEAR.dim / 100).toFixed(2));
  { const v = document.getElementById('bgDimVal'); if (v && v.tagName !== 'INPUT') v.textContent = APPEAR.dim + '%'; }
};
document.getElementById('bgDim').onchange = () => saveAppearance({ dim: APPEAR.dim });
// 百分比：单击回到默认 45%，双击就地输入 0–100 的任意整数
const DIM_DEFAULT = 45;
let dimClickTimer = null;

function dimEditValue() {
  const el = document.getElementById('bgDimVal');
  if (!el || el.tagName === 'INPUT') return;
  const inp = document.createElement('input');
  inp.id = 'bgDimVal';
  inp.className = 'bgdim-val bgdim-input';
  inp.type = 'text';
  inp.inputMode = 'numeric';
  inp.maxLength = 3;
  inp.value = String(APPEAR.dim);
  el.replaceWith(inp);
  inp.focus();
  inp.select();
  let done = false;
  const finish = commit => {
    if (done) return;
    done = true;
    const n = parseFloat(String(inp.value).replace(/[^0-9.]/g, ''));
    const out = document.createElement('b');
    out.id = 'bgDimVal';
    out.className = 'bgdim-val';
    out.title = '单击回到默认 ' + DIM_DEFAULT + '%，双击输入任意数字（0–100）';
    inp.replaceWith(out);
    bindDimVal();
    if (commit && isFinite(n)) {
      APPEAR.dim = Math.max(0, Math.min(100, Math.round(n)));
      saveAppearance({ dim: APPEAR.dim });
    } else {
      applyAppearance();
    }
    const range = document.getElementById('bgDim');
    if (range) range.value = String(APPEAR.dim);
  };
  inp.onkeydown = ev => {
    if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
    else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
  };
  inp.onblur = () => finish(true);
}

function bindDimVal() {
  const el = document.getElementById('bgDimVal');
  if (!el || el.tagName === 'INPUT' || el.dataset.wired === '1') return;
  el.dataset.wired = '1';
  el.title = '单击回到默认 ' + DIM_DEFAULT + '%，双击输入任意数字（0–100）';
  el.onclick = () => {
    if (el.tagName === 'INPUT') return;
    if (dimClickTimer) {
      clearTimeout(dimClickTimer);
      dimClickTimer = null;
      dimEditValue();
      return;
    }
    dimClickTimer = setTimeout(() => {
      dimClickTimer = null;
      APPEAR.dim = DIM_DEFAULT;
      saveAppearance({ dim: DIM_DEFAULT });
      const range = document.getElementById('bgDim');
      if (range) range.value = String(DIM_DEFAULT);
    }, 260);
  };
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindDimVal);
else bindDimVal();
window.addEventListener('load', bindDimVal);

// ── 全局字号：把整页所有 px 字号乘一个系数（CSS 里写成 calc(Npx * var(--ui-fs))）──
// 和顶部「100%」那个整页缩放不冲突：那个是把界面连图片一起放大，这个只动字。
const UI_FS_DEFAULT = 100;
let UI_FS = 100;
let fsClickTimer = null;

function applyUiFs(v, save) {
  const val = Number(v);
  UI_FS = Math.max(80, Math.min(160, Math.round(Number.isFinite(val) ? val : UI_FS_DEFAULT)));
  document.documentElement.style.setProperty('--ui-fs', (UI_FS / 100).toFixed(3));
  const range = document.getElementById('uiFs');
  if (range && Number(range.value) !== UI_FS) range.value = String(UI_FS);
  const lbl = document.getElementById('uiFsVal');
  if (lbl && lbl.tagName !== 'INPUT') lbl.textContent = UI_FS + '%';
  try { localStorage.setItem('uiFs', String(UI_FS)); } catch (e) {}
  if (typeof peekPlacer === 'function') peekPlacer();
  if (save) {
    api('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ui_fs: UI_FS }),
    }).catch(e => toast('字号没存上：' + e.message));
  }
}

function fsEditValue() {
  const el = document.getElementById('uiFsVal');
  if (!el || el.tagName === 'INPUT') return;
  const inp = document.createElement('input');
  inp.id = 'uiFsVal';
  inp.className = 'bgdim-val bgdim-input';
  inp.type = 'text';
  inp.inputMode = 'numeric';
  inp.maxLength = 3;
  inp.value = String(UI_FS);
  el.replaceWith(inp);
  inp.focus();
  inp.select();
  let done = false;
  const finish = commit => {
    if (done) return;
    done = true;
    const raw = parseFloat(String(inp.value).replace(/[^0-9.]/g, ''));
    const out = document.createElement('b');
    out.id = 'uiFsVal';
    out.className = 'bgdim-val';
    out.title = '单击回到默认 ' + UI_FS_DEFAULT + '%，双击输入任意百分比（80–160）';
    inp.replaceWith(out);
    bindFsVal();
    if (commit && isFinite(raw)) applyUiFs(raw, true);
    else applyUiFs(UI_FS, false);
  };
  inp.onkeydown = ev => {
    if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
    else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
  };
  inp.onblur = () => finish(true);
}

function bindFsVal() {
  const el = document.getElementById('uiFsVal');
  if (!el || el.tagName === 'INPUT' || el.dataset.wired === '1') return;
  el.dataset.wired = '1';
  el.title = '单击回到默认 ' + UI_FS_DEFAULT + '%，双击输入任意百分比（80–160）';
  el.onclick = () => {
    if (el.tagName === 'INPUT') return;
    if (fsClickTimer) {
      clearTimeout(fsClickTimer);
      fsClickTimer = null;
      fsEditValue();
      return;
    }
    fsClickTimer = setTimeout(() => {
      fsClickTimer = null;
      applyUiFs(UI_FS_DEFAULT, true);
    }, 260);
  };
}

(function uiFsInit() {
  let saved = UI_FS_DEFAULT;
  try { saved = parseFloat(localStorage.getItem('uiFs') || String(UI_FS_DEFAULT)); } catch (e) {}
  applyUiFs(Number.isFinite(saved) ? saved : UI_FS_DEFAULT, false);
  const wire = () => {
    bindFsVal();
    const range = document.getElementById('uiFs');
    if (!range) return;
    range.oninput = ev => applyUiFs(Number(ev.target.value), false);
    range.onchange = () => applyUiFs(UI_FS, true);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();
  window.addEventListener('load', wire);
})();

async function loadSettings() {
  const s = await api('/api/settings');
  state.settings = s;
  // v498：侧栏直接显示当前版本号，方便一眼确认另一台电脑是不是已经更新到最新版
  const brandSub = document.querySelector('.brand small');
  if (brandSub && s.ver) brandSub.textContent = `PC 版 · 本地客户端 ${s.ver}`;
  const selEl = document.getElementById('baseSelect');
  selEl.innerHTML = s.bases.map(b => `<option value="${esc(b)}" ${b===s.base?'selected':''}>${esc(b)}</option>`).join('');
  // 直连镜像不带登录区：订阅/收藏/点赞这些要用主站
  const mirHint = document.getElementById('mirrorHint');
  if (mirHint) mirHint.remove();
  MIRROR = /hanime19\.net/.test(s.base || '');
  SITE_BASE = s.base || SITE_BASE;
  if (MIRROR) {
    const hint = document.createElement('div');
    hint.id = 'mirrorHint';
    hint.className = 'hint';
    hint.style.margin = '4px 0 0';
    hint.innerHTML = '镜像站没有登录区，<b>看片、下载、搜索全都正常</b>；'
      + '<b>订阅 / 收藏 / 稍后观看 / 历史 / 清单 / 点赞都记在本机</b>（data/local.json），'
      + '和主站账号不通，换站点也不会带过去。';
    selEl.parentNode.insertBefore(hint, selEl.nextSibling);
  }
  document.getElementById('cookieInput').placeholder = s.cookies ? 'Cookie 已保存，留空保留' : '可选，粘贴 Cookie';
  document.getElementById('proxyInput').value = s.proxy || '';
  const pIn = document.getElementById('proxyInput');
  pIn.placeholder = s.proxy ? s.proxy : '未检测到代理，如需要请填写';
  // 存过代理地址之后程序以前不再复查端口：Clash 一关，抓取全静默失败，
  // 界面只能退回本机旧记录，看着就像「站点没换」。这里把状态摆到明面上。
  pIn.classList.toggle('bad', !!(s.proxy && s.proxy_ok === false));
  const pWarn = document.getElementById('proxyWarn');
  if (pWarn) pWarn.remove();
  if (s.proxy && s.proxy_ok === false) {
    const w = document.createElement('div');
    w.id = 'proxyWarn';
    w.className = 'hint warn';
    w.innerHTML = `代理 ${esc(s.proxy)} 连不上，站点抓不动：`
      + `打开 Clash / v2ray 等代理客户端后再点「网络诊断」。`;
    pIn.parentNode.insertBefore(w, pIn.nextSibling);
  }
  if (s.appearance) {
    APPEAR.theme = ['dark', 'light', 'photo'].includes(s.appearance.theme) ? s.appearance.theme : 'dark';
    const d = Number(s.appearance.dim);
    APPEAR.dim = Number.isFinite(d) ? Math.max(0, Math.min(85, d)) : 45;
  }
  APPEAR.has = !!(s.bg && s.bg.size);
  APPEAR.ver = (s.bg && s.bg.ver) || 0;
  if (s.ui_fs) applyUiFs(Number(s.ui_fs), false);
  applyAppearance();
  refreshAccountChip();
}
document.getElementById('saveSettings').onclick = async () => {
  const body = { base: document.getElementById('baseSelect').value };
  const c = document.getElementById('cookieInput').value.trim();
  if (c) body.cookies = c;
  body.proxy = document.getElementById('proxyInput').value.trim();
  await api('/api/settings', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});
  document.getElementById('cookieInput').value='';
  document.getElementById('saveSettings').textContent='已保存 ✓';
  setTimeout(()=>document.getElementById('saveSettings').textContent='保存设置',1500);
  showHome();
};
// ── 网络诊断：除了「通没通」，还要说清「网好不好」 ──
const netMs = ms => (ms == null ? '—' : (ms >= 1000 ? (ms / 1000).toFixed(1) + 's' : ms + 'ms'));
// curl 的原文太长，塞进 280px 的侧栏只会被截断；翻成人话，原文留给 title
function netWhy(x) {
  const raw = String(x.error || '');
  if (!raw) return '连不上';
  if (x.reached) return 'HTTP ' + x.status;
  if (/timed out|timeout/i.test(raw)) return '超时';
  if (/Could not resolve/i.test(raw)) return '域名解析失败';
  if (/Connection was reset|Recv failure/i.test(raw)) return '连接被重置';
  if (/Failed to connect|Connection refused/i.test(raw)) return '连不上';
  if (/SSL|certificate/i.test(raw)) return '证书有问题';
  if (/Empty reply/i.test(raw)) return '没回应';
  return '连接失败';
}
function netReportHtml(d) {
  const best = d.best;
  const head = d.ok
    ? `<b>能连上</b> · 网络<b class="lvl">${esc(d.label)}</b>`
      + (best ? `<span class="net-dim">首字节 ${netMs(best.ttfb_ms)}（${esc((best.target || '').replace(/^https?:\/\//, '').replace(/\/$/, ''))}）</span>` : '')
    : `<b>连不上</b><span class="net-dim">站点都没响应，换个站点或改代理再看</span>`;
  const rows = (d.checks || []).map(x => {
    const name = (x.target || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
    const kind = x.kind === 'cdn' ? '视频' : '页面';
    let tail, why = '';
    if (x.ok) tail = x.kind === 'cdn' ? `可达 · ${netMs(x.ttfb_ms)}` : `${x.status} · ${netMs(x.ttfb_ms)}`;
    else if (x.blocked) tail = '被拦了';
    else tail = netWhy(x);
    why = [x.error, x.blocked ? 'Cloudflare 挑战页' : '', `首字节 ${netMs(x.ttfb_ms)}`].filter(Boolean).join('\n');
    return `<div class="net-row ${x.ok ? 'ok' : 'no'}" title="${esc(why)}"><i>${x.ok ? '✓' : '✕'}</i>`
      + `<span class="net-name">${esc(name)}</span>`
      + `<span class="net-mode">${x.mode === 'proxy' ? '代理' : '直连'}</span>`
      + `<span class="net-tag">${kind}</span>`
      + `<span class="net-tail">${esc(tail)}</span></div>`;
  }).join('');
  const tip = d.cdn_ok ? '' : `<div class="net-tip">视频 CDN 这条不通：页面能刷，片子会播不动</div>`;
  return `<div class="net-sum ${d.ok ? 'ok lvl-' + esc(d.level) : 'bad'}">${head}</div>`
    + `<div class="net-meta">代理：${esc(d.proxy || '无')}${d.at ? ' · ' + esc(d.at) : ''}</div>`
    + rows + tip;
}
document.getElementById('netTest').onclick = async () => {
  const box = document.getElementById('netResult');
  const btn = document.getElementById('netTest');
  if (btn.dataset.busy === '1') return;
  btn.dataset.busy = '1';
  btn.textContent = '诊断中…';
  box.innerHTML = '<span class="net-dim">正在同时试各条线路，最多十几秒…</span>';
  try {
    box.innerHTML = netReportHtml(await api('/api/net-test'));
  } catch (e) {
    box.textContent = '诊断失败：' + e.message;
  } finally {
    btn.dataset.busy = '';
    btn.textContent = '网络诊断';
  }
};

// ── 整页全屏：顶栏缩放按钮右边的「⛶ 全屏」 ──
// 内嵌 WebView2 里没有 DOM Fullscreen（requestFullscreen 会被拒），
// 所以外壳窗口用 pywebview 的窗口级全屏，浏览器里才走 requestFullscreen。
let pageFsOn = false;
function pageFsNative() {
  const p = window.pywebview;
  return (p && p.api && typeof p.api.toggle_fullscreen === 'function') ? p.api : null;
}
function paintPageFs() {
  const b = document.getElementById('detailFull');
  if (!b) return;
  const on = pageFsNative() ? pageFsOn : !!document.fullscreenElement;
  b.textContent = on ? '退出全屏' : '全屏';
  b.title = on ? '退出整页全屏（F11）' : '整页全屏（F11）';
}
function togglePageFs() {
  // 播放器全屏优先：正在应用内全屏看视频时，F11 也先退出播放器全屏，
  // 不直接切换整页全屏。
  const fsStage = document.querySelector('.stage.fs, .stage.pseudofs');
  if (fsStage) {
    const b = document.getElementById('pcFs');
    if (b) { b.click(); return; }
  }
  const api = pageFsNative();
  if (api) {
    const wasOn = pageFsOn;
    let p;
    try { p = api.toggle_fullscreen(); } catch (_) { toast('整页全屏没成功'); return; }
    if (p && p.then) {
      p.then(v => { pageFsOn = (typeof v === 'boolean') ? v : !wasOn; paintPageFs(); },
             () => toast('整页全屏没成功'));
    } else {
      pageFsOn = !wasOn; paintPageFs();
    }
    return;
  }
  if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return; }
  const el = document.documentElement;
  const req = el.requestFullscreen || el.webkitRequestFullscreen;
  if (!req) { toast('这个环境不支持整页全屏'); return; }
  let p;
  try { p = req.call(el); } catch (_) { toast('整页全屏没成功'); return; }
  if (p && p.catch) p.catch(() => toast('整页全屏没成功'));
}
document.addEventListener('fullscreenchange', paintPageFs);
// F11 进出整页全屏（内嵌窗口里浏览器自己的 F11 被关了，只能自己接）
document.addEventListener('keydown', e => {
  if (e.key !== 'F11' || e.ctrlKey || e.altKey || e.shiftKey) return;
  e.preventDefault();
  togglePageFs();
}, true);
(function pageFsInit() {
  const wire = () => {
    const b = document.getElementById('detailFull');
    if (b) { b.onclick = togglePageFs; paintPageFs(); }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();
})();

// ── 页面缩放：顶栏 + / − 按钮，中间那个百分比点了可以直接输数字，Ctrl+滚轮也能调 ──
let ZOOM = 1;
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 2;
const ZOOM_STEP = 0.1;
function zoomApply(p) {
  ZOOM = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(p * 1000) / 1000));
  document.documentElement.style.zoom = String(ZOOM);
  // CSS 的 zoom 会把 100vh 也一起乘一次（缩到 50% 就只剩半屏、下面全空），
  // 所以把系数同步给 --page-zoom，让 --vh 手动除回去，页面始终铺满窗口。
  document.documentElement.style.setProperty('--page-zoom', String(ZOOM));
  const lbl = document.getElementById('zoomVal');
  if (lbl) lbl.textContent = Math.round(ZOOM * 100) + '%';
  try { localStorage.setItem('pageZoom', String(ZOOM)); } catch (e) {}
  // 缩放会影响 fixed 元素的坐标换算，通知一下需要跟着重算的地方
  if (typeof peekPlacer === 'function' && peekPlacer) peekPlacer();
  if (typeof plPlacer === 'function' && plPlacer) { plPlacer(); setTimeout(plPlacer, 120); setTimeout(plPlacer, 400); }
}
let zoomClickTimer = null;
function zoomValClick() {
  // 单击 = 回 100%，双击 = 输入自定义比例：先等 260ms 看有没有第二下
  if (zoomClickTimer) {
    clearTimeout(zoomClickTimer);
    zoomClickTimer = null;
    zoomEdit();
    return;
  }
  zoomClickTimer = setTimeout(() => {
    zoomClickTimer = null;
    zoomApply(1);
  }, 260);
}
function zoomMakeValBtn() {
  const b = document.createElement('button');
  b.id = 'zoomVal';
  b.className = 'zoombtn zoomval';
  b.textContent = Math.round(ZOOM * 100) + '%';
  b.title = '单击回到 100%，双击输入自定义比例（50%–200%）';
  b.onclick = () => zoomValClick();
  return b;
}
function zoomEdit() {
  const val = document.getElementById('zoomVal');
  if (!val || val.tagName === 'INPUT') return;
  const inp = document.createElement('input');
  inp.id = 'zoomVal';
  inp.type = 'text';
  inp.inputMode = 'numeric';
  inp.className = 'zoombtn zoomval zoominput';
  inp.value = String(Math.round(ZOOM * 100));
  inp.maxLength = 4;
  inp.title = '输 50–200，回车确认，Esc 取消';
  val.replaceWith(inp);
  inp.focus();
  inp.select();
  let done = false;
  const finish = ok => {
    if (done) return;
    done = true;
    const n = parseFloat(String(inp.value).replace(/[^\d.]/g, ''));
    const btn = zoomMakeValBtn();
    if (inp.parentNode) inp.replaceWith(btn);
    if (ok && !isNaN(n) && n >= 50 && n <= 200) zoomApply(n / 100);
    else zoomApply(ZOOM);
  };
  inp.onkeydown = ev => {
    if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
    else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
  };
  inp.onblur = () => finish(true);
}
(function zoomInit() {
  let saved = 1;
  try { saved = parseFloat(localStorage.getItem('pageZoom') || '1') || 1; } catch (e) {}
  ZOOM = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, saved));
  document.documentElement.style.zoom = String(ZOOM);
  document.documentElement.style.setProperty('--page-zoom', String(ZOOM));
  const wire = () => {
    const out = document.getElementById('zoomOut');
    const inn = document.getElementById('zoomIn');
    const val = document.getElementById('zoomVal');
    if (val) val.textContent = Math.round(ZOOM * 100) + '%';
    if (out) out.onclick = () => zoomApply(ZOOM - ZOOM_STEP);
    if (inn) inn.onclick = () => zoomApply(ZOOM + ZOOM_STEP);
    if (val) {
      val.title = '单击回到 100%，双击输入自定义比例（50%–200%）';
      val.onclick = () => zoomValClick();
    }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();
  // Ctrl + 滚轮
  document.addEventListener('wheel', ev => {
    if (!ev.ctrlKey) return;
    ev.preventDefault();
    zoomApply(ZOOM + (ev.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP));
  }, { passive: false });
})();

// ── 滚轮调值：鼠标停在滑块 / 顶部「− 100% +」上，直接滚滚轮就能增减 ──
// 侧栏的滑块以前滚轮会带着侧栏一起滚，现在滚轮被它们自己吃掉，专心调值。
const wheelStepRange = (range, dy, big) => {
  if (!range) return;
  const step = (Number(range.step) || 1) * (big ? 5 : 1);
  const min = Number(range.min), max = Number(range.max);
  const cur = Number(range.value);
  const next = Math.max(min, Math.min(max, cur + (dy < 0 ? step : -step)));
  if (next === cur) return;
  range.value = String(next);
  range.dispatchEvent(new Event('input', { bubbles: true }));
  // 拖动结束才存盘的那些（背景暗度 / 字号），滚轮停下来 350ms 再当一次「拖完」
  clearTimeout(range._wheelCommit);
  range._wheelCommit = setTimeout(() => range.dispatchEvent(new Event('change', { bubbles: true })), 350);
};

// 事件委托：不逐个绑，页面后建出来的滑块（播放器音量）也能吃滚轮。
(function wheelControlsInit() {
  document.addEventListener('wheel', ev => {
    if (ev.ctrlKey || !ev.deltaY) return;          // Ctrl+滚轮 = 整页缩放，别抢
    const t = ev.target;
    if (!t || !t.closest) return;
    // 1) 任何 range 滑块（背景暗度 / 字号 / 播放器音量…）
    const range = t.closest('input[type="range"]');
    if (range) {
      ev.preventDefault();
      ev.stopPropagation();
      wheelStepRange(range, ev.deltaY, ev.shiftKey);
      return;
    }
    // 2) 顶部「− 100% +」：悬在任意一个上面都缩放
    const z = t.closest('#zoomOut, #zoomVal, #zoomIn');
    if (z) {
      ev.preventDefault();
      ev.stopPropagation();
      const d = (ev.deltaY < 0 ? 1 : -1) * ZOOM_STEP * (ev.shiftKey ? 3 : 1);
      zoomApply(ZOOM + d);
    }
  }, { passive: false });
})();

loadSettings().then(async () => {
  renderCustomNav();
  buildTopNav();
  const q = new URLSearchParams(location.search);
  const code = q.get('v');
  if (!code) {
    // 首页先显示；等浏览器空闲再预热，不抢首屏图片和用户的第一次点击
    setTimeout(() => {
      const run = () => warmTagCollCache().catch(() => {});
      if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 2500 });
      else run();
    }, 900);
    return showHome();
  }
  await openVideo(code);
  if (q.get('play') === '1' && state.current) startPlayer(state.current);
});
