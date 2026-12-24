import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../src/config.mjs';
import { createLiveClient } from '../src/live-client.mjs';
import { ObsController } from '../src/obs-controller.mjs';
import { CaptureWatcher } from '../src/watcher.mjs';
import { MockLiveServer } from './helpers/mock-live-server.mjs';
import { MockObsServer } from './helpers/mock-obs-server.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, { timeout = 3000, interval = 10, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(interval);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function createHarness(t, { obsOptions = {}, shouldStop = () => false, configOverrides = {}, controllerOptions = {} } = {}) {
  const liveServer = new MockLiveServer();
  await liveServer.listen();
  const obsServer = new MockObsServer({ password: 'test-secret', ...obsOptions });
  const url = await obsServer.listen();

  const config = {
    ...DEFAULTS,
    sceneName: 'lol',
    autoLaunchObs: false,
    obsWebSocketUrl: url,
    obsPassword: 'test-secret',
    obsRequestTimeoutMs: 2000,
    launchObsTimeoutMs: 500,
    liveApiProtocol: 'http',
    liveApiHost: '127.0.0.1',
    liveApiPort: liveServer.port,
    liveApiTimeoutMs: 500,
    pollIntervalMs: 10,
    idleProcessPollMs: 10,
    activeProcessPollMs: 10,
    processGoneChecks: 2,
    stopAfterApiGoneMs: 40,
    stopAfterApiLostMs: 80,
    startRetryMs: 25,
    recordCheckIntervalMs: 30,
    ...configOverrides,
  };

  const logs = [];
  const logger = { log: (...args) => logs.push(args.join(' ')), error: (...args) => logs.push(args.join(' ')) };
  let processRunning = false;
  let processOverride = null;
  const obs = new ObsController(config, { logger, ...controllerOptions });
  const liveClient = createLiveClient(config);
  const watcher = new CaptureWatcher({
    config,
    obs,
    liveClient,
    isGameProcessRunning: async () => (processOverride ? processOverride() : processRunning),
    logger,
    shouldStop,
  });
  const runPromise = watcher.run();

  t.after(async () => {
    watcher.requestStop();
    await runPromise.catch(() => {});
    await obsServer.close();
    await liveServer.close();
  });

  return {
    config,
    obsServer,
    liveServer,
    logs,
    obs,
    watcher,
    runPromise,
    setProcess: (value) => {
      processRunning = value;
    },
    setProcessFn: (fn) => {
      processOverride = fn;
    },
  };
}

test('launches OBS at startup before a game is running, without blocking idle polling', { timeout: 10000 }, async (t) => {
  let launchCalls = 0;
  let releaseLaunch;
  const launchGate = new Promise((resolve) => {
    releaseLaunch = resolve;
  });
  t.after(() => releaseLaunch());
  const h = await createHarness(t, {
    configOverrides: { autoLaunchObs: true, idleProcessPollMs: 15 },
    controllerOptions: {
      isProcessRunning: async () => false,
      launchObs: async () => {
        launchCalls += 1;
        await launchGate;
        return { method: 'spawn' };
      },
    },
  });

  await waitFor(() => launchCalls === 1, { label: 'startup OBS launch' });
  const requestsAtLaunch = h.liveServer.requests.length;
  await waitFor(() => h.liveServer.requests.length >= requestsAtLaunch + 2, {
    label: 'idle polls while the OBS launch is in flight',
  });
  assert.equal(h.obsServer.connections.size, 0, 'OBS should be launched without waiting for a game');

  releaseLaunch();
  await waitFor(() => h.logs.some((line) => line.includes('OBS is starting in the background at startup')), {
    label: 'startup launch log',
  });

  h.setProcess(true);
  h.liveServer.loading(0.036);
  await waitFor(() => h.logs.some((line) => line.includes('OBS is ready')), {
    label: 'loading-screen warm-up after the startup launch',
  });
  assert.equal(launchCalls, 1, 'loading-screen warm-up must reuse the already launched OBS');
  assert.equal(h.obsServer.countRequests('StartRecord'), 0);
});

