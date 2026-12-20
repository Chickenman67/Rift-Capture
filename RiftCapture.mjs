#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  PROJECT_DIR,
  enableObsWebSocketServer,
  loadConfig,
  resolveObsConnection,
} from './src/config.mjs';
import { createLiveClient } from './src/live-client.mjs';
import { ObsController } from './src/obs-controller.mjs';
import { CaptureWatcher } from './src/watcher.mjs';
import { isProcessRunning } from './src/process-utils.mjs';

const STOP_FLAG = path.join(PROJECT_DIR, 'watcher.stop');

function usage() {
  console.log(`Rift Capture - automatically records Summoner's Rift gameplay with OBS

Usage:
  node RiftCapture.mjs [options]

Options:
  --check                    Print diagnostics (processes, Live API, OBS WebSocket)
  --enable-obs-websocket     Enable OBS WebSocket server in OBS config (OBS must be closed)
  --config <path>            Use an alternate config.json
  --help                     Show this help

Environment:
  RIFT_CAPTURE_CONFIG        Alternate config.json path
  LOL_AUTO_CAPTURE_CONFIG    Legacy alias for RIFT_CAPTURE_CONFIG
  OBS_WEBSOCKET_URL          Override OBS WebSocket URL (default ws://127.0.0.1:<port from OBS config>)
  OBS_WEBSOCKET_PASSWORD     Override the password read from OBS config
  OBS_WEBSOCKET_CONFIG       Alternate path to obs-websocket config.json
`);
}

