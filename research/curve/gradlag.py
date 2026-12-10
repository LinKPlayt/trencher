"""How soon after a pump.fun graduation does Jupiter's assets/search report graduatedAt? Polls every 5 s for ~25 min."""
import json, time, datetime, requests

S = requests.Session()
S.headers['user-agent'] = 'research-client'
B = 'https://datapi.jup.ag'


def ts(s):
    return datetime.datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp() if s else None


track = {}   # mint -> {first_seen, last_pct, grad_seen_at, grad_at}
end = time.time() + 25 * 60
while time.time() < end:
    try:
        r = S.post(B + '/v1/pools/gems', json={'aboutToGraduate': {'launchpads': ['pump.fun'], 'minBondingCurve': 95, 'maxBondingCurve': 100, 'minVolume5m': 300}}, timeout=10).json()
        for p in r['aboutToGraduate']['pools']:
            m = p['baseAsset']['id']
            t = track.setdefault(m, {'sym': p['baseAsset'].get('symbol'), 'first_seen': time.time()})
            t['last_pct'] = p.get('bondingCurve')
        open_ = [m for m, t in track.items() if 'grad_seen_at' not in t and time.time() - t['first_seen'] < 1800]
        if open_:
            res = S.get(B + '/v1/assets/search', params={'query': ','.join(open_[:50])}, timeout=10).json()
            for x in res:
                t = track.get(x.get('id'))
                if t is not None and x.get('graduatedAt') and 'grad_seen_at' not in t:
                    t['grad_seen_at'] = time.time(); t['grad_at'] = ts(x['graduatedAt'])
                    print(t['sym'], 'lag_s', round(t['grad_seen_at'] - t['grad_at'], 1), 'last_pct', t.get('last_pct'), flush=True)
    except Exception as e:
        print('err', str(e)[:100], flush=True)
    time.sleep(5)
json.dump(track, open('gradlag.json', 'w'))
lags = [t['grad_seen_at'] - t['grad_at'] for t in track.values() if 'grad_seen_at' in t]
print('n', len(lags), 'lags', sorted(round(x) for x in lags), 'tracked', len(track))
