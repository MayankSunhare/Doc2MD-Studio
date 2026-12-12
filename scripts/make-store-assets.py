"""Generate Microsoft Store (AppX/MSIX) tile images into assets/appx/. Requires Pillow.

Tiles use the brand gradient with the white "M + down arrow" mark from assets/logo.svg.
"""
import os
from PIL import Image, ImageDraw

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "assets", "appx")
os.makedirs(OUT, exist_ok=True)

A, B = (0x25, 0x63, 0xEB), (0x7C, 0x3A, 0xED)
# Mark geometry in a 256-unit box (same as logo.svg), bounding box x 52..220, y 72..184
M = [(52, 184), (52, 72), (78, 72), (104, 106), (130, 72), (156, 72), (156, 184), (130, 184),
     (130, 114), (104, 148), (78, 114), (78, 184)]
ARROW = [(170, 72), (196, 72), (196, 132), (220, 132), (183, 184), (146, 132), (170, 132)]
MARK_W, MARK_H, MARK_X0, MARK_Y0 = 168, 112, 52, 72


def gradient(w, h):
    small = Image.new("RGB", (64, max(1, round(64 * h / w))))
    px = small.load()
    sw, sh = small.size
    for y in range(sh):
        for x in range(sw):
            t = (x / max(1, sw - 1) + y / max(1, sh - 1)) / 2
            px[x, y] = tuple(int(A[i] + (B[i] - A[i]) * t) for i in range(3))
    return small.resize((w, h), Image.BICUBIC)


def tile(w, h, mark_frac, rounded=False, transparent=False):
    """mark_frac: width of the mark as a fraction of min(w, h) (or of w for wide tiles)."""
    S = 4  # supersample
    W, H = w * S, h * S
    img = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    if not transparent:
        bg = gradient(W, H).convert("RGBA")
        if rounded:
            mask = Image.new("L", (W, H), 0)
            ImageDraw.Draw(mask).rounded_rectangle([0, 0, W - 1, H - 1], radius=int(min(W, H) * 0.22), fill=255)
            img.paste(bg, (0, 0), mask)
        else:
            img = bg
    mw = min(W, H) * mark_frac
    k = mw / MARK_W
    ox = (W - MARK_W * k) / 2 - MARK_X0 * k
    oy = (H - MARK_H * k) / 2 - MARK_Y0 * k
    d = ImageDraw.Draw(img)
    color = (255, 255, 255, 255) if not transparent else (*A, 255)
    for poly in (M, ARROW):
        d.polygon([(ox + x * k, oy + y * k) for x, y in poly], fill=color)
    return img.resize((w, h), Image.LANCZOS)


specs = {
    "StoreLogo.png": (50, 50, 0.62, True),
    "Square44x44Logo.png": (44, 44, 0.66, True),
    "SmallTile.png": (71, 71, 0.55, False),
    "Square150x150Logo.png": (150, 150, 0.50, False),
    "LargeTile.png": (310, 310, 0.45, False),
    "Wide310x150Logo.png": (310, 150, 0.55, False),
    "SplashScreen.png": (620, 300, 0.40, False),
}
for name, (w, h, frac, rounded) in specs.items():
    tile(w, h, frac, rounded=rounded).save(os.path.join(OUT, name))
    print("wrote", name, (w, h))

# Optional Store listing logos (uploaded in Partner Center, not part of the package)
from PIL import ImageFont

LOGOS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "assets", "store-logos")
os.makedirs(LOGOS, exist_ok=True)
tile(1080, 1080, 0.48).save(os.path.join(LOGOS, "box-art-1080x1080.png"))
tile(300, 300, 0.52).save(os.path.join(LOGOS, "app-tile-icon-300x300.png"))
tile(150, 150, 0.52).save(os.path.join(LOGOS, "app-tile-icon-150x150.png"))
tile(71, 71, 0.55).save(os.path.join(LOGOS, "app-tile-icon-71x71.png"))


def poster(w, h):
    """9:16 poster art: mark in the upper half, product name below it."""
    img = gradient(w, h).convert("RGBA")
    mark = tile(w, w, 0.50, transparent=True)
    # recolour the transparent-mode mark to white
    r, g, b, a = mark.split()
    white = Image.new("RGBA", mark.size, (255, 255, 255, 255))
    img.paste(white, (0, int(h * 0.36 - w / 2)), a)
    d = ImageDraw.Draw(img)
    try:
        f1 = ImageFont.truetype("C:/Windows/Fonts/segoeuib.ttf", int(w * 0.105))
        f2 = ImageFont.truetype("C:/Windows/Fonts/segoeui.ttf", int(w * 0.055))
    except OSError:
        f1 = f2 = ImageFont.load_default()
    for text, font, y in (("Doc2MD Studio", f1, 0.60), ("Documents to Markdown", f2, 0.69)):
        tw = d.textlength(text, font=font)
        d.text(((w - tw) / 2, h * y), text, font=font, fill=(255, 255, 255, 255))
    return img.convert("RGB")


poster(720, 1080).save(os.path.join(LOGOS, "poster-art-720x1080.png"))
poster(1440, 2160).save(os.path.join(LOGOS, "poster-art-1440x2160.png"))
print("wrote Store listing logos to assets/store-logos")