test('does not launch a second OBS when OBS is already running at startup', { timeout: 10000 }, async (t) => {
  let launchCalls = 0;
  const h = await createHarness(t, {
    configOverrides: { autoLaunchObs: true },
    controllerOptions: {
      isProcessRunning: async () => true,
      launchObs: async () => {
        launchCalls += 1;
        return { method: 'spawn' };
      },
    },
  });

  await waitFor(() => h.watcher._startupLaunch === null, { label: 'startup OBS check' });
  assert.equal(launchCalls, 0);

  h.setProcess(true);
  h.liveServer.loading(0.036);
  await waitFor(() => h.logs.some((line) => line.includes('OBS is ready')), { label: 'loading-screen warm-up' });
  assert.equal(launchCalls, 0);
});

test('waits through loading screen, records on GameStart and stops when the game exits', { timeout: 10000 }, async (t) => {
  const h = await createHarness(t);

  h.setProcess(true);
  h.liveServer.loading(0.036);
  await waitFor(() => h.logs.some((line) => line.includes('OBS is ready')), { label: 'OBS warm-up during loading screen' });
  await delay(50);
  assert.equal(h.obsServer.countRequests('StartRecord'), 0, 'must not record during loading screen');
  assert.equal(h.obsServer.currentScene, 'audio', 'must not switch scene before gameplay');
  assert.ok(h.obsServer.countRequests('GetSceneList') >= 1, 'scene should be validated during the loading screen');
  assert.ok(h.logs.some((line) => line.includes('Loading screen detected')));

  h.liveServer.playing(1.2);
  await waitFor(() => h.watcher.recordingActive && h.obsServer.recording, { label: 'recording to start' });
  assert.equal(h.obsServer.currentScene, 'lol');
  assert.equal(h.obsServer.countRequests('StartRecord'), 1);
  assert.ok(h.logs.some((line) => line.includes('Switched OBS scene to "lol"')));
  assert.ok(h.logs.some((line) => line.includes('Recording started')));

  h.setProcess(false);
  h.liveServer.noGame();
  await waitFor(() => !h.obsServer.recording && !h.watcher.recordingActive, { label: 'recording to stop after process exit' });
  assert.equal(h.obsServer.countRequests('StopRecord'), 1);
  assert.ok(h.logs.some((line) => line.includes('Stopping OBS recording (game process exited)')));
  assert.ok(h.logs.some((line) => line.includes('mock-recording-1.mkv')));
  await waitFor(() => h.logs.some((line) => line.includes('armed again')), { label: 're-arm log' });
});

test('polls the Live API only once per recording tick', { timeout: 10000 }, async (t) => {
  const h = await createHarness(t, { configOverrides: { activeProcessPollMs: 60 } });
  h.setProcess(true);
  h.liveServer.playing(10);
  await waitFor(() => h.watcher.recordingActive && h.obsServer.recording, { label: 'recording start' });

  const count = (url) => h.liveServer.requests.filter((entry) => entry === url).length;
  const statsBefore = count('/liveclientdata/gamestats');
  const eventsBefore = count('/liveclientdata/eventdata');
  await delay(420);
  const statsDelta = count('/liveclientdata/gamestats') - statsBefore;
  const eventsDelta = count('/liveclientdata/eventdata') - eventsBefore;
  assert.equal(eventsDelta, statsDelta, 'each tick should fetch gamestats and eventdata together');
  // ~7 ticks in 420 ms at 60 ms per tick; the old double fetch produced ~14.
  assert.ok(statsDelta >= 3 && statsDelta <= 9, `expected about one Live API fetch per tick, got ${statsDelta}`);
});

test('detects the stop flag promptly while sleeping between idle ticks', { timeout: 10000 }, async (t) => {
  let stopFlagged = false;
  const h = await createHarness(t, {
    // Mimic the real watcher.stop file: reading the flag consumes it.
    shouldStop: () => {
      if (!stopFlagged) return false;
      stopFlagged = false;
      return true;
    },
    configOverrides: { idleProcessPollMs: 3000 },
  });
  await waitFor(() => h.liveServer.requests.length >= 2, { label: 'idle poll' });
  await delay(50); // let the watcher enter its long idle sleep
  stopFlagged = true;

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('watcher did not notice the stop flag during its idle sleep')), 1500);
  });
  try {
    await Promise.race([h.runPromise, timeout]);
  } finally {
    clearTimeout(timer);
  }
  assert.ok(h.logs.some((line) => line.includes('Watcher stopped.')));
});

