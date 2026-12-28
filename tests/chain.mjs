// End-to-end service acceptance for an already installed Wiki. No app install,
// production endpoint, saved login or default credentials. Supply the private
// PsiDE TestUsers development chain descriptor explicitly. The four random
// auth-any test users and their private space remain on that disposable chain.
//
// PSIDE_RESOURCES=/path/to/PsiDE.app/Contents/Resources \
//   node tests/chain.mjs /path/to/private/lab/chain.json > results.json
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import http from 'node:http';
import { applyStep } from '../site/bridge.js';
import { selection } from '../site/selections.js';
import { cliCommand } from './commands.mjs';
import { document, extract } from '../tools/selections.mjs';

const prefix = process.env.PSIDE_RESOURCES;
if (!prefix || process.argv.length !== 3 || !process.argv[2].endsWith('chain.json')) {
  throw Error('Set PSIDE_RESOURCES and supply the path to the disposable TestUsers chain.json.');
}
const chain = JSON.parse(await readFile(process.argv[2], 'utf8'));
const sdk = (name) => import(pathToFileURL(join(prefix, name)));
const { devContext } = await sdk('host/deploy.mjs');
const { PqlClient } = await sdk('lib/PsiDE/sdk/pql/pql-client.js');
// Checks private directory permissions, marker, local Unix socket, chain ID,
// producer, TestUsers accounts and runs each CLI call inside the SDK sandbox.
const { cli, verify, request, gql, provision, root } = await devContext({ prefix, chain });
await verify();

const readDeployment = async () =>
  JSON.parse(await readFile(join(root, 'deployment-wiki.json'), 'utf8'));
const installed = await readDeployment();
assert.equal(installed.account, 'wiki');
assert.equal(installed.chainId, chain.chainId);
assert.deepEqual(installed.services, ['wiki', 'wiki+1']);
const start = Date.now();
const checks = [],
  measurements = {};
const sessions = new Map();

const suffix = Array.from(randomBytes(5), (n) => String.fromCharCode(97 + (n % 26))).join('');
// Include compact names and registered names whose AccountNumber only
// carries a diagnostic identifier. All ACLs and receipts use actual names.
const [owner, admin, editor, reader] = ['wikiowner', 'wa', 'wikieditor', 'wikireader'].map(
  (role) => role + suffix,
);
const users = [owner, admin, editor, reader];
let queries = 0,
  transactions = 0;
const token = () => randomBytes(16).toString('hex');

async function check(title, fn) {
  await fn();
  checks.push(title);
  console.error('✓ ' + title);
}

function transport(user) {
  return ({ kind, body }) =>
    new Promise((resolve, reject) => {
      const headers = {
        Host: 'wiki.' + chain.host,
        'x-psibase-local': '1',
        Accept: 'application/octet-stream',
      };
      if (user) {
        assert.ok(sessions.has(user), 'Missing disposable session');
        headers.Cookie = '__Host-SESSION=' + sessions.get(user);
      }
      if (kind === 'query') {
        headers['Content-Type'] = 'application/octet-stream';
        headers['Content-Length'] = body.byteLength;
      }
      const call = http.request(
        {
          socketPath: chain.socket,
          agent: false,
          path: kind === 'schema' ? '/pql-schema' : '/pql',
          method: kind === 'schema' ? 'GET' : 'POST',
          headers,
        },
        (res) => {
          const chunks = [];
          res
            .on('error', reject)
            .on('data', (chunk) => chunks.push(chunk))
            .on('end', () => {
              if (res.statusCode !== 200)
                return reject(Error('Wiki ' + kind + ' HTTP ' + res.statusCode));
              resolve(Buffer.concat(chunks));
            });
        },
      );
      call.on('error', reject);
      call.setTimeout(18000, () => call.destroy(Error('Development query timeout')));
      call.end(body);
    });
}