function parseArgs(argv) {
  const parsed = { check: false, enableObs: false, help: false, configPath: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') parsed.check = true;
    else if (arg === '--enable-obs-websocket') parsed.enableObs = true;
    else if (arg === '--help' || arg === '-h') parsed.help = true;
    else if (arg === '--config') {
      parsed.configPath = argv[++i];
      if (!parsed.configPath) throw new Error('--config requires a path');
    } else if (arg.startsWith('--config=')) parsed.configPath = arg.slice('--config='.length);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return parsed;
}

async function enableObsMode() {
  let obsRunning = false;
  try {
    obsRunning = await isProcessRunning('obs64.exe');
  } catch {
    obsRunning = false;
  }
  if (obsRunning) {
    console.error('OBS is currently running. Close OBS completely first, then run this command again (OBS rewrites its config on exit).');
    return 1;
  }
  const result = enableObsWebSocketServer();
  if (!result.changed) {
    console.log(`OBS WebSocket server is already enabled in ${result.file}`);
  } else {
    console.log(`Enabled OBS WebSocket server in ${result.file}`);
    console.log(`Backup saved to ${result.backupPath}`);
  }
  console.log('Start OBS (or let the watcher start it) for the change to take effect.');
  return 0;
}

async function checkMode(config, connection) {
  const results = [];
  const line = (status, message) => {
    results.push(status);
    console.log(`[${status}] ${message}`);
  };

  console.log('Rift Capture - configuration check');
  console.log(`Project: ${PROJECT_DIR}`);
  console.log(`Node: ${process.version}`);
  console.log(`Config scene: "${config.sceneName}" | target maps: ${config.targetMapNumbers.join(', ')} | modes: ${config.targetGameModes.join(', ')}`);
  console.log(`OBS WebSocket config: ${connection.obsConfig.file}`);
  if (!connection.obsConfig.exists) {
    line('WARN', 'OBS WebSocket config file not found (OBS may never have been started).');
  } else {
    line(connection.obsConfig.serverEnabled ? 'OK' : 'FAIL', `OBS WebSocket server enabled: ${connection.obsConfig.serverEnabled} (port ${connection.obsConfig.port}, auth required: ${connection.obsConfig.authRequired})`);
    line(connection.password ? 'OK' : 'FAIL', `OBS WebSocket password available: ${connection.password ? 'yes' : 'no'}`);
  }
  console.log(`OBS WebSocket URL: ${connection.url}`);
  line(fs.existsSync(config.obsExePath) ? 'OK' : 'FAIL', `OBS executable: ${config.obsExePath}`);

  // Probe both processes concurrently; each check spawns its own tasklist.
  const [gameResult, obsResult] = await Promise.allSettled([
    isProcessRunning(config.gameProcessName),
    isProcessRunning(config.obsProcessName),
  ]);
  let gameRunning = false;
  let obsRunning = false;
  if (gameResult.status === 'fulfilled') gameRunning = gameResult.value;
  else line('WARN', `Could not check game process: ${gameResult.reason?.message}`);
  if (obsResult.status === 'fulfilled') obsRunning = obsResult.value;
  else line('WARN', `Could not check OBS process: ${obsResult.reason?.message}`);
  console.log(`Processes: ${config.gameProcessName} running=${gameRunning} | ${config.obsProcessName} running=${obsRunning}`);

  const liveClient = createLiveClient(config);
  if (!gameRunning) {
    line('INFO', 'League game process is not running; Live Client API not queried.');
  } else {
    const live = await liveClient.fetchLiveGame();
    if (!live.ok) {
      line('INFO', `Live Client API not answering yet (${live.reason}). If you are in the loading screen this is expected.`);
    } else {
      const stats = live.gameStats;
      const hasStart = live.events.some((event) => event?.EventName === 'GameStart');
      console.log(`Live API: mapName=${stats.mapName} mapNumber=${stats.mapNumber} gameMode=${stats.gameMode} gameTime=${Number(stats.gameTime).toFixed(2)} GameStart=${hasStart} events=${live.events.length}`);
      const target = config.targetMapNumbers.includes(stats.mapNumber) || config.targetMapNames.includes(stats.mapName);
      const modeTarget = config.targetGameModes.length === 0 || config.targetGameModes.includes(stats.gameMode);
      if (!target || !modeTarget) line('INFO', 'Current game is not a target Summoner\'s Rift (CLASSIC) game; the watcher would ignore it.');
      else if (!hasStart) line('INFO', 'Target map detected but GameStart has not arrived yet (loading screen); the watcher would wait.');
      else line('OK', 'Target Summoner\'s Rift gameplay detected; the watcher would record this game.');
    }
  }

  const obs = new ObsController({ ...config, obsPassword: connection.password, obsWebSocketUrl: connection.url }, { logger: console });
  try {
    await obs.connectExisting();
    const [version, scenes, record] = await Promise.all([
      obs.request('GetVersion'),
      obs.request('GetSceneList'),
      obs.request('GetRecordStatus'),
    ]);
    console.log(`OBS: ${version.obsVersion} (obs-websocket ${version.obsWebSocketVersion})`);
    const names = (scenes.scenes || []).map((scene) => scene.sceneName);
    console.log(`OBS scenes: ${names.join(', ')} | current program scene: ${scenes.currentProgramSceneName}`);
    line(names.includes(config.sceneName) ? 'OK' : 'FAIL', `OBS scene "${config.sceneName}" exists: ${names.includes(config.sceneName)}`);
    console.log(`OBS record status: active=${record.outputActive} paused=${record.outputPaused}`);
  } catch (err) {
    if (!obsRunning) {
      line('INFO', `OBS is not running, so WebSocket could not be tested (${err.message}). The watcher can auto-launch OBS if autoLaunchObs is true.`);
    } else {
      line('FAIL', `Could not connect to OBS WebSocket: ${err.message}`);
    }
  } finally {
    obs.close();
  }

  const failed = results.includes('FAIL');
  return failed ? 1 : 0;
}

async function watchMode(configPath) {
  const config = loadConfig(configPath);
  const connection = resolveObsConnection(config);
  if (connection.obsConfig.exists && !connection.obsConfig.serverEnabled) {
    console.error('OBS WebSocket server is disabled in OBS settings.');
    console.error('With OBS fully closed, run: node RiftCapture.mjs --enable-obs-websocket');
    return 1;
  }
  config.obsWebSocketUrl = connection.url;
  config.obsPassword = connection.password;

  const obs = new ObsController(config, { logger: console });
  const liveClient = createLiveClient(config);
  const watcher = new CaptureWatcher({
    config,
    obs,
    liveClient,
    isGameProcessRunning: (options) => isProcessRunning(config.gameProcessName, options),
    logger: console,
    shouldStop: () => {
      if (!fs.existsSync(STOP_FLAG)) return false;
      try {
        fs.unlinkSync(STOP_FLAG);
      } catch {
        // ignore
      }
      console.log(`${new Date().toISOString()} [watcher] Stop flag detected; shutting down gracefully...`);
      return true;
    },
  });

  const onSignal = (signal) => {
    console.log(`${new Date().toISOString()} [watcher] Received ${signal}; shutting down gracefully...`);
    watcher.requestStop();
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGBREAK', () => onSignal('SIGBREAK'));

  await watcher.run();
  return 0;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    usage();
    return 2;
  }
  if (args.help) {
    usage();
    return 0;
  }
  if (args.enableObs) return enableObsMode();

  const configPath = args.configPath || process.env.RIFT_CAPTURE_CONFIG || process.env.LOL_AUTO_CAPTURE_CONFIG || path.join(PROJECT_DIR, 'config.json');
  if (args.check) {
    const config = loadConfig(configPath);
    const connection = resolveObsConnection(config);
    return checkMode(config, connection);
  }
  return watchMode(configPath);
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(`Fatal: ${err?.stack || err}`);
    process.exitCode = 1;
  });
