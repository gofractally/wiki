import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';
import { bind, applyStep } from '../site/bridge.js';

const encode = (data) => new TextEncoder().encode(JSON.stringify(data));
const state = (user, status = 'live') => ({ user, status });

function mock(user, status) {
  const warnings = [],
    statuses = [],
    sessions = [],
    calls = [],
    updates = [];
  let onState, onSession;
  const plugin = {
    onState(fn) {
      onState = fn;
      fn(state(user, status));
      return () => {
        onState = undefined;
      };
    },
    onSession(fn) {
      onSession = fn;
      return () => {
        onSession = undefined;
      };
    },
    live(bytes, item, end) {
      const event = {
        request: JSON.parse(new TextDecoder().decode(bytes)),
        stopped: false,
        push: (data) => item({ answer: encode(data), block: 5, pending: false, followed: true }),
        end,
      };
      updates.push(event);
      return () => {
        event.stopped = true;
      };
    },
    async callAs(user, action, { request, draft }) {
      calls.push({ user, action, request, draft });
      return 24;
    },
  };
  const client = bind(
    plugin,
    {},
    {
      onSession: (name) => sessions.push(name),
      onStatus: (kind) => statuses.push(kind),
      onError: (e) => warnings.push(e.message),
    },
    (request) => ({
      // Deterministic snapshots isolate the subscription state machine.
      // The native suite and tests/chain.mjs exercise the binary plans.
      bytes: encode(request),
      decode(bytes) {
        const value = JSON.parse(new TextDecoder().decode(bytes));
        if (value.error) throw Error(value.error);
        if (value.patch) value.patch.data = Uint8Array.from(value.patch.data);
        return value;
      },
    }),
  );
  return {
    client,
    warnings,
    statuses,
    sessions,
    calls,
    updates,
    status: (user, status) => onState?.(state(user, status)),
    change: (user) => {
      onSession?.(state(user));
      onState?.(state(user));
    },
  };
}

test('The initial host does not impersonate an anonymous session while starting', async () => {
  const m = mock('', 'starting');
  await pause(4);
  assert.deepEqual(m.sessions, []);
  m.status('alice');
  assert.deepEqual(m.sessions, ['alice']);
  m.client.close();
});
test('Guest can subscribe but cannot mutate', async () => {
  const m = mock('');
  await pause(4);
  assert.deepEqual(m.sessions, [null]);
  const values = [];
  const stop = m.client.watch({ op: 'spaces' }, (data) => values.push(data));
  m.updates[0].push({ spaces: [] });
  assert.deepEqual(values, [{ spaces: [] }]);
  await assert.rejects(m.client.call({ op: 'createSpace' }), /Sign in/);
  assert.equal(m.calls.length, 0);
  stop();
  assert.ok(m.updates[0].stopped);
  m.client.close();
});
test('Duplicate snapshots and late data are ignored on a session change', async () => {
  const m = mock('alice');
  await pause(4);
  const values = [];
  m.client.watch({ op: 'page', spaceId: 4, pageId: 8 }, (data) => values.push(data));
  const watch = m.updates[0];
  watch.push({ page: { revision: 1 } });
  const text = m.updates[1];
  assert.equal(text.request.op, 'text');
  text.push({ body: 'Hello' });
  assert.ok(text.stopped);
  watch.push({ page: { revision: 1 } });
  assert.equal(m.updates.length, 2);
  watch.end('Session ended');
  m.change('bob');
  watch.push({ body: 'Old session' });
  await pause(0);
  assert.deepEqual(m.sessions, ['alice', 'bob']);
  assert.equal(watch.stopped, true);
  assert.deepEqual(values, [{ page: { revision: 1 }, body: 'Hello' }]);
  assert.deepEqual(m.warnings, []);
  m.client.close();
});
test('Permission errors go only to the failure handler; the watch can recover', async () => {
  const m = mock('bob');
  await pause(4);
  const values = [];
  m.client.watch({ op: 'space', spaceId: 3 }, (data) => values.push(data));
  m.updates[0].push({ error: 'Space unavailable' });
  m.updates[0].push({ pages: ['Restored'] });
  assert.deepEqual(m.warnings, ['Space unavailable']);
  assert.deepEqual(values, [{ pages: ['Restored'] }]);
  m.client.close();
});
test('New spaces, pages and images receive unique opaque receipt IDs', async () => {
  const m = mock('alice');
  await pause(4);
  for (const op of ['createSpace', 'save', 'attach', 'attach']) {
    assert.equal(
      await m.client.call({ op, public: false, name: 'A', body: 'Text', data: Uint8Array.of(1) }),
      24,
    );
  }
  const ids = new Set(
    m.calls.map(({ user, action, request }) => {
      assert.equal(user, 'alice');
      assert.equal(action, request.Save ? 'apply_page' : 'apply');
      const [{ receipt }] = Object.values(request);
      assert.match(receipt, /^[0-9a-f]{32}$/);
      return receipt;
    }),
  );
  assert.equal(ids.size, 4);
  await m.client.call({ op: 'save', pageId: 3, body:'A'.repeat(4096)+'Edit', original:'A'.repeat(4096) });
  assert.equal(m.calls.at(-1).draft, 'A'.repeat(4096)+'Edit');
  assert.equal(m.calls.at(-1).request.Save.body.data.length, 4);
  assert.equal(m.calls.at(-1).request.Save.receipt, '');
  m.client.close();
});
test("Interrupted actions never route a new user to the previous account's page", async () => {
  const m = mock('alice');
  await pause(4);
  const submit = m.client.call({ op: 'createSpace', public: false, name: 'One' });
  m.change('bob');
  await assert.rejects(submit, /account changed/);
  m.client.close();
});
test('Closing a bridge cancels every active watch', async () => {
  const m = mock('alice');
  await pause(4);
  m.client.watch({ op: 'spaces' }, () => {});
  m.client.watch({ op: 'notices' }, () => {});
  m.client.close();
  assert.equal(m.updates.length, 2);
  assert.ok(m.updates.every((watch) => watch.stopped));
  m.change('bob');
  assert.deepEqual(m.sessions, ['alice']);
});

