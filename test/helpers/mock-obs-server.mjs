import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { OP, computeObsAuth } from '../../src/obs-websocket.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(payload, opcode = 0x1) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  let header;
  if (data.length < 126) {
    header = Buffer.from([0x80 | opcode, data.length]);
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([header, data]);
}

/** Minimal obs-websocket v5 server double: auth handshake, requests, RecordStateChanged events. */
export class MockObsServer {
  constructor({ password = '', scenes = ['lol', 'audio'], currentScene = 'audio' } = {}) {
    this.password = password;
    this.scenes = [...scenes];
    this.currentScene = currentScene;
    this.recording = false;
    this.requests = [];
    this.connections = new Set();
    this.recordings = [];
    this.failStartCount = 0;
    this.failStopCount = 0;
    this.dropOnStop = false;
    this.server = http.createServer((req, res) => {
      res.writeHead(426);
      res.end();
    });
    this.server.on('upgrade', (req, socket) => this._handleUpgrade(req, socket));
  }

  async listen() {
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = this.server.address().port;
    this.url = `ws://127.0.0.1:${this.port}`;
    return this.url;
  }

  async close() {
    for (const conn of this.connections) conn.socket.destroy();
    this.connections.clear();
    await new Promise((resolve) => this.server.close(resolve));
  }

  countRequests(type) {
    return this.requests.filter((entry) => entry.type === type).length;
  }

  _handleUpgrade(req, socket) {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const conn = { socket, buffer: Buffer.alloc(0), identified: false, salt: null, challenge: null };
    this.connections.add(conn);
    socket.on('data', (chunk) => this._onData(conn, chunk));
    socket.on('close', () => this.connections.delete(conn));
    socket.on('error', () => this.connections.delete(conn));

    const hello = {
      obsWebSocketVersion: '5.7.6',
      rpcVersion: 1,
      authentication: null,
    };
    if (this.password) {
      conn.salt = crypto.randomBytes(16).toString('base64');
      conn.challenge = crypto.randomBytes(32).toString('base64');
      hello.authentication = { challenge: conn.challenge, salt: conn.salt };
    }
    if (hello.authentication === null) delete hello.authentication;
    this._sendJson(conn, { op: OP.HELLO, d: hello });
  }

  _onData(conn, chunk) {
    conn.buffer = Buffer.concat([conn.buffer, chunk]);
    for (;;) {
      const buf = conn.buffer;
      if (buf.length < 2) return;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let length = buf[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buf.length < 4) return;
        length = buf.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buf.length < 10) return;
        length = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLength = masked ? 4 : 0;
      if (buf.length < offset + maskLength + length) return;
      let payload = buf.subarray(offset + maskLength, offset + maskLength + length);
      if (masked) {
        const mask = buf.subarray(offset, offset + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      conn.buffer = buf.subarray(offset + maskLength + length);

      if (opcode === 0x8) {
        this._sendRaw(conn, 0x8, payload.subarray(0, 2));
        conn.socket.end();
        return;
      }
      if (opcode === 0x9) {
        this._sendRaw(conn, 0xa, payload);
      } else if (opcode === 0x1) {
        this._onMessage(conn, payload.toString('utf8'));
      }
    }
  }

  _sendRaw(conn, opcode, payload) {
    if (conn.socket.destroyed) return;
    try {
      conn.socket.write(encodeFrame(payload, opcode));
    } catch {
      // ignore
    }
  }

  _sendJson(conn, obj) {
    this._sendRaw(conn, 0x1, JSON.stringify(obj));
  }

  _sendClose(conn, code) {
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code, 0);
    this._sendRaw(conn, 0x8, payload);
    conn.socket.end();
  }

