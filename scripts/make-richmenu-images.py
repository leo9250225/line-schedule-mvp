# 把 AI 生成的圖示底圖（scripts/richmenu-src/*.jpg，2 列 x 3 欄）重新排版成 LINE 圖文選單：
# 每格擷取圖示、縮放後放在上方，下方疊中文字，輸出 2500x843 的 assets/richmenu/*.png（< 1MB）
# 用法：python3 scripts/make-richmenu-images.py
import json, os
from PIL import Image, ImageDraw, ImageFont, ImageChops, ImageFilter
import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'scripts', 'richmenu-src')
OUT = os.path.join(ROOT, 'assets', 'richmenu')
FONT = os.environ.get('RICHMENU_FONT', '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc')
W, H, GAP, PAD = 2500, 843, 18, 14

spec = json.load(open(os.path.join(ROOT, 'scripts', 'richmenus.json'), encoding='utf-8'))
THEME = {
    'resident': dict(text=(11, 94, 46), sub=(70, 140, 100), border=(170, 215, 185)),
    'guard': dict(text=(255, 255, 255), sub=(150, 200, 170), border=None),
    'manager': dict(text=(45, 58, 69), sub=(225, 120, 30), border=(205, 200, 192)),
}

def tile_boxes(w, h):
    cw, ch = w / 3, h / 2
    return [(int(c * cw), int(r * ch), int((c + 1) * cw), int((r + 1) * ch)) for r in range(2) for c in range(3)]

def extract_icon(tile: Image.Image):
    a = np.asarray(tile).astype(int)
    inset = 40  # 避開格子邊框與圓角
    inner = a[inset:-inset, inset:-inset]
    bg = np.median(inner.reshape(-1, 3), axis=0)
    dist = np.sqrt(((inner - bg) ** 2).sum(axis=2))
    ys, xs = np.where(dist > 45)
    y0, y1, x0, x1 = ys.min() + inset, ys.max() + inset, xs.min() + inset, xs.max() + inset
    p = 10
    box = (max(0, x0 - p), max(0, y0 - p), min(tile.width, x1 + p), min(tile.height, y1 + p))
    icon = tile.crop(box)
    ia = np.asarray(icon).astype(int)
    d = np.sqrt(((ia - bg) ** 2).sum(axis=2))
    alpha = np.clip((d - 12) / 28, 0, 1) * 255
    rgba = icon.convert('RGBA')
    rgba.putalpha(Image.fromarray(alpha.astype('uint8')))
    return rgba, tuple(int(x) for x in bg)

def rounded(draw, box, r, fill, outline=None):
    draw.rounded_rectangle(box, r, fill=fill, outline=outline, width=4 if outline else 0)

os.makedirs(OUT, exist_ok=True)
for key in ['resident', 'guard', 'manager']:
    th = THEME[key]
    src = Image.open(os.path.join(SRC, f'{key}.jpg')).convert('RGB')
    corner = src.getpixel((3, 3))
    out = Image.new('RGB', (W, H), corner)
    d = ImageDraw.Draw(out)
    big = ImageFont.truetype(FONT, 74)
    small = ImageFont.truetype(FONT, 40)
    for i, (sbox, obox) in enumerate(zip(tile_boxes(*src.size), tile_boxes(W, H))):
        tile = src.crop(sbox)
        icon, bg = extract_icon(tile)
        x0, y0, x1, y1 = obox[0] + PAD, obox[1] + PAD, obox[2] - PAD, obox[3] - PAD
        if i % 3 == 1: x0, x1 = x0 + GAP // 2, x1 - GAP // 2
        rounded(d, (x0, y0, x1, y1), 36, bg, th['border'])
        # 圖示放上半部，最高 235px
        s = min(235 / icon.height, 420 / icon.width)
        ic = icon.resize((max(1, int(icon.width * s)), max(1, int(icon.height * s))), Image.LANCZOS)
        cx = (x0 + x1) // 2
        top = y0 + 30 + (235 - ic.height) // 2
        out.paste(ic, (cx - ic.width // 2, top), ic)
        label = spec[key]['buttons'][i][0]
        text = label.split(' ', 1)[1] if ' ' in label else label
        soon = '即將推出' in text
        text = text.replace('（即將推出）', '')
        ty = y1 - 62
        if soon:
            tw = d.textlength(text, font=big)
            sw = d.textlength('即將推出', font=small) + 28
            sx = cx - (tw + sw) / 2
            d.text((sx, ty), text, font=big, fill=th['text'], anchor='lm')
            px = sx + tw + 16
            d.rounded_rectangle((px, ty - 26, px + sw - 4, ty + 28), 26, outline=th['sub'], width=3)
            d.text((px + (sw - 4) / 2, ty + 1), '即將推出', font=small, fill=th['sub'], anchor='mm')
        else:
            d.text((cx, ty), text, font=big, fill=th['text'], anchor='mm')
    path = os.path.join(OUT, f'{key}.png')
    out.save(path, optimize=True)
    if os.path.getsize(path) > 1_000_000:  # LINE 上限 1MB
        out.save(path.replace('.png', '.jpg'), quality=90)
    print(key, os.path.getsize(path) // 1024, 'KB')
