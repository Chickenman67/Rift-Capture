import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PROGRAM_FILES = process.env.ProgramFiles || process.env.ProgramW6432 || 'C:\\Program Files';

export const DEFAULTS = Object.freeze({
  sceneName: 'lol',
  gameProcessName: 'League of Legends.exe',
  obsProcessName: 'obs64.exe',
  obsExePath: path.join(PROGRAM_FILES, 'obs-studio', 'bin', '64bit', 'obs64.exe'),
  minimizeObsToTray: true,
  autoLaunchObs: false,
  launchObsTimeoutMs: 45000,
  obsWebSocketUrl: '',
  liveApiProtocol: 'https',
  liveApiHost: '127.0.0.1',
  liveApiPort: 2999,
  liveApiTimeoutMs: 1200,
  targetMapNumbers: [],
  targetMapNames: [],
  targetGameModes: [],
  pollIntervalMs: 350,
  idleProcessPollMs: 2000,
  activeProcessPollMs: 1000,
  processGoneChecks: 2,
  stopAfterApiGoneMs: 1000,
  stopAfterApiLostMs: 10000,
  startRetryMs: 2000,
  recordCheckIntervalMs: 10000,
  obsRequestTimeoutMs: 10000,
});

export function loadConfig(configPath = path.join(PROJECT_DIR, 'config.json')) {
  let fileConfig = {};
  if (configPath && fs.existsSync(configPath)) {
    let raw;
    try {
      raw = fs.readFileSync(configPath, 'utf8');
    } catch (err) {
      throw new Error(`Could not read config file ${configPath}: ${err.message}`);
    }
    if (raw.charCodeAt(0) === 0xFEFF) {
      raw = raw.slice(1);
      try {
        fs.writeFileSync(configPath, raw, 'utf8');
      } catch {}
    }
    try {
      fileConfig = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Config file ${configPath} is not valid JSON: ${err.message}`);
    }
    if (!fileConfig || typeof fileConfig !== 'object' || Array.isArray(fileConfig)) {
      throw new Error(`Config file ${configPath} must contain a JSON object.`);
    }
  }
  const config = { ...DEFAULTS, ...fileConfig };
  if (process.env.OBS_WEBSOCKET_URL) config.obsWebSocketUrl = process.env.OBS_WEBSOCKET_URL;
  return config;
}

export function getObsWebSocketConfigPath() {
  if (process.env.OBS_WEBSOCKET_CONFIG) return process.env.OBS_WEBSOCKET_CONFIG;
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'obs-studio', 'plugin_config', 'obs-websocket', 'config.json');
}

export function readObsWebSocketConfig() {
  const file = getObsWebSocketConfigPath();
  let data = {};
  let exists = false;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
    exists = true;
  } catch {
    exists = false;
  }
  const port = Number.isInteger(data.server_port) && data.server_port > 0 ? data.server_port : 4455;
  return {
    file,
    exists,
    serverEnabled: data.server_enabled === true,
    port,
    authRequired: data.auth_required !== false,
    password: typeof data.server_password === 'string' ? data.server_password : '',
  };
}

export function resolveObsConnection(config) {
  const obsConfig = readObsWebSocketConfig();
  const url = config.obsWebSocketUrl || `ws://127.0.0.1:${obsConfig.port}`;
  const password = process.env.OBS_WEBSOCKET_PASSWORD ?? obsConfig.password;
  return { url, password, obsConfig };
}

export function enableObsWebSocketServer() {
  const file = getObsWebSocketConfigPath();
  if (!fs.existsSync(file)) {
    throw new Error(`OBS WebSocket config not found at ${file}. Start OBS once so it creates the plugin config, then try again.`);
  }
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (data.server_enabled === true) {
    return { changed: false, file, backupPath: null };
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${file}.bak-${stamp}`;
  fs.copyFileSync(file, backupPath);
  data.server_enabled = true;
  if (typeof data.server_port !== 'number') data.server_port = 4455;
  if (typeof data.auth_required !== 'boolean') data.auth_required = true;
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return { changed: true, file, backupPath };
}
