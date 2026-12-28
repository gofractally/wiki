import { connect } from './bridge.js';
import {
  admin,
  editor,
  findTitle,
  bytes,
  keyOf,
  path,
  parseRoute,
  storage,
  subscriptions,
  tagsOf,
  templates,
  validate,
} from './model.js';
import * as view from './views.js';
import { btn, tool, h, empty } from './views.js';
import { mountEditor, renderArticle, renderDiff } from './writing.js';
import { forgetImages, showImages, download, compress, pickFile } from './media.js';

const $ = (selector) => document.querySelector(selector);
const main = $('#content'),
  dialog = $('#dialog'),
  sidebar = $('#sidebar');
const disk = storage('localStorage'),
  tab = storage('sessionStorage');
const state = {
  spaces: [],
  space: null,
  user: null,
  route: {},
  pages: [],
  deleted: [],
  members: [],
  notices: [],
  unread: 0,
  status: 'starting',
  stars: new Set(),
  folded: new Set(),
  history: [],
  activity: [],
  detail: null,
  dark: disk.get('dark', matchMedia('(prefers-color-scheme: dark)').matches),
};
const s = state;
let bridge,
  queries,
  session = 0,
  navId = 0,
  initialized = false,
  writer,
  draft,
  draftKey,
  starter,
  problem = '',
  busy = false;
let searchTimer,
  searchId = 0,
  toastTimer,
  renderPending = false,
  confirmAction,
  comparison;
