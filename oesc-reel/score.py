"""Original score + sound design for the OESC reel. 48 kHz stereo.

Structure follows the picture:
  0.0-4.5  airy Am pad, satellite sweep whoosh (panned L->R), word ticks
  4.5-8.0  soft pulse + sparse plucks enter; node pops
  8.0      title boom; ring shimmer; OESC letters
 11.0-17.6 build: pulse, hats, verb-switch whooshes, checkpoint pings
 17.6-18.0 deliberate REST (music cuts for the stats)
 18.0-21.2 quiet pad + ascending plucks on 48 / 6 / 1
 21.2-22.3 swell into the ring flash (sparkle at 22.0)
 22.2-26.0 resolving C add9 chord, long decay, shimmer tail
"""
import numpy as np, wave

SR = 48000
DUR = 26.0
N = int(SR * DUR)
L = np.zeros(N); R = np.zeros(N)
rng = np.random.default_rng(11)

def add(sig, l, r, t0):
    i = int(t0 * SR)
    n = min(len(sig), N - i)
    if n > 0:
        L[i:i+n] += sig[:n] * l
        R[i:i+n] += sig[:n] * r

def tone(f, dur, a=0.005, d=None, harm=((1, 1.0), (2, 0.35), (3, 0.12)), vib=0.0):
    n = int(dur * SR); t = np.arange(n) / SR
    d = d or dur
    env = np.minimum(t / max(a, 1e-4), 1.0) * np.exp(-3.2 * t / d)
    s = sum(amp * np.sin(2*np.pi*f*h*t + (vib*np.sin(2*np.pi*5.3*t) if vib else 0))
            for h, amp in harm)
    return s * env

def noise(dur):
    return rng.standard_normal(int(dur * SR))

def fft_bp(x, lo, hi, soft=0.3):
    X = np.fft.rfft(x)
    f = np.fft.rfftfreq(len(x), 1/SR)
    m = 1/(1+np.exp(-(f-lo)/(lo*soft+1))) * 1/(1+np.exp((f-hi)/(hi*soft+1)))
    return np.fft.irfft(X*m, len(x))

def sweep_noise(dur, f0, f1, q=0.4):
    """noise with center freq sweeping f0->f1 (chunked FFT)"""
    n = int(dur * SR); out = np.zeros(n)
    chunks = 24; cn = n // chunks
    for c in range(chunks):
        u = c / (chunks - 1)
        fc = f0 * (f1/f0) ** u
        seg_ = noise((cn + 1024) / SR)
        seg_ = fft_bp(seg_, fc * (1-q), fc * (1+q))[:cn]
        out[c*cn:(c+1)*cn] = seg_
    return out

def place_pan(sig, t0, pan, amp):
    """pan 0..1 (L..R)"""
    add(sig * amp * math_cos(pan), sig * amp * math_sin(pan), t0)

def math_cos(p): return math.sqrt(1 - p)
def math_sin(p): return math.sqrt(p)

import math

# ---------- music ----------
def pad_chord(freqs, t0, dur, amp=0.16, att=1.2, rel=1.6):
    n = int(dur * SR); t = np.arange(n) / SR
    env = np.minimum(t / att, 1) * np.minimum((dur - t) / rel, 1).clip(0, 1)
    trem = 1 + 0.08 * np.sin(2*np.pi*0.4*t)
    for k, f in enumerate(freqs):
        det = 1 + 0.0012 * (1 if k % 2 else -1)
        s = (np.sin(2*np.pi*f*t) + 0.4*np.sin(2*np.pi*f*det*t + 0.7)
             + 0.18*np.sin(2*np.pi*f*2*t))
        pan = 0.5 + 0.22 * np.sin(k * 2.1)
        add(s * env * trem * amp / len(freqs), math.sqrt(1-pan), math.sqrt(pan), t0)

A2,E3,A3,C4 = 110.0, 164.81, 220.0, 261.63
F2,C3,F3,A3b = 87.31, 130.81, 174.61, 220.0
C3b,G3,C4b,E4 = 130.81, 196.0, 261.63, 329.63
G2b,D3b,G3b,B3 = 98.0, 146.83, 196.0, 246.94
Cfin = [130.81, 196.0, 261.63, 329.63, 587.33]

pad_chord([A2,E3,A3,C4], 0.0, 5.4, amp=0.15)
pad_chord([F2,C3,F3,A3b], 5.0, 5.4, amp=0.15)
pad_chord([C3b,G3,C4b,E4], 10.0, 5.4, amp=0.16)
pad_chord([G2b,D3b,G3b,B3], 15.0, 3.2, amp=0.17)
# rest 17.6-18.0 handled by not scheduling anything loud here
pad_chord([A2,E3,A3,C4], 18.0, 3.4, amp=0.10, att=0.8)
swell = sweep_noise(1.4, 400, 6000) * np.linspace(0, 1, int(1.4*SR))**2
add(swell, 0.5, 0.5, 20.7)
pad_chord(Cfin, 22.2, 3.8, amp=0.20, att=0.35, rel=2.8)

# pulse from 4.5 (skip the rest and the tail)
bt = 4.5
k = 0
while bt < 17.55:
    n = int(0.16 * SR); t = np.arange(n)/SR
    f = 78 * np.exp(-9*t) + 44
    s = np.sin(2*np.pi*np.cumsum(f)/SR) * np.exp(-16*t) * 0.20
    add(s, 0.5, 0.5, bt)
    bt += 0.625; k += 1