test('starts recording when armed mid-game', { timeout: 10000 }, async (t) => {
  const h = await createHarness(t);
  h.setProcess(true);
  h.liveServer.playing(425.5);
  await waitFor(() => h.watcher.recordingActive && h.obsServer.recording, { label: 'mid-game recording' });
  assert.equal(h.obsServer.currentScene, 'lol');
  assert.equal(h.obsServer.countRequests('StartRecord'), 1);
});

test('records all game modes and maps by default', { timeout: 10000 }, async (t) => {
  const h = await createHarness(t);
  h.setProcess(true);
  h.liveServer.playing(30, { mapName: 'Map12', mapNumber: 12, gameMode: 'KIWI' });
  await waitFor(() => h.watcher.recordingActive && h.obsServer.recording, { label: 'ARAM / Map12 recording' });
  assert.equal(h.obsServer.currentScene, 'lol');
  assert.equal(h.obsServer.countRequests('StartRecord'), 1);
});

test('respects targetMapNumbers when configured to ignore non-matching games', { timeout: 10000 }, async (t) => {
  const h = await createHarness(t);
  h.watcher.config.targetMapNumbers = [11];
  h.setProcess(true);
  h.liveServer.playing(30, { mapName: 'Map12', mapNumber: 12, gameMode: 'KIWI' });
  await delay(100);
  assert.equal(h.obsServer.countRequests('StartRecord'), 0);
  assert.ok(h.logs.some((line) => line.includes('Ignoring Map12')));
  assert.equal(h.watcher.session?.completed, true);
});

test('stops instantly on game API loss (404) and does not restart for the same process', { timeout: 10000 }, async (t) => {
  const h = await createHarness(t);
  h.setProcess(true);
  h.liveServer.playing(60);
  await waitFor(() => h.watcher.recordingActive && h.obsServer.recording, { label: 'recording start' });

  h.liveServer.noGame();
  await waitFor(() => !h.obsServer.recording && !h.watcher.recordingActive, { label: 'instant stop after API 404', timeout: 2000 });
  assert.equal(h.obsServer.countRequests('StopRecord'), 1);
  assert.ok(h.logs.some((line) => line.includes('game API returned 404')));
  assert.equal(h.watcher.session?.completed, true);

  const starts = h.obsServer.countRequests('StartRecord');
  h.liveServer.playing(5);
  await delay(120);
  assert.equal(h.obsServer.countRequests('StartRecord'), starts, 'must not restart for the same game process');
});

test('stops quickly when the live API stops listening at the end of a match', { timeout: 10000 }, async (t) => {
  const h = await createHarness(t, { configOverrides: { stopAfterApiGoneMs: 40, stopAfterApiLostMs: 5000 } });
  h.setProcess(true);
  h.liveServer.playing(60);
  await waitFor(() => h.watcher.recordingActive && h.obsServer.recording, { label: 'recording start' });

  await h.liveServer.refuse();
  const refusedAt = Date.now();
  await waitFor(() => !h.obsServer.recording && !h.watcher.recordingActive, {
    label: 'stop after the API stopped listening',
    timeout: 3000,
  });
  assert.ok(Date.now() - refusedAt < 1500, 'must not wait for stopAfterApiLostMs');
  assert.equal(h.obsServer.countRequests('StopRecord'), 1);
  assert.ok(h.logs.some((line) => line.includes('Game API stopped listening')));
  assert.ok(h.logs.some((line) => line.includes('game client closed')));
  assert.equal(h.watcher.session?.completed, true);
});

