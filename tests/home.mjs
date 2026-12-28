// Run after installing Wiki on an isolated PsiDE TestUsers chain. Requires
// Node 22+, Chrome, playwright-core (locally installed or on NODE_PATH) and
// PSIDE_RESOURCES set to the Mac application's Contents/Resources directory.
//   node tests/home.mjs /path/to/disposable/chain.json
//
// Two temporary development identities are created from fresh randomness.
// No existing user or wallet signs a transaction. The test uses each app's
// deployed files, the real login flow, and the broker's signed transactions.
// Test identities and a members-only space persist on the disposable chain.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright-core');
if (!process.env.PSIDE_RESOURCES || process.argv.length !== 3) {
  throw Error('Set PSIDE_RESOURCES and give a private TestUsers chain.json.');
}
const prefix = resolve(process.env.PSIDE_RESOURCES);
const sdk = (name) => import(pathToFileURL(join(prefix, 'host', name + '.mjs')));
const { devContext } = await sdk('deploy');
const { devIdentity } = await sdk('identity');
const chain = JSON.parse(await readFile(process.argv[2], 'utf8'));
const { port, host, spki } = chain;
assert.equal(host, 'pside.test');
assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
assert.match(spki, /^[a-zA-Z0-9+/]{43}=$/);
const { root, cli, gql, provision } = await devContext({ prefix, chain });
const home = 'https://home.' + host;
const app = home + '/@wiki/';
const installed = await gql('appstore', '{app(account:"wiki"){card{version}}}');
assert.ok(installed.app?.card?.version, 'First install Wiki in this test chain.');
const browser = await chromium.launch({
  channel: 'chrome',
  headless: true,
  args: [
    '--disable-background-networking',
    '--disable-component-update',
    '--no-proxy-server',
    '--ignore-certificate-errors-spki-list=' + spki,
    '--host-resolver-rules=MAP *.' +
      host +
      ' 127.0.0.1:' +
      port +
      ',MAP ' +
      host +
      ' 127.0.0.1:' +
      port +
      ',MAP * ~NOTFOUND',
  ],
});

function freshName() {
  return 'wk' + Array.from(randomBytes(6), (n) => String.fromCharCode(97 + (n % 26))).join('');
}