// Exercise the very same prepared binary runtime used in Home. Keep an
// independent schema-driven client for arbitrary selection compatibility.
async function query(user, params) {
  const { bytes, decode } = selection(params);
  const result = await transport(user)({ kind: 'query', body: bytes.subarray(9) });
  queries++;
  if (['head', 'page', 'text', 'media', 'step'].includes(params.op)) {
    measurements[params.op + 'LastRead'] = { request: bytes.length - 9, answer: result.length };
  }
  try {
    return decode(new Uint8Array(result));
  } catch (e) {
    return { error: e.message };
  }
}

async function read(user, params) {
  const data = await query(user, params);
  assert.equal(data.error, undefined, params.op + ' was rejected: ' + data.error);
  return data;
}

async function createUser(account) {
  const lookup = () => gql('accounts', '{getAccount(accountName:"' + account + '"){authService}}');
  assert.equal((await lookup()).getAccount, null, 'Test account already exists');
  await cli(['create', account, '--insecure']);
  assert.equal((await lookup()).getAccount.authService, 'auth-any');
  const match = /^Bearer\s+([A-Za-z0-9_.-]+)$/i.exec((await cli(['login', account])).trim());
  assert.ok(match, 'Test login failed');
  assert.equal((await request('wiki', '/common/whoami', { cookie: match[1] })).account, account);
  await provision(account, 1_000_000); // Test resources, as in PsiDE host/register.mjs.
  sessions.set(account, match[1]);
}

async function push(user, ...commands) {
  assert.ok(sessions.has(user), 'Only new users from this test run may submit');
  const actions = await Promise.all(
    commands.map(async (params) => ({
      sender: user,
      service: 'wiki',
      method: 'apply',
      data: { request: await cliCommand({ _receipt: token(), ...params }) },
    })),
  );
  transactions++;
  await cli(['push', '-'], Buffer.from(JSON.stringify(actions) + '\n'));
}

async function create(user, params) {
  const receipt = token();
  await push(user, { ...params, _receipt: receipt });
  const lookup = { op: 'receipt', token: receipt };
  const { id } = await read(user, lookup);
  assert.ok(Number.isSafeInteger(id) && id > 0, 'Missing creation receipt');
  assert.equal((await read('', lookup)).id, 0, 'Receipt must be sender-specific');
  return id;
}

await check('Installed Wiki PQL schema responds anonymously', async () => {
  const guest = await read('', { op: 'spaces' });
  assert.equal(guest.user, '');
  assert.ok(Array.isArray(guest.spaces));
  const schema = await transport('')({ kind: 'schema' });
  assert.deepEqual(schema, await readFile(new URL('../tools/schema.bin', import.meta.url)));
  const cli = new PqlClient(transport(''));
  assert.deepEqual(extract(await cli.graphql(document({ op: 'spaces' })), 'spaces'), guest);
});
await check('Four fresh accounts authenticate separately with the real SDK', async () => {
  await Promise.all(
    users.map(async (account) => {
      await createUser(account);
      assert.equal((await read(account, { op: 'spaces' })).user, account);
    }),
  );
});

