import './env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { gameCatalogSchema, presenceActivitySchema } from '../src/validation/schemas.js';
import { DEFAULT_GAME_CATALOG } from '../src/utils/gameCatalog.js';

test('default game catalog passes its own schema', () => {
  assert.equal(gameCatalogSchema.safeParse({ ...DEFAULT_GAME_CATALOG }).success, true);
});

test('game catalog rejects paths, uppercase and non-exe keys', () => {
  for (const key of ['C:\\games\\x.exe', 'Game.exe', 'game.bat', '../x.exe', '.exe']) {
    assert.equal(gameCatalogSchema.safeParse({ [key]: 'X' }).success, false, key);
  }
  assert.equal(gameCatalogSchema.safeParse({ 'game.exe': '' }).success, false);
});

test('presence activity accepts game or null, nothing else', () => {
  assert.equal(presenceActivitySchema.safeParse(null).success, true);
  assert.equal(presenceActivitySchema.safeParse({ name: 'VALORANT', startedAt: Date.now() }).success, true);
  assert.equal(presenceActivitySchema.safeParse({ name: 'VALORANT' }).success, true); // tempo de sessão desligado
  assert.equal(presenceActivitySchema.safeParse({ name: 'x'.repeat(129), startedAt: 1 }).success, false);
  assert.equal(presenceActivitySchema.safeParse({ name: 'X', startedAt: 1, sourceId: 'window:1:0' }).success, false);
});