test('Unchanged live revisions fetch no text, a superseded response cannot overwrite new data', async () => {
  const m = mock('alice');
  await pause(4);
  const result = [];
  const stop = m.client.watch({ op: 'page', spaceId: 1, pageId: 2 }, (v) => result.push(v.body));
  const [head] = m.updates;
  head.push({ page: { revision: 1 } });
  const first = m.updates[1];
  first.push({ body: 'Article' });
  head.push({ page: { revision: 1 }, comments: [{ id: 1 }] });
  assert.equal(m.updates.length, 2);
  head.push({ page: { revision: 2 } });
  const missed = m.updates[2];
  head.push({ page: { revision: 3 } });
  assert.ok(missed.stopped);
  missed.push({ body: 'Obsolete' });
  m.updates[3].push({ body: 'New version' });
  assert.deepEqual(result, ['Article', 'Article', 'New version']);
  head.push({ error: 'Space unavailable' });
  head.push({ page: { revision: 3 } });
  assert.equal(m.updates.length, 5);
  stop();
  assert.ok(m.updates.every((w) => w.stopped));
  m.client.close();
});

test('A consecutive revision transfers a byte splice and rejects the wrong base', async () => {
  const m = mock('alice');
  await pause(4);
  const seen = [];
  const stop = m.client.watch({ op: 'page', spaceId: 1, pageId: 2 }, (v) => seen.push(v.body));
  const [head] = m.updates;
  head.push({ page: { revision: 1, bytes: 5 } });
  m.updates[1].push({ body: 'café' });
  head.push({ page: { revision: 2, bytes: 5 } });
  const step = m.updates[2];
  assert.equal(step.request.op, 'step');
  const patch = { baseRevision: 1, prefix: 4, suffix: 0, data: Uint8Array.of(0xa8) };
  assert.equal(applyStep('café', 1, patch, 5), 'cafè');
  assert.throws(() => applyStep('stale', 2, patch, 5));
  assert.throws(() => applyStep('café', 1, patch, 6));
  assert.throws(() => applyStep('bad', 1, patch, 5));
  assert.throws(() => applyStep('café', 1, { ...patch, data: Uint8Array.of(0xff) }, 5));
  assert.equal(
    applyStep('café', 1, { ...patch, baseRevision: 0, prefix: 0, data: Uint8Array.of(65) }, 1),
    'A',
  );
  step.push({ patch: { ...patch, data: [0xa8] } });
  assert.deepEqual(seen, ['café', 'cafè']);
  stop();
  m.client.close();
});