test('keeps the long grace when the API still answers but stops reporting gameplay', { timeout: 10000 }, async (t) => {
  const h = await createHarness(t, { configOverrides: { stopAfterApiGoneMs: 20, stopAfterApiLostMs: 400 } });
  h.setProcess(true);
  h.liveServer.playing(60);
  await waitFor(() => h.watcher.recordingActive && h.obsServer.recording, { label: 'recording start' });

  h.liveServer.loading(0);
  await delay(150);
  assert.equal(h.obsServer.recording, true, 'an ambiguous API state must not use the short grace');

  await waitFor(() => !h.obsServer.recording && !h.watcher.recordingActive, {
    label: 'stop after stopAfterApiLostMs',
    timeout: 3000,
  });
  assert.ok(h.logs.some((line) => line.includes('Game API no longer reports live gameplay')));
});

test('needs consecutive missing process checks before stopping', { timeout: 10000 }, async (t) => {
  const h = await createHarness(t, {
    configOverrides: { stopAfterApiGoneMs: 5000, stopAfterApiLostMs: 5000 },
  });
  h.setProcess(true);
  h.liveServer.playing(60);
  await waitFor(() => h.watcher.recordingActive && h.obsServer.recording, { label: 'recording start' });

  await h.liveServer.refuse();
  let checks = 0;
  h.setProcessFn(() => {
    checks += 1;
    return checks > 1; // one false reading, then the process looks alive again
  });
  await delay(200);
  assert.equal(h.watcher.recordingActive, true, 'a single false process check must not stop the recording');
  assert.equal(h.obsServer.recording, true);

  h.setProcessFn(() => false);
  await waitFor(() => !h.obsServer.recording && !h.watcher.recordingActive, {
    label: 'stop after consecutive missing process checks',
    timeout: 3000,
  });
  assert.ok(h.logs.some((line) => line.includes('game process exited')));
});

test('retries StartRecord after OBS rejects the first attempt', { timeout: 10000 }, async (t) => {
  const h = await createHarness(t);
  h.obsServer.failStartCount = 1;
  h.setProcess(true);
  h.liveServer.playing(1);
  await waitFor(() => h.watcher.recordingActive && h.obsServer.recording, { label: 'recording after retry' });
  assert.equal(h.obsServer.countRequests('StartRecord'), 2);
  assert.ok(h.logs.some((line) => line.includes('Failed to start recording')));
});

test('does not restart when the user stops OBS recording externally', { timeout: 10000 }, async (t) => {
  const h = await createHarness(t);
  h.setProcess(true);
  h.liveServer.playing(1);
  await waitFor(() => h.watcher.recordingActive && h.obsServer.recording, { label: 'recording start' });

  const savedPath = h.obsServer.forceStopRecording();
  await waitFor(() => !h.watcher.recordingActive, { label: 'external stop handled' });
  await delay(100);
  assert.equal(h.obsServer.countRequests('StartRecord'), 1);
  assert.ok(h.logs.some((line) => line.includes('stopped outside the watcher')));
  assert.ok(h.logs.some((line) => line.includes(savedPath)));
  assert.equal(h.watcher.session?.completed, true);
});

test('resumes recording after the OBS connection drops mid-game', { timeout: 10000 }, async (t) => {
  const h = await createHarness(t);
  h.setProcess(true);
  h.liveServer.playing(1);
  await waitFor(() => h.watcher.recordingActive && h.obsServer.recording, { label: 'recording start' });
  assert.equal(h.obsServer.countRequests('StartRecord'), 1);

  h.obsServer.dropConnections();
  await waitFor(() => h.obsServer.recording && h.watcher.recordingActive && h.obsServer.countRequests('StartRecord') >= 2, {
    label: 'resumed recording',
    timeout: 3000,
  });
  assert.equal(h.obsServer.countRequests('StartRecord'), 2);
  assert.ok(h.logs.some((line) => line.includes('Lost connection to OBS while recording')));
});

test('reconnects and retries StopRecord when OBS drops during the stop', { timeout: 10000 }, async (t) => {
  const h = await createHarness(t);
  h.setProcess(true);
  h.liveServer.playing(60);
  await waitFor(() => h.watcher.recordingActive && h.obsServer.recording, { label: 'recording start' });

  h.obsServer.dropOnStop = true;
  h.setProcess(false);
  h.liveServer.noGame();
  await waitFor(() => !h.obsServer.recording && !h.watcher.recordingActive, {
    label: 'stop after reconnecting',
    timeout: 5000,
  });
  assert.equal(h.obsServer.countRequests('StopRecord'), 2);
  assert.ok(h.logs.some((line) => line.includes('reconnected and will retry')));
  assert.ok(h.logs.some((line) => line.includes('Recording stopped')));
});