const current = () => ({ spaceId: s.route.spaceId, pageId: s.route.pageId });
const action = (op, extra = {}) => ({ op, ...current(), ...extra });
const versioned = (op, extra = {}) => action(op, { baseRevision: s.detail.page.revision, ...extra });
const starKey = () => `stars.${s.user || 'guest'}.${s.route.spaceId}`;
function theme() {
  document.documentElement.dataset.theme = s.dark ? 'dark' : 'light';
}
theme();
function toast(text) {
  clearTimeout(toastTimer);
  $('#toast').textContent = text;
  toastTimer = setTimeout(() => ($('#toast').textContent = ''), 4200);
}
function sayError(error) {
  console.error(error);
  const el = (dialog.open ? dialog : main).querySelector('.formerror');
  if (el) el.textContent = error?.message || String(error);
  else toast(error?.message || String(error));
}
function closeDialog() {
  clearTimeout(searchTimer);
  searchId++;
  queries?.drop('search');
  confirmAction = comparison = undefined;
  dialog.close();
  dialog.replaceChildren();
}
function modal(title, body, wide = false) {
  closeDialog();
  dialog.className = wide ? 'wide' : '';
  dialog.innerHTML = `<div class="dialoghead"><h2 id="dialogTitle">${h(title)}</h2>${tool('close', 'Close dialog', 'x')}</div><div class="dialogbody">${body}<div role="alert" class="formerror"></div></div>`;
  dialog.showModal();
  dialog.querySelector('input,textarea')?.focus();
}
function confirm(title, description, label, fn, danger = false) {
  modal(
    title,
    `<p>${h(description)}</p><div class="dialogactions">${btn('close', 'Cancel', '', 'outline')}${btn('confirm', label, '', danger ? 'danger' : 'primary')}</div>`,
  );
  confirmAction = fn;
}
dialog.addEventListener('cancel', (e) => {
  e.preventDefault();
  closeDialog();
});
dialog.addEventListener('click', (e) => {
  if (e.target === dialog && e.clientX !== 0) {
    const box = dialog.getBoundingClientRect();
    if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom)
      closeDialog();
  }
});
function go(url, replace = false) {
  if (location.hash === url || replace) {
    history.replaceState(null, '', url);
    route();
  } else location.hash = url;
}
const goPage = (mode = '', id = s.route.pageId) => go(path(s.route.spaceId, id, mode));
function toggleSidebar() {
  if (matchMedia('(max-width: 820px)').matches) document.body.classList.toggle('drawer');
  else document.body.classList.toggle('collapsed');
}
function chrome() {
  const scroll = $('#scrollnav')?.scrollTop || 0;
  sidebar.innerHTML = view.sidebar(s);
  $('#scrollnav').scrollTop = scroll;
  $('#top').innerHTML = view.top(s);
  document.title = 'Wiki'; // Browser chrome cannot apply the viewer’s text policy.
}
function refreshUI() {
  if (renderPending) return;
  renderPending = true;
  queueMicrotask(() => {
    renderPending = false;
    draw();
  });
}
function hideContent(message) {
  forgetImages();
  problem = message;
  closeDialog();
  disposeEditor();
  s.space = s.detail = s.related = null;
  s.pages = [];
  s.deleted = [];
  s.members = [];
  s.history = [];
  s.activity = [];
  queries.drop('route');
  refreshUI();
}
function updateStatus(status, reason) {
  s.status = status;
  const warn = ['not live', 'stale', 'failed', 'offline'].includes(status);
  $('#banner').textContent = warn ? reason || 'Live updates are paused. Refresh to reconnect.' : '';
  if (initialized) chrome();
}
function draw() {
  chrome();
  if (problem) {
    main.innerHTML = empty(
      'circle-alert',
      'Unable to open this view',
      problem,
      btn('refresh', 'Retry', 'refresh-cw', 'outline') + btn('spaces', 'All spaces', 'library', 'ghost'),
    );
    return;
  }
  const r = s.route,
    sp = s.space;
  if (!s.loaded || (r.spaceId && !sp) || (r.pageId && !s.detail)) {
    main.innerHTML = '<div class="loading">Loading…</div>';
    return;
  }
  if (['admin', 'trash', 'activity'].includes(r.view) && !admin(sp)) {
    closeDialog();
    main.innerHTML = empty('lock-keyhole', 'Admins only', 'Ask the space owner for access.');
    return;
  }
  if (['edit', 'new'].includes(r.view)) {
    if (!editor(sp, s.detail?.page)) {
      disposeEditor();
      main.innerHTML = empty(
        'lock-keyhole',
        'Editing is restricted',
        'This page requires an editor or administrator.',
        btn('read', 'Back', 'arrow-left', 'outline'),
      );
      return;
    }
    if (!writer) openEditor();
    writer?.setPages(s.pages);
    checkConflict();
    return;
  }
  // Preserve unsent discussion text and settings form fields when a remote
  // change updates the surrounding content.
  const focus = document.activeElement;
  const typing = main.contains(focus) && focus.matches('input,textarea,select');
  const comment = $('#comment')?.value;
  const saved = [...main.querySelectorAll('#settingsForm, #memberForm, .memberRow')]
    .filter((f) => f.dataset.changed)
    .map((f) => [f.id, f.dataset.account, new FormData(f)]);
  const k = typing
    ? [
        focus.id,
        focus.name,
        focus.form?.id,
        focus.form?.dataset.account,
        focus.selectionStart,
        focus.selectionEnd,
      ]
    : null;
  switch (r.view) {
    case 'spaces':
      main.innerHTML = view.spaceList(s);
      break;
    case 'inbox':
      main.innerHTML = s.user
        ? view.eventsView(s)
        : empty('inbox', 'Sign in to see your inbox', '', btn('signin', 'Sign in', 'log-in', 'primary'));
      break;
    case 'admin':
      main.innerHTML = view.settings(s);
      break;
    case 'activity':
      main.innerHTML = view.eventsView(s, true);
      break;
    case 'history':
      main.innerHTML = view.historyView(s);
      break;
    case 'read':
    case 'discussion': {
      main.innerHTML = view.article(s);
      if ($('#article')) {
        const headers = renderArticle($('#article'), s.detail.body, s.pages);
        $('#toc').innerHTML = view.toc(headers);
        images($('#article'));
      }
      if (comment && $('#comment')) $('#comment').value = comment;
      break;
    }
    default:
      main.innerHTML = view.overview(s);
  }
  const formFor = (id, account) =>
    id
      ? document.getElementById(id)
      : [...main.querySelectorAll('.memberRow')].find((f) => f.dataset.account === account);
  for (const [id, account, data] of saved) {
    const form = formFor(id, account);
    if (form) {
      for (const [key, value] of data) if (form.elements[key]) form.elements[key].value = value;
      form.dataset.changed = 'yes';
    }
  }
  if (k) {
    const el = k[0] ? document.getElementById(k[0]) : formFor(k[2], k[3])?.elements[k[1]];
    el?.focus({ preventScroll: true });
    if (k[4] != null) el?.setSelectionRange(k[4], k[5]);
  }
}
function images(root) {
  showImages(root, current(), queries.once, bridge.image, s.detail?.attachments);
}
function disposeEditor() {
  if (writer) {
    writer.destroy();
    writer = null;
  }
  draft = null;
  draftKey = null;
}
function route() {
  if (!initialized) return;
  navId++;
  closeDialog();
  queries.drop('route');
  disposeEditor();
  problem = '';
  document.body.classList.remove('drawer');
  const prev = s.route,
    r = parseRoute(location.hash);
  s.route = r;
  forgetImages();
  s.detail = null;
  s.related = null;
  s.activity = [];
  s.history = [];
  s.moreActivity = s.moreHistory = false;
  main.replaceChildren();
  $('#desk').scrollTop = 0;
  if (prev.spaceId !== r.spaceId) {
    s.space = null;
    s.pages = [];
    s.deleted = [];
    s.members = [];
    s.stars = new Set(disk.get(starKey(), []));
    s.folded = new Set();
  }
  if (r.spaceId) {
    watchSpace();
    if (r.pageId) watchDetail();
    if (r.view === 'history') watchMore('history');
    if (r.view === 'activity') watchMore('activity');
  }
  refreshUI();
}
function watchSpace() {
  queries.listen(
    'route.space',
    { op: 'space', spaceId: s.route.spaceId },
    (result) => {
      if (s.space && s.space.role !== result.space.role) closeDialog();
      s.space = result.space;
      s.members = result.members;
      applyPages(result.pages, result.more);
      s.related = null;
      if (result.more && s.route.pageId && ['read', 'discussion'].includes(s.route.view))
        related().catch(sayError);
      refreshUI();
    },
    (err) => hideContent(err.message),
  );
}
function applyPages(pages, more) {
  s.pages = pages.filter((p) => !p.deleted);
  s.deleted = pages.filter((p) => p.deleted);
  s.morePages = more;
}
// Large spaces have more pages than the directory window. Fetch only
// related titles and IDs, without downloading text or guessing from a subset.
async function related(cursor = 0) {
  const at = navId,
    rows = s.pages,
    spaceId = s.space.id;
  const index = { links: new Map(), children: new Map() };
  if (cursor && s.related)
    for (const key in index) for (const p of s.related[key]) index[key].set(p.id, p);
  for (let n = 0; n < 4; n++) {
    const result = await queries.once(action('related', { offset: cursor }));
    if (navId !== at || s.pages !== rows) return;
    for (const key in index) for (const p of result[key]) index[key].set(p.id, { ...p, spaceId });
    cursor = result.more ? result.nextOffset : 0;
    if (!cursor) break;
  }
  s.related = { links: [...index.links.values()], children: [...index.children.values()], more: cursor };
  refreshUI();
}
// Resolve a discussion permalink through ordinary, authorized page reads.
async function seekComment(detail) {
  const target = /^#s\/\d+\/p\/\d+\/discussion\/([1-9]\d*)$/.exec(location.hash)?.[1];
  if (!target || !s.space?.public || detail.page.deleted) return;
  for (let page = 0; page < 12 && detail === s.detail && detail.more; ++page) {
    if (detail.comments.some(c => String(c.id) === target)) break;
    const count = detail.comments.length;
    await append('comments');
    if (detail.comments.length <= count) break;
  }
}
function watchDetail() {
  queries.listen(
    'route.detail',
    action('page'),
    (result) => {
      s.detail = result;
      refreshUI();
      void seekComment(result).catch(() => {});
    },
    (err) => hideContent(err.message),
  );
}
function watchMore(key) {
  const event = key === 'activity';
  queries.listen(
    'route.' + key,
    event ? { op: key, spaceId: s.route.spaceId } : action(key),
    (v) => {
      s[key] = v[key];
      s[event ? 'moreActivity' : 'moreHistory'] = v.more;
      refreshUI();
    },
    (err) => hideContent(err.message),
  );
}
async function append(kind) {
  const id = navId;
  const op = { comments: 'page', pages: 'space' }[kind] || kind;
  const target = kind === 'comments' ? s.detail : s;
  const count = target[kind].length + (kind === 'pages' ? s.deleted.length : 0);
  const q = { op, offset: count };
  if (!['spaces', 'notices'].includes(op)) q.spaceId = s.route.spaceId;
  if (['history', 'page'].includes(op)) q.pageId = s.route.pageId;
  const first = target[kind];
  if (kind === 'comments') q.sinceRevision = s.detail.page.revision;
  const result = await queries.once(q);
  if (navId !== id || first !== target[kind]) return;
  const combine = (rows) => [
    ...new Map(rows.map((v) => [kind === 'history' ? v.revision : v.id, v])).values(),
  ];
  if (kind === 'pages') applyPages(combine([...s.pages, ...s.deleted, ...result.pages]), result.more);
  else {
    target[kind] = combine([...first, ...result[kind]]);
    target[kind === 'comments' ? 'more' : 'more' + kind[0].toUpperCase() + kind.slice(1)] = result.more;
  }
  draw();
}
function watchGlobal() {
  queries.listen(
    'global.directory',
    { op: 'spaces' },
    (v) => {
      const initial = !s.loaded;
      s.spaces = v.spaces;
      s.moreSpaces = v.more;
      s.loaded = true;
      if (initial || s.route.view === 'spaces') refreshUI();
    },
    (e) => {
      if (!s.loaded) hideContent(e.message);
      else sayError(e);
    },
  );
  if (s.user)
    queries.listen(
      'global.inbox',
      { op: 'notices' },
      (v) => {
        s.notices = v.notices;
        s.moreNotices = v.more;
        s.unread = v.count ?? v.notices.filter((n) => !n.read).length;
        if (s.route.view === 'inbox') refreshUI();
        else chrome();
      },
      sayError,
    );
}
function startSession(user) {
  forgetImages();
  session++;
  queries.drop();
  initialized = true;
  Object.assign(s, {
    user,
    loaded: false,
    spaces: [],
    notices: [],
    unread: 0,
    route: {},
    space: null,
    pages: [],
    deleted: [],
    members: [],
    detail: null,
  });
  starter = null;
  $('#toast').textContent = '';
  route();
  watchGlobal();
}
async function mutate(request, done) {
  if (busy) return;
  if (!s.user) return bridge.signIn();
  const at = session,
    here = navId;
  busy = true;
  document.body.classList.add('pending');
  const frozen = request.op === 'save' ? $('#editorForm') : null;
  if (frozen) frozen.inert = true;
  const error = (dialog.open ? dialog : main).querySelector('.formerror');
  if (error) error.textContent = '';
  try {
    const id = await bridge.call(request);
    if (at !== session || navId !== here) return;
    closeDialog();
    done?.(id);
  } catch (e) {
    if (at === session && navId === here) {
      sayError(e);
      if (request.op === 'save' && request.pageId) watchDetail();
    }
  } finally {
    if (frozen) frozen.inert = false;
    busy = false;
    document.body.classList.remove('pending');
  }
}
function refresh() {
  problem = '';
  s.loaded = true;
  watchGlobal();
  if (writer) {
    watchSpace();
    if (s.route.pageId) watchDetail();
  } else route();
}
window.addEventListener('hashchange', route);
window.addEventListener('pagehide', () => {
  queries?.drop();
  bridge?.close();
});
window.addEventListener('pageshow', (e) => {
  if (e.persisted) location.reload();
});

