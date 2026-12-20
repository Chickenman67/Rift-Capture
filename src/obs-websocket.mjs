import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

// obs-websocket 5.7 protocol opcodes (Event=5, Request=6, RequestResponse=7, ...).
export const OP = Object.freeze({
  HELLO: 0,
  IDENTIFY: 1,
  IDENTIFIED: 2,
  REIDENTIFY: 3,
  EVENT: 5,
  REQUEST: 6,
  REQUEST_RESPONSE: 7,
  REQUEST_BATCH: 8,
  REQUEST_BATCH_RESPONSE: 9,
});

// General | Outputs: enough for RecordStateChanged (recording start/stop) events.
export const EVENT_SUBSCRIPTIONS = (1 << 0) | (1 << 6);

export function computeObsAuth(password, salt, challenge) {
  const secret = crypto.createHash('sha256').update(password + salt).digest('base64');
  return crypto.createHash('sha256').update(secret + challenge).digest('base64');
}

export class ObsWebSocketClient extends EventEmitter {
  constructor(url, { password = '', requestTimeoutMs = 10000, connectTimeoutMs = 10000 } = {}) {
    super();
    this.url = url;
    this.password = password;
    this.requestTimeoutMs = requestTimeoutMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.ws = null;
    this._identified = false;
    this._connectPromise = null;
    this._connectResolve = null;
    this._connectReject = null;
    this._pending = new Map();
  }

  get connected() {
    return this._identified;
  }

  connect() {
    if (this._identified) return Promise.resolve(this);
    if (this._connectPromise) return this._connectPromise;

    this._connectPromise = new Promise((resolve, reject) => {
      let ws;
      try {
        ws = new WebSocket(this.url);
      } catch (err) {
        this._connectPromise = null;
        reject(err);
        return;
      }
      this.ws = ws;
      let settled = false;

      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._connectPromise = null;
        this._connectResolve = null;
        this._connectReject = null;
        reject(err);
      };
      const finishResolve = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._identified = true;
        this._connectPromise = null;
        this._connectResolve = null;
        this._connectReject = null;
        resolve(this);
      };
      const timer = setTimeout(() => {
        const err = new Error(`Timed out connecting to OBS WebSocket at ${this.url}`);
        err.code = 'OBS_CONNECT_TIMEOUT';
        finishReject(err);
        try {
          ws.close();
        } catch {
          // ignore
        }
      }, this.connectTimeoutMs);

      this._connectResolve = finishResolve;
      this._connectReject = finishReject;

      ws.addEventListener('message', (event) => this._onMessage(event));
      ws.addEventListener('close', (event) => this._onClose(event));
      ws.addEventListener('error', () => {
        // A close event follows and carries the reason/code.
      });
    });

    return this._connectPromise;
  }

  _failConnect(err) {
    const reject = this._connectReject;
    if (reject) reject(err);
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }

  _onMessage(event) {
    let msg;
    try {
      msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
    } catch {
      return;
    }

    if (msg.op === OP.HELLO) {
      const hello = msg.d || {};
      const identify = { rpcVersion: 1, eventSubscriptions: EVENT_SUBSCRIPTIONS };
      if (hello.authentication) {
        if (!this.password) {
          const err = new Error('OBS WebSocket requires authentication, but no password was found.');
          err.code = 'OBS_AUTH_FAILED';
          this._failConnect(err);
          return;
        }
        identify.authentication = computeObsAuth(
          this.password,
          hello.authentication.salt,
          hello.authentication.challenge,
        );
      }
      try {
        this.ws.send(JSON.stringify({ op: OP.IDENTIFY, d: identify }));
      } catch (err) {
        this._failConnect(err);
      }
      return;
    }

    if (msg.op === OP.IDENTIFIED) {
      if (this._connectResolve) this._connectResolve();
      return;
    }

    if (msg.op === OP.EVENT) {
      const d = msg.d || {};
      this.emit('event', { type: d.eventType, intent: d.eventIntent, data: d.eventData });
      return;
    }

    if (msg.op === OP.REQUEST_RESPONSE) {
      const d = msg.d || {};
      const pending = this._pending.get(d.requestId);
      if (!pending) return;
      this._pending.delete(d.requestId);
      clearTimeout(pending.timer);
      const status = d.requestStatus || {};
      if (status.result === true) {
        pending.resolve(d.responseData ?? {});
      } else {
        const err = new Error(
          `${pending.requestType} failed: ${status.comment || 'unknown error'} (code ${status.code})`,
        );
        err.code = status.code;
        err.requestType = pending.requestType;
        err.comment = status.comment;
        pending.reject(err);
      }
    }
  }

  _onClose(event) {
    const wasIdentified = this._identified;
    this._identified = false;
    const code = event?.code ?? 0;
    const reason = event?.reason ?? '';
    let err;
    if (code === 4009) {
      err = new Error('OBS WebSocket authentication failed (code 4009). Check the password in OBS and config.');
      err.code = 'OBS_AUTH_FAILED';
    } else {
      err = new Error(`OBS WebSocket connection closed${code ? ` (code ${code}${reason ? `: ${reason}` : ''})` : ''}`);
      err.code = 'OBS_CONNECTION_CLOSED';
    }

    if (this._connectReject) {
      this._connectReject(err);
    }
    for (const pending of this._pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(Object.assign(new Error(`OBS WebSocket closed while waiting for ${pending.requestType}`), { code: 'NOT_CONNECTED' }));
    }
    this._pending.clear();
    this.ws = null;

    if (wasIdentified) {
      this.emit('close', { code, reason, error: err });
    }
  }

  request(requestType, requestData, timeoutMs = this.requestTimeoutMs) {
    if (!this._identified || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(Object.assign(new Error('Not connected to OBS WebSocket'), { code: 'NOT_CONNECTED' }));
    }
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(requestId);
        const err = new Error(`OBS request ${requestType} timed out after ${timeoutMs} ms`);
        err.code = 'REQUEST_TIMEOUT';
        reject(err);
      }, timeoutMs);
      this._pending.set(requestId, { resolve, reject, timer, requestType });
      try {
        const d = { requestType, requestId };
        if (requestData !== undefined) d.requestData = requestData;
        this.ws.send(JSON.stringify({ op: OP.REQUEST, d }));
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(requestId);
        reject(err);
      }
    });
  }

  close() {
    const ws = this.ws;
    this._identified = false;
    this.ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
  }
}
