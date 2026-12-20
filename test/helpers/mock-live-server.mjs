import http from 'node:http';

/** Minimal HTTP stand-in for Riot's Live Client Data API (port 2999 in the real game). */
export class MockLiveServer {
  constructor() {
    this.mode = 'no-game'; // 'no-game' | 'loading' | 'playing' | 'custom'
    this.gameStats = null;
    this.events = [];
    this.requests = [];
    this.server = http.createServer((req, res) => this._handle(req, res));
  }

  async listen() {
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = this.server.address().port;
    return this.port;
  }

  /**
   * Stops listening so further requests fail with ECONNREFUSED, which is what the
   * real game's Live Client Data API does when the client tears down after a match.
   */
  async refuse() {
    await this.close();
  }

  async close() {
    if (!this.server.listening) return;
    await new Promise((resolve) => {
      this.server.close(resolve);
      this.server.closeAllConnections?.();
    });
  }

  noGame() {
    this.mode = 'no-game';
  }

  loading(gameTime = 0.036, overrides = {}) {
    this.mode = 'loading';
    this.gameStats = { gameMode: 'CLASSIC', gameTime, mapName: 'Map11', mapNumber: 11, mapTerrain: 'Default', ...overrides };
    this.events = [];
  }

  playing(gameTime = 1, overrides = {}, eventOverrides = {}) {
    this.mode = 'playing';
    this.gameStats = { gameMode: 'CLASSIC', gameTime, mapName: 'Map11', mapNumber: 11, mapTerrain: 'Default', ...overrides };
    this.events = [{ EventID: 0, EventName: 'GameStart', EventTime: 0.027, ...eventOverrides }];
  }

  _json(res, status, body) {
    const payload = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
    res.end(payload);
  }

  _handle(req, res) {
    this.requests.push(req.url);
    if (this.mode === 'no-game') {
      this._json(res, 404, { errorCode: 'RESOURCE_NOT_FOUND' });
      return;
    }
    if (req.url === '/liveclientdata/gamestats') {
      this._json(res, 200, this.gameStats);
    } else if (req.url === '/liveclientdata/eventdata') {
      this._json(res, 200, { Events: this.events });
    } else {
      this._json(res, 404, { errorCode: 'RESOURCE_NOT_FOUND' });
    }
  }
}