// Editor updates its own controls. A live snapshot may flag a conflict, but
// never writes into the user's fields or advances the base revision silently.
function openEditor() {
  const p = s.detail?.page;
  draftKey = `draft.${s.user}.${s.space.id}.${p?.id || 0}`;
  const saved = tab.get(draftKey, null);
  draft = saved || {
    pageId: p?.id || 0,
    baseRevision: p?.revision || 0,
    title: p?.title || starter?.title || '',
    body: s.detail?.body || templates[starter?.template || 'blank'].body,
    parentId: p?.parentId || starter?.parentId || 0,
    tags: p?.tags || [],
    summary: '',
  };
  starter = null;
  main.innerHTML = view.editView(s, draft);
  const el = $('#writing');
  el.addEventListener('wiki-preview', () => images(el));
  writer = mountEditor(el, draft.body, s.pages, saveDraft);
  $('#editorForm').addEventListener('input', (e) => {
    if (!el.contains(e.target)) saveDraft();
  });
  $('#saveState').textContent = saved ? 'Draft restored' : '';
  if (draft.title) writer.focus();
  else $('#editTitle').focus();
}
function readDraft() {
  return {
    ...draft,
    title: $('#editTitle').value,
    body: writer.getValue(),
    summary: $('#editSummary').value,
    parentId: Number($('#editParent').value),
    tags: tagsOf($('#editTags').value),
  };
}
function saveDraft() {
  if (!writer) return;
  draft = readDraft();
  $('#saveState').textContent = tab.set(draftKey, draft) ? 'Draft saved' : 'Draft storage unavailable';
}
function checkConflict() {
  if (!writer || !draft.pageId) return;
  const conflict = draft.baseRevision !== s.detail.page.revision;
  $('#publish').disabled = conflict;
  $('#conflict').innerHTML = conflict
    ? `<div class="warn"><span>Version ${s.detail.page.revision} was saved while you were editing. Your draft is intact.</span>
  ${btn('resolve', 'Review changes', 'git-compare-arrows', 'outline')}</div>`
    : '';
}
function resolveConflict() {
  const p = s.detail.page;
  modal(
    'Compare with version ' + p.revision,
    `<p>Removed lines are in the published page. Added lines are in your draft. Review both before continuing. The next save will use your draft as the complete page.</p>
  <div id="diff" data-civility></div><div class="dialogactions">${btn('close', 'Go back', '', 'outline')}${btn('adopt', 'Continue with draft', 'pencil', 'primary', `data-id="${p.revision}"`)}</div>`,
    true,
  );
  renderDiff($('#diff'), s.detail.body, writer.getValue());
}
function savePage() {
  if (!writer || $('#publish').disabled) return;
  const record = readDraft();
  if (record.pageId && record.baseRevision === s.detail?.page.revision) record.original = s.detail.body;
  record.title = record.title.trim();
  record.summary = record.summary.trim();
  const error = validate(record, [...s.pages, ...s.deleted]);
  if (error) throw Error(error);
  const key = draftKey;
  return mutate(action('save', record), (id) => {
    if (!id && !record.pageId) {
      toast('Page saved. Open it from the space.');
      return goPage('', 0);
    }
    tab.set(key, null);
    toast(record.pageId ? 'Changes saved' : 'Page published');
    go(path(s.space.id, record.pageId || id), true);
  });
}
function startPage(options = {}) {
  const retained = tab.get(`draft.${s.user}.${s.space.id}.0`, null);
  if (retained) toast('Resuming your unpublished draft. Discard it to start over.');
  starter = options;
  goPage('new', 0);
}
function insertImage(id, name) {
  if (!writer || !id) return;
  writer.focus();
  writer.insert(`\n![${name.replace(/[[\]\r\n\\]/g, ' ')}](file:${id})\n`);
  saveDraft();
}
async function attach() {
  const at = navId,
    file = await pickFile('image/jpeg,image/webp,image/png');
  if (!file || navId !== at) return;
  const useFiles = !!s.space.public;
  const image = await compress(file, useFiles);
  if (navId !== at) return;
  const name = file.name.replace(/[\u0000-\u001f]/g, '').slice(0, 36) || 'Image';
  confirm(
    useFiles ? 'Publish image to Files?' : 'Attach image?',
    `“${name}” · ${Math.ceil(image.data.length / 1024)} KiB. ` +
      (useFiles
        ? 'This image will be public in your Wiki folder in Files, even if the space becomes members only. Removing it from Files can break the link.'
        : 'Wiki will store the image with the page. It will remain attached even if you discard your draft.'),
    useFiles ? 'Publish image' : 'Attach',
    () => mutate(action('attach', { name, ...image }), (id) => insertImage(id, name)),
  );
}
async function importMarkdown() {
  const at = navId,
    file = await pickFile('.txt,.md,.markdown,text/markdown,text/plain');
  if (!file || navId !== at) return;
  if (file.size > 49152) throw Error('Choose a Markdown file under 48 KiB.');
  const text = await file.text();
  if (navId !== at) return;
  if (!$('#editTitle').value) $('#editTitle').value = file.name.replace(/\.[^.]+$/, '');
  writer.insert(text);
  saveDraft();
}
async function alternatives(title) {
  const at = navId;
  const p =
    findTitle(s.pages, title) ||
    (await queries.once({ op: 'resolve', spaceId: s.space.id, title })).page;
  if (navId !== at) return;
  if (p) {
    closeDialog();
    goPage('', p.id);
    return;
  }
  if (!editor(s.space)) return toast('The linked page is unavailable.');
  confirm(
    'Create a linked page?',
    `There’s no page named “${title}” in this space. A new page will automatically connect to this link.`,
    'Create page',
    () => {
      closeDialog();
      startPage({ title });
    },
  );
}
function showHelp() {
  modal(
    'Using Wiki',
    `<div class="help"><h3>Writing and navigation</h3>
  <p>Use <kbd>⌘ K</kbd> or <kbd>Ctrl K</kbd> to search the current space. Press <kbd>E</kbd> to edit and <kbd>⌘ S</kbd> or <kbd>Ctrl S</kbd> to save.</p>
  <p>Type <code>[[Title]]</code> to link another page, or <code>[[Title|label]]</code> to give the link a different label. Select a missing link to create its page. Former titles keep working after a rename.</p>
  <p>Use <code>## Heading</code> for sections, <code>**bold**</code> for emphasis and <code>- [ ]</code> for tasks. Add images after publishing, then use the Images menu to reuse them.</p>
  <h3>Following changes</h3><p>The bell follows page activity. Use <code>@account</code> in discussions to mention a member. Stars are bookmarks on this device.</p>
  <h3>Access and drafts</h3><p>Only the owner and admins can protect pages. Drafts use this tab’s session storage, scoped to your account. Closing the tab may erase them. Wiki access rules do not encrypt chain data.</p></div>`,
  );
}
function openMenu() {
  const p = s.detail.page;
  modal(
    'Page options',
    `<div class="menu">
  ${btn('history', 'Version history', 'history')}
  ${btn('discussion', 'Discussion', 'message-square')}
  ${btn('link', 'Copy page link', 'link-2') + btn('export', 'Download Markdown', 'download') + btn('print', 'Print page', 'printer')}
  ${editor(s.space, p) ? btn('child', 'Add subpage', 'file-plus-2') : ''}
  ${admin(s.space) ? '<hr>' + btn('protect', p.protected ? 'Remove protection' : 'Protect page', p.protected ? 'lock-keyhole-open' : 'lock-keyhole') + btn('trash', 'Move to trash', 'trash-2', 'red') : ''}</div>`,
  );
}
async function compare(revision) {
  const at = navId,
    { page, body } = s.detail;
  const prev = await queries.once(action('revision', { revision }));
  if (at !== navId) return;
  const same = revision === page.revision;
  modal(
    'Version ' + revision + (same ? '' : ' → ' + page.revision),
    `<p data-civility>${h(prev.page.title)} · @${h(prev.page.updatedBy)} · ${view.time(prev.page.updatedAt, true)}</p>
   <p data-civility>${h(prev.page.summary)}</p>
   ${!same ? `<div class="version-meta" data-civility>${prev.page.title !== page.title ? `Title changed to “${h(page.title)}”. ` : ''}${h(prev.page.tags.join(', ') || 'No tags')} → ${h(page.tags.join(', ') || 'No tags')}</div><div id="diff" data-civility></div>` : ''}
   <details ${same ? 'open' : ''}><summary>Read version ${revision}</summary><div id="snapshot" data-civility></div></details>
   <div class="dialogactions">${btn('close', 'Close', '', 'outline')}${!same && editor(s.space, page) ? btn('restore', 'Restore version ' + revision, 'rotate-ccw', 'primary') : ''}</div>`,
    true,
  );
  if (!same) renderDiff($('#diff'), prev.body, body);
  renderArticle($('#snapshot'), prev.body, s.pages);
  images($('#snapshot'));
  comparison = { revision, baseRevision: page.revision, body: [prev.page.title, ...prev.page.tags, prev.page.summary, prev.body].join('\n') };
}
function search(value = '') {
  modal(
    'Search this space',
    `<input id="search" type="search" aria-label="Search pages" autocomplete="off" placeholder="Find a title, tag or phrase…" value="${h(value)}" maxlength="160">
  <div id="results"></div>`,
    true,
  );
  $('#search').addEventListener('input', (e) => find(e.target.value));
  $('#search').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('#results a')?.click();
  });
  find(value);
}
function find(text, offset = 0, prior = []) {
  clearTimeout(searchTimer);
  queries.drop('search');
  const runId = ++searchId,
    target = $('#results'),
    q = text.trim();
  const show = (list, footer = '') => {
    target.innerHTML = view.pageRows(list) + footer;
    target
      .querySelector('.continue')
      ?.addEventListener('click', () =>
        find(q, Number(target.querySelector('.continue').dataset.offset), list),
      );
  };
  if (!q) {
    show(
      [...s.pages].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8),
      '<p class="smallnote">Search page text, titles, former titles and tags.</p>',
    );
    return;
  }
  const local = s.pages.filter((p) =>
    [p.title, ...p.tags, ...p.aliases].some((value) => keyOf(value).includes(keyOf(q))),
  );
  show(offset ? prior : local, '<p class="smallnote">Searching…</p>');
  const request = { op: 'search', spaceId: s.space.id, query: q, offset };
  let sequence = 0;
  async function scan(v) {
    const batch = ++sequence;
    const hits = new Map(prior.map((p) => [p.id, p]));
    // Each request inflates at most twelve articles. Stop at a page of
    // matches or 10 batches, and cancel the scan on new input or navigation.
    for (let n = 0; ; n++) {
      if (runId !== searchId || batch !== sequence) return;
      for (const p of v.pages) hits.set(p.id, p);
      const list = [...hits.values()];
      if (!v.more || n === 9 || list.length >= prior.length + 20) {
        show(
          list,
          v.more
            ? `<button type="button" class="btn outline continue" data-offset="${v.nextOffset}">Search more pages</button>`
            : list.length
              ? ''
              : empty('search', 'No results', 'Try a shorter phrase or another title.'),
        );
        return;
      }
      show(list, `<p class="smallnote">Searched ${v.nextOffset} pages…</p>`);
      v = await queries.once({ ...request, offset: v.nextOffset });
    }
  }
  const run = () =>
    queries.listen(
      'search',
      request,
      (v) =>
        scan(v).catch((e) => {
          if (runId === searchId) sayError(e);
        }),
      sayError,
    );
  searchTimer = setTimeout(run, offset ? 0 : 200);
}
function memberChange(form) {
  const data = new FormData(form);
  const account = (form.dataset.account || data.get('account') || '').trim().replace(/^@/, '');
  const role = data.get('role');
  if (!account) throw Error('Enter a Psi account.');
  if (form.id === 'memberForm' && s.members.some((m) => m.account === account))
    throw Error('This account is already a member. Use its row below to change its role.');
  const apply = () =>
    mutate(action('setRole', { account, role }), () => {
      const visible = form.id
        ? document.getElementById(form.id)
        : [...main.querySelectorAll('.memberRow')].find((node) => node.dataset.account === account);
      if (visible) {
        delete visible.dataset.changed;
        visible.reset();
      }
      toast('Access updated');
      watchSpace();
    });
  if (role === 'none' || role === 'admin')
    confirm(
      role === 'none' ? 'Remove access?' : 'Give administrator access?',
      role === 'none'
        ? `@${account} will be removed from the space. Public pages remain readable.`
        : `@${account} can change membership, publish the space, protect pages and moderate discussions.`,
      role === 'none' ? 'Remove' : 'Make admin',
      apply,
      true,
    );
  else return apply();
}
function spaceChange(form) {
  const data = new FormData(form),
    isCreate = form.id === 'createForm';
  const request = {
    op: isCreate ? 'createSpace' : 'updateSpace',
    name: data.get('name').trim(),
    description: data.get('description').trim(),
    public: data.get('access') === 'public',
  };
  if (!isCreate) request.spaceId = s.space.id;
  const run = () =>
    mutate(request, (id) => {
      delete form.dataset.changed;
      toast(isCreate ? 'Space created' : 'Settings saved');
      if (isCreate && id) go(path(id));
      else refresh();
    });
  if (!isCreate && !request.public && s.space.public)
    return confirm(
      'Restrict this space to members?',
      'Guests will lose access to Wiki pages. Images previously published to Files remain public and earlier chain transactions can still be read.',
      'Restrict space',
      run,
      true,
    );
  if (!isCreate && request.public && !s.space.public)
    confirm(
      'Open this space to everyone?',
      'Guests will be able to read active pages, including history, attachments and comments. Public uploads use Files and stay public if the space is restricted later.',
      'Make public',
      run,
      true,
    );
  else return run();
}

