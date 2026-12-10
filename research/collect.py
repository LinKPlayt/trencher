"""
Research data collector (not part of the app).

1. Lists pump.fun graduations (MigrateV2 transactions signed by the migration account) over the last DAYS days.
2. For each: the token mint and its PumpSwap pool, from the transaction itself.
3. (mode ohlcv/all) Downloads 5-minute OHLCV from GeckoTerminal. Slow (shared rate limit, ~4 tokens a minute):
   candles.py / candles1m.py get the same candles from Jupiter's chart API much faster; use mode `grads` plus those.

Usage: python3 collect.py DAYS SAMPLE MODE   e.g. python3 collect.py 7 99999 grads
Unbiased universe: every graduation, including tokens that died. Resumable: progress lives in JSON files.
"""
import json, os, sys, time, random
import requests

OUT = os.path.dirname(os.path.abspath(__file__))
RPC = 'https://solana-rpc.publicnode.com'
# publicnode keeps only ~1.5 days of address history; the public mainnet endpoint has it all (slower, rate limited).
ARCHIVE = 'https://api.mainnet-beta.solana.com'
MIGRATOR = '39azUYFWPz3VHgKCf3VChUwbpURdCHRxjWVowf5jUJjg'
SOL = 'So11111111111111111111111111111111111111112'
DAYS = float(sys.argv[1]) if len(sys.argv) > 1 else 6
SAMPLE = int(sys.argv[2]) if len(sys.argv) > 2 else 3000
MODE = sys.argv[3] if len(sys.argv) > 3 else 'all'  # grads | ohlcv | all
MIN_SOL0 = 20  # real graduations put ~80 SOL in the pool; near-empty pools can never pass the liquidity filter
GT_PER_MIN = 25

s = requests.Session()
s.headers['user-agent'] = 'research-client'

def rpc(method, params, tries=6, url=RPC):
    for i in range(tries):
        try:
            r = s.post(url, json={'jsonrpc': '2.0', 'id': 1, 'method': method, 'params': params}, timeout=40)
            if r.status_code == 429: time.sleep(2 + i * 2); continue
            d = r.json()
            if 'error' in d:
                if i < tries - 1: time.sleep(1 + i); continue
                raise RuntimeError(d['error'])
            return d['result']
        except (requests.RequestException, ValueError):
            time.sleep(1 + i * 2)
    raise RuntimeError(f'{method} failed')

def load(name, default):
    p = os.path.join(OUT, name)
    return json.load(open(p)) if os.path.exists(p) else default

def save(name, obj):
    p = os.path.join(OUT, name)
    json.dump(obj, open(p + '.tmp', 'w'))
    os.replace(p + '.tmp', p)

# ---- 1. signatures ----
sigs = load('sigs.json', []) if MODE != 'ohlcv' else None
cutoff = time.time() - DAYS * 86400
if MODE == 'ohlcv': pass
elif not sigs or sigs[-1]['blockTime'] > cutoff:
    before = sigs[-1]['signature'] if sigs else None
    while True:
        opts = {'limit': 1000}
        if before: opts['before'] = before
        page = rpc('getSignaturesForAddress', [MIGRATOR, opts], url=ARCHIVE)
        time.sleep(1)
        if not page: break
        sigs += [{'signature': x['signature'], 'blockTime': x.get('blockTime') or 0, 'ok': x['err'] is None} for x in page]
        before = page[-1]['signature']
        save('sigs.json', sigs)
        print('sigs', len(sigs), time.strftime('%m-%d %H:%M', time.gmtime(sigs[-1]['blockTime'])), flush=True)
        if sigs[-1]['blockTime'] and sigs[-1]['blockTime'] < cutoff: break
ok = [x for x in sigs if x['ok'] and x['blockTime'] >= cutoff] if MODE != 'ohlcv' else []
print('ok sigs in window', len(ok), flush=True)

# ---- 2. graduations (sampled evenly over time) ----
grads = load('grads.json', {})
random.seed(7)
todo = [x for x in ok if x['signature'] not in grads]
want = max(0, SAMPLE - sum(1 for g in grads.values() if g))
random.shuffle(todo)
from concurrent.futures import ThreadPoolExecutor
import threading
local = threading.local()
def rpc_t(method, params, url):
    if not hasattr(local, 's'):
        local.s = requests.Session(); local.s.headers['user-agent'] = 'research-client'
    for i in range(6):
        try:
            r = local.s.post(url, json={'jsonrpc': '2.0', 'id': 1, 'method': method, 'params': params}, timeout=40)
            if r.status_code == 429: time.sleep(2 + i * 2); continue
            d = r.json()
            if 'error' in d:
                if i < 5: time.sleep(1 + i); continue
                return 'ERR'
            return d['result']
        except (requests.RequestException, ValueError):
            time.sleep(1 + i * 2)
    return 'ERR'