// Test only. This closure can remove a content-addressed Wiki test file
// belonging to the account we just created, from its own sandbox.
let removeTestImage;
async function enroll(account, seed) {
  const check = await gql('accounts', '{getAccount(accountName:"' + account + '"){authService}}');
  assert.equal(check.getAccount, null, 'Already registered. Rerun to pick another name.');
  const { publicKey, privateKey } = devIdentity(chain.chainId, account, seed);
  if (!removeTestImage)
    removeTestImage = async (who, cid) => {
      assert.equal(who, account);
      assert.match(cid, /^01551220[0-9a-f]{64}$/);
      const folder = await mkdtemp(join(root, 'wiki-remove-'));
      try {
        const signer = join(folder, 'signer.pem');
        await writeFile(signer, privateKey, { mode: 0o600, flag: 'wx' });
        await cli(
          ['push', '-', '-s', signer],
          Buffer.from(
            JSON.stringify([
              {
                sender: account,
                service: 'ipfs',
                method: 'unpin',
                data: { path: '/apps/wiki/images/' + cid.slice(8) },
              },
            ]) + '\n',
          ),
        );
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    };
  const dir = await mkdtemp(join(root, 'wiki-test-'));
  try {
    const pub = join(dir, 'public.pem');
    const signer = join(dir, 'signer.pem');
    await writeFile(pub, publicKey, { mode: 0o600, flag: 'wx' });
    await writeFile(signer, privateKey, { mode: 0o600, flag: 'wx' });
    await cli(['create', '-k', pub, account]);
    await provision(account, 1_000_000);
    const action = { sender: account, service: 'appstore', method: 'add', data: { app: 'wiki' } };
    await cli(['push', '-', '-s', signer], Buffer.from(JSON.stringify([action]) + '\n'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function signIn(page, account) {
  const supervisor = 'https://supervisor.' + host;
  const vault = 'https://vault.' + host;
  const seed = randomBytes(64);
  try {
    await enroll(account, seed);
    await page.goto(supervisor + '/sign-in.html?step=account&app=home&path=%2F%40wiki%2F');
    await page.locator('#start-name').waitFor();
    assert.equal(new URL(page.url()).origin, supervisor);
    await page.fill('#start-name', account);
    await page.click('#start-other');
    await page.locator('#sk-field').waitFor();
    assert.equal(new URL(page.url()).origin, vault);
    await page.evaluate(
      ({ value, origin }) => {
        if (location.origin !== origin || window.top !== window) throw Error('Unexpected login origin.');
        const input = document.querySelector('#sk-field');
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('#sk-go').click();
      },
      { value: seed.toString('hex'), origin: vault },
    );
  } finally {
    seed.fill(0);
  }
  for (let i = 0; i < 120; i++) {
    const origin = new URL(page.url()).origin;
    if (origin === home) return;
    if (origin === supervisor) {
      const action = page.getByRole('button', { name: 'Continue as ' + account, exact: true });
      if (await action.isVisible()) await action.click();
    }
    await page.waitForTimeout(250);
  }
  throw Error('The sandbox login did not return to Home.');
}

// Open a second, independently cancellable view of the same plugin as the
// UI. All writes go through the web bridge that the page itself imports.
async function open(user) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 880 } });
  await ctx.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.protocol === 'https:' && (url.hostname === host || url.hostname.endsWith('.' + host)))
      return route.continue();
    return route.abort();
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(24000);
  if (user) await signIn(page, user);
  if (page.url() !== app) await page.goto(app, { waitUntil: 'domcontentloaded' });
  const body = page.frameLocator('iframe[data-app="wiki"]').locator('body');
  await body.locator('#content').waitFor({ state: 'attached' });
  await body.evaluate(async () => {
    const { connect } = await import('/bridge.js');
    const { clientPlugin } = await import('/common/common-lib.js');
    const events = (window.wikiEvents = []);
    const plugin = clientPlugin();
    plugin.on('badge_changed', ({ badge }) => events.push({ key: 'badge', count: badge.count }));
    const follow = (window.wikiFollow = (request) =>
      window.wikiConnection.watch(
        request,
        (data, meta) => events.push({ key: request.op, data, meta }),
        (e) => events.push({ key: request.op, error: e.message }),
      ));
    window.wikiConnection = await connect({
      onSession(user) {
        events.push({ key: 'session', user });
        follow({ op: 'spaces' });
        if (user) follow({ op: 'notices' });
      },
      onError(error) {
        events.push({ key: 'error', error: error.message });
      },
    });
  });

  async function until(key, condition = (e) => !e.error) {
    const deadline = Date.now() + 20000;
    let rows = [];
    while (Date.now() < deadline) {
      rows = await body.evaluate((_, k) => window.wikiEvents.filter((e) => e.key === k), key);
      if (rows.length && condition(rows.at(-1))) return rows.at(-1);
      await page.waitForTimeout(150);
    }
    throw Error(key + ' did not update. ' + (rows.at(-1)?.error || 'Check the installed release.'));
  }
  const directory = await until('spaces');
  assert.equal(directory.data.user, user || '');
  return {
    user,
    until,
    page,
    body,
    close: () => ctx.close(),
    call: (request) => body.evaluate((_, r) => window.wikiConnection.call(r), request),
    follow: (request) =>
      body.evaluate((_, r) => {
        window.wikiFollow(r);
      }, request),
  };
}