  _onMessage(conn, text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.op === OP.IDENTIFY) {
      const d = msg.d || {};
      if (this.password) {
        const expected = computeObsAuth(this.password, conn.salt, conn.challenge);
        if (d.authentication !== expected) {
          this._sendClose(conn, 4009);
          return;
        }
      }
      conn.identified = true;
      this._sendJson(conn, { op: OP.IDENTIFIED, d: { negotiatedRpcVersion: 1 } });
      return;
    }
    if (msg.op === OP.REQUEST) {
      this._onRequest(conn, msg.d || {});
    }
  }

  _respond(conn, requestId, responseData = {}) {
    this._sendJson(conn, { op: OP.REQUEST_RESPONSE, d: { requestType: 'mock', requestId, requestStatus: { result: true, code: 100 }, responseData } });
  }

  _respondError(conn, requestId, code, comment) {
    this._sendJson(conn, { op: OP.REQUEST_RESPONSE, d: { requestType: 'mock', requestId, requestStatus: { result: false, code, comment } } });
  }

  _onRequest(conn, d) {
    const { requestType, requestId, requestData = {} } = d;
    this.requests.push({ type: requestType, data: requestData });
    switch (requestType) {
      case 'GetVersion':
        this._respond(conn, requestId, {
          obsVersion: '33.0.3',
          obsWebSocketVersion: '5.7.6',
          rpcVersion: 1,
          availableRequests: [],
          supportedImageFormats: [],
          platform: 'windows',
          platformDescription: 'Windows',
        });
        break;
      case 'GetSceneList':
        this._respond(conn, requestId, {
          scenes: this.scenes.map((sceneName, index) => ({ sceneName, sceneIndex: this.scenes.length - 1 - index })),
          currentPreviewSceneName: null,
          currentProgramSceneName: this.currentScene,
        });
        break;
      case 'SetCurrentProgramScene':
        if (!this.scenes.includes(requestData.sceneName)) {
          this._respondError(conn, requestId, 600, 'Scene not found');
        } else {
          this.currentScene = requestData.sceneName;
          this._respond(conn, requestId);
        }
        break;
      case 'GetRecordStatus':
        this._respond(conn, requestId, {
          outputActive: this.recording,
          outputPaused: false,
          outputTimecode: '00:00:00.000',
          outputDuration: 0,
          outputBytes: 0,
        });
        break;
      case 'StartRecord':
        if (this.failStartCount > 0) {
          this.failStartCount--;
          this._respondError(conn, requestId, 500, 'mock StartRecord failure');
        } else if (this.recording) {
          this._respondError(conn, requestId, 500, 'Output already active');
        } else {
          this.recording = true;
          this._respond(conn, requestId);
          setImmediate(() => this._emitRecordState(true, null, 'OBS_WEBSOCKET_OUTPUT_STARTED'));
        }
        break;
      case 'StopRecord':
        if (this.dropOnStop) {
          // Simulate OBS dropping the connection mid-stop while the recording stays active.
          this.dropOnStop = false;
          for (const connection of this.connections) connection.socket.destroy();
          this.connections.clear();
          return;
        }
        if (this.failStopCount > 0) {
          this.failStopCount--;
          this._respondError(conn, requestId, 500, 'mock StopRecord failure');
        } else if (!this.recording) {
          this._respondError(conn, requestId, 500, 'Recording not active');
        } else {
          const outputPath = this._finishRecording();
          this._emitRecordState(false, null, 'OBS_WEBSOCKET_OUTPUT_STOPPING');
          this._respond(conn, requestId, { outputPath });
          setImmediate(() => this._emitRecordState(false, outputPath, 'OBS_WEBSOCKET_OUTPUT_STOPPED'));
        }
        break;
      default:
        this._respondError(conn, requestId, 204, `Unknown request type ${requestType}`);
    }
  }

  _finishRecording() {
    this.recording = false;
    const outputPath = path.join(
      os.tmpdir(),
      'rift-capture-mock-recordings',
      `mock-recording-${this.recordings.length + 1}.mkv`,
    );
    this.recordings.push(outputPath);
    return outputPath;
  }

  _emitRecordState(active, outputPath, state) {
    const payload = {
      op: OP.EVENT,
      d: {
        eventType: 'RecordStateChanged',
        eventIntent: 64,
        eventData: { outputActive: active, outputState: state, outputPath },
      },
    };
    for (const conn of this.connections) {
      if (conn.identified) this._sendJson(conn, payload);
    }
  }

  /** Simulates the user stopping the recording from OBS itself. */
  forceStopRecording() {
    if (!this.recording) return null;
    const outputPath = this._finishRecording();
    this._emitRecordState(false, null, 'OBS_WEBSOCKET_OUTPUT_STOPPING');
    this._emitRecordState(false, outputPath, 'OBS_WEBSOCKET_OUTPUT_STOPPED');
    return outputPath;
  }

  /** Simulates OBS crashing/closing: drops sockets and (by default) its recording. */
  dropConnections({ clearRecording = true } = {}) {
    if (clearRecording) this.recording = false;
    for (const conn of this.connections) conn.socket.destroy();
    this.connections.clear();
  }
}
