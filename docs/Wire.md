# Wiki write protocol

[The shared Rust contract](../rust/wiki-command/src/lib.rs) defines the binary schema. The service and plugin both compile that library. `wiki::apply(request: Command)` takes one PSSZ variant. Each variant lists exactly its parameters. The service obtains the account from the signed action and rechecks authorization. Preserve existing variant order when extending this protocol.

## From editor to transaction

1. [The editor](../site/app.js) records the revision being edited. When saving, the editor supplies the corresponding original text and proposed text to [the command encoder](../site/commands.js). Only the resulting command goes to Home.
2. The encoder compares UTF-8 bytes from both ends, keeping a nonoverlapping prefix and suffix. For an insertion of at least 80 bytes it tries raw DEFLATE, retaining the shorter representation. Without browser support the same splice works uncompressed.
3. The browser passes a structured argument to `callAs`. The SDK carries byte fields as `Uint8Array` values beside its control message. The Home broker uses the plugin schema to pack the typed request. The plugin adds `psio::to_pssz(&(request,))` to the transaction. The command has no JSON document field.
4. [The write service](../rust/wiki/src/write.rs) checks current permissions and requires `base_revision` to equal the page head. [The codec](../rust/wiki/src/codec.rs) reconstructs the text from that revision. Prefix and suffix may end inside a multibyte character. The codec rejects overlap, truncated streams, trailing compressed data, an output above 48 KiB or invalid reconstructed UTF-8.
5. A valid save updates history, search postings, notifications and the page in one transaction. An invalid edit rolls back. A revision conflict leaves the browser draft intact for comparison and manual reconciliation.

A native client can use `Edit::between(old, new)` for uncompressed byte splices. A new page starts with an empty base. A complete replacement uses zero retained bytes on both ends. Each save also includes the title, tags, parent, summary and version coordinates. New spaces, pages and attachments use a caller-scoped receipt token to retrieve their assigned IDs.

## Live reads

The web view subscribes to the header projection first. This omits the body entirely. To advance an open page from version 12 to 13, it requests `revision(spaceId:1, pageId:2, revision:13) { patch { baseRevision prefix suffix data } }`. This separate read is bound to a particular immutable revision and checked against current access. A delta supplies the intervening bytes and the lengths to keep. A checkpoint supplies a complete replacement. The reader handles UTF-8 boundaries like the writer and rejects a mismatched base. On first display or after a revision gap it asks for `body` instead.

## Attachments and deduplication

`Attach` carries raw raster bytes. The service verifies type, signature, permissions and size, then stores one immutable blob per SHA-256 digest. Independent attachment IDs preserve access checks. A client cannot fetch a private blob just by knowing its digest. Existing version-one inline rows remain readable.

`AttachFile` names a public Files object by its 36-byte raw CIDv1, length and MIME type. The [plugin](../rust/wiki-client-plugin/src/files.rs) verifies the digest and submits the Files write and Wiki action together for a new image. A matching existing object skips the file write. A public URL can outlive a change in space visibility. Reading still requires the uploader's copy to be available. Use inline attachments in restricted spaces. Chain access controls do not provide encryption.

Article storage is independent of the wire encoding. The service makes a full checkpoint every eight revisions. Unchanged intermediate text uses a single byte. For payloads of at least 96 encoded bytes, an identical full checkpoint in that space can replace the payload with a nine-byte direct reference. The service compares actual reconstructed bytes before sharing. A read follows at most eight revision rows and one extra checkpoint reference. Keep prior rows when migrating, including any referenced by other pages.

## Reproduce the measurements

From this project root, use Node 22 or newer, the matching Psibase checkout and the cached dependencies described in [Benchmarks](Benchmarks.md).

```sh
node --test tests/commands.test.mjs
export WIKI_VECTORS="$(node tests/commands.mjs --vectors)"
bash tests/native-core/run.sh /path/to/psibase
unset WIKI_VECTORS
```

The JavaScript fixture invokes the browser encoder. It converts byte fields to hex for the test handoff. Rust reads those vectors using the shared schema, packs and unpacks action arguments, applies both commands and verifies the resulting text. Without the environment variable, the same native test generates a plain initial snapshot locally.

| Repetitive Orbit test article | UTF-8 bytes | PSSZ argument bytes | Stored body bytes |
|---|---:|---:|---:|
| Publish with a 32-character receipt | 5,440 | 236 | 150 |
| Replace the first `café` with `cafè` | 5,440 | 87 | 6 |

These measurements used Node 22.22.2 and the native Rust harness. The edit kept 52 leading bytes and 5,387 trailing bytes and sent one replacement byte. The former implementation used 5,710 packed argument bytes for the same edit. Compression varies by input and implementation. The argument counts exclude signatures, transaction headers and transport framing. Body counts exclude metadata, secondary indexes and storage keys. See the [benchmark report](Benchmarks.md) for aggregate state sizes.