test('adopts an already active OBS recording and stops it when the game exits', { timeout: 10000 }, async (t) => {
  const h = await createHarness(t);
  h.obsServer.recording = true;
  h.setProcess(true);
  h.liveServer.playing(1);
  await waitFor(() => h.watcher.recordingActive, { label: 'adopted recording' });
  assert.equal(h.obsServer.countRequests('StartRecord'), 0);
  assert.ok(h.logs.some((line) => line.includes('already recording')));

  h.setProcess(false);
  h.liveServer.noGame();
  await waitFor(() => !h.obsServer.recording && !h.watcher.recordingActive, { label: 'adopted recording stopped' });
  assert.equal(h.obsServer.countRequests('StopRecord'), 1);
});

test('stops an active recording cleanly when the watcher shuts down', { timeout: 10000 }, async (t) => {
  const h = await createHarness(t);
  h.setProcess(true);
  h.liveServer.playing(1);
  await waitFor(() => h.watcher.recordingActive && h.obsServer.recording, { label: 'recording start' });

  await h.watcher.stop();
  await h.runPromise;
  assert.equal(h.obsServer.recording, false);
  assert.equal(h.obsServer.countRequests('StopRecord'), 1);
  assert.ok(h.logs.some((line) => line.includes('watcher shutting down')));
  assert.ok(h.logs.some((line) => line.includes('Watcher stopped.')));
});

test('stops an active recording cleanly when the stop flag (shouldStop) is raised', { timeout: 10000 }, async (t) => {
  let stopFlagged = false;
  const h = await createHarness(t, { shouldStop: () => stopFlagged });
  h.setProcess(true);
  h.liveServer.playing(1);
  await waitFor(() => h.watcher.recordingActive && h.obsServer.recording, { label: 'recording start' });

  stopFlagged = true;
  await waitFor(() => !h.obsServer.recording && !h.watcher.recordingActive, { label: 'stop flag handling' });
  await h.runPromise;
  assert.equal(h.obsServer.recording, false);
  assert.equal(h.obsServer.countRequests('StopRecord'), 1);
  assert.ok(h.logs.some((line) => line.includes('watcher shutting down')));
  assert.ok(h.logs.some((line) => line.includes('Watcher stopped.')));
});

test('reports a missing OBS scene and does not start recording', { timeout: 10000 }, async (t) => {
  const h = await createHarness(t, { obsOptions: { scenes: ['audio'], currentScene: 'audio' } });
  h.setProcess(true);
  h.liveServer.playing(1);
  await waitFor(() => h.logs.some((line) => line.includes('was not found')), { label: 'missing scene error' });
  assert.ok(h.logs.some((line) => line.includes('Available scenes: audio')));
  assert.equal(h.obsServer.countRequests('StartRecord'), 0);
  assert.equal(h.obsServer.recording, false);
});

test('stops instantly on GameEnd event and does not restart for the same process', { timeout: 10000 }, async (t) => {
  const h = await createHarness(t);
  h.setProcess(true);
  h.liveServer.playing(60);
  await waitFor(() => h.watcher.recordingActive && h.obsServer.recording, { label: 'recording start' });

  h.liveServer.events.push({ EventID: 1, EventName: 'GameEnd', EventTime: 60 });
  await waitFor(() => !h.obsServer.recording && !h.watcher.recordingActive, { label: 'instant stop after GameEnd event', timeout: 2000 });
  assert.equal(h.obsServer.countRequests('StopRecord'), 1);
  assert.ok(h.logs.some((line) => line.includes('game end event detected')));
  assert.equal(h.watcher.session?.completed, true);

  const starts = h.obsServer.countRequests('StartRecord');
  await delay(120);
  assert.equal(h.obsServer.countRequests('StartRecord'), starts, 'must not restart for the same game process');
});


