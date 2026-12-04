import type { WebSocketFactory, WebSocketLike } from '../discovery/ws.js';
import type { CfWebSocket } from './types.js';

/**
 * Outbound WebSocket for Workers / Durable Objects: fetch() with `Upgrade: websocket`, then accept().
 * Exposes the small onopen/onmessage/onclose surface ReconnectingWs expects.
 */
export const cfWebSocketFactory: WebSocketFactory = (url) => {
  let ws: CfWebSocket | undefined;
  let closed = false;
  const shim: WebSocketLike = {
    onopen: null, onmessage: null, onerror: null, onclose: null,
    send(data) { ws?.send(data); },
    close() { closed = true; try { ws?.close(1000, 'bye'); } catch { /* already closed */ } },
  };
  fetch(url.replace(/^ws/, 'http'), { headers: { Upgrade: 'websocket' } })
    .then((res) => {
      const sock = (res as unknown as { webSocket?: CfWebSocket | null }).webSocket;
      if (!sock) throw new Error(`websocket upgrade refused: HTTP ${res.status}`);
      sock.accept();
      ws = sock;
      sock.addEventListener('message', (e) => shim.onmessage?.({ data: e.data }));
      sock.addEventListener('close', (e) => shim.onclose?.(e));
      sock.addEventListener('error', (e) => shim.onerror?.(e));
      if (closed) { sock.close(1000, 'bye'); return; }
      shim.onopen?.({});
    })
    .catch((err) => {
      shim.onerror?.({ message: String(err) });
      shim.onclose?.({});
    });
  return shim;
};
