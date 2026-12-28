// Only the developer CLI expects hex for byte fields in its JSON input.
// The app itself hands Uint8Arrays to Home, including the splice and images.
import { command } from '../site/commands.js';

function cliValue(value) {
  if (value instanceof Uint8Array) return Buffer.from(value).toString('hex');
  if (Array.isArray(value)) return value.map(cliValue);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cliValue(v)]));
  return value;
}

export async function cliCommand(request) {
  return cliValue(await command(request));
}

// Cross-language vectors for codec::tests::browser_edit_and_native_encoder_agree.
// Use the actual web view encoder and only hex-convert at this test boundary.
export async function wireVectors() {
  const text =
    '## Orbit\n\n' +
    'The orbit is measured in days. Δ and café.\n'.repeat(120) +
    '\nSee [[Checklist|Next steps]].';
  const common = {
    op: 'save',
    title: 'Lunar handbook',
    spaceId: 1,
    tags: ['Space', 'space', 'Team'],
    summary: 'Review',
  };
  return {
    publish: await cliCommand({
      ...common,
      _receipt: '0123456789abcdef0123456789abcdef',
      body: text,
    }),
    patch: await cliCommand({
      ...common,
      pageId: 1,
      baseRevision: 1,
      original: text,
      body: text.replace('café', 'cafè'),
    }),
  };
}

if (process.argv[2] === '--vectors') console.log(JSON.stringify(await wireVectors()));
