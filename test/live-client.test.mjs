import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { createLiveClient } from '../src/live-client.mjs';

function createFakeGameServer() {
  const state = { connections: 0, requests: [], dropNextSocket: false };
  const server = http.createServer((req, res) => {
    state.requests.push(req.url);
    if (state.dropNextSocket) {
      state.dropNextSocket = false;
      req.socket.destroy();
      return;
    }
    const send = (status, body) => {
      const payload = JSON.stringify(body);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
      res.end(payload);
    };
    if (req.url === '/liveclientdata/gamestats') {
      send(200, { gameMode: 'CLASSIC', gameTime: 12.5, mapName: 'Map11', mapNumber: 11 });
    } else if (req.url === '/liveclientdata/eventdata') {
      send(200, { Events: [{ EventID: 0, EventName: 'GameStart', EventTime: 0.1 }] });
    } else {
      send(404, { errorCode: 'RESOURCE_NOT_FOUND' });
    }
  });
  server.on('connection', () => {
    state.connections += 1;
  });
  return { server, state };
}

async function setup(t) {
  const { server, state } = createFakeGameServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = createLiveClient({
    liveApiProtocol: 'http',
    liveApiHost: '127.0.0.1',
    liveApiPort: server.address().port,
    liveApiTimeoutMs: 500,
  });
  t.after(async () => {
    client.close();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
  });
  return { client, state };
}

test('live client fetches both endpoints in parallel and reuses kept-alive connections', async (t) => {
  const { client, state } = await setup(t);

  const first = await client.fetchLiveGame();
  assert.equal(first.ok, true);
  assert.equal(first.gameStats.mapNumber, 11);
  assert.equal(first.events.length, 1);
  assert.equal(state.requests.filter((url) => url === '/liveclientdata/gamestats').length, 1);
  assert.equal(state.requests.filter((url) => url === '/liveclientdata/eventdata').length, 1);
  const connectionsAfterFirst = state.connections;

  const second = await client.fetchLiveGame();
  assert.equal(second.ok, true);
  assert.equal(state.connections, connectionsAfterFirst, 'later polls should reuse the kept-alive connection(s)');
});

test('live client retries once when the game closes a kept-alive socket', async (t) => {
  const { client, state } = await setup(t);
  assert.equal((await client.fetchLiveGame()).ok, true);

  state.dropNextSocket = true;
  const afterDrop = await client.fetchLiveGame();
  assert.equal(afterDrop.ok, true, 'a stale kept-alive socket must not be reported as the game closing');
  assert.equal(afterDrop.events.length, 1);
});
