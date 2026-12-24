import { sleep } from './process-utils.mjs';

// How often the run loop checks the stop flag while sleeping between ticks.
const STOP_CHECK_INTERVAL_MS = 200;

/**
 * State machine that watches League of Legends and controls OBS recording.
 * All I/O is injected so the logic can be tested against mocks.
 */
export class CaptureWatcher {
  constructor({ config, obs, liveClient, isGameProcessRunning, logger = console, now = () => Date.now(), shouldStop = () => false }) {
    this.config = config;
    this.obs = obs;
    this.liveClient = liveClient;
    this.isGameProcessRunning = isGameProcessRunning;
    this.logger = logger;
    this.now = now;
    this.shouldStop = shouldStop;

    this.session = null;
    this.recordingActive = false;
    this.stopRequestedReason = null;
    this.stopInProgress = false;
    this.stopRetryAt = 0;
    this.nextStartAttemptAt = 0;
    this.processGoneCount = 0;
    this.apiLostSince = null;
    this.apiGoneSince = null;
    this.lastRecordCheckAt = 0;
    this.lastOutputPath = null;
    this.externalStopDetected = false;
    this.obsConnectionLostWhileRecording = false;
    this._obsWarmed = false;
    this._throttles = new Map();
    this._stopWaiters = [];
    this._stopLogLogged = false;
    this._stopping = false;
    this._stopPromise = null;
    this._tickPromise = null;
    this._wakeSleep = null;

    this._onObsEvent = (event) => this._handleObsEvent(event);
    this._onObsClose = (info) => this._handleObsClose(info);
    this.obs.on('event', this._onObsEvent);
    this.obs.on('close', this._onObsClose);
  }

  log(message) {
    this.logger.log(`${new Date().toISOString()} [watcher] ${message}`);
  }

  _logThrottled(key, message, intervalMs = 5000) {
    const now = this.now();
    const last = this._throttles.get(key);
    if (last === undefined || now - last >= intervalMs) {
      this._throttles.set(key, now);
      this.log(message);
    }
  }

  _clearThrottled(key) {
    this._throttles.delete(key);
  }

  _clearAllThrottles() {
    this._throttles.clear();
  }

  _handleObsEvent(event) {
    if (event.type !== 'RecordStateChanged') return;
    const data = event.data || {};
    if (data.outputPath) this.lastOutputPath = data.outputPath;
    // Real OBS also emits outputActive=false for the transient STARTING/STOPPING states,
    // so only the final STOPPED state counts as the recording having stopped.
    if (data.outputActive === false && data.outputState === 'OBS_WEBSOCKET_OUTPUT_STOPPED') {
      for (const waiter of this._stopWaiters.splice(0)) waiter.resolve(data.outputPath || null);
      if (this.recordingActive && !this.stopRequestedReason && !this.stopInProgress) {
        this.externalStopDetected = true;
        this._wake();
      }
    }
  }

  _handleObsClose(info) {
    this._obsWarmed = false;
    if (this.recordingActive && !this.stopRequestedReason) {
      this.log(
        `Lost connection to OBS while recording${info?.code ? ` (code ${info.code})` : ''}; will try to reconnect.`,
      );
      this.obsConnectionLostWhileRecording = true;
      this._wake();
    }
  }

  _wake() {
    if (this._wakeSleep) {
      const wake = this._wakeSleep;
      this._wakeSleep = null;
      wake();
    }
  }

