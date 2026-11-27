"""アプリのアイコン（build/icon.png, build/icon.ico）を作る。 python make-icon.py"""
from pathlib import Path

from PIL import Image, ImageDraw

S = 1024
out = Path(__file__).resolve().parent.parent / "build"
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))

# 背景：縦のグラデーションの角丸四角
bg = Image.new("RGBA", (S, S))
top, bottom = (46, 56, 74), (20, 24, 33)
for y in range(S):
    t = y / (S - 1)
    bg.paste(tuple(round(a + (b - a) * t) for a, b in zip(top, bottom)) + (255,), (0, y, S, y + 1))
mask = Image.new("L", (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle((40, 40, S - 40, S - 40), radius=210, fill=255)
img.paste(bg, (0, 0), mask)

d = ImageDraw.Draw(img)
# 人のシルエット（頭と肩）
body = Image.new("L", (S, S), 0)
bd = ImageDraw.Draw(body)
bd.ellipse((362, 268, 662, 568), fill=255)                 # 頭
bd.rounded_rectangle((232, 640, 792, 1100), radius=260, fill=255)  # 肩
body = Image.composite(body, Image.new("L", (S, S), 0), mask)
img.paste((236, 240, 246, 255), (0, 0), body)

# 顔検出の緑の枠と、番号札
green = (47, 227, 106, 255)
d.rounded_rectangle((300, 206, 724, 630), radius=26, outline=green, width=46)
d.rounded_rectangle((300, 150, 430, 236), radius=18, fill=green)

img.resize((512, 512), Image.LANCZOS).save(out / "icon.png")
img.save(out / "icon.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
print("ok", out)
