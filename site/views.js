import { icon as i } from './icons.js';
import {
  admin,
  editor,
  member,
  path,
  recent,
  alphabetical,
  ancestors,
  backlinks,
  templates,
  parentOptions,
} from './model.js';

// Only escaped text and attribute values cross the HTML boundary. Markdown
// and comparisons have their own DOM-only renderers in writing.js.
export const h = (text) =>
  String(text ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
export const btn = (action, label, icon, style = '', attrs = '') =>
  `<button type="button" data-do="${action}" class="btn ${style}" ${attrs}>${icon ? i(icon) : ''}${h(label)}</button>`;
export const tool = (action, label, icon, style = '', attrs = '') =>
  btn(action, '', icon, 'tool ' + style, `title="${h(label)}" aria-label="${h(label)}" ${attrs}`);
const avatar = (user) =>
  `<b class="avatar" aria-hidden="true">${h(user?.slice(0, 1).toUpperCase() || '?')}</b>`;
const who = (user) => `<span class="who">${avatar(user)}@${h(user)}</span>`;
const absolute = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
export function time(ts, long = false) {
  if (!ts) return '';
  const date = new Date(ts * 1000),
    age = Math.max(0, Math.round((Date.now() - date) / 1000));
  const label = long
    ? absolute.format(date)
    : age < 60
      ? 'Just now'
      : age < 3600
        ? Math.floor(age / 60) + 'm ago'
        : age < 86400
          ? Math.floor(age / 3600) + 'h ago'
          : age < 604800
            ? Math.floor(age / 86400) + 'd ago'
            : date.toLocaleDateString(undefined, {
                month: 'short',
                day: 'numeric',
                year: date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
              });
  return `<time title="${h(absolute.format(date))}" datetime="${date.toISOString()}">${label}</time>`;
}
export const link = (p, label = p.title, cls = '') =>
  `<a data-civility class="${cls}" href="${path(p.spaceId, p.id)}">${h(label)}</a>`;
const heading = (title, subtitle = '', actions = '', userTitle = false) =>
  `<div class="pagehead"><div><h1${userTitle ? ' data-civility' : ''}>${h(title)}</h1>${subtitle ? `<p class="sub" data-civility>${h(subtitle)}</p>` : ''}</div>${actions}</div>`;
const nav = (url, icon, label, active = false, after = '') =>
  `<a class="nav ${active ? 'selected' : ''}" href="${url}" ${active ? 'aria-current="page"' : ''}>${i(icon)}<span>${h(label)}</span>${after}</a>`;
export const empty = (icon, title, desc = '', action = '') =>
  `<section class="empty">${i(icon, 30)}<h2>${h(title)}</h2>${desc ? `<p>${h(desc)}</p>` : ''}${action}</section>`;
const chip = (space) =>
  `<span class="visibility">${i(space.public ? 'globe' : 'lock-keyhole', 13)} ${space.public ? 'Public' : 'Members'}</span>`;
export function tree(state) {
  const children = new Map(),
    ids = new Set(state.pages.map((p) => p.id));
  for (const p of alphabetical(state.pages)) {
    const parent = ids.has(p.parentId) ? p.parentId : 0;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(p);
  }
  function draw(id, depth = 0) {
    if (depth > 64) return '';
    return (children.get(id) || [])
      .map((p) => {
        const has = children.has(p.id),
          open = !state.folded.has(p.id);
        return `<li><div class="branch ${state.route.pageId === p.id ? 'selected' : ''}">
      ${has ? tool('fold', open ? 'Collapse branch' : 'Expand branch', open ? 'chevron-down' : 'chevron-right', 'tiny', `data-id="${p.id}" aria-expanded="${open}"`) : '<span class="spacer"></span>'}
      <a href="${path(p.spaceId, p.id)}">${i(p.protected ? 'lock-keyhole' : 'file-text', 16)}<span data-civility>${h(p.title)}</span></a></div>
      ${open && has ? `<ul>${draw(p.id, depth + 1)}</ul>` : ''}</li>`;
      })
      .join('');
  }
  return `<ul class="tree">${draw(0)}</ul>`;
}
export function sidebar(s) {
  const { space: sp, route: r, user } = s;
  const item = (mode, icon, label) =>
    nav(path(sp.id, 0, mode === 'home' ? '' : mode), icon, label, r.view === mode);
  return `<div class="brandrow"><a class="brand" href="#spaces"><img data-veil-static src="icon.svg" width="32" alt="">Wiki</a>${tool('sidebar', 'Close sidebar', 'panel-left-close')}</div>
  <button class="switcher" data-do="switch">${i('library', 19)}<b data-civility>${h(sp?.name || 'All spaces')}</b>${i('chevrons-up-down', 15)}</button>
  ${sp ? `<button class="quick" data-do="search">${i('search')}Search pages<kbd>⌘ K</kbd></button>` : ''}
  <nav aria-label="Library">${sp ? item('home', 'home', 'Overview') + item('recent', 'clock-3', 'Recent changes') + item('starred', 'star', 'Starred') : nav('#spaces', 'library', 'Spaces', r.view === 'spaces')}
  ${user ? nav('#inbox', 'inbox', 'Inbox', r.view === 'inbox', s.unread ? `<b class="count">${s.unread}</b>` : '') : ''}</nav>
  <div id="scrollnav">${sp ? `<div class="labelrow"><a href="${path(sp.id, 0, 'all')}">Pages</a>${editor(sp) ? tool('new', 'New page', 'plus', 'tiny') : ''}</div>${tree(s)}${!s.pages.length ? '<p class="smallnote">No pages yet</p>' : ''}${s.morePages ? btn('loadPages', 'More pages', 'chevron-down', 'ghost') : ''}` : ''}</div>
  <footer>${admin(sp) ? item('trash', 'trash-2', 'Trash') + item('admin', 'settings', 'Space settings') : ''}
  <div class="status"><span class="signalLight ${s.status === 'live' ? 'on' : ''}"></span>${h(s.status || 'Connecting')}${tool('refresh', 'Refresh live data', 'refresh-cw', 'tiny')}<span class="grow"></span>${tool('help', 'Help & shortcuts', 'circle-help')}${tool('theme', 'Toggle appearance', s.dark ? 'sun' : 'moon')}</div></footer>`;
}
const viewNames = {
  spaces: 'Spaces',
  inbox: 'Inbox',
  admin: 'Space settings',
  new: 'New page',
  edit: 'Edit page',
  home: 'Overview',
  all: 'All pages',
  activity: 'Activity log',
  trash: 'Trash',
  recent: 'Recent changes',
  starred: 'Starred',
  history: 'History',
  discussion: 'Discussion',
};
export function top(s) {
  const { space: sp, route: r, detail } = s,
    p = detail?.page;
  const trail = [sp ? `<a data-civility href="${path(sp.id)}">${h(sp.name)}</a>` : '<a href="#spaces">Wiki</a>'];
  if (sp && p) {
    for (const ancestor of ancestors(s.pages, p).slice(-2)) trail.push(link(ancestor));
    trail.push(link(p));
  }
  if (r.view !== 'read') trail.push(`<span>${h(viewNames[r.view])}</span>`);
  return `${tool('sidebar', 'Toggle navigation', 'panel-left', 'open-menu')}
  <div class="crumbs">${trail.join(i('chevron-right', 14))}</div>
  <div class="actions">
  ${sp ? tool('search', 'Find a page', 'search', 'narrow') : ''}
  ${
    r.view === 'read' && sp && p && !p.deleted
      ? `
  ${tool('star', s.stars.has(p.id) ? 'Remove star' : 'Star page', 'star', s.stars.has(p.id) ? 'gold' : '', `aria-pressed="${s.stars.has(p.id)}"`)}
  ${s.user ? tool('watch', detail.watching ? 'Stop watching' : 'Watch page', detail.watching ? 'bell-ring' : 'bell', detail.watching ? 'teal' : '', `aria-pressed="${detail.watching}"`) : ''}
  ${tool('more', 'Page options', 'ellipsis')}
  ${editor(sp, p) ? btn('edit', 'Edit', 'pencil', 'primary') : ''}`
      : ''
  }
  ${sp && ['all', 'home', 'starred', 'recent'].includes(r.view) && editor(sp) ? btn('new', 'New page', 'plus', 'primary') : ''}
  ${s.user ? `<button class="account" data-do="account" aria-label="Account @${h(s.user)}" title="@${h(s.user)}">${avatar(s.user)}${s.unread ? '<em></em>' : ''}</button>` : btn('signin', 'Sign in', 'log-in', 'outline')}</div>`;
}
export function spaceList(s) {
  return `<div class="library">
  <section class="welcome"><div><span class="kicker">Workspace</span>
    <h1>${s.spaces.length ? 'Your wiki spaces' : 'Welcome to Wiki'}</h1>
    <p>${s.spaces.length ? 'Open a space to read, write and follow changes.' : 'Create a space for a team handbook, project notes or a public reference library.'}</p>
    ${s.user ? btn('createSpace', 'Create space', 'plus', 'primary') : btn('signin', 'Sign in with Psi', 'log-in', 'primary')}</div>
    <img data-veil-static alt="" src="library.svg" width="320"></section>
  ${
    s.spaces.length
      ? `<div class="listhead"><h2>Spaces</h2><span>${s.spaces.length}${s.moreSpaces ? '+' : ''}</span></div>
  <div class="spacegrid">${s.spaces
    .map(
      (sp) => `<a class="spacecard" href="${path(sp.id)}">
    <div class="row">${i('book-open', 23)}${chip(sp)}</div><h2 data-civility>${h(sp.name)}</h2><p data-civility>${h(sp.description)}</p>
    <small>@${h(sp.owner)} · ${sp.role === 'none' ? 'Visitor' : h(sp.role)}</small>
  </a>`,
    )
    .join('')}</div>`
      : `<div class="startlist">${[
          ['files', 'Connect your pages', 'Type two opening brackets to link a page as you write.'],
          ['users-round', 'Choose who can edit', 'Add Psi accounts as readers, editors or admins.'],
          ['history', 'Keep every version', 'Compare edits and restore earlier work.'],
        ]
          .map(([icon, title, text]) => `<div>${i(icon, 22)}<h3>${title}</h3><p>${text}</p></div>`)
          .join('')}</div>`
  }
  ${s.moreSpaces ? btn('loadSpaces', 'More spaces', 'chevron-down', 'outline') : ''}</div>`;
}
export function tagButtons(p) {
  return p.tags
    .map((t) => `<button data-civility class="tag" data-do="tag" data-tag="${h(t)}">${h(t)}</button>`)
    .join('');
}
export function pageRows(pages) {
  return pages
    .map(
      (p) => `<div class="pagerow">
 <a class="result" href="${path(p.spaceId, p.id)}">${i(p.protected ? 'lock-keyhole' : 'file-text', 19)}
 <div data-civility><strong>${h(p.title)}</strong>${p.summary ? `<small>${h(p.summary)}</small>` : ''}</div></a>
 <span class="muted updated">@${h(p.updatedBy)}</span>${time(p.updatedAt)}
 ${p.deleted ? btn('undelete', 'Restore', 'archive-restore', 'outline', `data-id="${p.id}"`) : ''}
 </div>`,
    )
    .join('');
}
export function overview(s) {
  const { space: sp, pages, route: r } = s;
  const home = r.view === 'home',
    starred = r.view === 'starred',
    trash = r.view === 'trash';
  const list = trash
    ? recent(s.deleted)
    : starred
      ? alphabetical(pages.filter((p) => s.stars.has(p.id)))
      : r.view === 'all'
        ? alphabetical(pages)
        : recent(pages);
  const tags = [...new Set(pages.flatMap((p) => p.tags))].sort();
  const title = home ? sp.name : viewNames[r.view];
  return `<div class="library">
 ${home ? `<div class="kicker">${chip(sp)}<span>${pages.length}${s.morePages ? '+' : ''} page${pages.length === 1 ? '' : 's'}</span></div>` : ''}
 ${heading(title, home ? sp.description : trash ? 'Pages here are hidden from readers. Restoring one adds a revision.' : starred ? 'Bookmarks saved on this device.' : '', '', home)}
 ${
   home && editor(sp)
     ? `<section class="templates"><h2>Start writing</h2><div>${Object.entries(templates)
         .map(([key, t]) => btn('new', t.name, t.icon, 'outline', `data-template="${key}"`))
         .join('')}</div></section>`
     : ''
 }
 ${home && tags.length ? `<div class="row tags">${tagButtons({ tags: tags.slice(0, 20) })}</div>` : ''}
 ${home ? `<div class="listhead"><h2>Recently updated</h2><a href="${path(sp.id, 0, 'all')}">All pages ${i('arrow-right', 14)}</a></div>` : ''}
 ${list.length ? pageRows(home ? list.slice(0, 10) : list) : empty(starred ? 'star' : trash ? 'trash-2' : 'book-open', starred ? 'No starred pages' : trash ? 'Trash is empty' : 'No pages yet', starred ? 'Select the star above a page to keep it here.' : home && editor(sp) ? 'Choose a template above or start with a blank page.' : '')}
 ${s.morePages ? '<p class="smallnote">Showing the loaded pages in this space.</p>' + btn('loadPages', 'Load more pages', 'chevron-down', 'outline') : ''}
 </div>`;
}

export function article(s) {
  const { page: p, comments, watching } = s.detail;
  const evidence = s.space?.public && !p.deleted ? ` data-civ-link="/${path(p.spaceId, p.id)}"` : '';
  const discussion = s.route.view === 'discussion';
  const incoming = s.related?.links ?? backlinks(s.pages, p),
    children = alphabetical(s.related?.children ?? s.pages.filter((q) => q.parentId === p.id));
  const tab = (url, title, icon, active) =>
    `<a class="${active ? 'current' : ''}" href="${url}">${i(icon, 15)}${h(title)}</a>`;
  const group = (title, list) =>
    list.length
      ? `<div class="related"><h3>${title}</h3>${list.map((q) => link(q)).join('')}</div>`
      : '';
  const meta = `<div class="byline">${who(p.updatedBy)}<span>Updated ${time(p.updatedAt)}</span><a href="${path(p.spaceId, p.id, 'history')}">Version ${p.revision}</a>${p.protected ? `<span>${i('lock-keyhole', 13)} Protected</span>` : ''}</div>`;
  return `<div class="reader"><article>
 ${p.deleted ? `<div class="warn">In trash ${btn('undelete', 'Restore', 'archive-restore', 'outline', `data-id="${p.id}"`)}</div>` : ''}
 <h1 data-civility="title"${evidence}>${h(p.title)}</h1>${meta}
 <nav class="tabs" aria-label="Page">
 ${tab(path(p.spaceId, p.id), 'Page', 'file-text', !discussion)}
 ${tab(path(p.spaceId, p.id, 'discussion'), 'Discussion' + (comments.length ? ` (${comments.length}${s.detail.more ? '+' : ''})` : ''), 'message-square', discussion)}
 ${tab(path(p.spaceId, p.id, 'history'), 'History', 'history', false)}</nav>
 ${
   discussion
     ? commentsView(s)
     : `<div id="article" data-civility="page"${evidence} data-civ-author="${p.revision === 1 ? h(p.createdBy) : ''}"></div>
 <div class="tags row">${tagButtons(p)}</div>
 <div class="footline"><span>Created by @${h(p.createdBy)} · ${time(p.createdAt)}</span>
 ${s.user && !p.deleted ? btn('watch', watching ? 'Watching' : 'Watch page', watching ? 'bell-ring' : 'bell', 'ghost') : ''}</div>`
 }
 </article>
 <aside id="outline"><div id="toc"></div>
 ${group('Subpages', children)}${group('Links here', incoming)}${s.related?.more ? btn('moreRelated', 'Find more links', 'refresh-cw', 'ghost') : ''}
 ${editor(s.space, p) ? btn('child', 'Add subpage', 'plus', 'ghost') : ''}</aside></div>`;
}
export function commentsView(s) {
  const {
    space,
    detail: { page, comments, more },
  } = s;
  return `<div id="thread">${
    member(space) && !page.deleted
      ? `<form id="commentForm">
 <label for="comment">Join the discussion</label>
 <textarea id="comment" rows="3" placeholder="Write a comment, or mention @someone…" maxlength="2048" required></textarea>
 <div class="row"><small>Members can comment. Use @name to notify someone.</small>
 <button class="btn primary">Post comment</button></div></form>`
      : '<p class="sub">Only members can comment on active pages.</p>'
  }
 ${
   comments.length
     ? comments
         .map(
           (
             c,
           ) => `<section class="comment"><div class="row">${who(c.author)} ${time(c.createdAt)}<span class="grow"></span>
 ${!page.deleted && (c.author === s.user || admin(space)) ? tool('removeComment', 'Remove comment', 'trash-2', '', `data-id="${c.id}"`) : ''}</div><p data-civility="comment"${space.public && !page.deleted ? ` data-civ-link="/${path(page.spaceId,page.id,'discussion')}/${c.id}"` : ''} data-civ-author="${h(c.author)}" data-civ-item="${page.spaceId}/${page.id}/${c.id}">${h(c.body)}</p></section>`,
         )
         .join('')
     : empty('messages-square', 'No comments yet')
 }
 ${more ? btn('loadComments', 'Earlier comments', 'chevron-down', 'outline') : ''}</div>`;
}
export function toc(headings) {
  const visible = headings.filter((row) => row.level <= 3);
  return !visible.length
    ? ''
    : `<div class="related"><h3>On this page</h3><div class="toc">${visible.map((row) => `<button data-civility data-do="jump" data-id="${h(row.id)}" class="level-${row.level}">${h(row.text)}</button>`).join('')}</div></div>`;
}
export function editView(s, draft) {
  const isNew = !draft.pageId;
  const options = parentOptions(s.pages, draft.pageId);
  if (draft.parentId && !options.some((p) => p.id === draft.parentId))
    options.push({ id: draft.parentId, title: 'Keep current parent (#' + draft.parentId + ')' });
  return `<div class="editor-wrap"><form id="editorForm">
 <div class="bar row"><span class="kicker">${isNew ? 'New page' : 'Editing · v' + draft.baseRevision}</span><span id="saveState"></span>
 <span class="grow"></span>${tool('discard', 'Discard draft', 'trash-2')}${btn('cancel', 'Close', '', 'outline')}
 <button type="submit" class="btn primary" id="publish">${i('check')}${isNew ? 'Publish' : 'Save changes'}</button></div>
 <div id="conflict" role="alert"></div>
 <input aria-label="Page title" id="editTitle" required placeholder="Page title" maxlength="140" value="${h(draft.title)}">
 <div class="fields">
 <label>Parent page<select id="editParent"><option value="0">Top level</option>${options.map((p) => `<option value="${p.id}" ${p.id === draft.parentId ? 'selected' : ''}>${h(p.title)}</option>`).join('')}</select></label>
 <label>Tags<input id="editTags" placeholder="Design, Planning" value="${h(draft.tags.join(', '))}"></label>
 </div>
 <div id="writing"></div>
 <div class="row aux">${isNew ? btn('import', 'Import Markdown', 'file-up', 'ghost') : btn('attach', 'Attach image', 'image-plus', 'ghost')}
 ${!isNew && s.detail?.attachments?.length ? btn('images', 'Images (' + s.detail.attachments.length + ')', 'image', 'ghost') : ''}
 <span class="grow"></span>${btn('help', 'Writing help', 'circle-help', 'ghost')}</div>
 <label>Edit summary<input id="editSummary" maxlength="240" placeholder="What changed?" value="${h(draft.summary)}"></label>
 <small>${isNew ? 'Images can be attached after publishing. ' : ''}Drafts are held in this tab for @${h(s.user)}.</small>
 <div class="formerror" role="alert"></div>
 </form></div>`;
}
const roles = ['reader', 'editor', 'admin'];
const roleSelect = (value, owner, remove = false) =>
  `<select aria-label="Role" name="role">${roles
    .filter((r) => r !== 'admin' || owner)
    .map(
      (r) =>
        `<option value="${r}" ${r === value ? 'selected' : ''}>${r[0].toUpperCase() + r.slice(1)}</option>`,
    )
    .join('')}${remove ? '<option value="none">Remove access</option>' : ''}</select>`;
export function spaceFields(sp) {
  return `<label>Space name<input name="name" required value="${h(sp?.name)}" maxlength="80" placeholder="Team handbook"></label>
 <label>Description<textarea name="description" rows="2" maxlength="500" placeholder="What belongs here?">${h(sp?.description)}</textarea></label>
 <label>Who can read<select name="access">
 <option value="members">Members only</option><option value="public" ${sp?.public ? 'selected' : ''}>Everyone, including guests</option></select></label>
 <small>Access rules apply to Wiki queries. Chain data is not encrypted. Keep secrets out of the wiki.</small>`;
}
export function settings(s) {
  const sp = s.space,
    owner = sp.role === 'owner';
  return `<div class="library settings">
 ${heading('Space settings', sp.name, btn('activity', 'Activity log', 'history', 'outline'))}
 <form id="settingsForm">${spaceFields(sp)}<button class="btn primary">Save settings</button></form>
 <h2>Members <span>${s.members.length}</span></h2>
 <p>Readers can comment. Editors can write and restore revisions. Admins also manage access, protected pages and trash. Only the owner can appoint admins.</p>
 <form id="memberForm" class="member"><input aria-label="Psi account" name="account" required maxlength="30" placeholder="@account">
 ${roleSelect('reader', owner)}<button class="btn primary">${i('user-round-plus')} Add</button></form>
 ${s.members
   .map(
     (m) => `<form class="member memberRow" data-account="${h(m.account)}">${who(m.account)}
 ${m.role === 'owner' || (!owner && m.role === 'admin') ? `<span class="badge">${h(m.role)}</span>` : roleSelect(m.role, owner, true) + '<button class="btn outline">Apply</button>'}</form>`,
   )
   .join('')}</div>`;
}
export function historyView(s) {
  const p = s.detail.page;
  return `<div class="library">
 ${heading('Page history', p.title, btn('read', 'Back to page', 'arrow-left', 'outline'))}
 <p>Compare a saved version with the current page. Restoring creates a new version.</p>
 ${s.history
   .map(
     (
       v,
     ) => `<div class="version"><div><strong>Version ${v.revision}</strong> ${v.revision === p.revision ? '<b class="badge">Current</b>' : ''}
 <div class="byline">@${h(v.updatedBy)} · ${time(v.updatedAt, true)}</div>
 <p data-civility>${h(v.summary || v.title)}</p><small>${v.bytes.toLocaleString()} bytes · ${v.storedBytes.toLocaleString()} stored</small></div>
 <div class="row">${btn('compare', v.revision === p.revision ? 'View' : 'Compare', 'git-compare-arrows', 'outline', `data-id="${v.revision}"`)}</div></div>`,
   )
   .join('')}
 ${s.moreHistory ? btn('loadHistory', 'Older versions', 'chevron-down', 'outline') : ''}</div>`;
}
export function eventsView(s, audit = false) {
  const list = audit ? s.activity : s.notices;
  return `<div class="library">${
    audit
      ? heading('Activity log', s.space.name, btn('admin', 'Settings', 'settings', 'outline'))
      : heading(
          'Inbox',
          'Page updates, mentions and access changes.',
          s.unread ? btn('markAll', 'Mark all as read', 'check-check', 'outline') : '',
        )
  }
 ${list.length ? list.map((n) => `<div class="event ${!audit && !n.read ? 'unread' : ''}"><button type="button" class="eventbody" data-do="event" data-id="${n.id}">${avatar(n.actor)}<span data-civility><strong>${h(n.title || n.spaceName || s.space?.name)}</strong><small>${n.spaceName ? h(n.spaceName) + ' · ' : ''}@${h(n.actor)} · ${h(n.kind)}</small></span>${time(n.createdAt)}</button>${!audit && !n.read ? tool('mark', 'Mark read', 'check', '', `data-id="${n.id}"`) : ''}</div>`).join('') : empty(audit ? 'history' : 'inbox', audit ? 'No recorded changes' : 'You’re all caught up', audit ? '' : 'Select the bell on a page to follow its updates.')}
 ${(audit ? s.moreActivity : s.moreNotices) ? btn(audit ? 'loadActivity' : 'loadNotices', 'Show more', 'chevron-down', 'outline') : ''}
 </div>`;
}
