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
  return `<div class="lk-sites-full">
    <h3>目前支持的网站 <small>实测跑通 + yt-dlp 原生 + 通用兜底</small></h3>
    ${LK_SITES.map(group => `<div class="lk-site-group">
      <div class="lk-site-g">${esc(group.g)}</div>
      <div class="lk-site-rows">${group.items.map(([site, note]) =>
        `<div class="lk-site-row"><b>${esc(site)}</b><span>${esc(note)}</span></div>`).join('')}</div>
    </div>`).join('')}
  </div>`;
}