async function command(name, target) {
  const id = Number(target?.dataset.id),
    p = s.detail?.page;
  switch (name) {
    case 'refresh':
      return refresh();
    case 'sidebar':
      return toggleSidebar();
    case 'theme':
      s.dark = !s.dark;
      disk.set('dark', s.dark);
      theme();
      return chrome();
    case 'signin':
      closeDialog();
      return bridge.signIn();
    case 'switchAccount':
      closeDialog();
      return bridge.switchAccount();
    case 'signout':
      closeDialog();
      return bridge.signOut();
    case 'account':
      return modal(
        '@' + s.user,
        `<div class="menu">${btn('inbox', 'Inbox' + (s.unread ? ' (' + s.unread + ')' : ''), 'inbox')}${btn('spaces', 'All spaces', 'library')}${btn('switchAccount', 'Switch account', 'users-round')}${btn('signout', 'Sign out', 'log-in')}</div>`,
      );
    case 'spaces':
      return go('#spaces');
    case 'switch':
      return modal(
        'Switch space',
        `<div class="menu">${s.spaces.map((sp) => `<a data-civility href="${path(sp.id)}">${h(sp.name)} ${sp.id === s.space?.id ? '✓' : ''}</a>`).join('')}<hr>${btn('spaces', 'All spaces', 'library')}${s.user ? btn('createSpace', 'Create space', 'plus') : ''}</div>`,
      );
    case 'createSpace':
      return modal(
        'Create space',
        `<form id="createForm">${view.spaceFields()}<div class="dialogactions">${btn('close', 'Cancel', '', 'outline')}<button class="btn primary">Create space</button></div></form>`,
      );
    case 'close':
      return closeDialog();
    case 'confirm':
      return confirmAction?.();
    case 'help':
      return showHelp();
    case 'search':
      return search();
    case 'tag':
      return search(target.dataset.tag);
    case 'moreRelated':
      return related(s.related.more);
    case 'loadPages':
    case 'loadSpaces':
    case 'loadHistory':
    case 'loadComments':
    case 'loadActivity':
    case 'loadNotices':
      return append(name.slice(4).toLowerCase());
    case 'fold':
      s.folded.has(id) ? s.folded.delete(id) : s.folded.add(id);
      return chrome();
    case 'more':
      return openMenu();
    case 'admin':
    case 'activity':
      return goPage(name, 0);
    case 'new':
      return startPage({ template: target?.dataset.template });
    case 'child':
      return startPage({ parentId: p.id });
    case 'edit':
    case 'history':
    case 'discussion':
      return goPage(name);
    case 'read':
    case 'cancel':
      return goPage();
    case 'discard':
      return confirm(
        'Discard draft?',
        'Your unsaved changes will be removed from this tab.',
        'Discard',
        () => {
          tab.set(draftKey, null);
          goPage();
        },
        true,
      );
    case 'jump':
      return document
        .getElementById(target.dataset.id)
        ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    case 'star':
      if (s.stars.has(p.id)) s.stars.delete(p.id);
      else s.stars.add(p.id);
      if (!disk.set(starKey(), [...s.stars])) toast('Bookmark will last for this session only.');
      return chrome();
    case 'watch': {
      const watching = !s.detail.watching;
      return mutate(action('watch', { watching }), () => {
        toast(watching ? 'Watching this page' : 'Stopped watching');
        watchDetail();
      });
    }
    case 'compare':
      return compare(id);
    case 'restore': {
      const saved = comparison;
      return confirm(
        'Restore version ' + saved.revision + '?',
        'This will add a revision. You can still view every later edit in History.',
        'Restore',
        () =>
          mutate(action('restore', saved), () => {
            toast('Revision restored');
            goPage();
          }),
      );
    }
    case 'protect': {
      const protectedPage = !p.protected,
        request = versioned('protect', { protected: protectedPage });
      return confirm(
        protectedPage ? 'Protect page?' : 'Remove protection?',
        protectedPage
          ? 'Only admins and the owner will be able to change this page.'
          : 'Editors will be able to change this page again.',
        protectedPage ? 'Protect' : 'Remove protection',
        () =>
          mutate(request, () => {
            toast('Protection updated');
            watchDetail();
          }),
      );
    }
    case 'trash': {
      const request = versioned('trash');
      return confirm(
        'Move to trash?',
        'This page will be hidden from readers. Admins can restore it later.',
        'Move to trash',
        () =>
          mutate(request, () => {
            toast('Page moved to trash');
            goPage('', 0);
          }),
        true,
      );
    }
    case 'undelete': {
      const q = s.deleted.find((v) => v.id === id) || p;
      if (!q) throw Error('Refresh the trash list first.');
      return mutate(action('undelete', { pageId: q.id, baseRevision: q.revision }), () => {
        toast('Page restored');
        goPage('', q.id);
      });
    }
    case 'resolve':
      return resolveConflict();
    case 'adopt':
      if (id !== p.revision) return resolveConflict();
      draft.baseRevision = id;
      saveDraft();
      checkConflict();
      closeDialog();
      writer.focus();
      return;
    case 'removeComment':
      return confirm(
        'Remove comment?',
        'This will remove the comment from the discussion.',
        'Remove',
        () => mutate(action('removeComment', { commentId: id }), () => watchDetail()),
        true,
      );
    case 'import':
      return importMarkdown();
    case 'attach':
      return attach();
    case 'images':
      return modal(
        'Page images',
        `<div class="menu">${s.detail.attachments.map((f) => btn('insert', f.name, 'image', '', `data-id="${f.id}"`)).join('')}</div>`,
      );
    case 'insert': {
      const f = s.detail.attachments.find((f) => f.id === id);
      closeDialog();
      if (f) insertImage(id, f.name);
      return;
    }
    case 'export':
      closeDialog();
      return download(p.title, s.detail.body);
    case 'print':
      closeDialog();
      return window.print();
    case 'link': {
      const url = new URL(location.href);
      if (url.hostname.startsWith('wiki.')) {
        url.hostname = 'home.' + url.hostname.slice(5);
        url.pathname = '/@wiki/';
        url.search = '';
      }
      url.hash = path(p.spaceId, p.id);
      try {
        await navigator.clipboard.writeText(url.href);
        closeDialog();
        toast('Link copied');
      } catch {
        modal('Copy page link', `<input aria-label="Page URL" readonly value="${h(url.href)}">`);
        dialog.querySelector('input').select();
      }
      return;
    }
    case 'inbox':
      return go('#inbox');
    case 'event': {
      const audit = s.route.view === 'activity';
      const item = (audit ? s.activity : s.notices).find((n) => n.id === id);
      const open = () =>
        go(
          path(
            item.spaceId || s.space.id,
            item.pageId || 0,
            ['commented', 'mentioned'].includes(item.kind) && item.pageId ? 'discussion' : '',
          ),
        );
      if (!audit && !item.read) return mutate({ op: 'markRead', noticeId: id }, open);
      return open();
    }
    case 'mark':
    case 'markAll':
      return mutate({ op: 'markRead', noticeId: name === 'mark' ? id : 0 }, () => watchGlobal());
  }
}
document.addEventListener('input', (e) => {
  if (e.target.form?.matches('#settingsForm,#memberForm,.memberRow'))
    e.target.form.dataset.changed = 'yes';
});
document.addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  try {
    if (form.id === 'editorForm') await savePage();
    else if (form.id === 'commentForm') {
      const body = $('#comment').value.trim();
      if (!body || bytes(body) > 2048) throw Error('Enter a comment up to 2 KiB.');
      await mutate(action('comment', { body }), () => {
        if ($('#comment')) $('#comment').value = '';
        watchDetail();
      });
    } else if (form.matches('#settingsForm,#createForm')) await spaceChange(form);
    else if (form.matches('#memberForm,.memberRow')) await memberChange(form);
  } catch (error) {
    sayError(error);
  }
});
document.addEventListener('click', async (e) => {
  const target = e.target.closest('[data-do], [data-link-title], a[href]');
  if (!target || e.defaultPrevented) return;
  try {
    if (target.hasAttribute('data-link-title')) {
      e.preventDefault();
      return await alternatives(target.dataset.linkTitle);
    }
    if (target.dataset.do) {
      e.preventDefault();
      await command(target.dataset.do, target);
      return;
    }
    const href = target.getAttribute('href');
    if (href?.startsWith('#') && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
      e.preventDefault();
      if (href === '#content') return main.focus();
      if (href === '#inbox' || href === '#spaces' || href.startsWith('#s/')) {
        closeDialog();
        go(href);
      } else document.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView();
    }
  } catch (error) {
    sayError(error);
  }
});
document.addEventListener('keydown', (e) => {
  if (dialog.open || e.isComposing || e.defaultPrevented) return;
  const key = e.key.toLowerCase(),
    mod = e.ctrlKey || e.metaKey;
  const typing = e.target.closest('input,textarea,select,[contenteditable]');
  if (mod && key === 's' && writer && !busy) {
    e.preventDefault();
    $('#editorForm').requestSubmit();
  } else if (s.space && ((mod && key === 'k') || (!typing && key === '/'))) {
    e.preventDefault();
    search();
  } else if (!typing && !mod && !e.altKey) {
    if (key === 'e' && s.route.view === 'read' && editor(s.space, s.detail?.page)) goPage('edit');
    if (key === 'escape') document.body.classList.remove('drawer');
    if (key === '?') showHelp();
  }
});
async function init() {
  try {
    bridge = await connect({ onSession: startSession, onError: sayError, onStatus: updateStatus });
    queries = subscriptions(bridge.watch);
  } catch (error) {
    main.innerHTML = empty(
      'cloud-off',
      'Cannot connect to Psi Home',
      'Open Wiki through Home on the network where it was installed.',
      btn('reload', 'Try again', 'refresh-cw', 'outline'),
    );
    main.querySelector('button').onclick = () => location.reload();
  }
}
init();