let spaceId, pageId, attachmentId;
const spaceName = 'Wiki acceptance ' + suffix;
const space = (op, extra) => ({ op, spaceId, ...extra });
const page = (op, extra) => ({ op, spaceId, pageId, ...extra });
const role = (account, role) => space('setRole', { account, role });
const getPage = (user) => read(user, page('page'));
const deny = (user, command, reason) => assert.rejects(push(user, command), reason);
await check('Private ownership, sender-scoped receipt and invisible directory', async () => {
  spaceId = await create(owner, {
    op: 'createSpace',
    name: spaceName,
    public: false,
    description: 'Private local validation',
  });
  assert.equal((await read(owner, space('space'))).space.role, 'owner');
  for (const user of ['', reader]) {
    assert.ok(!(await read(user, { op: 'spaces' })).spaces.some((s) => s.id === spaceId));
    assert.equal((await query(user, space('space'))).error, 'Space unavailable');
  }
});
await check('Owner delegates administration, admin assigns editor and reader', async () => {
  await push(owner, role(admin, 'admin'));
  await push(admin, role(editor, 'editor'), role(reader, 'reader'));
  for (const [i, user] of users.entries()) {
    const result = await read(user, space('space'));
    assert.equal(result.space.role, ['owner', 'admin', 'editor', 'reader'][i]);
    assert.equal(result.members.length, 4);
  }
});
await check('Admin hierarchy prevents self-promotion or altering the owner', async () => {
  await Promise.all([
    deny(admin, role(editor, 'admin'), /lower roles/i),
    deny(admin, role(owner, 'none'), /lower roles/i),
    deny(editor, role(editor, 'admin'), /Admins only/i),
    deny(owner, role(owner, 'none'), /lower roles/i),
  ]);
  assert.equal((await read(editor, space('space'))).space.role, 'editor');
});
await check('Only members may read and only editors may publish', async () => {
  await deny(reader, space('save', { title: 'Invalid', body: 'No permission' }), /requires an editor/i);
  await deny(reader, space('updateSpace', { name: 'Invalid', public: true }), /Admins only/i);
  assert.equal((await read(owner, space('space'))).space.public, false);
  assert.equal((await read(owner, space('space'))).pages.length, 0);
});

await check('Empty pages, malformed actions and implicit mark-all requests are refused', async () => {
  await Promise.all([
    deny(editor, space('save', { title: 'No text', body: '  ' }), /Write something/i),
    deny(
      reader,
      space('save', { title: 'Invalid', body: 'Text', user: owner }),
      /Malformed wiki action/i,
    ),
    deny(reader, { op: 'markRead' }, /Specify the notice ID/i),
  ]);
  assert.equal((await read(owner, space('space'))).pages.length, 0);
  assert.equal((await read(reader, { op: 'badge' })).count, 1);
});

const initialText =
  '## Orbit\n\n' +
  'The orbit is measured in days. Δ and café.\n'.repeat(120) +
  '\nSee [[Checklist|Next steps]].';
const title = 'Lunar handbook';
const save = (baseRevision, body, extra) =>
  page('save', {
    title,
    body,
    baseRevision,
    tags: ['Space', 'space', 'Team'],
    summary: 'Review',
    ...extra,
  });
