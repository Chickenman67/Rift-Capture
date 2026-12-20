# Rift Capture

Automatically records League of Legends gameplay (Summoner's Rift, ARAM, Arena, etc.) with the existing OBS Studio installation, with a click-to-run desktop window that shows live status and logs.

- Waits for `League of Legends.exe`.
- Ignores the loading screen and starts recording only once the game is actually playable.
- Records using the existing OBS scene `lol` (Window Capture + Application Audio Capture of the League game).
- Stops the recording when the game process exits.
- Records all game modes and maps (Summoner's Rift, ARAM, Arena, etc.).
- Closing the Rift Capture window (or clicking **Stop & Exit**) shuts the watcher down gracefully and finalizes any active recording.

No npm dependencies are needed: Node.js 22+ (tested on v24.22.2) has the required built-in `WebSocket` and `fetch`/TLS support. The project is plain ESM. The desktop window uses Windows PowerShell 5.1 and WinForms, both built into Windows 10/11.

## Quick start

Double-click a **Rift Capture** shortcut (see the note under [Files](#files) for how to create one), or double-click `Launch Rift Capture.vbs` in the project folder. It starts the hidden PowerShell/WinForms window with no console flash.

- The window starts the Node watcher hidden and arms it. Leave it open (it can be minimized to the taskbar) while you play.
- If `autoLaunchObs` is `true`, OBS is launched in the background as soon as the watcher starts, so it can finish booting while you wait for a game.
- Only one copy can run: a second launch brings the existing window to the front instead of starting a second watcher.
- **Open Recordings** opens OBS's recording folder (read from the OBS profile's `RecFilePath`).
- **Stop & Exit** or the window's close button asks the watcher to stop gracefully. If a recording is active, OBS stops and saves it first. The window shows `STOPPING...` while this happens and closes when the watcher has exited.
- If the watcher has not stopped after 30 seconds (for example OBS is still finalizing the file), a dialog offers **Yes = force-stop the watcher and exit** (only if it is truly stuck) or **No = wait another 30 seconds**.
- If the watcher exits unexpectedly, the status shows `WATCHER STOPPED` with the error, and a **Start Again** button appears.

### Status card

The window follows the watcher's log and summarizes it:

| Status | Meaning |
| --- | --- |
| `STARTING` | Launching the hidden watcher process |
| `ARMED` | Waiting for League of Legends to start |
| `CHECKING GAME` | League is running; checking the map/mode and waiting for the Live Client API |
| `LOADING SCREEN` | Loading screen detected; not recording yet |
| `IGNORED` | Non-Summoner's Rift game (for example ARAM `Map12` / `KIWI`); waiting for the next game |
| `STARTING OBS` | Starting OBS (or waiting for its WebSocket server) |
| `STARTING RECORDING` | Switching to scene `lol` and calling `StartRecord` |
| `RECORDING` | Capturing gameplay with OBS (the indicator pulses red) |
| `FINISHING RECORDING` | Game ended; stopping the OBS recording and saving the file |
| `SAVED` | Recording stopped; shows the saved output path |
| `NOT RECORDING` | Recording was stopped manually in OBS; the watcher will not fight that |
| `OBS DISCONNECTED` | Lost connection to OBS; attempting to reconnect/resume |
| `OBS ISSUE` | OBS could not be controlled; retrying automatically |
| `OBS WARNING` | A recording stop could not be fully confirmed |
| `ERROR` | Fatal watcher error or OBS WebSocket configuration/auth problem |
| `STOPPING...` | Graceful shutdown requested; finalizing any active recording |
| `STOPPED` | Watcher stopped cleanly while the window stayed open |
| `WATCHER STOPPED` | Background watcher exited unexpectedly; use **Start Again** |

Raw watcher output is shown in the scrolling **Activity Log** pane. The full log is also in `logs\watcher.log` (stderr in `logs\watcher.err.log`). Each watcher start rotates the previous files to `logs\watcher.prev.log` and `logs\watcher.err.prev.log`.

### Runtime files and single-watcher handling

- `watcher.pid` stores the active watcher's PID.
- `watcher.stop` is the graceful stop flag; it is removed automatically when the watcher exits or a new one starts.
- On launch, Rift Capture checks an existing `watcher.pid`. A stale file (or one pointing to a non-watcher process) is deleted; if an external watcher is genuinely running, the window monitors that watcher instead of starting a duplicate.

## Files

| Path | Purpose |
| --- | --- |
| `RiftCapture.mjs` | Node entry point (normal watch mode, `--check`, `--enable-obs-websocket`) |
| `RiftCapture.ps1` | WinForms desktop app: window, status/log display, watcher lifecycle, graceful close |
| `Launch Rift Capture.vbs` | Hidden launcher started by the shortcuts (no console flash) |
| `RiftCapture.ico` | Multi-size application/shortcut icon (16, 24, 32, 48, 64, 128, 256 px) |
| `tools/build-icon.ps1` | Regenerates `RiftCapture.ico` using Windows PowerShell + `System.Drawing` |
| `src/watcher.mjs` | Capture state machine |
| `src/obs-websocket.mjs` | Zero-dependency obs-websocket v5 protocol client |
| `src/obs-controller.mjs` | OBS connection + optional auto-launch |
| `src/live-client.mjs` | Riot Live Client Data API client (`127.0.0.1:2999`) |
| `src/process-utils.mjs` | `tasklist` process check and OBS launch helpers |
| `src/config.mjs` | Config loading, OBS WebSocket settings, enable helper |
| `config.json` | Settings (scene, target map/mode, timings) |
| `start-watcher.ps1` / `stop-watcher.ps1` | CLI helpers to run the watcher armed in the background / stop it gracefully |
| `test/` | Mock Live API + mock OBS WebSocket server and automated tests |

Shortcuts are not stored in the repository. To launch Rift Capture from the desktop or Start Menu, create a shortcut anywhere you like with these settings: target `wscript.exe`, argument `"<project folder>\Launch Rift Capture.vbs"` (the full path to `Launch Rift Capture.vbs` in the project folder), **Start in** set to the project folder, and `RiftCapture.ico` from the project folder as the shortcut's icon.

## How the start/stop decision works

The watcher polls in two layers:

1. **Process check** (`tasklist`): is `League of Legends.exe` running? If not, nothing happens.
2. **Riot Live Client Data API** while the game runs:
   - `GET https://127.0.0.1:2999/liveclientdata/gamestats`
   - `GET https://127.0.0.1:2999/liveclientdata/eventdata`
   - The game uses a self-signed certificate on loopback, so certificate verification is disabled for this request only.
   - Both endpoints are fetched in parallel over a kept-alive loopback connection (a stale socket that the game closes between polls is retried once on a fresh connection), and each recording tick reuses the response it already fetched instead of polling the API twice.

Recording starts as soon as **all** of these hold on a poll (`pollIntervalMs`, 350 ms):

- The game process exists.
- `mapNumber` is `11` (or `mapName` is `Map11` / `Summoner's Rift`).
- `gameMode` is `CLASSIC`.
- `events` contains a `GameStart` event.
- `gameTime >= 0`.

Why `GameStart` is required: during the loading screen the Live API can already answer with a small, frozen `gameTime` (for example `0.036`) while `/liveclientdata/eventdata` is empty; `GameStart` appears once the game clock starts running. Checking only `gameTime > 0` would start the recording on the loading screen. Because `GameStart` is an unambiguous gameplay signal, no extra confirmation poll is needed: recording starts on the same poll that first sees it.

**OBS startup pre-launch:** when the watcher starts, it checks whether OBS is running and, if `autoLaunchObs` is `true` and OBS is not running, launches it immediately in the background. The wait for a game is not blocked, so OBS can finish booting before the loading screen even begins.

**Loading-screen warm-up:** once the Live API identifies a target game but `GameStart` has not arrived yet, the watcher uses the loading screen to get OBS ready: it connects to OBS WebSocket (launching OBS if `autoLaunchObs` is `true` and OBS is still not running, for example if it was closed after startup) and verifies that scene `lol` exists. The scene is not switched yet. The connection is kept open, so when `GameStart` arrives the watcher only switches to scene `lol` if needed, calls `StartRecord`, and waits for OBS's `RecordStateChanged` (STARTED) event (with a short-backoff `GetRecordStatus` fallback) instead of sleeping before the first status check.

**Responsive stop flag:** while sleeping between ticks (for example the 2 s idle poll) the watcher checks the stop flag every 200 ms, so closing the window is noticed promptly instead of waiting for the next tick.

Recording stops when:

- the Live API stops listening (`ECONNREFUSED` / `ECONNRESET`) and stays gone for `stopAfterApiGoneMs` (1 s), **or**
- `League of Legends.exe` has been absent for `processGoneChecks` (2) consecutive checks (`activeProcessPollMs`, 1 s each), **or**
- the Live API answers with `404` or reports a `GameEnd` event (immediate), **or**
- the API still answers but has not reported live target gameplay for `stopAfterApiLostMs` (10 s) - a safety fallback.

Why the short grace: at the end of a match the game client tears down and its local API server stops listening. The game window is already gone at that moment, so anything OBS captures afterwards is black. `League of Legends.exe` lingers for several seconds after that, and its cached `tasklist` answer used to delay the stop by about 5 s of black footage at the end of every recording. A refused connection is therefore treated as "the match is over", while a request timeout (which can recover mid-game) keeps the long `stopAfterApiLostMs` grace. While recording, the process check bypasses its 4.5 s result cache so a stale "still running" answer cannot delay the stop.

After stopping for a given game process, the watcher does not start a second recording for the same process. It re-arms when the process exits and a new one starts. If OBS recording is stopped manually while a game is running, the watcher respects that and does not fight the user. If the OBS connection drops mid-game (for example OBS crashes), the watcher tries to reconnect/relaunch and resume recording.

## Usage

### Desktop app

Use the Rift Capture shortcut (or `Launch Rift Capture.vbs`). Closing the window cleanly stops the watcher; if the watcher is stuck after 30 seconds the dialog lets you keep waiting or force-stop it. `watcher.pid`, `watcher.stop`, and both log files are in the project folder and `logs\`.

Do not start a second watcher from a terminal while the window is already managing one.

### Command line (advanced)

Run commands from the project folder:

```powershell
# Diagnostics: OBS WebSocket, scene, processes, Live API state
npm run check

# Run in the foreground (Ctrl+C stops gracefully and finalizes an active recording)
npm start

# Arm in the background, hidden, with logs in logs\watcher.log
npm run start:background

# Stop the background watcher gracefully (stops and finalizes an active recording)
npm run stop:background
```

Foreground equivalent of the background scripts:

```powershell
powershell -ExecutionPolicy Bypass -File .\start-watcher.ps1
powershell -ExecutionPolicy Bypass -File .\stop-watcher.ps1
```

Only run one watcher at a time. The desktop app adopts an existing watcher found via `watcher.pid`, but mixing terminal start/stop commands with the open window can make the window report that the watcher exited unexpectedly.

### Rebuilding the icon (optional)

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\build-icon.ps1
# Optional preview PNG:
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\build-icon.ps1 -PreviewPath .\icon-preview.png
```

## OBS setup notes

- OBS WebSocket is enabled in `%APPDATA%\obs-studio\plugin_config\obs-websocket\config.json` (port `4455`, auth required, existing password kept). The `--enable-obs-websocket` helper saves a timestamped backup (`config.json.bak-...`) next to it. Rift Capture reads the password from that OBS config at runtime; no password is stored in this project, its logs, or its window.
- The watcher uses OBS's configured recording output, so files go wherever OBS is configured to record (the profile's `RecFilePath`), using the existing filename format and MKV settings.
- If `obs64.exe` is flagged to run as administrator (the Windows "Run as administrator" compatibility setting), then when OBS is **not** already running at Rift Capture startup, at a game's loading screen, or when recording starts, the watcher's auto-launch goes through `Start-Process -Verb RunAs` and Windows shows a UAC confirmation prompt (the desktop window stays responsive and shows `STARTING OBS`). To avoid prompts, run Rift Capture itself as administrator, keep OBS running minimized to tray before playing, or run the watcher from an elevated terminal. When OBS is already running, no elevation is needed for the watcher to control it.
- `--enable-obs-websocket` refuses to run while OBS is open, because OBS rewrites its config on exit.

## Configuration (`config.json`)

| Key | Default | Meaning |
| --- | --- | --- |
| `sceneName` | `"lol"` | OBS scene to record |
| `gameProcessName` | `"League of Legends.exe"` | Game process checked via `tasklist` |
| `obsProcessName` | `"obs64.exe"` | OBS process name |
| `obsExePath` | `%ProgramFiles%\obs-studio\bin\64bit\obs64.exe` | OBS executable used for auto-launch (computed default; override if OBS is installed elsewhere) |
| `minimizeObsToTray` | `true` | Pass `--minimize-to-tray` when launching OBS |
| `autoLaunchObs` | `true` | Launch OBS in the background if it is not running when the watcher starts (and again during the loading screen or when recording starts if needed) |
| `launchObsTimeoutMs` | `45000` | How long to wait for OBS WebSocket after launch |
| `obsWebSocketUrl` | derived | Optional URL override; default `ws://127.0.0.1:<port from OBS config>` |
| `liveApiProtocol` / `liveApiHost` / `liveApiPort` | `https` / `127.0.0.1` / `2999` | Live Client Data API address |
| `liveApiTimeoutMs` | `1200` | Per-request timeout |
| `targetMapNumbers` | `[]` | Target maps to record (empty = all maps, e.g. Summoner's Rift, ARAM, etc.) |
| `targetMapNames` | `[]` | Fallback map name match (empty = all maps) |
| `targetGameModes` | `[]` | Game modes to record (empty = all game modes) |
| `pollIntervalMs` | `350` | Poll interval while a game process is active |
| `idleProcessPollMs` | `2000` | Process poll interval while idle |
| `activeProcessPollMs` | `1000` | Poll interval while recording |
| `processGoneChecks` | `2` | Consecutive missing-process checks before stopping |
| `stopAfterApiGoneMs` | `1000` | Stop delay once the Live API stops listening (end of match); keeps the black tail short |
| `stopAfterApiLostMs` | `10000` | Fallback stop delay when the API still answers but stops reporting gameplay |
| `startRetryMs` | `2000` | Retry delay after a failed OBS start |
| `recordCheckIntervalMs` | `10000` | Safety-net OBS `GetRecordStatus` check while recording (manual stops are normally detected immediately via OBS's `RecordStateChanged` event) |
| `obsRequestTimeoutMs` | `10000` | OBS WebSocket request timeout |

Environment overrides: `RIFT_CAPTURE_CONFIG` (alternate config path; the legacy alias `LOL_AUTO_CAPTURE_CONFIG` is still accepted), `OBS_WEBSOCKET_URL`, `OBS_WEBSOCKET_PASSWORD`, `OBS_WEBSOCKET_CONFIG`.

## Tests

```powershell
npm test
```

28 tests cover the obs-websocket auth vector and client (against a minimal mock obs-websocket v5 server), the Live API client (parallel requests, kept-alive connection reuse, retry on a closed socket), and the watcher state machine end-to-end against a mock Live API and mock OBS:

- launches OBS immediately when the watcher starts (without blocking idle polling) and does not launch a second OBS when it is already running
- waits through the loading screen, prepares OBS during it (warm-up) without switching scenes, switches to `lol`, records after `GameStart`
- polls the Live API only once per recording tick
- detects the stop flag promptly while sleeping between idle ticks
- stops on process exit and logs the saved output path
- starts when armed mid-game
- ignores `Map12` / `KIWI` and records the next Summoner's Rift game
- stops immediately on an API `404` or a `GameEnd` event and does not restart for the same process
- stops within `stopAfterApiGoneMs` when the API stops listening at the end of a match
- keeps the long `stopAfterApiLostMs` grace when the API still answers but stops reporting gameplay
- needs consecutive missing-process checks before stopping
- retries `StartRecord` after failure
- respects an external/manual OBS stop
- resumes after the OBS connection drops mid-game
- reconnects and retries `StopRecord` when OBS drops the connection during the stop
- adopts an already active OBS recording and stops it on game exit
- finalizes an active recording on graceful watcher shutdown
- finalizes an active recording when the `watcher.stop` flag (`shouldStop`) is raised while recording
- reports a missing OBS scene without recording

## What has been verified

- OBS 33.0.3 with obs-websocket 5.7.6: authenticated connection, `GetVersion`, `GetSceneList`, scene switch to `lol`, `StartRecord`, `RecordStateChanged` events, `StopRecord`, the configured output path returned, the file written, scene restored.
- Full watcher against the real OBS with a simulated Live API: stayed idle during simulated loading, started recording in scene `lol` on simulated `GameStart`, stopped after simulated API loss, and produced a playable-size MKV. Test recordings were deleted afterwards.
- Live API was probed against a real running game (an ARAM/`Map12`/`KIWI` game): `gamestats`, `eventdata` (`GameStart` present) and `allgamedata` answered as expected, and `--check` correctly classifies it as a non-target game that the watcher ignores.
- Desktop app: `RiftCapture.ico` generated with all 7 sizes; launching via a shortcut opened the `Rift Capture` window, started one hidden Node watcher, wrote `watcher.pid`, and logged the armed state. Launching the shortcut a second time left exactly one window and one watcher. Closing the window via the normal close message wrote `watcher.stop`, the watcher logged `Stop flag detected` and `Watcher stopped.`, and both processes exited and removed `watcher.pid`/`watcher.stop`.
- Window-close shutdown was exercised live while the watcher was armed and ignoring an ARAM; stopping an active recording through the same stop-flag path is covered by the automated test above. No test recording was left behind.
- Not yet directly observed: a real Summoner's Rift loading screen transitioning into gameplay. During the next Summoner's Rift game, check the Rift Capture window or `logs\watcher.log`; the watcher logs `Loading screen detected ...` before gameplay and `Recording started ...` after `GameStart`.

## Troubleshooting

- **`OBS WebSocket server is disabled`**: close OBS fully, run `node RiftCapture.mjs --enable-obs-websocket`, then start OBS again.
- **`OBS WebSocket authentication failed`**: the password in OBS (Tools -> WebSocket Server Settings) differs from the one in the obs-websocket config file. Set the same password in OBS or pass `OBS_WEBSOCKET_PASSWORD`.
- **`OBS scene "lol" was not found`**: the active scene collection in OBS does not contain a scene named `lol`; check `npm run check` for the available scenes and update `sceneName`.
- **The shortcut seems to do nothing**: Rift Capture may already be running minimized. Check the taskbar; a second launch tries to activate the existing window. If no window exists, start `RiftCapture.ps1` from a PowerShell window to see startup errors.
- **Watcher waits during a game**: `npm run check` shows map, mode, `gameTime` and whether `GameStart` is present. If it is a non-target map/mode, that is expected. Also make sure the watcher is running before or during the match (starting it mid-game also works).
- **UAC prompt when a game starts**: OBS was not running and `obs64.exe` is flagged to run as administrator. Approve the prompt, keep OBS open in the tray, or run the watcher elevated.
- **Stopping the watcher**: close the Rift Capture window or use **Stop & Exit**. This waits up to 30 seconds for OBS to save an active recording, then offers to keep waiting or force-stop if it is truly stuck. The CLI equivalent is `stop-watcher.ps1` / `npm run stop:background`. Killing the Node process abruptly (Task Manager) leaves OBS recording until you stop it in OBS.
- **`WATCHER STOPPED` in the window**: the background Node process exited unexpectedly (details are in the log pane and `logs\watcher.err.log`). Fix the reported error if any, then click **Start Again**.
