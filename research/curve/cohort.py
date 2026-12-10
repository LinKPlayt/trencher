"""
Unbiased cohort of pump.fun launches (research only, not part of the app).

1. Every create transaction in a time window (the pump.fun mint authority signs every create).
2. The mint of each (getTransaction), processed in random order so a partial run is still an unbiased sample.
3. Jupiter batch token info: graduated or not, when, lifetime buy volume.
4. 1-minute USD candles from creation for every token with enough buying to have got far up its curve.

Usage: python3 cohort.py HOURS_BACK HOURS_SKIP   e.g. 22 2 = creates from 22h ago to 2h ago.
"""
import json, os, random, sys, threading, time
from concurrent.futures import ThreadPoolExecutor
import requests

# A cohort's data lives in its own folder: COHORT=data/A python3 ...  (default: this folder)
D = os.path.abspath(os.environ.get('COHORT') or os.path.dirname(os.path.abspath(__file__)))
os.makedirs(os.path.join(D, 'c1m'), exist_ok=True)
RPC = 'https://solana-rpc.publicnode.com'
MINT_AUTH = 'TSLvdd1pWpHVjahSpsvCXUbgwsL3JAcvokwaKt1eokM'
SOL = 'So11111111111111111111111111111111111111112'
BACK = float(sys.argv[1]) if len(sys.argv) > 1 else 22
SKIP = float(sys.argv[2]) if len(sys.argv) > 2 else 2
MIN_BUY_USD = 1500
ALL = os.environ.get('ALL') == '1'  # chart every launch (needed when the window is older than Jupiter's 24h stats)  # a token that got 80% up its curve had at least ~$4k of net buying
loc = threading.local()


def S():
    if not hasattr(loc, 's'):
        loc.s = requests.Session()
        loc.s.headers['user-agent'] = 'research-client'
    return loc.s


def rpc(m, p, tries=6):
    for i in range(tries):
        try:
            r = S().post(RPC, json={'jsonrpc': '2.0', 'id': 1, 'method': m, 'params': p}, timeout=30).json()
            if 'result' in r:
                return r['result']
        except Exception:
            pass
        time.sleep(0.5 * (i + 1) + random.random())
    return None


SIG_RPC = os.environ.get('SIG_RPC', RPC)
ARCHIVE = 'https://api.mainnet-beta.solana.com'


def rpc_at(url, m, p, tries=6):
    for i in range(tries):
        try:
            r = S().post(url, json={'jsonrpc': '2.0', 'id': 1, 'method': m, 'params': p}, timeout=60).json()
            if 'result' in r and r['result'] is not None:
                return r['result']
        except Exception:
            pass
        time.sleep(0.5 * (i + 1) + random.random())
    return None


def save(name, obj):
    tmp = os.path.join(D, name + '.tmp')
    json.dump(obj, open(tmp, 'w'))
    os.replace(tmp, os.path.join(D, name))


def list_sigs():
    f = os.path.join(D, 'create_sigs.json')
    if os.path.exists(f):
        return json.load(open(f))
    now = time.time()
    lo, hi = now - BACK * 3600, now - SKIP * 3600
    out, before = [], os.environ.get('BEFORE')
    while True:
        p = {'limit': 1000}
        if before:
            p['before'] = before
        page = rpc_at(SIG_RPC, 'getSignaturesForAddress', [MINT_AUTH, p], tries=12)
        if not page:
            break
        before = page[-1]['signature']
        out += [[x['signature'], x['blockTime']] for x in page if not x['err'] and lo <= (x['blockTime'] or 0) <= hi]
        if (page[-1]['blockTime'] or 0) < lo:
            break
        print('sigs', len(out), time.strftime('%H:%M:%S', time.gmtime(page[-1]['blockTime'])), flush=True)
    random.seed(7)
    random.shuffle(out)
    save('create_sigs.json', out)
    return out