await check('Unicode round trip, tag normalization, backlinks and compressed snapshot', async () => {
  pageId = await create(editor, save(0, initialText));
  const reply = await getPage(reader);
  assert.equal(reply.body, initialText);
  assert.equal(reply.page.revision, 1);
  assert.equal(reply.page.createdBy, editor);
  assert.deepEqual(reply.page.tags, ['Space', 'Team']);
  assert.deepEqual(reply.page.links, ['Checklist']);
  assert.equal(reply.page.bytes, Buffer.byteLength(initialText));
  assert.ok(reply.page.storedBytes < reply.page.bytes / 2);
  measurements.snapshot = { bodyBytes: reply.page.bytes, storedBytes: reply.page.storedBytes };
  assert.ok((await getPage(editor)).watching);
  assert.equal(reply.watching, false);
});
await check('Member search by title, tag and body returns the correct page', async () => {
  for (const term of ['LUNAR', 'team', 'CAFÉ', 'unrelated']) {
    const result = await read(reader, space('search', { query: term }));
    assert.deepEqual(
      result.pages.map((p) => p.id),
      term === 'unrelated' ? [] : [pageId],
    );
  }
});
await check('Signed-in reader watches, comments, mentions, and marks notices read', async () => {
  await push(reader, { op: 'markRead', noticeId: 0 }, page('watch', { watching: true }));
  assert.ok((await getPage(reader)).watching);
  await push(editor, page('comment', { body: 'Looks good @' + reader }));
  const seen = await read(reader, { op: 'notices' });
  assert.equal(seen.notices[0].kind, 'mentioned');
  assert.equal(seen.notices[0].actor, editor);
  assert.equal(seen.notices.filter((n) => n.pageId === pageId).length, 1);
  assert.equal((await read(reader, { op: 'badge' })).count, 1);
  await push(reader, { op: 'markRead', noticeId: seen.notices[0].id });
  assert.equal((await read(reader, { op: 'badge' })).count, 0);
  assert.ok((await read(reader, { op: 'notices' })).notices[0].read);
  await push(reader, page('comment', { body: 'Thanks!' }));
  const { comments } = await getPage(owner);
  assert.deepEqual(
    comments.map((c) => c.author),
    [reader, editor],
  );
  await deny(editor, page('removeComment', { commentId: comments[0].id }), /Admins only/i);
  await push(reader, page('removeComment', { commentId: comments[0].id }));
  await push(admin, page('removeComment', { commentId: comments[1].id }));
  assert.equal((await getPage(reader)).comments.length, 0);
});
await check('Projected live reads skip the body and unchanged snapshots carry no text', async () => {
  const snapshot = await getPage(reader);
  const full = measurements.pageLastRead;
  const same = await read(reader, page('page', { sinceRevision: snapshot.page.revision }));
  assert.equal(same.body, null);
  const head = await read(reader, page('head'));
  assert.equal(Object.hasOwn(head, 'body'), false);
  assert.equal(head.page.id, pageId);
  const text = await read(reader, page('text', { revision: head.page.revision }));
  assert.equal(text.body, initialText);
  measurements.projected = {
    full,
    metadata: measurements.headLastRead,
    text: measurements.textLastRead,
  };
  assert.ok(full.answer - measurements.headLastRead.answer >= Buffer.byteLength(initialText));
});
const edited = initialText.replace('café', 'cafè');
await check('A one-byte revision stores a small splice and notifies watchers', async () => {
  const edit = save(1, edited, { original: initialText });
  const splice = (await cliCommand(edit)).Save.body;
  assert.equal(splice.data.length, 2);
  await push(editor, edit);
  const result = await getPage(reader);
  assert.equal(result.body, edited);
  assert.equal(result.page.revision, 2);
  assert.ok(result.page.storedBytes <= 10);
  const changed = await read(reader, page('step', { revision: 2 }));
  assert.equal(changed.patch.data.length, 1);
  assert.equal(applyStep(initialText, 1, changed.patch, result.page.bytes), edited);
  measurements.projected.patch = measurements.stepLastRead;
  assert.ok(measurements.projected.patch.answer < 100);
  measurements.singleEdit = { bodyBytes: result.page.bytes, storedBytes: result.page.storedBytes };
  assert.equal((await read(reader, { op: 'badge' })).notices[0].kind, 'edited');
});
await check('Optimistic conflict leaves history unchanged, including a failed batch', async () => {
  await deny(editor, save(1, 'Stale edit'), /Revision conflict/i);
  await assert.rejects(
    push(editor, save(2, 'Must roll back'), save(2, 'Same base twice')),
    /Revision conflict/i,
  );
  const result = await getPage(owner);
  assert.equal(result.page.revision, 2);
  assert.equal(result.body, edited);
  assert.deepEqual(
    (await read(reader, page('history'))).history.map((p) => p.revision),
    [2, 1],
  );
});
await check('Page protection and restoration are enforced by the service', async () => {
  await deny(editor, page('protect', { baseRevision: 2, protected: true }), /Admins only/i);
  await push(admin, page('protect', { baseRevision: 2, protected: true }));
  await deny(editor, save(3, 'Bypass'), /protected page/i);
  await deny(editor, page('restore', { baseRevision: 3, revision: 1 }), /protected page/i);
  await push(admin, page('restore', { baseRevision: 3, revision: 1 }));
  const result = await getPage(editor);
  assert.equal(result.page.revision, 4);
  assert.equal(result.page.protected, true);
  assert.equal(result.body, initialText);
  await push(owner, page('protect', { baseRevision: 4, protected: false }));
});
const image = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
await check('Raster attachment survives a round trip, rejecting bad types and readers', async () => {
  const attach = page('attach', { name: 'example.png', mime: 'image/png', data: image });
  await deny(reader, attach, /requires an editor/i);
  await deny(editor, { ...attach, mime: 'text/plain', data: Uint8Array.of(1) }, /PNG, JPEG or WebP/i);
  attachmentId = await create(editor, attach);
  const result = await read(reader, page('attachment', { attachmentId }));
  assert.ok(result.cid instanceof Uint8Array && !result.cid.length);
  const bytes = await read(reader, page('media', { attachmentId }));
  assert.ok(bytes instanceof Uint8Array);
  assert.deepEqual(Buffer.from(bytes), image);
  const cid = new Uint8Array(36);
  cid.set([1, 0x55, 0x12, 0x20]);
  await deny(editor, { ...attach, cid, size: 68 }, /only available in public spaces/i);
  assert.equal(result.author, editor);
  assert.ok((await getPage(reader)).attachments.some((file) => file.id === attachmentId));
});
let childId;
await check('Child paths reject cycles and trash of an active parent', async () => {
  childId = await create(
    editor,
    space('save', { title: 'Checklist', body: '- [ ] Confirm launch', parentId: pageId }),
  );
  await deny(editor, save(5, initialText, { parentId: childId }), /own ancestor/i);
  await deny(admin, page('trash', { baseRevision: 5 }), /children first/i);
  assert.equal((await getPage(reader)).page.revision, 5);
  assert.equal(
    (await query(reader, page('attachment', { pageId: childId, attachmentId }))).error,
    'Attachment unavailable',
  );
});
await check('Related lookup separates backlinks and direct children', async () => {
  const parent = await read(reader, page('related'));
  const child = await read(editor, page('related', { pageId: childId }));
  assert.deepEqual(parent.children, [{ id: childId, title: 'Checklist' }]);
  assert.deepEqual(child.links, [{ id: pageId, title }]);
  assert.equal(parent.more, false);
});
await check('Renaming preserves links and prevents redirect collisions', async () => {
  await push(editor, save(5, initialText, { title: 'Orbital mechanics' }));
  assert.deepEqual((await getPage(reader)).page.aliases, [title]);
  for (const name of [title, 'LUNAR HANDBOOK', 'Orbital mechanics']) {
    assert.equal((await read(reader, space('resolve', { title: name }))).page.id, pageId);
  }
  await deny(editor, space('save', { title, body: 'Collision' }), /Title already used/i);
  assert.deepEqual(
    (await read(reader, space('search', { query: 'lunar' }))).pages.map((p) => p.id),
    [pageId],
  );
});
await check('History reconstructs both sides of a compressed checkpoint', async () => {
  const expected = new Map([
    [1, initialText],
    [2, edited],
    [3, edited],
    [4, initialText],
    [5, initialText],
    [6, initialText],
  ]);
  for (let revision = 7; revision <= 10; revision++) {
    const body = initialText + '\nObservation ' + revision;
    expected.set(revision, body);
    await push(editor, save(revision - 1, body, { title: 'Orbital mechanics' }));
  }
  for (const [revision, body] of expected) {
    const snapshot = await read(reader, page('revision', { revision }));
    assert.ok(snapshot.body === body, 'Reconstruction at revision ' + revision);
  }
  const { history } = await read(reader, page('history', { offset: 4 }));
  assert.deepEqual(
    history.map((p) => p.revision),
    [6, 5, 4, 3, 2, 1],
  );
  assert.equal((await read(reader, page('revision', { revision: 2 }))).page.title, title);
});
await check('Trash hides search, history and files from readers until restored', async () => {
  await deny(editor, page('trash', { baseRevision: 10 }), /Admins only/i);
  await push(
    admin,
    page('trash', { pageId: childId, baseRevision: 1 }),
    page('trash', { baseRevision: 10 }),
  );
  assert.equal((await read(reader, space('space'))).pages.length, 0);
  assert.equal((await read(reader, space('search', { query: 'café' }))).pages.length, 0);
  assert.ok((await getPage(admin)).page.deleted);
  assert.equal((await read(reader, space('resolve', { title }))).page, null);
  for (const op of ['page', 'history', 'revision', 'attachment']) {
    assert.equal(
      (await query(reader, page(op, { revision: 1, attachmentId }))).error,
      'Page unavailable',
    );
  }
  assert.ok(!(await read(reader, { op: 'notices' })).notices.some((n) => n.pageId === pageId));
  await push(
    admin,
    page('undelete', { baseRevision: 11 }),
    page('undelete', { pageId: childId, baseRevision: 2 }),
  );
  assert.equal((await getPage(reader)).page.deleted, false);
  assert.equal((await getPage(reader)).page.revision, 12);
  assert.equal((await read(reader, page('page', { pageId: childId }))).page.parentId, pageId);
});
await check('Admin audit is scoped to current administrators', async () => {
  assert.equal((await query(reader, space('activity'))).error, 'Admins only');
  const { activity } = await read(owner, space('activity'));
  for (const kind of [
    'role',
    'edited',
    'image added',
    'protected',
    'restored',
    'trashed',
    'undeleted',
    'comment removed',
  ]) {
    assert.ok(
      activity.some((event) => event.kind === kind),
      'Missing activity ' + kind,
    );
  }
});
await check('Revoking membership removes access immediately on the existing session', async () => {
  await push(admin, role(reader, 'none'));
  const queries = [
    space('space'),
    space('search', { query: 'café' }),
    space('resolve', { title }),
    space('activity'),
    page('page'),
    page('related'),
    page('revision', { revision: 1 }),
    page('history'),
    page('attachment', { attachmentId }),
    page('media', { attachmentId }),
  ];
  for (const request of queries) assert.equal((await query(reader, request)).error, 'Space unavailable');
  assert.ok(!(await read(reader, { op: 'spaces' })).spaces.some((s) => s.id === spaceId));
  assert.ok(!(await read(reader, { op: 'notices' })).notices.some((n) => n.spaceId === spaceId));
  assert.equal((await read(reader, { op: 'badge' })).count, 0);
  await deny(reader, page('comment', { body: 'No longer allowed' }), /Space unavailable/i);
  await push(owner, role(admin, 'editor'));
  await deny(admin, role(reader, 'reader'), /Admins only/i);
  assert.equal((await read(admin, space('space'))).space.role, 'editor');
});

await check(
  '48 KiB publication, search and byte-splice update pass on the development chain',
  async () => {
    const body = randomBytes(36864).toString('base64');
    assert.equal(body.length, 49152);
    const params = space('save', { title: 'Long example', body });
    const id = await create(owner, params);
    const changed = (body[0] === 'b' ? 'a' : 'b') + body.slice(1);
    await push(owner, { ...params, pageId: id, baseRevision: 1, original: body, body: changed });
    assert.equal((await read(owner, page('page', { pageId: id }))).body, changed);
    assert.ok(
      (await read(owner, space('search', { query: changed.slice(128, 164) }))).pages.some(
        (p) => p.id === id,
      ),
    );
  },
);

await verify();
assert.deepEqual((await readDeployment()).code, installed.code, 'Service changed during acceptance');
console.log(
  JSON.stringify(
    {
      verified: true,
      network: 'PsiDE local TestUsers',
      services: Object.fromEntries(installed.services.map((name, i) => [name, installed.code[i]])),
      scope: 'Isolated private wiki, four new auth-any users. Native transactions and session PQL only.',
      checkedAt: new Date().toISOString(),
      elapsedMs: Date.now() - start,
      checks,
      transactions,
      queries,
      measurements,
    },
    null,
    2,
  ),
);
