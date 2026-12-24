"""Generate the application icon, tray icons and logo assets.

Usage: py -3.11 scripts/make_assets.py
"""
from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "assets"
ASSETS.mkdir(parents=True, exist_ok=True)

C1 = (0, 113, 227)    # Apple system blue (flat, no gradient)
C2 = (0, 113, 227)
WHITE = (255, 255, 255, 255)


def _flat(size: int) -> Image.Image:
    """Flat solid colour background (macOS style, no gradient)."""
    return Image.new("RGB", (size, size), C1).convert("RGBA")


def make_icon(size: int = 1024, status: str | None = None) -> Image.Image:
    ss = 2
    S = size * ss
    grad = _flat(S)

    mask = Image.new("L", (S, S), 0)
    md = ImageDraw.Draw(mask)
    pad = int(S * 0.035)
    radius = int(S * 0.225)
    md.rounded_rectangle((pad, pad, S - pad, S - pad), radius=radius, fill=255)

    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    img.paste(grad, (0, 0), mask)

    # share / mesh glyph: three nodes joined together
    glyph = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(glyph)
    n1 = (S * 0.315, S * 0.335)
    n2 = (S * 0.685, S * 0.335)
    n3 = (S * 0.500, S * 0.690)
    lw = int(S * 0.072)
    for a, b in ((n1, n2), (n1, n3), (n2, n3)):
        d.line((a[0], a[1], b[0], b[1]), fill=WHITE, width=lw)
    r = int(S * 0.098)
    for n in (n1, n2, n3):
        d.ellipse((n[0] - r, n[1] - r, n[0] + r, n[1] + r), fill=WHITE)
    # accent dot in the middle of the mesh
    rm = int(S * 0.028)
    cx, cy = S * 0.500, S * 0.455
    d.ellipse((cx - rm, cy - rm, cx + rm, cy + rm), fill=(255, 255, 255, 235))
    img = Image.alpha_composite(img, glyph)

    if status:
        dot = Image.new("RGBA", (S, S), (0, 0, 0, 0))
        dd = ImageDraw.Draw(dot)
        cx, cy = S * 0.785, S * 0.785
        ro = int(S * 0.155)
        ri = int(S * 0.108)
        dd.ellipse((cx - ro, cy - ro, cx + ro, cy + ro), fill=(255, 255, 255, 255))
        dd.ellipse((cx - ri, cy - ri, cx + ri, cy + ri), fill=status)
        img = Image.alpha_composite(img, dot)

    return img.resize((size, size), Image.Resampling.LANCZOS)


def main() -> None:
    master = make_icon(1024)
    master.save(ASSETS / "app.png")
    master.resize((256, 256), Image.Resampling.LANCZOS).save(
        ASSETS / "app.ico",
        format="ICO",
        sizes=[(16, 16), (20, 20), (24, 24), (32, 32), (40, 40), (48, 48), (64, 64), (128, 128), (256, 256)],
    )

    statuses = {
        "tray_on": (52, 199, 89, 255),      # Apple systemGreen
        "tray_off": (142, 142, 147, 255),   # Apple systemGray
        "tray_err": (255, 59, 48, 255),     # Apple systemRed
        "tray_starting": (255, 149, 0, 255),# Apple systemOrange
    }
    for name, color in statuses.items():
        make_icon(64, status=color).save(ASSETS / f"{name}.png")


if __name__ == "__main__":
    main()