const checks = [];
function passed(label) {
  console.error('✓ ' + label);
  checks.push(label);
}
try {
  const guest = await open(null);
  await assert.rejects(guest.call({ op: 'createSpace' }), /Sign in/);
  await guest.close();
  passed('Home guest can read the public directory and cannot write');

  const owner = await open(freshName());
  const editor = await open(freshName());
  const spaceId = await owner.call({ op: 'createSpace', name: 'Field notes', public: false });
  assert.ok(spaceId > 0);
  const pageId = await owner.call({
    op: 'save',
    spaceId,
    pageId: 0,
    title: 'Research',
    body: '## Findings',
    baseRevision: 0,
    parentId: 0,
    tags: ['notes'],
    summary: 'First edition',
  });
  assert.ok(pageId > 0);
  passed('Two fresh Vault sign-ins, signed space and page creation with distinct receipts');

  const role = (role) => owner.call({ op: 'setRole', spaceId, account: editor.user, role });
  await role('editor');
  await editor.until('spaces', (e) => e.data?.spaces.some((s) => s.id === spaceId));
  await editor.follow({ op: 'space', spaceId });
  await editor.follow({ op: 'page', spaceId, pageId });
  await editor.until('space', (e) => e.data?.space.role === 'editor');
  await editor.until('page', (e) => e.data?.page.revision === 1);
  passed('Private membership appears live in the other browser');

  await editor.call({
    op: 'save',
    spaceId,
    pageId,
    title: 'Research',
    baseRevision: 1,
    original: '## Findings',
    body: '## Findings\n\nRevised in the other window.',
    summary: 'Revised',
    tags: ['notes'],
  });
  await editor.until('page', (e) => e.data?.page.revision === 2);
  await owner.call({ op: 'comment', spaceId, pageId, body: 'Please review, @' + editor.user });
  await editor.until('page', (e) => e.data?.comments.length === 1);
  await editor.until('notices', (e) => e.data?.notices[0]?.kind === 'mentioned');
  await editor.until('badge', (e) => e.count === 2);
  await editor.call({ op: 'markRead', noticeId: 0 });
  await editor.until('badge', (e) => e.count === 0);
  passed('Revision, discussion, targeted mention, Home badge and read receipt');

  // Exercise the actual web view separately from our live probe. Simulate
  // a conflicting save in another signed-in browser while the editor types.
  const ui = editor.body;
  await ui.locator('a.spacecard[href="#s/' + spaceId + '"]').click();
  await ui.locator('.result[href="#s/' + spaceId + '/p/' + pageId + '"]').click();
  await ui.locator('[data-do=edit]').click();
  const draft = ui.locator('.wk-editor textarea');
  await draft.fill('## Findings\n\nUnsaved notes from the editor.');
  await owner.call({
    op: 'save',
    spaceId,
    pageId,
    baseRevision: 2,
    title: 'Research',
    body: '## Findings\n\nUpdated by the owner.',
    summary: 'Concurrent update',
    tags: ['notes'],
  });
  await ui.locator('#conflict .warn').waitFor();
  assert.equal(await ui.locator('#publish').isDisabled(), true);
  assert.match(await draft.inputValue(), /Unsaved notes/);
  await ui.locator('[data-do=resolve]').click();
  assert.match(await ui.locator('#diff').innerText(), /Updated by the owner/);
  await ui.locator('[data-do=adopt]').click();
  await draft.fill('## Findings\n\nUpdated by the owner. Unsaved notes from the editor.');
  await ui.locator('#publish').click();
  await ui.locator('#article').waitFor();
  await editor.until('page', (e) => e.data?.page.revision === 4);
  passed('Concurrent edits keep the browser draft, require review and save a merged revision');

  // Upload a real project PNG into the server, then fetch by page and render.
  await ui.locator('[data-do=edit]').click();
  const filePromise = editor.page.waitForEvent('filechooser');
  await ui.locator('[data-do=attach]').click();
  const file = await filePromise;
  await file.setFiles({
    name: 'wiki.png',
    mimeType: 'image/png',
    buffer: await readFile(new URL('../site/icon-192.png', import.meta.url)),
  });
  await ui.locator('[data-do=confirm]').click();
  await editor.until('page', (e) => e.data?.attachments.length === 1);
  await ui.locator('form#editorForm:not([inert])').waitFor();

  for (let n = 0; n < 40 && !(await draft.inputValue()).includes('(file:'); n++)
    await editor.page.waitForTimeout(150);
  assert.match(await draft.inputValue(), /\(file:\d+\)/);
  await ui.locator('#publish').click();
  const image = ui.locator('#article img');
  await image.waitFor();
  await image.evaluate((node) => node.decode());
  assert.equal(await image.evaluate((node) => node.naturalWidth), 192);
  await ui.locator('.tabs a:last-child').click();
  await ui.locator('[data-do=compare][data-id="4"]').click();
  await ui.locator('[data-do=restore]').click();
  await ui.locator('[data-do=confirm]').click();
  await ui.locator('#article').waitFor();
  assert.equal(await ui.locator('#article img').count(), 0);
  await editor.until('page', (e) => e.data?.page.revision === 6);
  passed('Web view compresses and uploads an image, renders it and restores the previous text');

  await role('reader');
  await editor.until('space', (e) => e.data?.space.role === 'reader');
  await editor.body.locator('[data-do=edit]').waitFor({ state: 'detached' });
  await role('none');
  await editor.body.locator('#content .empty').waitFor();
  assert.equal(await editor.body.locator('#article').count(), 0);
  for (const name of ['page', 'space']) await editor.until(name, (e) => e.error === 'Space unavailable');
  await editor.until('notices', (e) => e.data?.notices.length === 0);
  await editor.until('badge', (e) => e.count === 0);
  passed('Downgrade and revocation invalidate open readers, inbox and Home badge');

  // Public files are a separate test space. Keep the upload in Wiki's
  // per-account app folder and check media reads in another Home session.
  const publicId = await owner.call({ op: 'createSpace', name: 'Open guides', public: true });
  const publicPage = await owner.call({
    op: 'save',
    spaceId: publicId,
    pageId: 0,
    title: 'Illustrations',
    body: 'Shared media',
  });
  const doc = { spaceId: publicId, pageId: publicPage };
  const publishFile = (place, resource = 'icon-192.png') =>
    owner.body.evaluate(
      async (_, { place, resource }) => {
        const data = new Uint8Array(await (await fetch('/' + resource)).arrayBuffer());
        const cid = new Uint8Array(36);
        cid.set([1, 85, 18, 32]);
        cid.set(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), 4);
        const id = await window.wikiConnection.call({
          op: 'attach',
          ...place,
          data,
          cid,
          name: resource,
          mime: 'image/png',
          size: data.length,
        });
        return {
          id,
          cid: Array.from(cid, (b) => b.toString(16).padStart(2, '0')).join(''),
          size: data.length,
        };
      },
      { place, resource },
    );
  const opening = publishFile(doc);
  const allowed = async () => {
    for (let n = 0; n < 130; n++) {
      const prompt = owner.page
        .frames()
        .find((f) => f.url().startsWith('https://ipfs.' + host + '/') && f.url().includes('approve'));
      if (prompt) {
        const button = prompt.locator('#allow');
        await button.waitFor();
        assert.match(await prompt.locator('#asks').innerText(), /@wiki/);
        await button.press('Enter');
        for (let k = 0; k < 50 && !prompt.isDetached(); ++k) await owner.page.waitForTimeout(300);
        if (!prompt.isDetached()) throw Error('The Files grant was not accepted.');
        return;
      }
      await owner.page.waitForTimeout(150);
    }
    throw Error('Files approval prompt did not appear.');
  };
  const [added] = await Promise.all([opening, allowed()]);
  assert.ok(added.id);
  const second = await publishFile(doc);
  assert.ok(added.id !== second.id && added.cid === second.cid);
  await editor.follow({ op: 'attachment', ...doc, attachmentId: added.id });
  const info = (await editor.until('attachment', (e) => e.data?.id === added.id)).data;
  assert.equal(Buffer.from(info.cid).toString('hex'), added.cid);
  const readFileViaWiki = async (actor, info) =>
    actor.body.evaluate(
      async (_, item) => {
        const data = await window.wikiConnection.image(item.author, Uint8Array.from(item.cid));
        return data instanceof Uint8Array && data.length === item.size;
      },
      { ...info, cid: Array.from(info.cid) },
    );
  assert.ok(await readFileViaWiki(editor, info));
  passed('Files approval, atomic public attachment, duplicate content and cross-account read');
  await owner.call({
    op: 'save',
    ...doc,
    title: 'Illustrations',
    body: '![Image](file:' + added.id + ')',
    baseRevision: 1,
    original: 'Shared media',
  });
  const visitor = await open(null);
  await visitor.body.locator('a.spacecard[href="#s/' + publicId + '"]').click();
  await visitor.body.locator('#sidebar .branch a').first().click();
  const shown = visitor.body.locator('#article img');
  await shown.waitFor();
  await shown.evaluate((i) => i.decode());
  assert.equal(await shown.evaluate((i) => i.naturalWidth), 192);
  await visitor.close();
  passed('Guest loads public image by CID and byte digest');

  // A stale public editor must not create a Files object after the
  // visibility change. Use a distinct payload that is absent to start with.
  const failed = await owner.body.evaluate(async () => {
    const bytes = await (await fetch('/icon-512.png')).arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return {
      author: window.wikiEvents.find((e) => e.key === 'session').user,
      cid: [1, 85, 18, 32, ...digest],
      size: bytes.byteLength,
    };
  });
  await owner.call({ op: 'updateSpace', spaceId: publicId, name: 'Open guides', public: false });
  await assert.rejects(publishFile(doc, 'icon-512.png'), /only available in public spaces/);
  await assert.rejects(readFileViaWiki(owner, failed), /no longer keeps/);
  assert.ok(await readFileViaWiki(editor, info));
  passed('A restricted space rejects a Files write atomically and earlier public files remain public');
  await removeTestImage(owner.user, added.cid);
  await assert.rejects(readFileViaWiki(owner, info), /no longer keeps/);
  passed('Removing the uploader’s Files object is reported on a fresh read');

  console.log(
    JSON.stringify({ passed: checks.length, version: installed.app.card.version, checks }, null, 2),
  );
} finally {
  await browser.close();
}
