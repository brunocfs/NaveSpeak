import './env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { messageIdSchema } from '../src/validation/schemas.js';
import { PERMISSIONS, EDIT_WINDOW_MS, canModifyMessage } from '../src/utils/permissions.js';

const room = { created_by: 'owner' };
// Formato real devolvido por find*ForModeration (aliases camelCase do SQL).
const msg = (over = {}) => ({ id: '1', authorId: 'author', isSystem: false, deletedAt: null, ageMs: 1000, ...over });
const run = (action, user, { bitmask = 0, message = msg(), moderation } = {}) =>
  canModifyMessage({ action, message, user: { id: user }, room, bitmask, moderation });

test('author edits/deletes own message', () => {
  assert.equal(run('edit', 'author').ok, true);
  assert.equal(run('delete', 'author').ok, true);
});

test('other member without flag cannot edit or delete', () => {
  assert.equal(run('edit', 'other').ok, false);
  assert.equal(run('delete', 'other').ok, false);
});

test('MANAGE_MESSAGES / ADMINISTRATOR / owner delete others, but nobody edits others', () => {
  for (const [user, bitmask] of [['mod', PERMISSIONS.MANAGE_MESSAGES], ['adm', PERMISSIONS.ADMINISTRATOR], ['owner', 0]]) {
    assert.equal(run('delete', user, { bitmask }).ok, true, user);
    assert.equal(run('edit', user, { bitmask }).ok, false, user);
  }
  assert.equal(PERMISSIONS.MANAGE_MESSAGES, 1 << 11);
});

test('DM (moderation: false): flag does not help', () => {
  assert.equal(run('delete', 'mod', { bitmask: PERMISSIONS.MANAGE_MESSAGES, moderation: false }).ok, false);
  assert.equal(run('delete', 'author', { moderation: false }).ok, true);
});

test('edit window is 1h; delete has no limit', () => {
  const at = (ageMs) => msg({ ageMs });
  assert.equal(run('edit', 'author', { message: at(EDIT_WINDOW_MS) }).ok, true);
  const late = run('edit', 'author', { message: at(EDIT_WINDOW_MS + 1) });
  assert.equal(late.ok, false);
  assert.equal(late.error, 'Tempo para editar expirou.');
  assert.equal(run('delete', 'author', { message: at(EDIT_WINDOW_MS * 99) }).ok, true);
});

test('deleted and system messages are untouchable', () => {
  assert.equal(run('delete', 'author', { message: msg({ deletedAt: new Date() }) }).ok, false);
  assert.equal(run('edit', 'author', { message: msg({ deletedAt: new Date() }) }).ok, false);
  assert.equal(run('delete', 'owner', { message: msg({ isSystem: true }) }).ok, false);
});

test('messageIdSchema accepts digit strings/positive ints, normalizes to string', () => {
  assert.equal(messageIdSchema.parse(42), '42');
  assert.equal(messageIdSchema.parse('9007199254740993'), '9007199254740993');
  for (const bad of ['0', '-1', '1.5', 'abc', '1; DROP', '', null, undefined, {}, [], 0, -3, 1.5, '1'.repeat(19)]) {
    assert.equal(messageIdSchema.safeParse(bad).success, false, String(bad));
  }
});
