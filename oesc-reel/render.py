"""OESC reel — 1080x1920 @ 60fps, 26.0 s. Deterministic time-driven frames.

Visual rule: one satellite scan-sweep, developed three ways:
  1) it ignites sector words (o espaco ja faz parte do dia a dia)
  2) a ripple from it grows a connected constellation (mapear/conectar/planejar)
  3) it closes the orbit ring of the OESC mark.
Palette + type sampled from oesc.ufsc.br. Copy verified against the site.
"""
import math, subprocess, sys
import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageFilter

W, H, FPS, DUR = 1080, 1920, 60, 26.0
N = int(DUR * FPS)
FONT = "fonts/"

# ---- palette (sampled from oesc.ufsc.br css) ----
BG0 = (7, 17, 41)        # 071129
BG1 = (13, 26, 56)
INK = (255, 255, 255)
SOFT = (220, 227, 234)   # dce3ea
MUT = (150, 165, 188)
DIM = (104, 120, 144)
CYAN = (159, 217, 235)   # 9fd9eb
TEAL = (66, 165, 198)    # 42a5c6
BLUE = (127, 168, 224)   # 7fa8e0
DEEP = (37, 95, 143)     # 255f8f

def roboto(w, s): return ImageFont.truetype(FONT+f"Roboto-{w}.ttf", s)
def mono(w, s):  return ImageFont.truetype(FONT+f"IBMPlexMono-{w}.ttf", s)

# ---- easing / timing helpers ----
def clamp01(x): return 0.0 if x < 0 else (1.0 if x > 1 else x)
def seg(t, a, b): return clamp01((t - a) / (b - a)) if b > a else (1.0 if t >= b else 0.0)
def eoc(x):  x = clamp01(x); return 1 - (1 - x) ** 3
def eiq(x):  x = clamp01(x); return x * x * (3 - 2 * x)
def eob(x):
    x = clamp01(x); c1, c3 = 1.70158, 2.70158
    return 1 + c3 * (x - 1) ** 3 + c1 * (x - 1) ** 2
def lerp(a, b, k): return a + (b - a) * k

# ---- precomputed statics ----
rng = np.random.default_rng(7)
yy = np.linspace(0, 1, H)[:, None]
grad = (np.array(BG0)[None, None, :] * (1 - yy[..., None]) +
        np.array(BG1)[None, None, :] * yy[..., None])
ry = (np.arange(H)[:, None] - H * 0.38) / H
rx = (np.arange(W)[None, :] - W * 0.5) / W
rad = np.clip(1 - np.sqrt(rx * rx + ry * ry) * 1.35, 0, 1)[..., None]
grad = grad + rad * np.array([10, 18, 34])[None, None, :]
BG = np.clip(grad, 0, 255).astype(np.uint8)

NS = 170
stars = dict(
    x=rng.uniform(0, W, NS), y=rng.uniform(0, H, NS),
    r=rng.uniform(0.7, 1.9, NS), ph=rng.uniform(0, 6.28, NS),
    sp=rng.uniform(0.4, 1.6, NS), a=rng.uniform(0.10, 0.4, NS))

gx, gy = np.meshgrid(np.arange(48, W, 62), np.arange(120, H - 60, 62))
GX, GY = gx.ravel().astype(np.float32), gy.ravel().astype(np.float32)

# sweep geometry: tilted line x = p + (y-H/2)*tan(th)
TH = math.radians(12.0)
TAN = math.tan(TH)
SW_A, SW_B = 0.20, 3.90
P0, P1 = -380.0, W + 380.0
def sweep_p(t): return lerp(P0, P1, eiq(seg(t, SW_A, SW_B)))
_lt = np.linspace(SW_A, SW_B, 2000)
_lp = np.array([sweep_p(x) for x in _lt])
def t_when_p(p): return float(np.interp(p, _lp, _lt))