def mint_of(item):
    sig, bt = item
    tx = rpc('getTransaction', [sig, {'encoding': 'json', 'maxSupportedTransactionVersion': 1}], tries=3) or \
        rpc_at(ARCHIVE, 'getTransaction', [sig, {'encoding': 'json', 'maxSupportedTransactionVersion': 1}], tries=4)
    if not tx:
        return sig, None
    post = {b['mint'] for b in (tx['meta'].get('postTokenBalances') or [])} - {SOL}
    pre = {b['mint'] for b in (tx['meta'].get('preTokenBalances') or [])}
    new = sorted(post - pre) or sorted(post)  # the created mint had no balance before this transaction
    new.sort(key=lambda m: not m.endswith('pump'))
    return sig, {'mint': new[0] if new else None, 'at': tx.get('blockTime') or bt}


def chart(mint, start):
    to = int(start + 1000 * 60) * 1000
    for i in range(6):
        try:
            r = S().get(f'https://datapi.jup.ag/v2/charts/{mint}?interval=1_MINUTE&to={to}&candles=1000&type=price', timeout=30)
            if r.status_code == 200:
                return [[c['time'], c['open'], c['high'], c['low'], c['close'], c['volume']] for c in (r.json().get('candles') or [])]
        except Exception:
            pass
        time.sleep(1 + i)
    return None


def main():
    sigs = list_sigs()
    print('creates in window', len(sigs), flush=True)
    mf = os.path.join(D, 'create_mints.json')
    mints = json.load(open(mf)) if os.path.exists(mf) else {}
    todo = [x for x in sigs if x[0] not in mints]
    info_f = os.path.join(D, 'cohort_info.json')
    info = json.load(open(info_f)) if os.path.exists(info_f) else {}
    os.makedirs(os.path.join(D, 'c1m'), exist_ok=True)
    B = 600
    for k in range(0, len(todo), B):
        with ThreadPoolExecutor(10) as ex:
            for sig, r in ex.map(mint_of, todo[k:k + B]):
                if r:
                    mints[sig] = r
        save('create_mints.json', mints)
        # Jupiter info for new mints, 50 per request.
        new = [v['mint'] for v in mints.values() if v and v['mint'] and v['mint'] not in info]
        for j in range(0, len(new), 50):
            chunk = new[j:j + 50]
            try:
                res = S().get('https://datapi.jup.ag/v1/assets/search?query=' + ','.join(chunk), timeout=30).json()
            except Exception:
                continue
            got = {x['id']: x for x in res if isinstance(x, dict) and 'id' in x}
            for m in chunk:
                x = got.get(m)
                info[m] = None if not x else {
                    'launchpad': x.get('launchpad'), 'graduatedAt': x.get('graduatedAt'), 'graduatedPool': x.get('graduatedPool'),
                    'bondingCurve': x.get('bondingCurve'), 'createdAt': x.get('createdAt'),
                    'buyVol': (x.get('stats24h') or {}).get('buyVolume'), 'traders': (x.get('stats24h') or {}).get('numTraders'),
                }
        save('cohort_info.json', info)
        # Charts for tokens with enough buying (all graduated ones included).
        at_of = {v['mint']: v['at'] for v in mints.values() if v and v['mint']}
        want = [m for m, x in info.items() if x and (ALL or (x.get('buyVol') or 0) >= MIN_BUY_USD or x.get('graduatedAt'))
                and not os.path.exists(os.path.join(D, 'c1m', m + '.json')) and m in at_of]
        def fetch(m):
            c = chart(m, at_of[m])
            if c is not None:
                json.dump({'mint': m, 'at': at_of[m], 'info': info[m], 'ohlcv': c}, open(os.path.join(D, 'c1m', m + '.json'), 'w'))
        with ThreadPoolExecutor(6) as ex:
            list(ex.map(fetch, want))
        print(time.strftime('%H:%M:%S'), 'mints', len(mints), '/', len(sigs), 'info', len(info),
              'charts', len(os.listdir(os.path.join(D, 'c1m'))),
              'grads', sum(1 for x in info.values() if x and x.get('graduatedAt')), flush=True)


main()
