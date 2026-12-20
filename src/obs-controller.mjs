import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { ObsWebSocketClient } from './obs-websocket.mjs';
import { isProcessRunning, launchObs, sleep } from './process-utils.mjs';

/**
 * Owns the OBS WebSocket connection and optionally launches OBS when needed.
 * Emits 'event' for obs-websocket events and 'close' when an established connection drops.
 */
export class ObsController extends EventEmitter {
  constructor(config, { logger = console } = {}) {
    super();
    this.config = config;
    this.logger = logger;
    this.client = null;
    this._connecting = null;
  }

  get isConnected() {
    return !!this.client?.connected;
  }

  _log(message) {
    this.logger.log(`${new Date().toISOString()} [obs] ${message}`);
  }

  _createClient() {
    const client = new ObsWebSocketClient(this.config.obsWebSocketUrl, {
      password: this.config.obsPassword || '',
      requestTimeoutMs: this.config.obsRequestTimeoutMs,
      // Bounded so a port that accepts but never completes the handshake cannot stall the tick loop for long.
      connectTimeoutMs: 4000,
    });
    client.on('event', (event) => {
      if (this.client === client) this.emit('event', event);
    });
    client.on('close', (info) => {
      if (this.client === client) {
        this.client = null;
        this.emit('close', info);
      }
    });
    return client;
  }

  /** Connects only if OBS is already running and its WebSocket server answers. */
  connectExisting() {
    if (this.client?.connected) return Promise.resolve(this.client);
    if (this._connecting) return this._connecting;
    this._connecting = (async () => {
      if (this.client) {
        try {
          this.client.close();
        } catch {
          // ignore
        }
        this.client = null;
      }
      const client = this._createClient();
      try {
        await client.connect();
        this.client = client;
        return client;
      } catch (err) {
        try {
          client.close();
        } catch {
          // ignore
        }
        throw err;
      } finally {
        this._connecting = null;
      }
    })();
    return this._connecting;
  }

  /** Connects to OBS, launching it first when allowed and it is not running. */
  async ensureConnected() {
    if (this.client?.connected) return this.client;
    try {
      return await this.connectExisting();
    } catch (firstError) {
      if (!this.config.autoLaunchObs) throw firstError;

      let running = false;
      try {
        running = await isProcessRunning(this.config.obsProcessName);
      } catch {
        running = false;
      }

      if (!running) {
        if (!this.config.obsExePath || !fs.existsSync(this.config.obsExePath)) {
          throw new Error(`OBS executable not found at "${this.config.obsExePath}"; cannot launch OBS.`);
        }
        this._log(`OBS is not running; launching OBS as Administrator (please approve the Windows UAC prompt)...`);
        const launched = await launchObs(this.config.obsExePath, { minimizeToTray: this.config.minimizeObsToTray });
        if (launched.method === 'runas') {
          this._log('OBS was launched through Windows elevation (UAC).');
        }
      } else {
        this._log('OBS is running but its WebSocket server is not reachable yet; waiting...');
      }

      const deadline = Date.now() + this.config.launchObsTimeoutMs;
      let lastError = firstError;
      let waitMs = 250;
      while (Date.now() < deadline) {
        await sleep(waitMs);
        try {
          return await this.connectExisting();
        } catch (err) {
          lastError = err;
        }
        // 250 -> 500 -> 1000 ms: connect promptly once OBS is ready without polling hard for the whole timeout.
        waitMs = Math.min(1000, waitMs * 2);
      }
      throw new Error(
        `Could not connect to OBS WebSocket at ${this.config.obsWebSocketUrl} within ${this.config.launchObsTimeoutMs} ms: ${lastError?.message || firstError.message}`,
      );
    }
  }

  request(requestType, requestData, timeoutMs) {
    if (!this.client?.connected) {
      return Promise.reject(Object.assign(new Error('Not connected to OBS WebSocket'), { code: 'NOT_CONNECTED' }));
    }
    return this.client.request(requestType, requestData, timeoutMs);
  }

  close() {
    const client = this.client;
    this.client = null;
    if (client) {
      try {
        client.close();
      } catch {
        // ignore
      }
    }
  }
}
