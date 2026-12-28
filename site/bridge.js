// Home owns the account, keys, transaction signing, and service transport.
// A contract-2 live handle must be released on navigation or a session change.
import { command } from './commands.js';
import { selection } from './selections.js';

// Bytes on either boundary may be only part of a multibyte code point.
// Decode strictly after assembly, preserving even an initial byte order mark.
export function applyStep(previous, revision, patch, size) {
  const { baseRevision, prefix, suffix, data } = patch;
  if (
    !(data instanceof Uint8Array) ||
    !Number.isSafeInteger(size) ||
    size > 49152 ||
    !Number.isSafeInteger(prefix) ||
    !Number.isSafeInteger(suffix) ||
    prefix < 0 ||
    suffix < 0 ||
    (baseRevision ? baseRevision !== revision : prefix + suffix !== 0) ||
    prefix + suffix + data.length !== size
  )
    throw Error('Invalid Wiki update.');
  const prior = new TextEncoder().encode(previous);
  if (prefix + suffix > prior.length) throw Error('Wiki update exceeds its base version.');
  const bytes = new Uint8Array(size);
  bytes.set(prior.subarray(0, prefix));
  bytes.set(data, prefix);
  bytes.set(prior.subarray(prior.length - suffix), size - suffix);
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

function equal(a, b) {
  return a?.length === b.length && b.every((v, i) => a[i] === v);
}

export async function connect(callbacks) {
  const { account, clientPlugin, onlyInHome } = await import('/common/common-lib.js');
  if (onlyInHome()) return new Promise(() => {}); // Handed off to Home.
  void account.ready;
  return bind(clientPlugin(), account, callbacks);
}

// Kept separate from the browser import for deterministic session tests.
export function bind(plugin, account, { onSession, onError, onStatus = () => {} }, prepare = selection) {
  const watches = new Set();
  let user,
    generation = 0,
    closed = false;
  let offState, offSession;
  const reset = () => {
    generation++;
    for (const stop of [...watches]) stop();
    user = undefined;
  };

  function changed(state, newSession = false) {
    if (closed) return;
    const next = state.user || null;
    // The initial "starting" state carries no trustworthy identity yet.
    if (newSession || (user !== undefined && next !== user)) reset();
    if (user === undefined && (newSession || state.status !== 'starting')) {
      user = next;
      onSession(user);
    }
    onStatus(state.status === 'live' && !user ? 'snapshot' : state.status, state.reason || '');
  }

  // Deliver the initial identity after the caller has the bridge, including
  // when a previously loaded Home plugin reports its state synchronously.
  const start = setTimeout(() => {
    if (closed) return;
    offSession = plugin.onSession((state) => changed(state, true));
    offState = plugin.onState((state) => changed(state));
  }, 0);

  // A live page carries metadata and discussion, never the article body.
  // Resolve text once per version. The cache belongs solely to this live
  // handle. Cancelling or losing read access drops both the cache and fetch.
  function watch(request, onData, fail = onError) {
    if (request.op !== 'page' || request.offset) return stream(request, onData, fail);
    let active = true,
      textStop,
      pending,
      currentVersion,
      body,
      latest;
    const resetText = () => {
      textStop?.();
      textStop = pending = currentVersion = body = latest = undefined;
    };
    const error = (e) => {
      resetText();
      if (active) fail(e);
    };
    const deliver = () => {
      if (active && latest && currentVersion === latest.data.page.revision)
        onData({ ...latest.data, body }, latest.meta);
    };
    const stop = stream(
      { ...request, op: 'head' },
      (data, meta) => {
        const revision = data.page.revision;
        latest = { data, meta };
        if (revision === currentVersion) return deliver();
        if (revision === pending) return;
        textStop?.();
        pending = revision;
        // A missed revision or newly opened page needs a complete snapshot.
        const incremental = currentVersion !== undefined && currentVersion + 1 === revision;
        textStop = stream(
          { ...request, op: incremental ? 'step' : 'text', revision },
          (value) => {
            if (!active || pending !== revision) return;
            try {
              body = incremental
                ? applyStep(body, currentVersion, value.patch, latest.data.page.bytes)
                : value.body;
            } catch (err) {
              error(err);
              return;
            }
            currentVersion = revision;
            pending = undefined;
            textStop?.();
            textStop = undefined;
            deliver();
          },
          error,
        );
        if (pending === undefined) {
          textStop?.();
          textStop = undefined;
        }
      },
      error,
    );
    return () => {
      active = false;
      stop();
      resetText();
    };
  }

  function stream(request, onData, fail = onError) {
    if (closed || user === undefined) throw new Error('Wiki is not connected.');
    const session = generation;
    const { bytes, decode } = prepare(request);
    let stopLive,
      last,
      active = true;
    const current = () => active && !closed && session === generation;
    const stop = () => {
      if (!active) return;
      active = false;
      watches.delete(stop);
      stopLive?.();
    };
    watches.add(stop);
    function item({ answer, block, pending, followed }) {
      if (!current()) return;
      if (equal(last, answer)) return;
      let data;
      try {
        data = decode(answer);
      } catch (e) {
        last = undefined;
        fail(e);
        return;
      }
      last = answer;
      onData(data, { block, pending, followed });
    }
    function ended(message) {
      // Home ends live handles immediately before notifying the new session.
      // A response to an obsolete watch must not clear its successor.
      queueMicrotask(() => {
        if (!current()) return;
        stop();
        fail(new Error(message || 'Wiki updates stopped. Reconnect to try again.'));
      });
    }
    try {
      stopLive = plugin.live(bytes, item, ended);
      if (!active) stopLive();
    } catch (error) {
      stop();
      fail(error);
    }
    return stop;
  }

  async function call(request) {
    if (closed || !user) throw new Error('Sign in to change Wiki.');
    const session = generation;
    const packed = await command(request);
    const file = packed.AttachFile ? request.data : new Uint8Array();
    if (closed || session !== generation)
      throw new Error('Your account changed. Check Wiki before retrying.');
    // Send one complete draft to our own plugin for a single review. Only
    // the compressed splice or the version reference goes to the service.
    const id = packed.Save || packed.Restore
      ? await plugin.callAs(user, 'apply_page', { request: packed, draft: request.body })
      : await plugin.callAs(user, 'apply', { request: packed, file });
    if (closed || session !== generation)
      throw new Error('Your account changed. Check Wiki before retrying.');
    return Number(id);
  }

  async function image(account, cid) {
    const session = generation;
    if (closed || user === undefined || !(cid instanceof Uint8Array) || cid.length !== 36)
      throw Error('Invalid Files image.');
    const bytes = await plugin.call('image', { account, cid });
    if (closed || session !== generation) throw Error('Wiki session changed.');
    return bytes;
  }

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(start);
    offState?.();
    offSession?.();
    reset();
  }

  return {
    watch,
    call,
    image,
    close,
    signIn: () => account.signIn(),
    switchAccount: (name) => account.switchTo(name),
    signOut: () => account.signOut(),
  };
}
