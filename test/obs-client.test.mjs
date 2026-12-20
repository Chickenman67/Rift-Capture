import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ObsWebSocketClient, computeObsAuth } from '../src/obs-websocket.mjs';
import { MockObsServer } from './helpers/mock-obs-server.mjs';

test('computeObsAuth matches an independently computed SHA-256 challenge response', () => {
  // password + salt -> base64(sha256) -> + challenge -> base64(sha256), checked against Python hashlib.
  const salt = 'lM1GncleQOaCu9lT1yeUZhFYnqhsLLP1G5lAGo3ixaI=';
  const challenge = '+IxH4CnCiqpX1rM9scsNynZzbOe4KhDeYcTNS3PDaeY=';
  const auth = computeObsAuth('supersecretpassword', salt, challenge);
  assert.equal(auth, '1Ct943GAT+6YQUUX47Ia/ncufilbe6+oD6lY+5kaCu4=');
});

test('ObsWebSocketClient authenticates, sends requests and receives events', async () => {
  const server = new MockObsServer({ password: 'secret', scenes: ['lol', 'audio'], currentScene: 'audio' });
  const url = await server.listen();
  const client = new ObsWebSocketClient(url, { password: 'secret', requestTimeoutMs: 2000 });
  const events = [];
  client.on('event', (event) => events.push(event));
  try {
    await client.connect();
    assert.equal(client.connected, true);
    const version = await client.request('GetVersion');
    assert.equal(version.obsVersion, '33.0.3');
    const scenes = await client.request('GetSceneList');
    assert.equal(scenes.currentProgramSceneName, 'audio');
    assert.deepEqual(scenes.scenes.map((scene) => scene.sceneName), ['lol', 'audio']);
    await client.request('SetCurrentProgramScene', { sceneName: 'lol' });
    assert.equal((await client.request('GetSceneList')).currentProgramSceneName, 'lol');
    await client.request('StartRecord');
    await new Promise((resolve) => setTimeout(resolve, 30));
    const status = await client.request('GetRecordStatus');
    assert.equal(status.outputActive, true);
    assert.equal(events.some((event) => event.type === 'RecordStateChanged' && event.data.outputActive === true), true);
    await client.request('StopRecord');
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal((await client.request('GetRecordStatus')).outputActive, false);
    assert.equal(events.some((event) => event.type === 'RecordStateChanged' && event.data.outputActive === false), true);
    await assert.rejects(() => client.request('NoSuchRequest'), /Unknown request type/);
  } finally {
    client.close();
    await server.close();
  }
});

test('ObsWebSocketClient reports authentication failure on wrong password', async () => {
  const server = new MockObsServer({ password: 'right-password' });
  const url = await server.listen();
  const client = new ObsWebSocketClient(url, { password: 'wrong-password', requestTimeoutMs: 2000 });
  try {
    await assert.rejects(() => client.connect(), (err) => err.code === 'OBS_AUTH_FAILED');
    assert.equal(client.connected, false);
  } finally {
    client.close();
    await server.close();
  }
});

test('ObsWebSocketClient emits close when the server drops an established connection', async () => {
  const server = new MockObsServer();
  const url = await server.listen();
  const client = new ObsWebSocketClient(url, { requestTimeoutMs: 2000 });
  try {
    await client.connect();
    const closePromise = new Promise((resolve) => client.once('close', resolve));
    server.dropConnections();
    const info = await closePromise;
    assert.equal(typeof info.code, 'number');
    assert.equal(client.connected, false);
    await assert.rejects(() => client.request('GetVersion'), (err) => err.code === 'NOT_CONNECTED');
  } finally {
    client.close();
    await server.close();
  }
});
