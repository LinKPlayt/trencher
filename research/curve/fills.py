"""The curve rules under three stop-fill models (PREREGISTERED_E.md, amendment). Written before cohort E was opened.

S3 (variants.sim) sells a stopped trade at exactly the stop price whenever a 1-minute low touches it. A curve can fall
through the stop inside one minute (a dev dump is one transaction), and the app's paper losers average about -37%
where S3's never pass -40%. So each rule is scored three ways:
  stop  - min(stop price, the minute's open): S3 as before (optimistic)
  close - min(stop price, the minute's open, the minute's close): if the minute ended below the stop, sell there
  mid   - halfway between the two: puts losers near the app's paper losers, so it is the main model
Costs a side: low 2%, app 3.3% (the app's paper fill model), high 4%.

Rules (all on "real by both": the volume check at the crossing, known before entry, and the Jupiter check):
  R1  S3: cross 90%, stop 25%, sell at the open of the first minute at least 1 minute after graduation, 60-minute limit
  R2  R1 when vol5 (USD volume of the crossing candle and the 5 before it) is $4k to $8k
  R3  cross 95%, stop 15%, sell at the open of the first minute starting at or after graduation, 60-minute limit,
      vol5 $4k to $8k at the 95% crossing (found by searching cohorts A to D, so only E can test it)
  R4  R3's entry level and exits, without the band, when the curve went from 50% to 95% fast: the crossing candle
      starts at most 1 minute after the first candle that closed at or above 50% (also found on A to D)

Usage: python3 fills.py E=dirE [ALL=dirA,dirB,...]   (a group named E also prints the pre-registered verdict)"""
import json, os, sys
import numpy as np
from variants import load_dir
from realcross import churn

APP = {'buy': 0.033, 'sell': 0.033}
RULES = {
    'R1': dict(X=0.9, stop=0.25, exit_delay=1, band=None),
    'R2': dict(X=0.9, stop=0.25, exit_delay=1, band=(4000, 8000)),
    'R3': dict(X=0.95, stop=0.15, exit_delay=0, band=(4000, 8000)),
    'R4': dict(X=0.95, stop=0.15, exit_delay=0, band=None, max_rise_min=1),
}
# The new candidates (found on A to D) share the 0.05 among themselves: each needs p < 0.025.
P_BAR = {'R1': 0.05, 'R2': 0.05, 'R3': 0.025, 'R4': 0.025}
FILLS = ('stop', 'mid', 'close')


def sim(m, tk, X, stop, exit_delay, band, cost, fill, max_wait=60, max_rise_min=None):
    """One trade's return, or None (never crossed, missed, failed a check, or no candle to price the exit)."""
    prog = m.progress(tk['c']); t, o, c, l, grad = tk['t'], tk['o'], tk['c'], tk['l'], tk['grad']
    hit = np.where(prog >= X)[0]
    if not len(hit): return None
    i = hit[0]
    if prog[i] >= 0.995 or churn(m, tk, i) < 0.9: return None
    if band is not None and not (band[0] <= tk['v'][max(0, i - 5):i + 1].sum() <= band[1]): return None
    if max_rise_min is not None and (t[i] - t[np.where(prog >= 0.5)[0][0]]) / 60 > max_rise_min: return None
    j = i + 1
    if j >= len(t): return None
    t0, px0 = t[j], o[j]
    if grad and t0 >= grad: return None  # graduated before the entry candle opened: a miss
    entry = px0 * (1 + cost['buy'])
    for k in range(j, len(t)):
        if grad and t[k] >= grad + exit_delay * 60:
            return (o[k] * (1 - cost['sell']) / entry - 1, True)
        if not grad or t[k] + 60 <= grad:
            sp = px0 * (1 - stop)
            if l[k] <= sp:
                f_stop = min(sp, o[k]); f_close = min(f_stop, c[k])
                f = {'stop': f_stop, 'close': f_close, 'mid': (f_stop + f_close) / 2}[fill]
                return (f * (1 - cost['sell']) / entry - 1, False)
            if (t[k] - t0) / 60 >= max_wait:
                return (c[k] * (1 - cost['sell']) / entry - 1, False)
    if not grad: return (c[-1] * (1 - cost['sell']) / entry - 1, False)
    return None


