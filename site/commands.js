// This is the IJson shape of the shared wiki-command contract. Home moves
// every Uint8Array beside the call. The plugin submits the typed PSSZ value.
const encoder = new TextEncoder();
const MAX_BODY = 48 * 1024;

function receipt(request) {
  if (request._receipt) return request._receipt;
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) =>
    n.toString(16).padStart(2, '0'),
  ).join('');
}

// A revision check on the service precedes any application of these byte
// offsets. They may split a multibyte character at either end of the edit.
export async function edit(original, proposed) {
  const before = encoder.encode(original);
  const after = encoder.encode(proposed);
  if (after.length > MAX_BODY || before.length > MAX_BODY) throw Error('Page exceeds 48 KiB');
  const limit = Math.min(before.length, after.length);
  let prefix = 0;
  let suffix = 0;
  while (prefix < limit && before[prefix] === after[prefix]) prefix++;
  while (
    prefix + suffix < limit &&
    before[before.length - suffix - 1] === after[after.length - suffix - 1]
  )
    suffix++;
  const data = after.slice(prefix, after.length - suffix);
  if (data.length >= 80 && typeof CompressionStream === 'function') {
    try {
      const input = new Blob([data]).stream();
      const stream = input.pipeThrough(new CompressionStream('deflate-raw'));
      const packed = new Uint8Array(await new Response(stream).arrayBuffer());
      if (packed.length < data.length) return { prefix, suffix, deflated: true, data: packed };
    } catch {
      // Some earlier WebKit releases implement only zlib-wrapped DEFLATE.
      // A plain splice is valid for the same base revision.
    }
  }
  return { prefix, suffix, deflated: false, data };
}

function flag(value) {
  if (typeof value !== 'boolean') throw Error('Missing Wiki setting');
  return value;
}

export async function command(r) {
  if ('user' in r || 'sender' in r) throw Error('Malformed wiki action');
  const space_id = r.spaceId ?? 0;
  const page_id = r.pageId ?? 0;
  const page = { space_id, page_id };
  const version = { ...page, base_revision: r.baseRevision ?? 0 };
  switch (r.op) {
    case 'createSpace':
    case 'updateSpace': {
      const settings = { name: r.name, description: r.description ?? '', public: flag(r.public) };
      return r.op === 'createSpace'
        ? { CreateSpace: { ...settings, receipt: receipt(r) } }
        : { UpdateSpace: { space_id, ...settings } };
    }
    case 'setRole':
      return { SetRole: { space_id, account: r.account, role: r.role } };
    case 'save':
      return {
        Save: {
          ...version,
          title: r.title,
          parent_id: r.parentId ?? 0,
          tags: r.tags ?? [],
          summary: r.summary ?? '',
          body: await edit(page_id ? (r.original ?? '') : '', r.body),
          receipt: page_id ? '' : receipt(r),
        },
      };
    case 'protect':
      return { Protect: { ...version, protected: flag(r.protected) } };
    case 'restore':
      return { Restore: { ...version, revision: r.revision } };
    case 'trash':
      return { Trash: version };
    case 'undelete':
      return { Undelete: version };
    case 'watch':
      return { Watch: { ...page, watching: flag(r.watching) } };
    case 'comment':
      return { Comment: { ...page, body: r.body } };
    case 'removeComment':
      return { RemoveComment: { ...page, comment_id: r.commentId } };
    case 'markRead':
      if (r.noticeId == null) throw Error('Specify the notice ID');
      return { MarkRead: { notice_id: r.noticeId } };
    case 'attach': {
      const image = { ...page, name: r.name, mime: r.mime, receipt: receipt(r) };
      if (r.cid) {
        if (!(r.cid instanceof Uint8Array) || r.cid.length !== 36)
          throw Error('Invalid Files content ID');
        return { AttachFile: { ...image, cid: r.cid, size: r.size } };
      }
      if (!(r.data instanceof Uint8Array)) throw Error('Expected image bytes');
      return { Attach: { ...image, data: r.data } };
    }
    case 'backfill':
      return { Backfill: page };
    default:
      throw Error('Unknown Wiki command');
  }
}
