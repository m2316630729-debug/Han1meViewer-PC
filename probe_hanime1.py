"""hanime1.me 系列站点结构解析验证：分组、搜索分页、详情、相关推荐。"""
import sys
from pathlib import Path

from bs4 import BeautifulSoup

P = Path(__file__).resolve().parent / "data" / "_probe"


def dump(name: str) -> None:
    path = P / name
    if not path.exists():
        print("missing", name)
        return
    soup = BeautifulSoup(path.read_text(encoding="utf-8"), "lxml")
    print("=" * 20, name, len(soup.get_text()))
    print("title:", (soup.title.get_text(strip=True) if soup.title else None))
    root = soup.select_one("#home-rows-wrapper")
    if root:
        print("-- home rows top children:")
        for ch in root.find_all(recursive=False):
            cards = len(ch.select("div.horizontal-card"))
            h = ch.select_one("h3")
            print("   ", ch.name, ch.get("class"), "cards=", cards,
                  "h3=", (h.get_text(" ", strip=True)[:24] if h else None))
    cards = soup.select("div.horizontal-card")
    print("-- cards:", len(cards))
    if cards:
        c = cards[0]
        a = c.select_one("a.video-link") or c.select_one("a[href]")
        img = c.select_one("img.main-thumb") or c.select_one("img")
        dur = c.select_one(".duration")
        ttl = c.select_one(".title")
        sub = c.select_one(".subtitle a")
        print("   href:", a.get("href") if a else None)
        print("   img:", (img.get("src") if img else None))
        print("   dur:", dur.get_text(strip=True) if dur else None)
        print("   title:", ttl.get_text(strip=True) if ttl else None)
        print("   sub:", sub.get_text(strip=True) if sub else None)


def detail() -> None:
    soup = BeautifulSoup((P / "hanime1_me_watch_v_1194.html").read_text(encoding="utf-8"), "lxml")
    print("=" * 20, "detail")
    print("title:", soup.select_one("#shareBtn-title").get_text(" ", strip=True))
    print("og:image:", soup.select_one('meta[property="og:image"]').get("content")[:110])
    player = soup.select_one("video#player")
    for src in player.find_all("source"):
        print("   source:", src.get("size"), src.get("src")[:110])
    print("artist:", soup.select_one("#video-artist-name").get_text(" ", strip=True))
    print("tags:", [t.get_text(" ", strip=True) for t in soup.select(".single-video-tag")])
    meta = soup.select(".video-details-wrapper")
    print("meta texts:", [m.get_text(" ", strip=True)[:60] for m in meta])
    cap = soup.select_one("div[class^=video-caption-text]")
    print("caption:", (cap.get_text(" ", strip=True)[:160] if cap else None))
    rel = soup.select_one("#related-tabcontent")
    print("related cards:", len(rel.select("div.horizontal-card")) if rel else 0)
    pl = soup.select_one("#playlist-scroll")
    print("playlist cards:", len(pl.select("div.horizontal-card")) if pl else 0)


if __name__ == "__main__":
    for n in sys.argv[1:] or ["hanime1_me_.html"]:
        dump(n)
    if not sys.argv[1:]:
        detail()
