"""用 hanime1.me 官方 tab_logo.png 生成应用图标。

官方 logo 原图 51x75，里面 H 的笔画只占 31x75（比例 0.41），直接等比缩放放进
方形画布会显得又细又窄。原站在标签栏/任务栏里显示出来的 H 是比例约 0.625 的
粗壮形状，所以这里把 H 裁出来，按 WIDE_RATIO 非等比拉宽，再居中放到方形画布。
"""
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent
SRC = ROOT / "data" / "logo.png"          # 从原站抓下来的官方图
STATIC = ROOT / "static"
OUT_PNG = STATIC / "icon-h-256.png"
OUT_ICO = STATIC / "icon-h.ico"
SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256]
CANVAS = 256
HEIGHT = 220                               # H 在画布里的高度
WIDE_RATIO = 0.625                         # H 的宽/高（对齐原站显示效果）


def build() -> Image.Image:
    logo = Image.open(SRC).convert("RGBA")
    glyph = logo.crop(logo.split()[3].getbbox())      # 只留 H 的笔画
    tw = round(HEIGHT * WIDE_RATIO)
    glyph = glyph.resize((tw, HEIGHT), Image.LANCZOS)
    canvas = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    canvas.paste(glyph, ((CANVAS - tw) // 2, (CANVAS - HEIGHT) // 2), glyph)
    return canvas


def main() -> None:
    if not SRC.is_file():
        raise SystemExit(f"missing {SRC}")
    img = build()
    img.save(OUT_PNG)
    img.save(OUT_ICO, sizes=[(s, s) for s in SIZES])
    # 兜底副本：index.html 走 icon-h.*，/favicon.ico 路由与 .lnk 走这两个旧名
    img.save(STATIC / "icon-256.png")
    (STATIC / "favicon.ico").write_bytes(OUT_ICO.read_bytes())
    for p in (OUT_PNG, OUT_ICO, STATIC / "favicon.ico", STATIC / "icon-256.png"):
        print(p.name, p.stat().st_size, "bytes")
    print("H box", img.split()[3].getbbox())


if __name__ == "__main__":
    main()
