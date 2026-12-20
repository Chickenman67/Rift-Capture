import http from 'node:http';
import https from 'node:https';

// A kept-alive loopback socket can be closed by the game client between requests
// (for example when the match ends). Those errors are safe to retry once on a fresh connection.
const RETRYABLE_SOCKET_CODES = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED']);

function httpGetJson({ protocol, host, port, path: requestPath, timeoutMs, agent }) {
  return new Promise((resolve, reject) => {
    const transport = protocol === 'http' ? http : https;
    const req = transport.request(
      {
        host,
        port,
        path: requestPath,
        method: 'GET',
        rejectUnauthorized: false,
        agent,
        headers: { Accept: 'application/json' },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
          if (body.length > 5_000_000) {
            req.destroy(Object.assign(new Error('Live API response too large'), { code: 'RESPONSE_TOO_LARGE' }));
          }
        });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            const err = new Error(`HTTP ${res.statusCode}`);
            err.code = `HTTP_${res.statusCode}`;
            err.statusCode = res.statusCode;
            reject(err);
            return;
          }
          try {
            resolve(JSON.parse(body));
          } catch {
            reject(Object.assign(new Error('Live API returned invalid JSON'), { code: 'INVALID_JSON' }));
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(Object.assign(new Error(`Live API request timed out after ${timeoutMs} ms`), { code: 'ETIMEDOUT' }));
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * Reads Riot's Live Client Data API from the running game.
 * The game serves a self-signed certificate on 127.0.0.1, so TLS verification is
 * disabled for this loopback request only.
 */
export function createLiveClient(config) {
  const base = {
    protocol: config.liveApiProtocol || 'https',
    host: config.liveApiHost || '127.0.0.1',
    port: config.liveApiPort || 2999,
    timeoutMs: config.liveApiTimeoutMs || 1200,
  };
  // Keep loopback connections alive so each poll reuses the TCP/TLS connection instead of
  // performing a fresh handshake for every request.
  const Transport = base.protocol === 'http' ? http : https;
  const agent = new Transport.Agent({
    keepAlive: true,
    maxSockets: 4,
    ...(base.protocol === 'http' ? {} : { rejectUnauthorized: false }),
  });

  async function getJson(requestPath) {
    try {
      return await httpGetJson({ ...base, path: requestPath, agent });
    } catch (err) {
      if (!RETRYABLE_SOCKET_CODES.has(err?.code)) throw err;
      // Stale kept-alive socket: retry once on a fresh, non-pooled connection.
      return httpGetJson({ ...base, path: requestPath, agent: false });
    }
  }

  return {
    fetchGameStats() {
      return getJson('/liveclientdata/gamestats');
    },

    fetchEvents() {
      return getJson('/liveclientdata/eventdata');
    },

    async fetchLiveGame() {
      // Request both endpoints concurrently over the kept-alive connection.
      const [statsResult, eventsResult] = await Promise.allSettled([
        getJson('/liveclientdata/gamestats'),
        getJson('/liveclientdata/eventdata'),
      ]);
      if (statsResult.status === 'rejected') {
        const err = statsResult.reason || {};
        return { ok: false, reason: err.code || err.message, statusCode: err.statusCode };
      }
      const gameStats = statsResult.value;
      if (!gameStats || typeof gameStats !== 'object' || Array.isArray(gameStats)) {
        return { ok: false, reason: 'invalid gamestats response' };
      }
      let events = [];
      let eventsError = null;
      if (eventsResult.status === 'fulfilled') {
        events = Array.isArray(eventsResult.value?.Events) ? eventsResult.value.Events : [];
      } else {
        const err = eventsResult.reason || {};
        eventsError = err.code || err.message;
      }
      return { ok: true, gameStats, events, eventsError };
    },

    close() {
      agent.destroy();
    },
  };
}
