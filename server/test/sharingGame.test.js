import './helpers.js';
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { redis } from '../src/config/redis.js';
import { getWorkers } from '../src/mediasoup/workers.js';
import { getPeer } from '../src/mediasoup/rooms.js';
import { registerMediasoupHandlers } from '../src/sockets/mediasoup.handler.js';
import { setVoiceMediaState } from '../src/sockets/voicePresence.js';

// Handlers reais com Redis em memória, router e producers falsos. Chamada
// privada (call:) dispensa o banco no media:join.
const CHANNEL = 'call:c0ffee00-0000-4000-8000-000000000000';
const USER = { id: 'user-1', username: 'ana' };

const hashes = new Map();
const hash = (key) => hashes.get(key) ?? hashes.set(key, new Map()).get(key);
const fakes = {
  hget: async (key, field) => hash(key).get(field) ?? null,
  hset: async (key, field, value) => hash(key).set(field, value),
  hdel: async (key, field) => hash(key).delete(field),
  hgetall: async (key) => Object.fromEntries(hash(key)),
  smembers: async () => [],
  sadd: async () => 1,
  srem: async () => 1,
  // Espelho do script Lua; o script real é testado em voiceMediaState.test.js.
  mergeVoiceMedia: async (key, userId, defaults, patch) => {
    const state = { ...JSON.parse(defaults), ...JSON.parse(hash(key).get(userId) ?? '{}'), ...JSON.parse(patch) };
    if (!state.sharingScreen) state.sharingGame = false;
    hash(key).set(userId, JSON.stringify(state));
    return JSON.stringify(state);
  },
  presenceAdd: async (key, userId, socketId, username) => hash(key).set(userId, JSON.stringify({ username, socketIds: [socketId] })),
};
const originals = Object.fromEntries(Object.keys(fakes).map((name) => [name, redis[name]]));

let handlers;
let updates;

before(() => {
  Object.assign(redis, fakes);
  getWorkers().push({ createRouter: async () => ({ rtpCapabilities: {}, close() {} }) });
});

after(() => {
  Object.assign(redis, originals);
  getWorkers().length = 0;
});

const join = () => new Promise((resolve) => handlers['media:join'](CHANNEL, resolve));
const setGame = (sharingGame, channelId = CHANNEL) => handlers['media:setSharingGame']({ channelId, sharingGame });
const last = () => updates.at(-1).participants[0];

async function startShare(id = 'screen-1') {
  getPeer(CHANNEL, 'socket-1').producers.set(id, { kind: 'video', appData: { source: 'screen' }, close() {} });
  await setVoiceMediaState(CHANNEL, USER.id, { sharingScreen: true });
}
const stopShare = (producerId = 'screen-1') =>
  new Promise((resolve) => handlers['media:closeProducer']({ channelId: CHANNEL, producerId }, resolve));

beforeEach(async () => {
  hashes.clear();
  handlers = {};
  updates = [];
  hash(`${CHANNEL}:participants`).set(USER.id, JSON.stringify({ username: USER.username, status: 'accepted' }));
  const room = {
    except: () => room,
    emit: (event, payload) => event === 'voice:update' && updates.push(payload),
  };
  const io = { to: () => room };
  const socket = {
    id: 'socket-1',
    data: { user: USER },
    on: (event, handler) => { handlers[event] = handler; },
    join() {},
    to: () => room,
  };
  registerMediasoupHandlers(io, socket);
  assert.equal((await join()).error, undefined);
});

test('starts false, turns on and off while sharing, and is broadcast', async () => {
  assert.equal(last().sharingGame, false);
  await startShare();
  await setGame(true);
  assert.equal(last().sharingGame, true);
  await setGame(false);
  assert.equal(last().sharingGame, false);
  assert.equal(last().sharingScreen, true);
});

test('stopping the share clears it and the next share starts false', async () => {
  await startShare();
  await setGame(true);
  await stopShare();
  assert.equal(last().sharingScreen, false);
  assert.equal(last().sharingGame, false);
  await startShare('screen-2');
  await setGame(true);
  assert.equal(last().sharingGame, true);
  await stopShare('screen-2');
  assert.equal((await setVoiceMediaState(CHANNEL, USER.id, { sharingScreen: true })).sharingGame, false);
});

test('other media changes keep it; the moderation patch clears it', async () => {
  await startShare();
  await setGame(true);
  assert.equal((await setVoiceMediaState(CHANNEL, USER.id, { micMuted: true })).sharingGame, true);
  assert.equal((await setVoiceMediaState(CHANNEL, USER.id, { cameraOn: false, sharingScreen: false })).sharingGame, false);
});

test('rejoining resets it', async () => {
  await startShare();
  await setGame(true);
  await join();
  assert.equal(last().sharingGame, false);
});

test('ignored without a share, outside the channel or with invalid data', async () => {
  const count = updates.length;
  await setGame(true);
  await startShare();
  await setGame('true');
  await setGame(undefined);
  await setGame(true, 'not-an-id');
  await setGame(true, 'call:c0ffee00-0000-4000-8000-000000000001');
  assert.equal(updates.length, count);
  assert.equal((await setVoiceMediaState(CHANNEL, USER.id, {})).sharingGame, false);
});
