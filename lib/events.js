/**
 * SSE event hub: per-session subscriber lists.
 * POST /api/chat runs the turn; everyone watching GET /api/chat/stream for
 * that session receives the events.
 */

'use strict';

const PING_INTERVAL_MS = 25 * 1000;

function createEventHub() {
  const subs = new Map(); // sessionId -> Set<res>

  function subscribe(sessionId, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');

    if (!subs.has(sessionId)) subs.set(sessionId, new Set());
    subs.get(sessionId).add(res);

    const ping = setInterval(() => res.write(': ping\n\n'), PING_INTERVAL_MS);
    res.on('close', () => {
      clearInterval(ping);
      const set = subs.get(sessionId);
      if (set) {
        set.delete(res);
        if (set.size === 0) subs.delete(sessionId);
      }
    });
  }

  function publish(sessionId, event) {
    const set = subs.get(sessionId);
    if (!set || set.size === 0) return 0;
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of set) {
      try { res.write(payload); } catch { /* dead socket: close handler cleans up */ }
    }
    return set.size;
  }

  return { subscribe, publish };
}

module.exports = { createEventHub };
