import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { command, edit } from '../site/commands.js';
import { cliCommand } from './commands.mjs';

const save = {
  op: 'save',
  title: 'Café',
  spaceId: 1,
  pageId: 2,
  baseRevision: 3,
  original: 'café wins',
  body: 'cafè wins',
};

function applyEdit(text, { prefix, suffix, deflated, data }) {
  const base = Buffer.from(text);
  const middle = deflated ? inflateRawSync(data) : data;
  const bytes = Buffer.concat([base.subarray(0, prefix), middle, base.subarray(base.length - suffix)]);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

test('The browser sends one byte for an edit inside a UTF-8 character', async () => {
  const { Save: request } = await command(save);
  assert.equal(request.base_revision, 3);
  assert.deepEqual(request.body, {
    prefix: 4,
    suffix: 5,
    deflated: false,
    data: Uint8Array.of(0xa8),
  });
  assert.equal(applyEdit(save.original, request.body), save.body);
  assert.ok(!('original' in request));
  assert.equal((await cliCommand(save)).Save.body.data, 'a8');
});

test('A new page uses a compressed snapshot and editing keeps only the common edges', async () => {
  const body = 'ABC 🍒 '.repeat(200);
  const input = { ...save, body, pageId: 0, baseRevision: 0, original: body, _receipt: 'r' };
  const { Save: create } = await command(input);
  assert.equal(create.receipt, 'r');
  assert.equal(applyEdit('', create.body), body);
  if (typeof CompressionStream === 'function' && typeof CompressionStream.prototype !== 'undefined') {
    let supported;
    try {
      supported = new CompressionStream('deflate-raw');
    } catch {}
    if (supported) assert.ok(create.body.deflated && create.body.data.length < 100);
  }
  const retained = await edit(body, body);
  assert.equal(retained.data.length, 0);
  assert.equal(applyEdit(body, retained), body);
  for (const next of ['test', body.slice(0, 3), body + '!', 'abc' + body, '']) {
    assert.equal(applyEdit(body, await edit(body, next)), next);
  }
  await assert.rejects(edit('', '🪶'.repeat(12289)), /48 KiB/);
});

test('File references carry a CID and inline attachments retain raw bytes', async () => {
  const data = Uint8Array.of(0, 255, 3, 128);
  const args = { op: 'attach', spaceId: 1, pageId: 2, name: 'image', mime: 'image/png', data };
  const { Attach: inline } = await command(args);
  assert.equal(inline.data, data);
  const cid = Uint8Array.of(1, 0x55, 0x12, 32, ...new Uint8Array(32));
  const { AttachFile: file } = await command({ ...args, cid, size: data.length });
  assert.ok(!('data' in file));
  assert.equal(file.cid, cid);
  assert.notEqual(inline.receipt, file.receipt);
  await assert.rejects(command({ ...args, cid: data }), /content ID/);
  await assert.rejects(command({ ...args, data: 'base64' }), /image bytes/);
});

test('Typed commands reject caller identity, implicit mark-all and missing flags', async () => {
  await assert.rejects(command({ ...save, user: 'alice' }), /Malformed/);
  await assert.rejects(command({ op: 'markRead' }), /notice ID/);
  assert.deepEqual(await command({ op: 'markRead', noticeId: 0 }), { MarkRead: { notice_id: 0 } });
  await assert.rejects(command({ op: 'watch' }), /setting/);
  await assert.rejects(command({ op: 'unknown' }), /Unknown/);
});