def classify(x):
    opt = {'encoding': 'jsonParsed', 'maxSupportedTransactionVersion': 1}
    tx = rpc_t('getTransaction', [x['signature'], opt], RPC)
    if tx is None or tx == 'ERR': tx = rpc_t('getTransaction', [x['signature'], opt], ARCHIVE)
    if tx == 'ERR': return x['signature'], 'ERR'
    if not tx: return x['signature'], None
    logs = tx['meta'].get('logMessages') or []
    # Real migrations create the PumpSwap pool; retries log "Bonding curve already migrated" and do nothing.
    if any('already migrated' in l for l in logs) or not any(l.startswith('Program pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA invoke') for l in logs):
        return x['signature'], None
    bals = [b for b in tx['meta']['postTokenBalances'] if b['mint'] != SOL]
    if not bals: return x['signature'], None
    # The PumpSwap pool's token account holds the biggest balance of the token after migration.
    top = max(bals, key=lambda b: float(b['uiTokenAmount']['amount']))
    w = [b for b in tx['meta']['postTokenBalances'] if b['mint'] == SOL and b.get('owner') == top.get('owner')]
    return x['signature'], {'mint': top['mint'], 'pool_owner': top.get('owner'), 'at': tx['blockTime'],
                            'sol0': float(w[0]['uiTokenAmount']['uiAmountString']) if w else 0.0}

n = 0; errs = 0
batch = todo[: int(want * 3)]
with ThreadPoolExecutor(6) as ex:
    for k, (sig, g) in enumerate(ex.map(classify, batch)):
        if g == 'ERR': errs += 1; continue
        grads[sig] = g
        if g: n += 1
        if k % 200 == 0:
            if MODE != 'ohlcv': save('grads.json', grads)
            print('checked', k, 'grads', n, 'errs', errs, flush=True)
        if n >= want: break
if MODE != 'ohlcv': save('grads.json', grads)
glist = [g for g in grads.values() if g]
print('graduations', len(glist), flush=True)
if MODE == 'grads': sys.exit(0)

# ---- 3. OHLCV from GeckoTerminal ----
os.makedirs(os.path.join(OUT, 'ohlcv'), exist_ok=True)
last = 0.0
n429 = [0]
def gt(url, tries=10):
    global last
    for i in range(tries):
        wait = 60 / GT_PER_MIN - (time.time() - last)
        if wait > 0: time.sleep(wait)
        last = time.time()
        try:
            r = s.get(url, timeout=40, headers={'accept': 'application/json'})
        except requests.RequestException:
            time.sleep(3 + i * 3); continue
        if r.status_code == 429: n429[0] += 1; time.sleep(3 + i * 2); continue
        if r.status_code == 404: return None
        if r.status_code != 200: time.sleep(3 + i * 3); continue
        return r.json()
    return None

def grads_running():
    return os.system("pgrep -f 'collect.py .* grads' >/dev/null") == 0
while True:
  running = grads_running()
  glist = [g for g in load('grads.json', {}).values() if g and g.get('sol0', 0) >= MIN_SOL0]
  done = 0
  for g in sorted(glist, key=lambda g: g['at']):
      f = os.path.join(OUT, 'ohlcv', g['mint'] + '.json')
      if os.path.exists(f): done += 1; continue
      # The PumpSwap pool owns the token account holding the most tokens after migration.
      pool = g.get('pool_owner')
      before = min(int(time.time()), g['at'] + 83 * 3600)
      def fetch(pool):
          d = gt(f"https://api.geckoterminal.com/api/v2/networks/solana/pools/{pool}/ohlcv/minute?aggregate=5&limit=1000&currency=usd&token={g['mint']}&before_timestamp={before}")
          return d['data']['attributes']['ohlcv_list'] if d and d.get('data') else []
      ohlcv = fetch(pool) if pool else []
      if not ohlcv:
          pools = gt(f"https://api.geckoterminal.com/api/v2/networks/solana/tokens/{g['mint']}/pools?page=1")
          if pools and pools.get('data'):
              ps = [p for p in pools['data'] if p['relationships']['dex']['data']['id'] == 'pumpswap'] or pools['data']
              ps.sort(key=lambda p: p['attributes'].get('pool_created_at') or '')
              pool = ps[0]['attributes']['address']
              ohlcv = fetch(pool)
      json.dump({'mint': g['mint'], 'at': g['at'], 'pool': pool, 'sol0': g.get('sol0'), 'ohlcv': ohlcv}, open(f, 'w'))
      done += 1
      if done % 25 == 0: print('ohlcv', done, '/', len(glist), '429s', n429[0], time.strftime('%H:%M:%S'), flush=True)
  print('pass done', done, '/', len(glist), flush=True)
  if not running: break
  time.sleep(60)
