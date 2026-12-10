"""Adds each graduation's starting pool SOL (sol0) from its migration transaction."""
import json, os, time, threading, requests
from concurrent.futures import ThreadPoolExecutor
D = os.path.dirname(os.path.abspath(__file__))
SOL = 'So11111111111111111111111111111111111111112'
URLS = ['https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com']
local = threading.local()
def get(sig):
    if not hasattr(local, 's'):
        local.s = requests.Session(); local.s.headers['user-agent'] = 'research-client'
    for url in URLS:
        for i in range(6):
            try:
                r = local.s.post(url, json={'jsonrpc': '2.0', 'id': 1, 'method': 'getTransaction', 'params': [sig, {'encoding': 'jsonParsed', 'maxSupportedTransactionVersion': 1}]}, timeout=40)
                if r.status_code == 429: time.sleep(2 + 2 * i); continue
                d = r.json()
                if 'error' in d: time.sleep(1 + i); continue
                if d['result']: return d['result']
                break
            except Exception:
                time.sleep(1 + i)
    return None
def sol0(item):
    sig, g = item
    tx = get(sig)
    if not tx: return sig, None
    w = [b for b in tx['meta']['postTokenBalances'] if b['mint'] == SOL and b.get('owner') == g['pool_owner']]
    return sig, float(w[0]['uiTokenAmount']['uiAmountString']) if w else 0.0
G = json.load(open(os.path.join(D, 'grads.json')))
todo = [(k, v) for k, v in G.items() if v and 'sol0' not in v]
print('todo', len(todo), flush=True)
with ThreadPoolExecutor(6) as ex:
    for n, (sig, s0) in enumerate(ex.map(sol0, todo)):
        if s0 is not None: G[sig]['sol0'] = s0
        if n % 200 == 0: print(n, flush=True)
json.dump(G, open(os.path.join(D, 'grads_sol0.json'), 'w'))
v = [g['sol0'] for g in G.values() if g and 'sol0' in g]
import statistics
print('done', len(v), 'median', statistics.median(v), '>=50 SOL:', sum(x >= 50 for x in v), '<1 SOL:', sum(x < 1 for x in v))