# hats from 11.0
bt = 11.0 + 0.3125
while bt < 17.5:
    s = fft_bp(noise(0.05), 6000, 16000) * np.exp(-np.arange(int(0.05*SR))/(0.012*SR)) * 0.05
    add(s, 0.35, 0.65, bt)
    bt += 0.625
# arp plucks 5.0-17.5 (A minor pentatonic, deterministic pattern)
pent = [220.0, 261.63, 293.66, 329.63, 392.0, 440.0, 523.25, 587.33]
prng = np.random.default_rng(5)
bt = 5.0
i = 0
while bt < 17.5:
    if prng.random() < 0.72:
        f = pent[int(prng.integers(0, len(pent)))]
        s = tone(f, 0.5, a=0.004, d=0.22, harm=((1,1),(2,0.2)))
        pan = 0.3 + 0.4 * ((i % 3) / 2)
        add(s * 0.085, math.sqrt(1-pan), math.sqrt(pan), bt)
    bt += 0.3125; i += 1
# title boom at 8.0
n = int(1.0*SR); t = np.arange(n)/SR
f = 46 + 30*np.exp(-14*t)
boom = np.sin(2*np.pi*np.cumsum(f)/SR) * np.exp(-4.5*t) * 0.5
add(boom, 0.5, 0.5, 8.0)
add(fft_bp(noise(0.3), 200, 2000) * np.exp(-np.arange(int(0.3*SR))/(0.05*SR)) * 0.10, 0.5, 0.5, 8.0)
# ring-complete shimmer 8.3-8.9
sh = fft_bp(noise(0.6), 3000, 9000) * np.hanning(int(0.6*SR)) * 0.06
add(sh, 0.4, 0.6, 8.3)
# stat plucks: ascending
for t0, f in ((18.0, 329.63), (18.7, 440.0), (19.4, 523.25)):
    add(tone(f, 0.9, a=0.004, d=0.4, harm=((1,1),(2,0.3),(3,0.1))) * 0.16, 0.5, 0.5, t0)
# flash sparkle 22.0
add(tone(2093.0, 0.5, a=0.002, d=0.25, harm=((1,1),(2.7,0.2))) * 0.12, 0.5, 0.5, 22.0)
add(fft_bp(noise(0.9), 5000, 14000) * np.exp(-np.arange(int(0.9*SR))/(0.25*SR)) * 0.09, 0.45, 0.55, 22.0)
# final soft boom under the chord
n = int(1.2*SR); t = np.arange(n)/SR
add(np.sin(2*np.pi*52*t) * np.exp(-5*t) * 0.22, 0.5, 0.5, 22.2)

# ---------- foley ----------
# sweep whoosh 0.2-3.9 panned with the satellite
dur = 3.7
wn = sweep_noise(dur, 250, 1500)
env = np.hanning(len(wn)) * 0.5 + 0.5 * np.linspace(0.4, 1, len(wn))
pan_arr = np.linspace(0.12, 0.88, len(wn))
i0 = int(0.2 * SR)
n = min(len(wn), N - i0)
L[i0:i0+n] += wn[:n] * env[:n] * (1 - pan_arr[:n]) * 0.55
R[i0:i0+n] += wn[:n] * env[:n] * pan_arr[:n] * 0.55
# word ignition ticks (times from render.py geometry, approximated)
import importlib.util
spec = importlib.util.spec_from_file_location("rnd", "render.py")
# avoid importing render (heavy); hardcode ignition times computed below instead
WORD_T = [(1.31, 0.45), (1.86, 0.75), (1.62, 0.22), (1.44, 0.16),
          (2.10, 0.81), (2.85, 0.21), (3.05, 0.74), (3.30, 0.50)]
for t0, pan in WORD_T:
    s = (fft_bp(noise(0.06), 2000, 8000) * 0.5 +
         tone(1350, 0.06, a=0.001, d=0.03, harm=((1,1),)) * 0.5)
    add(s * 0.10, math.sqrt(1-pan), math.sqrt(pan), t0)
# node pops
for t0, pan in ((4.80, 0.24), (5.25, 0.77), (5.65, 0.28), (6.05, 0.75)):
    add(tone(680, 0.12, a=0.002, d=0.05, harm=((1,1),(2,0.3))) * 0.11,
        math.sqrt(1-pan), math.sqrt(pan), t0)
# verb switch whooshes
for t0 in (13.12, 15.32):
    s = sweep_noise(0.35, 500, 2400) * np.hanning(int(0.35*SR)) * 0.09
    add(s, 0.4, 0.6, t0)
# checkpoint pings
for t0, f in ((16.06, 1568.0), (16.47, 1760.0), (16.70, 1975.5)):
    add(tone(f, 0.25, a=0.002, d=0.1, harm=((1,1),)) * 0.07, 0.5, 0.5, t0)
# riser into the rest (17.0-17.6, cuts dead at 17.6)
rs = sweep_noise(0.6, 300, 3000) * np.linspace(0, 1, int(0.6*SR))**2 * 0.12
rs[int(0.55*SR):] = 0
add(rs, 0.5, 0.5, 17.0)

# ---------- master ----------
mix = np.stack([L, R], 1)
# gentle fade in/out
fi = int(0.05*SR); mix[:fi] *= np.linspace(0, 1, fi)[:, None]
fo = int(0.4*SR); mix[-fo:] *= np.linspace(1, 0, fo)[:, None] ** 1.5
peak = np.abs(mix).max()
mix = mix / peak * 0.72
pcm = (mix * 32767).astype(np.int16)
with wave.open("out/score.wav", "wb") as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR)
    w.writeframes(pcm.tobytes())
print("score.wav written", pcm.shape, "peak", float(np.abs(mix).max()))
