import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { loadConfig } from '../src/config.mjs';

test('loadConfig strips UTF-8 BOM and rewrites config file without BOM', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rift-test-'));
  const configPath = path.join(tmpDir, 'config.json');
  
  // Write file with UTF-8 BOM (\uFEFF)
  const contentWithBom = '\uFEFF' + JSON.stringify({ sceneName: 'bom-scene', gameProcessName: 'bom-game.exe' });
  fs.writeFileSync(configPath, contentWithBom, 'utf8');

  try {
    const config = loadConfig(configPath);
    assert.equal(config.sceneName, 'bom-scene');
    assert.equal(config.gameProcessName, 'bom-game.exe');

    // Verify file was rewritten without BOM
    const rawAfter = fs.readFileSync(configPath, 'utf8');
    assert.notEqual(rawAfter.charCodeAt(0), 0xFEFF);
    const parsedAfter = JSON.parse(rawAfter);
    assert.equal(parsedAfter.sceneName, 'bom-scene');
    assert.equal(parsedAfter.gameProcessName, 'bom-game.exe');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
