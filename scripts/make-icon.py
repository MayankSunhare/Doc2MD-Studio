"""Generate assets/icon.ico (and icon.png) to match assets/logo.svg. Requires Pillow."""
import os
from PIL import Image, ImageDraw

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "assets")
S = 1024  # draw large, then downscale for smooth edges
k = S / 256


def gradient(size):
    a, b = (0x25, 0x63, 0xEB), (0x7C, 0x3A, 0xED)
    img = Image.new("RGB", (size, size))
    px = img.load()
    for y in range(size):
        for x in range(size):
            t = (x + y) / (2 * (size - 1))
            px[x, y] = tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))
    return img


grad = gradient(256).resize((S, S))
mask = Image.new("L", (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle([8 * k, 8 * k, 248 * k, 248 * k], radius=56 * k, fill=255)
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
img.paste(grad, (0, 0), mask)

d = ImageDraw.Draw(img)
P = lambda pts: [(x * k, y * k) for x, y in pts]  # noqa: E731
# "M"
d.polygon(P([(52, 184), (52, 72), (78, 72), (104, 106), (130, 72), (156, 72), (156, 184), (130, 184),
             (130, 114), (104, 148), (78, 114), (78, 184)]), fill="white")
# down arrow
d.polygon(P([(170, 72), (196, 72), (196, 132), (220, 132), (183, 184), (146, 132), (170, 132)]), fill="white")

png = img.resize((256, 256), Image.LANCZOS)
png.save(os.path.join(ROOT, "icon.png"))
png.save(os.path.join(ROOT, "icon.ico"), sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
print("Wrote", os.path.join(ROOT, "icon.ico"))
