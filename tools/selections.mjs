// Named operations for the Home client and service acceptance tests. Each
// document asks for only its view's fields. The query service returns PSSZ.
const space = 'id name description public owner createdAt updatedAt role';
const activity = 'id actor kind pageId title createdAt spaceId';
const image = 'id author createdAt name mime cid size';
const item =
  'id spaceId title parentId tags links aliases updatedAt updatedBy revision summary protected deleted';
const article = item + ' createdAt createdBy bytes storedBytes';
const id = 'spaceId';
const page = [id, 'pageId'];

// Optional arguments on the service default to zero. Prepared operations
// supply explicit numbers so their argument order and types remain stable.
const definitions = {
  pulse: [[], ''],
  receipt: [['token'], 'id'],
  spaces: [['offset'], `user spaces { ${space} } more`],
  space: [
    [id, 'offset'],
    `space { ${space} } members { account role } pages { ${item} } more nextOffset`,
  ],
  search: [
    [id, 'offset', 'query'],
    'pages { id spaceId title summary protected updatedAt updatedBy } more nextOffset',
  ],
  resolve: [[id, 'title'], 'page { id spaceId title }'],
  related: [[...page, 'offset'], 'links { id title } children { id title } more nextOffset'],
  page: [
    [...page, 'offset', 'sinceRevision'],
    `page { ${article} } body comments { id author createdAt body } watching more attachments { ${image} } commentCount lastComment`,
  ],
  history: [
    [...page, 'offset'],
    'history { revision updatedBy updatedAt title summary bytes storedBytes } more',
  ],
  revision: [
    [...page, 'revision'],
    'page { id spaceId revision tags title updatedBy updatedAt summary } body',
  ],
  attachment: [[...page, 'attachmentId'], image],
  media: [[...page, 'attachmentId'], ''],
  activity: [[id, 'offset'], `activity { ${activity} } more`],
  notices: [['offset'], `count notices { ${activity} read spaceName } more`],
  badge: [[], 'count notices { id kind pageId spaceId createdAt }'],
};
const isText = (key) => ['query', 'title', 'token'].includes(key);
const args = (names, value) =>
  names.length ? '(' + names.map((n) => n + ':' + value(n)).join(',') + ')' : '';
const fields = (name, params, selection) => name + params + (selection ? ` { ${selection} }` : '');
export const documents = Object.fromEntries(
  Object.entries(definitions).map(([name, [names, selection]]) => {
    const declaration = args(
      names.map((k) => '$' + k),
      (k) => (isText(k.slice(1)) ? 'String!' : 'Int!'),
    );
    const call = fields(
      name,
      args(names, (k) => '$' + k),
      selection,
    );
    return [name, `query ${name[0].toUpperCase() + name.slice(1)}${declaration} { ${call} }`];
  }),
);

// Build literal documents independently of the plugin for direct PQL checks.
export function document(request) {
  if (!Object.hasOwn(definitions, request.op)) throw Error('Unknown Wiki selection');
  const [names, selection] = definitions[request.op];
  const params = args(names, (key) => {
    if (isText(key)) return JSON.stringify(String(request[key] ?? ''));
    const n = request[key] ?? 0;
    if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw Error('Invalid ' + key);
    return String(n);
  });
  return `query { ${fields(request.op, params, selection)} }`;
}

export function extract(response, op) {
  const value = typeof response === 'string' ? JSON.parse(response) : response;
  if (value.errors?.length) return { error: value.errors[0].message };
  if (!Object.hasOwn(value.data ?? {}, op)) throw Error('Missing PQL field ' + op);
  return value.data[op];
}
