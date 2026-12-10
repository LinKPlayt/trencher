import itertools, numpy as np
from bt import load, signals, run_sig, stats, boot
toks, _ = load(); toks.sort(key=lambda t: t['at'])
big = [t for t in toks if np.any((t['age'] >= 720) & (t['mcap'] >= 300e3))]
print('tokens', len(toks), 'reaching mcap>=300k after 12h:', len(big))
cut = int(len(big) * 0.6); tr, te = big[:cut], big[cut:]
CL = dict(slip=0.005, fee=0.003, alpha=0.5, wick=0.3)   # ~1.6% round trip (deep pools, low fee tier)
CM = dict(slip=0.01, fee=0.005, alpha=0.75, wick=0.2)   # ~3%
EX = {
  'swing': dict(stop=0.2, tp=0.4, tpf=1.0, tact=0, tdist=0, hold=480),
  'trail': dict(stop=0.2, tp=0, tpf=0, tact=0.25, tdist=0.15, hold=1440),
  'quick': dict(stop=0.1, tp=0.15, tpf=1.0, tact=0, tdist=0, hold=120),
}
rules = []
for amin, mlo, r1, r6 in itertools.product((720, 1440), (300e3, 1e6), (-0.3, -0.1, 0.0, 0.1), (-0.5, 0.0, 0.3)):
    rules.append(dict(name=f'big a{amin} mcap>{mlo/1e3:.0f}k r1h>={r1} r6h>={r6}', amin=amin,
                      mask=lambda k, mlo=mlo, r1=r1, r6=r6: (k['mcap'] >= mlo) & (k['r1h'] >= r1) & (k['r6h'] >= r6)))
for amin, mlo, d in itertools.product((720, 1440), (300e3, 1e6), (-0.2, -0.3, -0.4)):
    rules.append(dict(name=f'bigdip a{amin} mcap>{mlo/1e3:.0f}k r1h<={d} r5>0', amin=amin,
                      mask=lambda k, mlo=mlo, d=d: (k['mcap'] >= mlo) & (k['r1h'] <= d) & (k['r5'] > 0)))
res = []
for r in rules:
    s_tr = signals(tr, r); s_te = signals(te, r)
    for en, ex in EX.items():
        a = stats([x[1] for x in run_sig(s_tr, ex, CL)])
        if a['n'] >= 30: res.append((a['mean'], r['name'], en, a['n'], s_te, ex))
res.sort(key=lambda x: -x[0])
print('best on train (low cost ~1.6%):')
for m, name, en, n, s_te, ex in res[:8]:
    b = [x[1] for x in run_sig(s_te, ex, CL)]; c = [x[1] for x in run_sig(s_te, ex, CM)]
    sb, sc = stats(b), stats(c); lo, hi, p = boot(b)
    print(f'  train {m*100:6.2f}% n {n:3d} | TEST low {sb.get("mean",0)*100:6.2f}% CI[{lo*100:.1f},{hi*100:.1f}] n {sb["n"]} | mid {sc.get("mean",0)*100:6.2f}%  {en:5s} {name}')