WORDS = [  # sector words (site: o espaco ja faz parte do dia a dia)
    ("IA",           490,  300),
    ("ENERGIA",      815,  425),
    ("AGRO",         235,  505),
    ("CLIMA",        172,  695),
    ("MAR",          872,  665),
    ("CIDADES",      228, 1275),
    ("LOGÍSTICA",    800, 1335),
    ("DEFESA CIVIL", 540, 1505),
]
WORD_FONT = roboto(500, 50); WORD_TRK = 6
WORDS = [(wd, wx, wy, t_when_p(wx - (wy - H / 2) * TAN)) for wd, wx, wy in WORDS]

NODES = [("UNIVERSIDADES", 255,  620), ("EMPRESAS", 830,  700),
         ("SOCIEDADE",     805, 1350), ("GOVERNO",  300, 1290)]
NODE_T = [4.80, 5.25, 6.05, 5.65]
RING_C, RING_R = (540.0, 770.0), 165.0
RING_PTS = [(RING_C[0] + RING_R * math.cos(math.radians(a)),
             RING_C[1] + RING_R * math.sin(math.radians(a)))
            for a in (-90, 0, 90, 180)]

crng = np.random.default_rng(21)
DOTS = []
while len(DOTS) < 110:
    x, y = crng.uniform(95, W - 95), crng.uniform(250, 1670)
    if all((x - a) ** 2 + (y - b) ** 2 > 78 ** 2 for a, b in DOTS):
        DOTS.append((float(x), float(y)))
DOTS = np.array(DOTS)
DCEN = np.array([540.0, 960.0])
DDIST = np.sqrt(((DOTS - DCEN) ** 2).sum(1))
edges = set()
for i in range(len(DOTS)):
    d = np.sqrt(((DOTS - DOTS[i]) ** 2).sum(1)); d[i] = 1e9
    for j in np.argsort(d)[:2]:
        if d[j] < 270: edges.add((min(i, int(j)), max(i, int(j))))
