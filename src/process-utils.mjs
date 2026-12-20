import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

let lastProcessCheckTime = 0;
let lastProcessCheckResult = false;
let lastProcessCheckName = '';
const PROCESS_CACHE_TTL = 4500; // 4.5 seconds

/**
 * Returns true if a Windows process with the exact image name is running.
 * Pass { fresh: true } to bypass the result cache, which otherwise keeps
 * reporting the previous answer for up to PROCESS_CACHE_TTL ms (so a process
 * that just exited still looks alive for a few seconds).
 */
export async function isProcessRunning(imageName, { fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && lastProcessCheckName === imageName && (now - lastProcessCheckTime) < PROCESS_CACHE_TTL) {
    return lastProcessCheckResult;
  }
  let stdout;
  try {
    ({ stdout } = await execFileAsync(
      'tasklist',
      ['/FI', `IMAGENAME eq ${imageName}`, '/FO', 'CSV', '/NH'],
      // Short timeout: if tasklist stalls while recording, the caller falls back to Live API checks
      // instead of blocking the tick loop for seconds.
      { windowsHide: true, timeout: 2000, maxBuffer: 1024 * 1024 },
    ));
  } catch (err) {
    throw new Error(`tasklist failed for ${imageName}: ${err.message}`);
  }
  const needle = `"${imageName.toLowerCase()}"`;
  const running = stdout
    .split(/\r?\n/)
    .some((line) => line.trim().toLowerCase().startsWith(needle));

  lastProcessCheckTime = now;
  lastProcessCheckResult = running;
  lastProcessCheckName = imageName;
  return running;
}

function spawnDirect(exePath, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(exePath, args, {
      cwd: path.dirname(exePath),
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

function launchViaPowerShellRunAs(exePath, args) {
  const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
  const argList = args.length > 0 ? ` -ArgumentList ${quote(args.join(' '))}` : '';
  const workDir = path.dirname(exePath);
  const script = `Start-Process -FilePath ${quote(exePath)}${argList} -WorkingDirectory ${quote(workDir)} -Verb RunAs`;
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 180000 },
      (err) => {
        if (!err) {
          resolve();
          return;
        }
        const cancelled = /cancel+(?:ed|led) by the user|操作已被用户取消/i.test(err.message);
        const launchError = new Error(
          cancelled
            ? 'OBS launch was cancelled at the Windows UAC prompt.'
            : `Elevated OBS launch failed: ${err.message}`,
        );
        launchError.code = cancelled ? 'OBS_LAUNCH_CANCELLED' : 'OBS_LAUNCH_FAILED';
        reject(launchError);
      },
    );
  });
}

/**
 * Launches OBS detached and resolves once the launch request has been accepted.
 * If Windows requires elevation for OBS (for example the "Run as administrator"
 * compatibility flag is set on obs64.exe), this falls back to Start-Process -Verb RunAs,
 * which shows the normal Windows UAC confirmation prompt.
 */
export async function launchObs(exePath, { minimizeToTray = true } = {}) {
  const args = minimizeToTray ? ['--minimize-to-tray'] : [];
  try {
    await spawnDirect(exePath, args);
    return { method: 'spawn' };
  } catch (err) {
    await launchViaPowerShellRunAs(exePath, args);
    return { method: 'runas' };
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
