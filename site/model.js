// Pure view policies. Authorization always runs again in the service.
export const bytes = (text) => new TextEncoder().encode(text).length;
export const keyOf = (title) => title.trim().toLowerCase();
export const admin = (space) => ['owner', 'admin'].includes(space?.role);
export const editor = (space, page) =>
  !page?.deleted && (admin(space) || (space?.role === 'editor' && !page?.protected));
export const member = (space) => !!space && space.role !== 'none';
export const recent = (pages) => [...pages].sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id);
export const alphabetical = (pages) => [...pages].sort((a, b) => a.title.localeCompare(b.title));
export const tagsOf = (text) => [
  ...new Set(
    text
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean),
  ),
];
export const namesOf = (p) => [p.title, ...(p.aliases || [])].map(keyOf);
export const findTitle = (pages, title) => pages.find((p) => namesOf(p).includes(keyOf(title)));
export function backlinks(pages, page) {
  const titles = new Set(namesOf(page));
  return pages.filter((p) => p.id !== page.id && p.links.some((t) => titles.has(keyOf(t))));
}
export function ancestors(pages, page) {
  const map = new Map(pages.map((p) => [p.id, p]));
  const seen = new Set([page.id]),
    result = [];
  while (page.parentId && map.has(page.parentId) && !seen.has(page.parentId)) {
    page = map.get(page.parentId);
    seen.add(page.id);
    result.unshift(page);
  }
  return result;
}
export function parentOptions(pages, id) {
  const blocked = new Set([id]);
  if (id) {
    const children = new Map();
    for (const p of pages) {
      if (!children.has(p.parentId)) children.set(p.parentId, []);
      children.get(p.parentId).push(p.id);
    }
    for (const parent of blocked) for (const child of children.get(parent) || []) blocked.add(child);
  }
  return alphabetical(pages.filter((p) => !blocked.has(p.id)));
}
export function validate(data, pages) {
  if (!data.title || bytes(data.title) > 140 || /[[\]|#\u0000-\u001f]/.test(data.title))
    return 'Enter a title up to 140 bytes without brackets, | or #.';
  if (pages.some((p) => p.id !== data.pageId && namesOf(p).includes(keyOf(data.title))))
    return 'This title or alias already belongs to a page. Choose a different title.';
  if (!data.body.trim()) return 'Write something on the page before publishing.';
  if (bytes(data.body) > 49152)
    return 'Pages can contain up to 48 KiB of text. Split this page into sections.';
  if (bytes(data.summary) > 240) return 'Shorten the edit summary to 240 bytes or less.';
  if (data.tags.length > 12 || data.tags.some((tag) => bytes(tag) > 36))
    return 'Use at most 12 tags of up to 36 bytes each.';
  return '';
}
export function parseRoute(hash) {
  const [root, space, section = '', id, mode] = hash.replace(/^#\/?/, '').split('/');
  const valid = (s) => /^[1-9]\d{0,9}$/.test(s) && Number(s) <= 4294967295;
  if (root === 'inbox') return { view: 'inbox' };
  if (root !== 's' || !valid(space)) return { view: 'spaces' };
  const spaceId = Number(space);
  if (section === 'p' && valid(id))
    return {
      spaceId,
      pageId: Number(id),
      view: ['history', 'edit', 'discussion'].includes(mode) ? mode : 'read',
    };
  return {
    spaceId,
    view: ['new', 'admin', 'starred', 'trash', 'activity', 'all', 'recent'].includes(section)
      ? section
      : 'home',
  };
}
export function path(spaceId, pageId, mode) {
  return '#s/' + spaceId + (pageId ? '/p/' + pageId : '') + (mode ? '/' + mode : '');
}
export function storage(area) {
  return {
    get(key, fallback) {
      try {
        return JSON.parse(globalThis[area].getItem('wiki.1.' + key)) ?? fallback;
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      try {
        if (value === null) globalThis[area].removeItem('wiki.1.' + key);
        else globalThis[area].setItem('wiki.1.' + key, JSON.stringify(value));
        return true;
      } catch {
        return false;
      }
    },
  };
}
// A named slot owns exactly one live query. Late replies cannot cross routes or accounts.
export function subscriptions(watch) {
  const entries = new Map();
  function drop(prefix = '') {
    for (const [name, entry] of entries)
      if (name.startsWith(prefix)) {
        entries.delete(name);
        entry.stop?.();
      }
  }
  function listen(name, request, receive, error) {
    drop(name);
    const entry = {};
    entries.set(name, entry);
    const guard = (fn) => (value) => {
      if (entries.get(name) === entry) fn(value);
    };
    try {
      entry.stop = watch(
        request,
        guard((value) => (value?.error ? error(Error(value.error)) : receive(value))),
        guard(error),
      );
      if (entries.get(name) !== entry) entry.stop?.();
    } catch (e) {
      guard(error)(e);
    }
  }
  function once(request) {
    return new Promise((resolve, reject) => {
      let stop,
        finished = false;
      const done = (f, v) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        stop?.();
        f(v);
      };
      const timer = setTimeout(() => done(reject, Error('Query timed out. Try again.')), 25000);
      try {
        stop = watch(
          request,
          (v) => (v?.error ? done(reject, Error(v.error)) : done(resolve, v)),
          (e) => done(reject, e),
        );
        if (finished) stop?.();
      } catch (e) {
        done(reject, e);
      }
    });
  }
  return { listen, drop, once };
}
export const templates = {
  blank: { name: 'Blank page', icon: 'file-plus-2', body: '' },
  guide: {
    name: 'How-to guide',
    icon: 'book-open',
    body: '## Overview\n\nDescribe the outcome and who this guide is for.\n\n## Before you begin\n\n- [ ] Confirm you have access\n- [ ] Gather the required materials\n\n## Steps\n\n1. Start here.\n2. Check your result.\n\n## Troubleshooting\n\n| Symptom | Solution |\n| --- | --- |\n| | |\n\n## Related pages\n\nAdd a link with [[Page title]].',
  },
  meeting: {
    name: 'Meeting notes',
    icon: 'clipboard-list',
    body:
      '**Date:** ' +
      new Date().toISOString().slice(0, 10) +
      '\n\n**Attendees:** \n\n## Agenda\n\n- \n\n## Decisions\n\n- \n\n## Follow-up\n\n- [ ] Assign an owner and due date',
  },
  decision: {
    name: 'Decision record',
    icon: 'git-compare-arrows',
    body: '**Status:** Proposed\n\n## Context\n\nWhat problem are we solving?\n\n## Options considered\n\n| Option | Benefit | Cost |\n| --- | --- | --- |\n| A | | |\n| B | | |\n\n## Decision\n\nRecord the choice and its rationale.\n\n## Consequences\n\nWhat should we revisit, and when?',
  },
};