edges = sorted(edges)
EMID = np.array([(DOTS[a] + DOTS[b]) / 2 for a, b in edges])
EMD = np.sqrt(((EMID - DCEN) ** 2).sum(1))
HL = [k for k in range(0, len(edges), max(1, len(edges) // 6))][:6]

PZ0, PZ1, PZ2 = np.array([150.0, 1590.0]), np.array([430.0, 1080.0]), np.array([935.0, 420.0])
def bez(u): return ((1 - u) ** 2) * PZ0 + 2 * (1 - u) * u * PZ1 + u * u * PZ2

# ---- drawing helpers ----
def new_layer(): return Image.new("RGBA", (W, H), (0, 0, 0, 0))

def text_w(font, s, trk):
    return sum(font.getlength(c) for c in s) + trk * max(0, len(s) - 1)

def tracked(d, cx, cy, s, font, trk, fill):
    w = text_w(font, s, trk)
    asc, desc = font.getmetrics()
    x, y = cx - w / 2, cy - (asc + desc) / 2
    for c in s:
        d.text((x, y), c, font=font, fill=fill)
        x += font.getlength(c) + trk

def col(col, a):  # proper alpha
    return tuple(int(v) for v in col) + (int(255 * clamp01(a)),)

def dot(d, x, y, r, c, a=1.0):
    if a <= 0.003 or r <= 0.2: return
    d.ellipse([x - r, y - r, x + r, y + r], fill=col(c, a))

def glow_dot(d, x, y, r, c, a=1.0):  # additive glow layer: darken rgb
    if a <= 0.003: return
    d.ellipse([x - r, y - r, x + r, y + r], fill=tuple(int(v * a) for v in c))

def line(d, p0, p1, c, wdt, a=1.0):
    if a <= 0.003: return
    d.line([(float(p0[0]), float(p0[1])), (float(p1[0]), float(p1[1]))],
           fill=col(c, a), width=max(1, int(round(wdt))))

def ring_outline(d, x, y, r, c, a=1.0, wdt=2):
    if a <= 0.003: return
    d.ellipse([x - r, y - r, x + r, y + r], outline=col(c, a), width=wdt)

def text_layer(s, font, trk, c):
    w = int(text_w(font, s, trk)) + 8
    asc, desc = font.getmetrics()
    h = asc + desc + 8
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    tracked(ImageDraw.Draw(img), w / 2, h / 2, s, font, trk, tuple(c) + (255,))
    return img

def paste_center(base, img, cx, cy, alpha=1.0, blur=0.0, dy=0.0, scale=1.0):
    if alpha <= 0.004: return
    if scale != 1.0:
        img = img.resize((max(1, int(img.width * scale)), max(1, int(img.height * scale))), Image.BILINEAR)
    if blur > 0.3:
        img = img.filter(ImageFilter.GaussianBlur(blur))
    if alpha < 0.999:
        img = img.copy()  # never mutate the shared cached layer
        img.putalpha(img.getchannel("A").point(lambda v: int(v * alpha)))
    base.alpha_composite(img, (int(cx - img.width / 2), int(cy - img.height / 2 + dy)))

TL = {}
def tl(key, s, font, trk, c):
    if key not in TL: TL[key] = text_layer(s, font, trk, c)
    return TL[key]

def draw_stars(d, t, mul=1.0):
    tw = 0.72 + 0.28 * np.sin(t * stars["sp"] + stars["ph"])
    for x, y, r, a in zip(stars["x"], stars["y"], stars["r"], stars["a"]):
        dot(d, x, y, r, SOFT, a * mul * 1.0)
    # twinkle applied via alpha below (cheap: redraw subset)
def draw_stars_t(d, t, mul=1.0):
    tw = 0.72 + 0.28 * np.sin(t * stars["sp"] + stars["ph"])
    for x, y, r, a, w in zip(stars["x"], stars["y"], stars["r"], stars["a"], tw):
        dot(d, x, y, r, SOFT, a * mul * w)

def center_line(ov, t, t_in, t_out, l1, l2, size=78):
    """the protected read: one place, stable baseline, blur-in, fade-out"""
    k = eoc(seg(t, t_in, t_in + 0.28))
    if k <= 0: return
    al = k * (1 - eoc(seg(t, t_out, t_out + 0.25)))
    if al <= 0: return
    blur = (1 - k) * 8
    dy = lerp(18, 0, k)
    f = roboto(500, size)
    i1 = tl("c1" + l1, l1, f, 1, INK)
    i2 = tl("c2" + l2, l2, f, 1, INK)
    paste_center(ov, i1, 540, 898, alpha=al, blur=blur, dy=dy)
    paste_center(ov, i2, 540, 992, alpha=al, blur=blur, dy=dy)

# ---- beats ----
def beat1(t, ov, gl):
    d = ImageDraw.Draw(ov); g = ImageDraw.Draw(gl)
    p = sweep_p(t) if t >= SW_A else P0
    live = t >= SW_A - 0.05
    wout = 1 - eoc(seg(t, 4.20, 4.50))   # everything leaves for beat 2
    if wout <= 0: return
    if live:
        xl = p + (GY - H / 2) * TAN
        boost = np.exp(-((GX - xl) / 70.0) ** 2)
        for x, y, b in zip(GX, GY, boost):
            dot(d, x, y, 1.7, BLUE, (0.15 + 0.55 * b) * wout)
    else:
        for x, y in zip(GX[::2], GY[::2]):
            dot(d, x, y, 1.5, BLUE, 0.13 * wout)
    if live and t < 4.45:
        fade = (1 - seg(t, 4.05, 4.45)) * wout
        y0, y1 = -40, H + 40
        x0, x1 = p + (y0 - H / 2) * TAN, p + (y1 - H / 2) * TAN
        for k, (wdt, al) in enumerate([(30, 0.05), (16, 0.09), (7, 0.15)]):
            line(d, (x0 - k * 8, y0), (x1 - k * 8, y1), CYAN, wdt, al * fade)
            line(g, (x0 - k * 8, y0), (x1 - k * 8, y1), CYAN, wdt, al * fade * 0.8)
        line(d, (x0, y0), (x1, y1), CYAN, 3, 0.9 * fade)
        line(d, (x0, y0), (x1, y1), INK, 1.4, 0.95 * fade)
        line(g, (x0, y0), (x1, y1), CYAN, 4, 0.55 * fade)
        sy = 300.0; sx = p + (sy - H / 2) * TAN
        for k in range(1, 9):
            tk = t - k * 0.03
            if tk < SW_A: break
            pk = sweep_p(tk) + (sy - H / 2) * TAN
            dot(d, pk, sy, 3.4 - k * 0.3, CYAN, (0.5 - k * 0.055) * fade)
        glow_dot(g, sx, sy, 8, CYAN, 0.95 * fade)
        dot(d, sx, sy, 4.5, INK, fade)
    for wd, wx, wy, tig in WORDS:
        if t < tig: continue
        k = seg(t, tig, tig + 0.22)
        pop = lerp(1.16, 1.0, eoc(k))
        al = eoc(seg(t, tig, tig + 0.12)) * 0.92 * wout
        if k < 1: glow_dot(g, wx, wy, 60 * (1 - k) + 20, TEAL, 0.35 * (1 - k))
        paste_center(ov, tl("w" + wd, wd, WORD_FONT, WORD_TRK, INK), wx, wy, alpha=al, scale=pop)
    center_line(ov, t, 1.50, 4.20, "Economia espacial", "não é só satélite.")

def beat2(t, ov, gl):
    d = ImageDraw.Draw(ov); g = ImageDraw.Draw(gl)
    lab_out = 1 - eoc(seg(t, 7.65, 7.95))
    quad = [(0, 1), (1, 2), (2, 3), (3, 0)]
    qk = seg(t, 6.3, 7.3)
    if qk > 0:
        pts = [(n[1], n[2]) for n in NODES]
        for qi, (a, b) in enumerate(quad):
            kk = clamp01(qk * 4 - qi)
            if kk <= 0: continue
            ex = lerp(pts[a][0], pts[b][0], kk); ey = lerp(pts[a][1], pts[b][1], kk)
            line(d, pts[a], (ex, ey), TEAL, 2, 0.42)
    for (nm, nx, ny), tn in zip(NODES, NODE_T):
        if t < tn: continue
        k = seg(t, tn, tn + 0.5)
        pk = eob(k)
        dot(d, nx, ny, 8 * pk, CYAN, 0.95)
        dot(d, nx, ny, 3.4 * pk, INK, 1.0)
        glow_dot(g, nx, ny, 26, TEAL, 0.55)
        pr = seg(t, tn, tn + 0.55)
        if pr < 1:
            ring_outline(d, nx, ny, lerp(10, 52, eoc(pr)), CYAN, 0.5 * (1 - pr), 2)
        la = eoc(seg(t, tn + 0.1, tn + 0.4)) * 0.92 * lab_out
        paste_center(ov, tl("n" + nm, nm, mono(500, 31), 3, SOFT), nx, ny - 52,
                     alpha=la, dy=lerp(10, 0, eoc(seg(t, tn + 0.1, tn + 0.4))))
    center_line(ov, t, 5.50, 7.60, "Tudo isso já acontece", "em Santa Catarina.")

def ring_draw(d, g, cx, cy, r, frac, alpha, wdt=3.5, sat_ang=None):
    if alpha <= 0.004 or frac <= 0: return
    a0 = -90.0; a1 = a0 + 360.0 * frac
    steps = max(8, int(90 * frac))
    pts = [(cx + r * math.cos(math.radians(lerp(a0, a1, i / steps))),
            cy + r * math.sin(math.radians(lerp(a0, a1, i / steps)))) for i in range(steps + 1)]
    d.line([(float(x), float(y)) for x, y in pts], fill=col(CYAN, min(1, alpha)),
           width=max(1, int(round(wdt))), joint="curve")
    g.line([(float(x), float(y)) for x, y in pts], fill=tuple(int(v * min(1, alpha) * 0.5) for v in CYAN),
           width=max(1, int(round(wdt + 3))), joint="curve")
    if sat_ang is not None:
        sx = cx + r * math.cos(math.radians(sat_ang)); sy = cy + r * math.sin(math.radians(sat_ang))
        for k in range(1, 10):
            ak = sat_ang - k * 4.5
            dot(d, cx + r * math.cos(math.radians(ak)), cy + r * math.sin(math.radians(ak)),
                3.2 - k * 0.26, CYAN, (0.45 - k * 0.045) * alpha)
        glow_dot(g, sx, sy, 20, CYAN, 0.8 * alpha)
        dot(d, sx, sy, 5, INK, alpha)

def beat3(t, ov, gl):
    d = ImageDraw.Draw(ov); g = ImageDraw.Draw(gl)
    xout = 1 - eoc(seg(t, 11.00, 11.35))
    if xout <= 0: return
    fly = eiq(seg(t, 8.0, 8.38))
    fade_nodes = 1 - seg(t, 8.30, 8.60)
    if fade_nodes > 0:
        pts = [(n[1], n[2]) for n in NODES]
        for a, b in [(0, 1), (1, 2), (2, 3), (3, 0)]:
            line(d, pts[a], pts[b], TEAL, 2, 0.42 * fade_nodes)
        for (nm, nx, ny), rp in zip(NODES, RING_PTS):
            x, y = lerp(nx, rp[0], fly), lerp(ny, rp[1], fly)
            dot(d, x, y, 8, CYAN, 0.95 * fade_nodes)
            dot(d, x, y, 3.4, INK, fade_nodes)
    rk = eoc(seg(t, 8.30, 8.80))
    rscale = lerp(1.0, 1.6, eiq(seg(t, 11.00, 11.45)))
    sat_ang = -90 + (t - 8.0) * (360 / 3.2)
    if rk > 0:
        ring_draw(d, g, RING_C[0], RING_C[1], RING_R * rscale, rk,
                  min(1, rk * 1.4) * xout, sat_ang=sat_ang)
    f = roboto(700, 148); trk = 26
    widths = [f.getlength(c) for c in "OESC"]
    total = sum(widths) + trk * 3
    x = 540 - total / 2
    for i, c in enumerate("OESC"):
        k = eoc(seg(t, 8.60 + i * 0.05, 8.95 + i * 0.05))
        if k > 0:
            paste_center(ov, tl("L" + c, c, f, 0, INK), x + widths[i] / 2, 1078,
                         alpha=k * xout, dy=lerp(22, 0, k))
        x += widths[i] + trk
    s1 = tl("s3a", "Observatório da Economia", roboto(400, 41), 1, SOFT)
    s2 = tl("s3b", "Espacial Catarinense", roboto(400, 41), 1, SOFT)
    k1 = eoc(seg(t, 9.30, 9.62)) * xout
    paste_center(ov, s1, 540, 1195, alpha=k1 * 0.95, dy=lerp(16, 0, eoc(seg(t, 9.30, 9.62))))
    paste_center(ov, s2, 540, 1252, alpha=k1 * 0.95, dy=lerp(16, 0, eoc(seg(t, 9.30, 9.62))))
    kk = tl("s3k", "FAPESC CP Nº 027/2026 · NOVA ECONOMIA ESPACIAL", mono(400, 25), 2, MUT)
    paste_center(ov, kk, 540, 1345, alpha=eoc(seg(t, 9.80, 10.1)) * 0.95 * xout)

def beat4(t, ov, gl):
    d = ImageDraw.Draw(ov); g = ImageDraw.Draw(gl)
    mout = 1 - eoc(seg(t, 17.30, 17.80))
    if mout <= 0: return
    verbs = [("MAPEAR", 11.20, 13.20, "o que Santa Catarina já sabe fazer"),
             ("CONECTAR", 13.20, 15.40, "universidades, empresas e governo"),
             ("PLANEJAR", 15.40, 17.55, "diagnóstico, prioridades e roadmap")]
    for (x, y), dist in zip(DOTS, DDIST):
        tig = 11.15 + dist / 1400.0 * 0.9
        if t < tig: continue
        k = seg(t, tig, tig + 0.22)
        dot(d, x, y, lerp(1.6, 3.0, eoc(k)), BLUE, lerp(0.0, 0.62, eoc(k)) * mout)
        if k < 1: glow_dot(g, x, y, 10, TEAL, 0.3 * (1 - k))
    if t >= 13.25:
        for (a, b), md in zip(edges, EMD):
            tig = 13.30 + md / 1400.0 * 1.0
            if t < tig: continue
            k = eoc(seg(t, tig, tig + 0.3))
            p0, p1 = DOTS[a], DOTS[b]
            line(d, p0, (lerp(p0[0], p1[0], k), lerp(p0[1], p1[1], k)), TEAL, 2, 0.34 * mout)
        pk = seg(t, 14.55, 15.35)
        if 0 < pk < 1:
            for hi in HL:
                a, b = edges[hi]
                u = eiq(pk)
                px, py = lerp(DOTS[a][0], DOTS[b][0], u), lerp(DOTS[a][1], DOTS[b][1], u)
                dot(d, px, py, 3.4, CYAN, 0.9 * math.sin(pk * math.pi) * mout)
                glow_dot(g, px, py, 14, CYAN, 0.5 * math.sin(pk * math.pi))
    if t >= 15.5:
        pk = eiq(seg(t, 15.5, 16.7))
        steps = max(2, int(70 * pk))
        pts = [bez(u / 70.0) for u in range(steps + 1)]
        for i in range(1, len(pts)):
            line(d, pts[i - 1], pts[i], CYAN, 3, (0.25 + 0.65 * (i / max(1, len(pts)))) * mout)
            if i % 6 == 0:
                line(g, pts[i - 1], pts[i], CYAN, 5, 0.25 * mout)
        for cu in (0.33, 0.66, 1.0):
            tc = 15.5 + 1.2 * (1 - (1 - cu) ** 0.5)
            k = seg(t, tc, tc + 0.3)
            if k <= 0: continue
            cx, cy = bez(cu)
            dot(d, cx, cy, 6 * eob(k), CYAN, 0.95 * mout)
            glow_dot(g, cx, cy, 18, CYAN, 0.5 * mout)
            pr = seg(t, tc, tc + 0.5)
            if pr < 1:
                ring_outline(d, cx, cy, lerp(8, 34, eoc(pr)), CYAN, 0.5 * (1 - pr) * mout, 2)
    vf = roboto(700, 104); lf = mono(400, 29)
    for v, t0, t1, lab in verbs:
        ain = seg(t, t0, t0 + 0.26); aout = seg(t, t1 - 0.15, t1 + 0.15)
        if ain <= 0 or aout >= 1: continue
        al = eoc(ain) * (1 - eoc(aout))
        dy = lerp(26, 0, eoc(ain)) - eoc(aout) * 24
        blur = (1 - eoc(ain)) * 7
        paste_center(ov, tl("v" + v, v, vf, 10, INK), 540, 928, alpha=al, blur=blur, dy=dy)
        paste_center(ov, tl("l" + v, lab, lf, 1, MUT), 540, 1022, alpha=al * 0.95, blur=blur, dy=dy)

def beat5(t, ov, gl):
    d = ImageDraw.Draw(ov)
    fout = 1 - eoc(seg(t, 21.15, 21.55))
    rows = [("48", "PESQUISADORES", 18.00, 690),
            ("6", "MESORREGIÕES", 18.70, 960),
            ("1", "REDE ESTADUAL", 19.40, 1230)]
    nf = roboto(700, 128); lf = mono(500, 30)
    for num, lab, t0, y in rows:
        k = seg(t, t0, t0 + 0.34)
        if k <= 0: continue
        kk = eoc(k) * fout
        val = num if k >= 1 else str(max(1, int(round(int(num) * eoc(seg(t, t0, t0 + 0.3))))))
        paste_center(ov, tl("n5" + val + lab, val, nf, 4, INK), 540, y,
                     alpha=kk, scale=lerp(1.12, 1.0, kk), dy=-24 * (1 - fout))
        paste_center(ov, tl("l5" + lab, lab, lf, 4, MUT), 540, y + 96,
                     alpha=kk * 0.95, dy=lerp(12, 0, kk) - 24 * (1 - fout))
    for y, t0 in ((826, 18.15), (1096, 18.85)):
        k = eoc(seg(t, t0, t0 + 0.3)) * fout
        if k <= 0: continue
        wdt = 150 * k
        line(d, (540 - wdt, y - 24 * (1 - fout)), (540 + wdt, y - 24 * (1 - fout)), DEEP, 2, 0.55)

def beat6(t, ov, gl):
    d = ImageDraw.Draw(ov); g = ImageDraw.Draw(gl)
    cx, cy, r = 540.0, 780.0, 150.0
    kin = eoc(seg(t, 21.35, 22.0))
    if kin > 0:
        rr = r * lerp(1.5, 1.0, kin)
        flash = seg(t, 22.0, 22.30)
        boost = 1.0
        if 0 < flash < 1: boost += 0.7 * math.sin(flash * math.pi)
        sat_t = min(t, 23.60) - 21.35
        sat_ang = -90 + sat_t * 160.0
        ring_draw(d, g, cx, cy, rr, kin, min(1, kin * 1.3) * min(boost, 1.6), sat_ang=sat_ang)
        if 0 < flash < 1:
            fa = -90 + 360 * eiq(flash)
            fx = cx + rr * math.cos(math.radians(fa)); fy = cy + rr * math.sin(math.radians(fa))
            glow_dot(g, fx, fy, 30, CYAN, 0.9)
            dot(d, fx, fy, 5, INK, 1)
    f = roboto(700, 120); trk = 22
    widths = [f.getlength(c) for c in "OESC"]
    total = sum(widths) + trk * 3; x = 540 - total / 2
    for i, c in enumerate("OESC"):
        k = eoc(seg(t, 22.20 + i * 0.045, 22.52 + i * 0.045))
        if k > 0:
            paste_center(ov, tl("F" + c, c, f, 0, INK), x + widths[i] / 2, 1082,
                         alpha=k, dy=lerp(18, 0, k))
        x += widths[i] + trk
    for s, fnt, trk2, c, t0, y in [
            ("Integrar a rede", roboto(500, 47), 1, SOFT, 22.60, 1198),
            ("oesc.ufsc.br", mono(500, 44), 1, CYAN, 22.90, 1292),
            ("SpaceLab · UFSC", mono(400, 24), 2, DIM, 23.20, 1388)]:
        k = eoc(seg(t, t0, t0 + 0.3))
        if k <= 0: continue
        paste_center(ov, tl("f6" + s, s, fnt, trk2, c), 540, y, alpha=k * 0.97, dy=lerp(14, 0, k))

# ---- frame ----
def render(t):
    ov = new_layer()
    gl = Image.new("RGB", (W, H), (0, 0, 0))
    draw_stars_t(ImageDraw.Draw(ov), t)
    if t < 4.55: beat1(t, ov, gl)
    if 4.45 <= t < 8.0: beat2(t, ov, gl)
    if 7.95 <= t < 11.5: beat3(t, ov, gl)
    if 10.95 <= t < 17.85: beat4(t, ov, gl)
    if 17.55 <= t < 21.6: beat5(t, ov, gl)
    if t >= 21.15: beat6(t, ov, gl)
    frame = Image.alpha_composite(Image.fromarray(BG).convert("RGBA"), ov).convert("RGB")
    arr = np.asarray(frame).astype(np.float32)
    gsm = gl.resize((W // 4, H // 4), Image.BILINEAR).filter(ImageFilter.GaussianBlur(5))
    arr += np.asarray(gsm.resize((W, H), Image.BILINEAR)).astype(np.float32)
    arr += rng.standard_normal((H, W, 1)).astype(np.float32) * 1.1
    return np.clip(arr, 0, 255).astype(np.uint8)

if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "full"
    if mode == "proof":
        for ts in sys.argv[2].split(","):
            t = float(ts)
            Image.fromarray(render(t)).save(f"out/proof_{t:05.2f}.png")
            print("saved", t)
    else:
        cmd = ["ffmpeg", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24",
               "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
               "-c:v", "libx264", "-preset", "medium", "-crf", "18",
               "-pix_fmt", "yuv420p", "-movflags", "+faststart", "out/video_silent.mp4"]
        p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.DEVNULL)
        import time; t0 = time.time()
        for i in range(N):
            p.stdin.write(render(i / FPS).tobytes())
            if i % 240 == 0:
                print(f"frame {i}/{N}  {time.time()-t0:.0f}s", flush=True)
        p.stdin.close(); p.wait()
        print("done", time.time() - t0)
