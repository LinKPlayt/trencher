"""Entry rules and standard exits shared by the research scripts."""
import itertools
import numpy as np

EXITS = {
    'tight': dict(stop=0.15, tp=0.3, tpf=1.0, tact=0, tdist=0, hold=60),
    'std': dict(stop=0.25, tp=0.5, tpf=0.5, tp2=1.5, tact=0.4, tdist=0.25, hold=120, be=True),
    'wide': dict(stop=0.35, tp=1.0, tpf=0.5, tp2=3.0, tact=0.6, tdist=0.3, hold=240, be=True),
    'runner': dict(stop=0.3, tp=0, tpf=0, tact=0.5, tdist=0.3, hold=480),
    'scalp': dict(stop=0.1, tp=0.15, tpf=1.0, tact=0, tdist=0, hold=30),
    'long': dict(stop=0.5, tp=2.0, tpf=0.5, tp2=5.0, tact=1.0, tdist=0.4, hold=1440, be=True),
}

def rules():
    out = []
    def add(name, mask, **kw):
        out.append(dict(name=name, mask=mask, **kw))

    for amin in (30, 90, 180, 360, 720):
        add(f'base a{amin}', lambda k: np.ones(len(k['t']), bool), amin=amin)
    for amin, r1, rg, mc in itertools.product((30, 90, 180, 360), (0.1, 0.25, 0.5, 1.0), (-0.5, 0, 0.5, 1.0), (0, 50e3, 150e3)):
        add(f'trend a{amin} r1h>{r1} rg>{rg} mcap>{mc/1e3:.0f}k',
            lambda k, r1=r1, rg=rg, mc=mc: (k['r1h'] >= r1) & (k['rg'] >= rg) & (k['mcap'] >= mc), amin=amin)
    for amin, r6, r1lo, r1hi in itertools.product((90, 180, 360), (0.5, 1.0, 2.0), (-0.4, -0.25, -0.15), (-0.1, 0.0)):
        add(f'dip a{amin} r6h>{r6} r1h[{r1lo},{r1hi}] r5>0',
            lambda k, r6=r6, a=r1lo, b=r1hi: (k['r6h'] >= r6) & (k['r1h'] >= a) & (k['r1h'] <= b) & (k['r5'] > 0), amin=amin)
    for amin, km, r1 in itertools.product((30, 90, 180, 360), (3, 5, 8), (0.0, 0.2)):
        add(f'volspike a{amin} v5>{km}x r1h>{r1}',
            lambda k, km=km, r1=r1: (k['v5'] >= km * np.maximum(k['v1h'] - k['v5'], 1) / 11) & k['green'] & (k['r1h'] >= r1) & (k['v5'] >= 2000), amin=amin)
    for amin, lo, hi, r1 in itertools.product((30, 90, 180), (20e3, 50e3, 100e3, 300e3), (100e3, 300e3, 1e6, 1e9), (-1, 0.0, 0.2)):
        if hi <= lo:
            continue
        add(f'mcap a{amin} [{lo/1e3:.0f}k,{hi/1e3:.0f}k] r1h>{r1}',
            lambda k, lo=lo, hi=hi, r1=r1: (k['mcap'] >= lo) & (k['mcap'] < hi) & (k['r1h'] >= r1), amin=amin)
    for amin, v1 in itertools.product((30, 90, 180, 360), (5e3, 20e3, 50e3, 150e3)):
        add(f'active a{amin} v1h>{v1/1e3:.0f}k r1h>0', lambda k, v1=v1: (k['v1h'] >= v1) & (k['r1h'] > 0), amin=amin)
        add(f'active a{amin} v1h>{v1/1e3:.0f}k', lambda k, v1=v1: (k['v1h'] >= v1), amin=amin)
    for amin, ddmin, rec in itertools.product((60, 180, 360), (-0.6, -0.8), (0.3, 0.6, 1.0)):
        add(f'wave2 a{amin} dd<{ddmin} r1h>{rec}', lambda k, d=ddmin, r=rec: (np.minimum.accumulate(k['dd']) <= d) & (k['r1h'] >= r), amin=amin)
    for amin, win, v1 in itertools.product((90, 180, 360), ('hi1h', 'hi3h'), (5e3, 20e3)):
        add(f'breakout a{amin} >{win} v1h>{v1/1e3:.0f}k', lambda k, w=win, v1=v1: (k['c'] > k[w]) & (k['v1h'] >= v1), amin=amin)
    for amin, r6, r1 in itertools.product((180, 360, 720), (0.5, 1.0, 3.0), (0.0, 0.1)):
        add(f'survivor a{amin} r6h>{r6} r1h>{r1}', lambda k, r6=r6, r1=r1: (k['r6h'] >= r6) & (k['r1h'] >= r1), amin=amin)
    for amin, r24 in itertools.product((720, 1440), (1.0, 3.0)):
        add(f'day a{amin} r24h>{r24} r1h>0', lambda k, r24=r24: (k['r24h'] >= r24) & (k['r1h'] > 0), amin=amin)
    return out


def turnover_rules():
    """Volume relative to market cap ("turnover"), the signal the learned filters found."""
    out = []
    def add(name, mask, **kw):
        out.append(dict(name=name, mask=mask, **kw))
    for amin, w, x, mlo, mhi, rising, r1 in itertools.product(
            (30, 60, 120), ('v15', 'v1h'), (0.1, 0.25, 0.5, 1.0, 2.0), (15e3, 30e3), (150e3, 500e3, 1e9),
            (False, True), (-1.0, 0.0)):
        if w == 'v15' and x > 1.0:
            continue
        def m(k, w=w, x=x, mlo=mlo, mhi=mhi, rising=rising, r1=r1):
            ok = (k[w] >= x * k['mcap']) & (k['mcap'] >= mlo) & (k['mcap'] < mhi) & (k['r1h'] >= r1)
            if rising:
                ok &= (k['v15'] * 4 > k['v1h']) & k['green']
            return ok
        add(f"turnover a{amin} {w}>{x}xmcap mcap[{mlo/1e3:.0f}k,{mhi/1e3:.0f}k]{' rising' if rising else ''} r1h>{r1}", m, amin=amin, amax=1440)
    return out