def run(dirs):
    seen, res = set(), {}
    for d in dirs:
        m, toks = load_dir(os.path.abspath(d))
        info = json.load(open(os.path.join(os.path.abspath(d), 'cohort_info.json')))
        costs = {'low': m.COSTS['low'], 'app': APP, 'high': m.COSTS['high']}
        for tk in toks:
            if tk['mint'] in seen: continue
            seen.add(tk['mint'])
            prog = m.progress(tk['c'])
            if prog.max() < 0.9: continue
            jup = (info.get(tk['mint']) or {}).get('bondingCurve')
            if not (bool(tk['grad']) or (jup is not None and abs(prog[-1] * 100 - jup) <= 10)): continue
            for rn, kw in RULES.items():
                for fill in FILLS:
                    for cn, cost in costs.items():
                        r = sim(m, tk, cost=cost, fill=fill, **kw)
                        if r is not None: res.setdefault((rn, fill, cn), []).append(r)
    return res, m.boot


def stats(rs, boot):
    a = np.array([r[0] for r in rs]); g = np.array([r[1] for r in rs])
    (_, _), p = boot(a)
    s = np.sort(a)
    return dict(n=len(a), mean=a.mean(), p=p, grad=g.mean(), median=np.median(a), win=np.mean(a > 0),
                ex5=s[:-5].mean() if len(s) > 5 else np.nan)


def verdict(res, boot):
    """The amendment's decision, applied mechanically to cohort E."""
    def ok(rn):
        mid, close = res.get((rn, 'mid', 'app')), res.get((rn, 'close', 'app'))
        if not mid or not close: return False, 'no trades'
        sm, sc = stats(mid, boot), stats(close, boot)
        passed = sm['mean'] > 0 and sm['p'] < P_BAR[rn] and sc['mean'] > 0
        return passed, f"mid@app {sm['mean']*100:+.1f}% (p={sm['p']:.3f}), close@app {sc['mean']*100:+.1f}%"
    out = {rn: ok(rn) for rn in RULES}
    for rn, (passed, why) in out.items():
        print(f'  {rn}: {"PASS" if passed else "fail"}  {why}')
    if out['R3'][0]: return 'R3 passes: the play switches to R3 and stays on by default in paper mode'
    if out['R4'][0]: return 'R4 passes: the play switches to R4 and stays on by default in paper mode'
    if out['R2'][0]: return 'R2 passes: the play adopts the volume band and stays on by default in paper mode'
    if out['R1'][0]: return 'R1 passes: the play stays as it is, on by default in paper mode'
    return 'no rule passes with realistic fills: the play goes off by default (still available as a setting)'


if __name__ == '__main__':
    for arg in sys.argv[1:]:
        name, dirs = arg.split('=')
        res, boot = run(dirs.split(','))
        for rn in RULES:
            for fill in FILLS:
                parts = []
                for cn in ('low', 'app', 'high'):
                    rs = res.get((rn, fill, cn))
                    if not rs: parts.append(f'{cn} n=0'); continue
                    s = stats(rs, boot)
                    parts.append(f"{cn} {s['mean']*100:+5.1f}% (p={s['p']:.3f})")
                s = stats(res[(rn, fill, 'app')], boot) if res.get((rn, fill, 'app')) else None
                tail = (f"  | app: n={s['n']} graduated {s['grad']*100:.0f}% win {s['win']*100:.0f}% median {s['median']*100:+.1f}% "
                        f"without top 5 {s['ex5']*100:+.1f}%") if s else ''
                print(f'{name:4s} {rn} fill {fill:5s} ' + '  '.join(parts) + tail)
        if name == 'E':
            print('verdict (PREREGISTERED_E.md, amendment):')
            print('  ' + verdict(res, boot))
