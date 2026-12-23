import './helpers.js';
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { redis } from '../src/config/redis.js';
import { setVoiceMediaState, getVoiceMediaState } from '../src/sockets/voicePresence.js';

// Atomicidade só se prova com o script Lua num Redis de verdade: sobe um
// descartável na porta do REDIS_URL de teste (env.js), nunca o de dev. Sem
// redis-server: pula localmente, falha no CI (o spawn abaixo rejeita).
const skip = !process.env.CI && spawnSync('redis-server', ['--version']).error ?'redis-server not installed' : false;
const CHANNEL = 'call:c0ffee00-0000-4000-8000-000000000000';
const KEY = `voice:channel:${CHANNEL}:media`;
const set = (patch) => setVoiceMediaState(CHANNEL, 'user-1', patch);
const get = () => getVoiceMediaState(CHANNEL, 'user-1');

let server;

before(async () => {
  if (skip) return;
  server = spawn('redis-server', ['--port', '6399', '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'], { cwd: tmpdir(), stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('exit', (code) => reject(new Error(`redis-server exited with code ${code}`)));
    server.stdout.on('data', (chunk) => /ready to accept connections/i.test(chunk) && resolve());
  });
});

after(() => {
  redis.disconnect();
  server?.kill();
});

beforeEach(async () => {
  if (!skip) await redis.del(KEY);
});

test('concurrent writes never lose a change nor revive a stopped share', { skip }, async () => {
  for (let i = 0; i < 50; i += 1) {
    await set({ micMuted: false, deafened: false, sharingScreen: true, sharingGame: false });
    await Promise.all([set({ sharingGame: true }), set({ sharingScreen: false }), set({ micMuted: true }), set({ deafened: true })]);
    assert.deepEqual(await get(), {
      micMuted: true, cameraOn: false, sharingScreen: false, sharingGame: false, deafened: true, speakingRing: false,
    });
  }
});

test('sharingGame is kept while sharing and dropped without a share, in any order', { skip }, async () => {
  assert.equal((await set({ sharingGame: true })).sharingGame, false);
  await set({ sharingScreen: true });
  assert.equal((await set({ sharingGame: true })).sharingGame, true);
  assert.equal((await set({ micMuted: true })).sharingGame, true);
  assert.equal((await set({ sharingScreen: false })).sharingGame, false);
  assert.equal((await set({ sharingScreen: true })).sharingGame, false);
});

test('a corrupted entry falls back to the defaults', { skip }, async () => {
  await redis.hset(KEY, 'user-1', 'not-json');
  assert.equal((await set({ micMuted: true })).micMuted, true);
  assert.equal((await get()).sharingScreen, false);
});