  _sleep(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._wakeSleep = null;
        resolve(false);
      }, ms);
      this._wakeSleep = () => {
        clearTimeout(timer);
        this._wakeSleep = null;
        resolve(true);
      };
    });
  }

  /**
   * Checks the injected stop flag and latches it. The real flag file is deleted when
   * read, so a second check would otherwise see false and keep the loop alive.
   */
  _checkStop() {
    if (this._stopping) return true;
    if (this.shouldStop()) {
      this._stopping = true;
      return true;
    }
    return false;
  }

  /**
   * Sleeps between ticks, but wakes early for OBS events/stop requests and checks the
   * stop flag at least every STOP_CHECK_INTERVAL_MS so idle shutdown is picked up quickly.
   */
  async _waitBeforeNextTick(ms) {
    let remaining = ms;
    while (remaining > 0 && !this._stopping) {
      const chunk = Math.min(remaining, STOP_CHECK_INTERVAL_MS);
      const woken = await this._sleep(chunk);
      if (woken) return;
      if (this._checkStop()) return;
      remaining -= chunk;
    }
  }

  /** Ask the run loop to shut down gracefully. */
  requestStop() {
    this._stopping = true;
    this._wake();
  }

  async stop() {
    if (this._stopPromise) return this._stopPromise;
    this._stopping = true;
    this._wake();
    this._stopPromise = this._shutdown();
    return this._stopPromise;
  }

  async _shutdown() {
    if (this._tickPromise) {
      try {
        await this._tickPromise;
      } catch {
        // ignore
      }
    }
    if (this.recordingActive) {
      this.stopRequestedReason = 'watcher shutting down';
      if (this.session) this.session.completed = true;
      for (let attempt = 0; attempt < 3 && this.recordingActive; attempt++) {
        this.stopRetryAt = 0;
        await this._attemptStop();
        if (this.recordingActive && attempt < 2) await sleep(1000);
      }
      if (this.recordingActive) {
        this.log('Warning: OBS recording could not be confirmed stopped; stop it in OBS manually if needed.');
      }
    }
    this.obs.close();
    try {
      this.liveClient.close?.();
    } catch {
      // ignore
    }
    this.log('Watcher stopped.');
  }

  async run() {
    this.log('Watcher armed. Waiting for a Summoner\'s Rift game to start...');
    this._launchObsAtStartup();
    while (!this._checkStop()) {
      let delay;
      this._tickPromise = this.tick();
      try {
        delay = await this._tickPromise;
      } catch (err) {
        this.log(`Unexpected error: ${err?.stack || err}`);
        delay = 1000;
      } finally {
        this._tickPromise = null;
      }
      if (this._checkStop()) break;
      await this._waitBeforeNextTick(Math.max(1, delay));
    }
    await this.stop();
  }

  _nextDelay() {
    if (this.recordingActive) {
      // Once a stop is pending or the game client looks gone, poll quickly so the
      // stop lands close to the real end of the match.
      if (this.stopRequestedReason || this.apiGoneSince != null || this.processGoneCount > 0) return 200;
      return this.config.activeProcessPollMs;
    }
    if (this.session && !this.session.completed) return this.config.pollIntervalMs;
    return this.config.idleProcessPollMs;
  }

  _isTargetGame(stats) {
    const cfg = this.config;
    const mapNumbers = Array.isArray(cfg.targetMapNumbers) ? cfg.targetMapNumbers : [];
    const mapNames = Array.isArray(cfg.targetMapNames) ? cfg.targetMapNames : [];
    const modes = Array.isArray(cfg.targetGameModes) ? cfg.targetGameModes : [];

    if (mapNumbers.length === 0 && mapNames.length === 0 && modes.length === 0) {
      return true;
    }

    const mapOk =
      (mapNumbers.length === 0 || mapNumbers.includes(stats.mapNumber)) &&
      (mapNames.length === 0 || mapNames.includes(stats.mapName));
    const modeOk = modes.length === 0 || modes.includes(stats.gameMode);
    return mapOk && modeOk;
  }

  _hasGameStart(events) {
    return Array.isArray(events) && events.some((event) => event?.EventName === 'GameStart');
  }

  /**
   * True when the game's local API server is no longer listening at all.
   * That is the end-of-match teardown signal: the connection is refused or reset
   * rather than timing out, and it does not come back for the same game. It is the
   * mirror of the `GameStart` event used to detect the start of the match.
   */
  _isApiGone(reason) {
    return reason === 'ECONNREFUSED' || reason === 'ECONNRESET';
  }

  _resetSession() {
    this.session = null;
    this.recordingActive = false;
    this.stopRequestedReason = null;
    this._obsWarmed = false;
    this.processGoneCount = 0;
    this.apiLostSince = null;
    this.apiGoneSince = null;
    this.externalStopDetected = false;
    this.obsConnectionLostWhileRecording = false;
    this.lastOutputPath = null;
    this._clearAllThrottles();
  }

  async tick() {
    const cfg = this.config;

    const api = await this.liveClient.fetchLiveGame();
    let processRunning = api.ok;

    if (!processRunning) {
      try {
        // Bypass the process-check cache while recording: it would otherwise keep
        // reporting the pre-exit answer for up to 4.5 s and delay the stop.
        processRunning = await this.isGameProcessRunning({ fresh: this.recordingActive });
      } catch (err) {
        this._logThrottled('process-check-error', `Could not check for the game process: ${err.message}`);
        if (this.recordingActive) {
          // Do not let a tasklist hiccup hide the end of the match: the live API
          // checks inside _tickRecording still decide when to stop.
          await this._tickRecording(true, api);
          return this._nextDelay();
        }
        return cfg.idleProcessPollMs;
      }
      this._clearThrottled('process-check-error');
    }

    if (this.recordingActive) {
      // Reuse the Live API response fetched above instead of polling the game twice per tick.
      await this._tickRecording(processRunning, api);
      return this._nextDelay();
    }

    if (!processRunning) {
      if (this.session) {
        this.log('Game process exited. Watcher armed again, waiting for the next game...');
        this._resetSession();
      }
      return cfg.idleProcessPollMs;
    }

    if (!this.session) {
      this.session = { startedAt: this.now(), completed: false, completionReason: null };
      this.log(`League game process detected; checking whether this is Summoner\'s Rift gameplay...`);
    }
    if (this.session.completed) return cfg.idleProcessPollMs;

    if (!api.ok) {
      this._logThrottled('api-waiting', `Game is running; waiting for the Live Client API (${api.reason})...`);
      return cfg.pollIntervalMs;
    }
    this._clearThrottled('api-waiting');

    const stats = api.gameStats || {};
    if (!this._isTargetGame(stats)) {
      this.session.completed = true;
      this.session.completionReason = 'non-target map/mode';
      this.log(
        `Ignoring ${stats.mapName ?? 'unknown map'} (map ${stats.mapNumber ?? '?'}, mode ${stats.gameMode ?? '?'}); this is not Summoner\'s Rift (CLASSIC).`,
      );
      return cfg.idleProcessPollMs;
    }

    if (!this._hasGameStart(api.events)) {
      this._logThrottled(
        'loading-screen',
        `Loading screen detected (gameTime ${Number(stats.gameTime ?? 0).toFixed(1)}s, no GameStart event yet); waiting...`,
      );
      // The map is already known and gameplay cannot start before GameStart arrives, so use
      // the loading screen to connect to (or launch) OBS and validate the configured scene.
      await this._warmUpObs();
      return cfg.pollIntervalMs;
    }
    this._clearThrottled('loading-screen');

    const gameTime = Number(stats.gameTime);
    if (!Number.isFinite(gameTime) || gameTime < 0) {
      return cfg.pollIntervalMs;
    }

    // GameStart is the unambiguous "gameplay has begun" signal; start on the same poll.
    await this._startRecording(stats);
    return this._nextDelay();
  }

  async _tickRecording(processRunning, prefetchedApi = null) {
    const cfg = this.config;

    if (this.externalStopDetected) {
      this.externalStopDetected = false;
      this.recordingActive = false;
      this._obsWarmed = false;
      if (this.session) {
        this.session.completed = true;
        this.session.completionReason = 'recording stopped outside the watcher';
      }
      const outputPath = this.lastOutputPath;
      this.lastOutputPath = null;
      this.log(
        `OBS recording was stopped outside the watcher${outputPath ? ` (saved: ${outputPath})` : ''}. Not restarting for this game.`,
      );
      return;
    }

    if (this.obsConnectionLostWhileRecording && !this.stopRequestedReason) {
      this.obsConnectionLostWhileRecording = false;
      this.recordingActive = false;
      this._obsWarmed = false;
      this.log('OBS connection lost while recording; will try to relaunch/reconnect and resume recording.');
      return;
    }

    if (!processRunning) {
      if (!this.stopRequestedReason) {
        this.processGoneCount += 1;
        if (this.processGoneCount >= Math.max(1, Number(cfg.processGoneChecks) || 1)) {
          this.stopRequestedReason = 'game process exited';
          if (this.session) {
            this.session.completed = true;
            this.session.completionReason = this.stopRequestedReason;
          }
        }
      }
    } else {
      this.processGoneCount = 0;
    }

    if (processRunning && !this.stopRequestedReason) {
      const api = prefetchedApi || (await this.liveClient.fetchLiveGame());
      const hasGameEnd = Array.isArray(api.events) && api.events.some((e) => e?.EventName === 'GameEnd');
      const is404 = !api.ok && api.statusCode === 404;
      const live = api.ok && this._isTargetGame(api.gameStats || {}) && this._hasGameStart(api.events) && !hasGameEnd;
      if (live) {
        this.apiLostSince = null;
        this.apiGoneSince = null;
        this._clearThrottled('api-lost');
        this._clearThrottled('api-gone');
      } else if (is404 || hasGameEnd) {
        this.stopRequestedReason = is404 ? 'game API returned 404' : 'game end event detected';
        if (this.session) {
          this.session.completed = true;
          this.session.completionReason = this.stopRequestedReason;
        }
      } else if (!api.ok && this._isApiGone(api.reason)) {
        // The game's local API server refused the connection. That happens when the
        // game client tears down after a match, and the game window is already gone
        // at that point, so anything recorded from here on is black frames. Only a
        // short grace period is warranted, unlike a stall that can recover mid-game.
        this.apiLostSince = null;
        this._clearThrottled('api-lost');
        if (this.apiGoneSince == null) {
          this.apiGoneSince = this.now();
          this._logThrottled(
            'api-gone',
            `Game API stopped listening (${api.reason}); the game client has closed, stopping if it stays gone for ${cfg.stopAfterApiGoneMs} ms...`,
          );
        }
        if (this.now() - this.apiGoneSince >= cfg.stopAfterApiGoneMs) {
          this.stopRequestedReason = 'game client closed (live API stopped listening)';
          if (this.session) {
            this.session.completed = true;
            this.session.completionReason = this.stopRequestedReason;
          }
        }
      } else {
        this.apiGoneSince = null;
        if (this.apiLostSince == null) {
          this.apiLostSince = this.now();
          this._logThrottled(
            'api-lost',
            `Game API no longer reports live gameplay (${api.ok ? 'no GameStart event or wrong map' : api.reason}); will stop if it stays unavailable for ${cfg.stopAfterApiLostMs} ms...`,
          );
        }
        if (this.now() - this.apiLostSince >= cfg.stopAfterApiLostMs) {
          this.stopRequestedReason = `live game API unavailable for ${Math.round((this.now() - this.apiLostSince) / 1000)}s`;
          if (this.session) {
            this.session.completed = true;
            this.session.completionReason = this.stopRequestedReason;
          }
        }
      }
    }

    if (!this.stopRequestedReason) {
      if (this.now() - this.lastRecordCheckAt >= cfg.recordCheckIntervalMs) {
        this.lastRecordCheckAt = this.now();
        if (!this.obs.isConnected) {
          this.recordingActive = false;
          this._obsWarmed = false;
          this.log('OBS WebSocket is not connected; will try to relaunch/reconnect and resume recording.');
          return;
        }
        try {
          const status = await this.obs.request('GetRecordStatus');
          if (!status.outputActive) {
            if (this.externalStopDetected) return;
            this.recordingActive = false;
            this._obsWarmed = false;
            if (this.session) {
              this.session.completed = true;
              this.session.completionReason = 'OBS stopped recording';
            }
            this.log(
              `OBS is no longer recording${this.lastOutputPath ? ` (saved: ${this.lastOutputPath})` : ''}. Not restarting for this game.`,
            );
            this.lastOutputPath = null;
          }
        } catch (err) {
          if (err.code === 'NOT_CONNECTED') {
            this.recordingActive = false;
            this.log('Lost connection to OBS while checking recording status; will try to reconnect and resume recording.');
          } else {
            this._logThrottled('record-status-error', `Could not query OBS status: ${err.message}`);
          }
        }
      }
      return;
    }

    await this._attemptStop();
  }

  /**
   * Launches OBS as soon as the watcher starts so it can boot while Rift Capture waits
   * for a game, instead of waiting for the loading screen. Not awaited: the poll loop
   * keeps running while OBS launches.
   */
  _launchObsAtStartup() {
    const cfg = this.config;
    if (!cfg.autoLaunchObs) return;
    this._startupLaunch = (async () => {
      try {
        const result = await this.obs.launchIfNeeded();
        if (result?.launched) {
          this._clearThrottled('start-error');
          this.log('OBS is starting in the background at startup; waiting for a game.');
        }
      } catch (err) {
        this._obsWarmed = false;
        const launchFailure = err.code === 'OBS_LAUNCH_CANCELLED' || err.code === 'OBS_LAUNCH_FAILED';
        this.nextStartAttemptAt = this.now() + (launchFailure ? 20000 : cfg.startRetryMs);
        this._logThrottled(
          'start-error',
          `Could not connect to OBS at startup: ${err.message}${launchFailure ? ' Will retry in 20s.' : ''}`,
          5000,
        );
      }
    })().finally(() => {
      this._startupLaunch = null;
    });
  }

  /** Connects to OBS (launching it when allowed), backing off on failure. */
  async _ensureObsConnected() {
    const cfg = this.config;
    try {
      await this.obs.ensureConnected();
      return true;
    } catch (err) {
      this._obsWarmed = false;
      const launchFailure = err.code === 'OBS_LAUNCH_CANCELLED' || err.code === 'OBS_LAUNCH_FAILED';
      this.nextStartAttemptAt = this.now() + (launchFailure ? 20000 : cfg.startRetryMs);
      this._logThrottled(
        'start-error',
        `Could not connect to OBS: ${err.message}${launchFailure ? ' Will retry in 20s.' : ''}`,
        5000,
      );
      return false;
    }
  }

  /** Fetches the scene list and verifies the configured scene exists. Returns null when it is missing. */
  async _validateObsScene() {
    const cfg = this.config;
    const sceneList = await this.obs.request('GetSceneList');
    const sceneNames = (sceneList.scenes || []).map((scene) => scene.sceneName);
    if (!sceneNames.includes(cfg.sceneName)) {
      this._obsWarmed = false;
      this.nextStartAttemptAt = this.now() + Math.max(cfg.startRetryMs, 10000);
      this._logThrottled(
        'start-error',
        `OBS scene "${cfg.sceneName}" was not found. Available scenes: ${sceneNames.join(', ') || '(none)'}`,
        10000,
      );
      return null;
    }
    return sceneList;
  }

  /**
   * Runs during the loading screen of a target game: connects to OBS (launching it when
   * allowed) and verifies the configured scene exists, so at GameStart only StartRecord
   * remains. The scene is intentionally not switched until gameplay actually begins.
   */
  async _warmUpObs() {
    if (this._obsWarmed && this.obs.isConnected) return;
    if (this.now() < this.nextStartAttemptAt) return;
    if (!(await this._ensureObsConnected())) return;
    try {
      const sceneList = await this._validateObsScene();
      if (!sceneList) return;
      this._obsWarmed = true;
      this._clearThrottled('start-error');
      this._logThrottled(
        'obs-warm',
        `OBS is ready (scene "${this.config.sceneName}" found); recording will start as soon as gameplay begins.`,
        60000,
      );
    } catch (err) {
      this.nextStartAttemptAt = this.now() + this.config.startRetryMs;
      this._logThrottled('start-error', `Failed to prepare OBS: ${err.message}`, 5000);
    }
  }

  /** Listens for OBS's RecordStateChanged (STARTED) event emitted in response to StartRecord. */
  _createRecordStartWaiter() {
    let resolveStarted;
    const started = new Promise((resolve) => {
      resolveStarted = resolve;
    });
    const onEvent = (event) => {
      if (event?.type !== 'RecordStateChanged') return;
      const data = event.data || {};
      if (data.outputActive === true && data.outputState === 'OBS_WEBSOCKET_OUTPUT_STARTED') {
        resolveStarted(true);
      }
    };
    this.obs.on('event', onEvent);
    return {
      started,
      dispose: () => this.obs.off('event', onEvent),
    };
  }

  /** Waits for the STARTED event, falling back to GetRecordStatus with a short backoff. */
  async _awaitRecordingStarted(startedPromise, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    let delayMs = 0;
    for (;;) {
      if (delayMs > 0) {
        let timer;
        const backoff = new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), delayMs);
        });
        const started = await Promise.race([startedPromise, backoff]);
        clearTimeout(timer);
        if (started) return true;
      }
      if (Date.now() >= deadline) return false;
      try {
        const check = await this.obs.request('GetRecordStatus');
        if (check.outputActive) return true;
      } catch (err) {
        if (err.code === 'NOT_CONNECTED') throw err;
      }
      delayMs = delayMs === 0 ? 25 : Math.min(150, delayMs * 2);
    }
  }

  async _startObsRecording() {
    const waiter = this._createRecordStartWaiter();
    try {
      await this.obs.request('StartRecord');
      const active = await this._awaitRecordingStarted(waiter.started);
      if (!active) throw new Error('OBS did not report the recording as active after StartRecord.');
    } finally {
      waiter.dispose();
    }
  }

  async _startRecording(stats) {
    const cfg = this.config;
    if (this.now() < this.nextStartAttemptAt) return;

    if (!(await this._ensureObsConnected())) return;

    try {
      const [sceneList, status] = await Promise.all([
        this._validateObsScene(),
        this.obs.request('GetRecordStatus'),
      ]);
      if (!sceneList) return;

      if (sceneList.currentProgramSceneName !== cfg.sceneName) {
        await this.obs.request('SetCurrentProgramScene', { sceneName: cfg.sceneName });
        this.log(`Switched OBS scene to "${cfg.sceneName}".`);
      }

      let adopted = false;
      if (status.outputActive) {
        adopted = true;
        this.log('OBS was already recording; the watcher will stop that recording when the game exits.');
      } else {
        await this._startObsRecording();
      }

      this.recordingActive = true;
      this.lastRecordCheckAt = this.now();
      this.processGoneCount = 0;
      this.apiLostSince = null;
      this.apiGoneSince = null;
      this.stopRequestedReason = null;
      this.externalStopDetected = false;
      this.obsConnectionLostWhileRecording = false;
      this.lastOutputPath = null;
      this.nextStartAttemptAt = 0;
      this._clearThrottled('start-error');
      this._clearThrottled('api-lost');
      this.log(
        `Recording started (scene "${cfg.sceneName}", ${stats.mapName ?? `map ${stats.mapNumber}`}, gameTime ${Number(stats.gameTime ?? 0).toFixed(1)}s${adopted ? ', adopted existing OBS recording' : ''}).`,
      );
    } catch (err) {
      this._obsWarmed = false;
      this.nextStartAttemptAt = this.now() + cfg.startRetryMs;
      this._logThrottled('start-error', `Failed to start recording: ${err.message}`, 5000);
    }
  }

  _waitForOutputPath(timeoutMs) {
    const waiter = { resolve: null, timer: null, cancel: null };
    const promise = new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(waiter.timer);
        this._stopWaiters = this._stopWaiters.filter((entry) => entry !== waiter);
        resolve(value);
      };
      waiter.resolve = finish;
      waiter.cancel = () => finish(null);
      waiter.timer = setTimeout(() => finish(null), timeoutMs);
      this._stopWaiters.push(waiter);
    });
    return { promise, cancel: waiter.cancel };
  }

  /**
   * Reconnects after OBS dropped the connection during a stop. Returns true when the
   * recording is confirmed still active and the stop should be retried, so a dropped
   * connection cannot leave an orphaned recording running in OBS.
   */
  async _retryStopAfterDisconnect(reason) {
    try {
      await this.obs.connectExisting();
    } catch {
      return false;
    }
    try {
      const status = await this.obs.request('GetRecordStatus');
      if (status.outputActive) {
        this._logThrottled(
          'stop-error',
          `Lost connection to OBS while stopping (${reason}); reconnected and will retry.`,
          3000,
        );
        this.stopRetryAt = this.now() + 250;
        return true;
      }
    } catch {
      // Cannot confirm the state; fall through and finish as before.
    }
    return false;
  }

  async _attemptStop() {
    if (this.stopInProgress) return;
    if (this.now() < this.stopRetryAt) return;
    this.stopInProgress = true;
    const reason = this.stopRequestedReason || 'unknown reason';

    try {
      let obs = null;
      try {
        obs = await this.obs.connectExisting();
      } catch {
        obs = null;
      }
      if (!obs) {
        await this._finishStop(this.lastOutputPath, 'OBS is not reachable; recording already stopped');
        return;
      }

      let status;
      try {
        status = await this.obs.request('GetRecordStatus');
      } catch (err) {
        if (err.code === 'NOT_CONNECTED') {
          if (await this._retryStopAfterDisconnect(reason)) return;
          await this._finishStop(this.lastOutputPath, 'OBS connection closed');
          return;
        }
        throw err;
      }

      if (!status.outputActive) {
        await this._finishStop(this.lastOutputPath, 'OBS was no longer recording');
        return;
      }

      if (!this._stopLogLogged) {
        this.log(`Stopping OBS recording (${reason})...`);
        this._stopLogLogged = true;
      }

      const waiter = this._waitForOutputPath(3000);
      let outputPath;
      try {
        try {
          const response = await this.obs.request('StopRecord');
          if (response?.outputPath) this.lastOutputPath = response.outputPath;
        } catch (err) {
          const recheck = await this.obs.request('GetRecordStatus').catch(() => null);
          // If the status cannot be confirmed, rethrow so the disconnect handling can reconnect
          // and retry instead of assuming the recording stopped.
          if (!recheck || recheck.outputActive) throw err;
        }

        outputPath = (await Promise.race([waiter.promise, sleep(500).then(() => null)])) || this.lastOutputPath;
      } finally {
        // Clears the 3 s output-path timer when the 500 ms race won, so it cannot keep
        // the Node process alive after shutdown.
        waiter.cancel();
      }
      await this._finishStop(outputPath, null);
    } catch (err) {
      if (err.code === 'NOT_CONNECTED') {
        if (await this._retryStopAfterDisconnect(reason)) return;
        await this._finishStop(this.lastOutputPath, 'OBS connection closed while stopping');
        return;
      }
      this._logThrottled('stop-error', `Failed to stop recording (${reason}): ${err.message}. Will retry...`, 3000);
      this.stopRetryAt = this.now() + 1000;
    } finally {
      this.stopInProgress = false;
    }
  }

  async _finishStop(outputPath, note) {
    const reason = this.stopRequestedReason;
    this.log(`Recording stopped${note ? ` (${note})` : ''}${outputPath ? `: ${outputPath}` : ''}`);
    this.recordingActive = false;
    this.stopRequestedReason = null;
    this.stopRetryAt = 0;
    this._stopLogLogged = false;
    this.processGoneCount = 0;
    this.apiLostSince = null;
    this.apiGoneSince = null;
    this.externalStopDetected = false;
    this.obsConnectionLostWhileRecording = false;
    this._obsWarmed = false;
    this.lastOutputPath = null;
    this.lastRecordCheckAt = 0;
    this._clearThrottled('stop-error');
    this._clearThrottled('api-lost');
    this._clearThrottled('record-status-error');
    if (this.session) {
      this.session.completed = true;
      this.session.completionReason = reason || 'recording stopped';
    }
  }
}
