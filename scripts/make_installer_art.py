"""Generate flat, macOS-style artwork for the Inno Setup wizard."""
from __future__ import annotations

import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "installer"
OUT.mkdir(parents=True, exist_ok=True)
ASSETS = ROOT / "assets"

ACCENT = (0, 113, 227)
BG = (245, 245, 247)
INK = (29, 29, 31)
MUTED = (110, 110, 115)


def _font(size: int, bold: bool = False):
    candidates = [
        r"C:\Windows\Fonts\msyhbd.ttc" if bold else r"C:\Windows\Fonts\msyh.ttc",
        r"C:\Windows\Fonts\segoeuib.ttf" if bold else r"C:\Windows\Fonts\segoeui.ttf",
        r"C:\Windows\Fonts\simhei.ttf",
        r"C:\Windows\Fonts\arial.ttf",
    ]
    for path in candidates:
        try:
            return ImageFont.truetype(path, size)
        except Exception:
            continue
    return ImageFont.load_default()


def _icon(size: int) -> Image.Image:
    with Image.open(ASSETS / "app.png") as im:
        return im.convert("RGBA").resize((size, size), Image.Resampling.LANCZOS)


def make_side() -> None:
    W, H = 164, 314
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)
    d.rectangle((0, 0, W, 6), fill=ACCENT)

    icon = _icon(84)
    img.paste(icon, ((W - 84) // 2, 52), icon)

    f_title = _font(17, bold=True)
    f_sub = _font(11)
    for i, line in enumerate(("CopyParty", "面板")):
        tw = d.textlength(line, font=f_title)
        d.text(((W - tw) / 2, 152 + i * 24), line, font=f_title, fill=INK)
    sub = "文件共享 · 一步到位"
    tw = d.textlength(sub, font=f_sub)
    d.text(((W - tw) / 2, 214), sub, font=f_sub, fill=MUTED)

    d.line((40, 250, W - 40, 250), fill=(209, 209, 214), width=1)
    d.text(((W - d.textlength("v1.0.0", font=f_sub)) / 2, 262), "v1.0.0", font=f_sub, fill=MUTED)
    img.save(OUT / "wizard_side.bmp", "BMP")


def make_small() -> None:
    for name, size in (("wizard_small.bmp", 55), ("wizard_small2.bmp", 64)):
        img = Image.new("RGB", (size, size), ACCENT)
        icon = _icon(int(size * 0.76))
        img.paste(icon, ((size - icon.width) // 2, (size - icon.height) // 2), icon)
        img.save(OUT / name, "BMP")


if __name__ == "__main__":
    make_side()
    make_small()
    print("wizard artwork written to", OUT)
    sys.exit(0)
