import re, sys, httpx
from bs4 import BeautifulSoup

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

BASE = "https://hanimeone.me/"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36"
H = {"User-Agent": UA, "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8"}

def get(url, **kw):
    r = httpx.get(url, headers=H, timeout=25, follow_redirects=True, **kw)
    print("GET", url, "->", r.status_code, len(r.text))
    return r

def video_codes(html):
    return list(dict.fromkeys(re.findall(r"watch\?v=(\w+)", html)))

r = get(BASE)
s = BeautifulSoup(r.text, "lxml")
print("title:", s.title.string if s.title else None)
rows = s.select("div#home-rows-wrapper > div")
print("home rows:", len(rows))
cards = s.select("div[class^=horizontal-card]")
print("horizontal cards:", len(cards))
simple = s.select(".home-rows-videos-div")
print("simple cards:", len(simple))
codes = video_codes(r.text)
print("codes sample:", codes[:10])

rs = get(BASE + "search", params={"page": 1, "query": "原神"})
ss = BeautifulSoup(rs.text, "lxml")
print("search cards:", len(ss.select("div[class^=horizontal-card]")))
print("search maxpage markers:", [x.get_text(" ", strip=True) for x in ss.select(".pagination a")][:8])

if codes:
    rv = get(BASE + "watch", params={"v": codes[0]})
    sv = BeautifulSoup(rv.text, "lxml")
    print("video title:", (sv.select_one("#shareBtn-title") or {}).get_text(strip=True) if sv.select_one("#shareBtn-title") else None)
    player = sv.select_one("video#player")
    print("player:", bool(player))
    if player:
        print("sources:", [(x.get("size"), x.get("src", "")[:80]) for x in player.find_all("source")][:5])
    print("script source regex:", re.findall(r"const source = '(.+)'", rv.text)[:1])
