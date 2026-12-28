// All query plans are generated against Wiki's actual published schema.
// The first nine bytes are local wakeup routing information. Only the PQL
// request following them is sent to the query service.
import { pqlQuery } from './pql/pql-runtime.js';
import { plans } from './pql/plans.js';
const cache = new Map();

export function selection(req) {
  const op = req.op;
  if (!Object.hasOwn(plans, op)) throw Error('Unknown Wiki operation');
  const [names, artifact] = plans[op];
  if (!cache.has(op)) cache.set(op, pqlQuery(artifact));
  const query = cache.get(op);
  const args = Object.fromEntries(names.map((k) => [k, req[k] ?? 0]));
  const scope =
    op === 'spaces'
      ? 0
      : ['notices', 'badge', 'receipt'].includes(op)
        ? 1
        : names.includes('pageId')
          ? 3
          : 2;
  const body = query.request(args);
  const bytes = new Uint8Array(9 + body.length);
  const header = new DataView(bytes.buffer);
  header.setUint8(0, scope);
  header.setUint32(1, args.spaceId ?? 0, true);
  header.setUint32(5, args.pageId ?? 0, true);
  bytes.set(body, 9);
  const field = op === 'head' ? 'page' : ['text', 'step'].includes(op) ? 'revision' : op;
  function decode(answer) {
    const result = query.read(answer);
    if (result.kind === 'refused') throw Error(result.reason);
    if (result.kind !== 'data') throw Error('Wiki changed. Reopen the updated app in Home.');
    if (result.errors.length) throw Error(result.errors[0].message);
    const value = result.data?.[field];
    if (value == null) throw Error('Missing Wiki selection.');
    return value;
  }
  return { bytes, decode };
}
