# Wiki service reference

Wiki stores articles, revisions, permissions and discussions in Psibase service state. The web view sends prepared binary PQL queries and typed commands through the Home supervisor. The client plugin handles signing requests, Files access, event subscriptions and notifications. The web view never receives a private key.

## Follow a read or write

| Layer | Where to look | Responsibility |
|---|---|---|
| Query definitions | [Named selections](../tools/selections.mjs), [generator](../tools/prepare.mjs) | Compile field selections against [the published schema](../tools/schema.bin) ahead of time. |
| Web view | [Selections](../site/selections.js), [bridge](../site/bridge.js), [commands](../site/commands.js) | Bind parameters, decode selected results, cache article text per open handle and form byte edits. |
| Contract-2 plugin | [Plugin](../rust/wiki-client-plugin/src/lib.rs), [subscriptions](../rust/wiki-client-plugin/src/subscriptions.rs), [Files](../rust/wiki-client-plugin/src/files.rs) | Check the caller and session, pass binary requests to the host, follow events and submit typed actions. |
| Query service `wiki+1` | [HTTP adapter](../rust/r-wiki/src/lib.rs), [query root](../rust/wiki/src/read.rs) | Serve the site, publish the PQL schema and project authorized reads into PSSZ. |
| Command service `wiki` | [Shared contract](../rust/wiki-command/src/lib.rs), [chain adapter](../rust/wiki/src/lib.rs), [commands](../rust/wiki/src/write.rs) | Derive the sender and block time, enforce policy, update records and emit events within the transaction. |
| Storage | [Records](../rust/wiki/src/model.rs), [indexes](../rust/wiki/src/store.rs), [body and image codecs](../rust/wiki/src/codec.rs), [search](../rust/wiki/src/index.rs) | Keep PSSZ metadata, immutable payloads, membership indexes and search postings separate. |

**Example.** Alice edits one word in revision 12. Her browser sends an edit against revision 12 with the unchanged prefix and suffix lengths and the new middle bytes. The service verifies the current role and head, applies the edit, updates the search postings and records revision 13. A reader watching the article receives an event identifying the space and page. Their view refreshes the header and requests the body of revision 13. A subsequent comment refreshes the discussion without another body fetch.

## Access and privacy

The HTTP adapter accepts an authenticated account from `http-server` only on a direct request to the Wiki host. A request forwarded through another app receives guest access. Actions derive identity from the sender. The service resolves registered account spellings, including long names and numbered suffixes, through Accounts when needed.

| Operation | Required access |
|---|---|
| Create a space | Any signed-in account. The creator becomes its fixed owner. |
| Read active pages, revisions, comments or attachment metadata | Any visitor in a public space, otherwise a member. |
| Watch a visible page | A signed-in account with read access. |
| View the member roster, comment on an active page or remove one's own comment | Reader or higher. |
| Publish, rename, move, attach images or restore an earlier revision | Editor or higher. Protected pages require admin access. |
| Moderate, protect, trash, recover, backfill search, change settings or view the audit log | Admin or owner. |
| Grant, change or revoke reader and editor roles | Admin or owner. |
| Grant, change or revoke an admin role | Owner only. |

Each space has its own access list. A role change can only affect roles below the acting user's level. Revocation removes restricted access on subsequent reads, including historical versions and notices. Making a space public also exposes the earlier revisions of active pages. Admins can inspect trash. Search and title resolution return active pages only.

**Members-only is an application access rule.** Replicated state and raw transactions can contain readable material. Public Files images can remain accessible after a visibility change. Trash, revocation or comment removal cannot recall copies that readers or other nodes already hold. Keep secrets and material requiring end-to-end confidentiality out of Wiki.

## Typed PQL

The query service publishes binary schema bytes at `GET /pql-schema`. `POST /pql` takes a compiled request and returns a binary response. The following document is source for a PQL compiler. The shipped view already has compiled plans and supplies the variable values at runtime.

```graphql
query ReadArticle($spaceId: Int!, $pageId: Int!, $sinceRevision: Int) {
  page(spaceId: $spaceId, pageId: $pageId, sinceRevision: $sinceRevision) {
    page { id title revision updatedBy }
    body
    commentCount
    attachments { id name author mime size cid }
  }
}
```

Selecting only `page { id title revision }` inside the article skips body, comment and attachment lookups. Omitting `sinceRevision` requests text when `body` is selected. Supplying the current revision makes `body` null and skips decompression. Only reuse a cached body after a successful read for the same account, space, page and revision. Permission failures return a null field with a PQL field error. Handle field errors before interpreting a null, drop inaccessible data and reopen an updated client on a schema mismatch.

Space, page, attachment, comment and revision IDs use unsigned 32-bit values. Page IDs are local to a space. Comment IDs and revisions are local to a page. Attachment IDs are global, but each read verifies the space and page association. Times are Unix seconds from the block clock.

### Query fields

In this table `S` means `spaceId`, `P` means `pageId`, and `offset?` means a zero-based offset defaulting to zero. Collections can stop early to bound work. Follow `more` and use `nextOffset` wherever provided, even for an empty result. Otherwise advance by the number returned. Restart paging after a live change that can reorder the collection.

| Field and arguments | Selectable result |
|---|---|
| `spaces(offset?)` | `user`, up to 64 visible `spaces` including the caller's role, `more`. A guest's user string is empty. |
| `space(S, offset?)` | `space`, `members`, up to 100 `pages` with metadata, `more` and `nextOffset`. Nonmembers see an empty roster. |
| `resolve(S, title)` | `page` or null. Case-insensitive title lookup includes former titles. |
| `search(S, offset?, query)` | Matching `pages`, `more` and `nextOffset`. Search covers title, aliases, tags and Markdown. |
| `related(S, P, offset?)` | Backlinks in `links`, immediate `children`, `more` and `nextOffset`. Checks up to 100 active page summaries, including aliases of the target. |
| `page(S, P, offset?, sinceRevision?)` | Current `page` metadata, optional `body`, `watching`, `attachments`, `commentCount`, `lastComment`, `comments` and `more`. The offset applies to comments, newest first, up to 30. `lastComment` is the last assigned ID. |
| `history(S, P, offset?)` | Up to 40 newest-first metadata rows in `history` and `more`. |
| `revision(S, P, revision)` | Historical `page` metadata, exact `body` or `patch { baseRevision prefix suffix data }` for a reader holding the previous revision. |
| `attachment(S, P, attachmentId)` | `id`, `name`, `mime`, `author`, `createdAt`, `size` and `cid`. CID is a 36-byte binary value for Files and empty for inline images. A legacy attachment can have unknown size reported as zero. |
| `media(S, P, attachmentId)` | Inline image bytes as `Vec<u8>`. The typed client receives a `Uint8Array`. Fetch public Files bytes through the plugin by uploader and CID. |
| `notices(offset?)` | Visible unread `count`, up to 50 recent `notices` with read status, `more`. |
| `badge` | Visible unread `count` and up to eight recent unread `notices` for Home. |
| `activity(S, offset?)` | Up to 50 newest-first audit records in `activity` and `more`. |
| `receipt(token)` | `id` of a recent successful creation by this account, or zero when absent. |
| `pulse` | Constant integer used to anchor the event subscription. |

## Typed actions

`wiki::apply(request: wiki_command::Command) -> u32` accepts one PSSZ enum value. The contract defines variant order and field types. The service returns the affected ID. A failed action aborts the entire transaction. A multi-action transaction can therefore write a Files object and publish its Wiki reference atomically.

The table uses the Rust field names in wire order. `S` stands for `space_id` and `P` for `page_id`. ID and size fields use `u32`. Flags are booleans. Names, roles and text are strings. `tags` is a vector of strings. `data` and `cid` are byte vectors.

| Variant | Fields | Effect |
|---|---|---|
| `CreateSpace` | `name, description, public, receipt` | Create a space and assign its owner. |
| `UpdateSpace` | `S, name, description, public` | Change settings and update visibility indexes. |
| `SetRole` | `S, account, role` | Set `reader`, `editor` or `admin`. Use `none` to revoke. |
| `Save` | `S, P, base_revision, title, parent_id, tags, summary, body, receipt` | Publish an `Edit`. Use zero for both page and base revision on creation. Parent zero denotes a root. |
| `Restore` | `S, P, base_revision, revision` | Copy historical text, title, tags, links and parent into a new head. Preserve current protection. |
| `Protect` | `S, P, base_revision, protected` | Change the edit restriction in a new revision. |
| `Trash`, `Undelete` | `S, P, base_revision` | Move to or recover from trash, creating a revision. |
| `Watch` | `S, P, watching` | Subscribe or unsubscribe the sender. |
| `Comment` | `S, P, body` | Post plain comment text. |
| `RemoveComment` | `S, P, comment_id` | Remove a visible message from the active discussion. |
| `MarkRead` | `notice_id` | Acknowledge one notice or use zero to mark all through the latest ID. |
| `Attach` | `S, P, name, mime, data, receipt` | Store a small binary image in Wiki. |
| `AttachFile` | `S, P, name, mime, cid, size, receipt` | Reference a public raw Files object. Requires a public space. |
| `Backfill` | `S, P` | Index one uncovered page from a previous deployment. Safe to repeat. |

The editor uses `apply_page(request: Command, draft: String)` for saves and restores. This supplies the complete draft to Civility inside the client, including content omitted from the compressed edit. The plugin sends only the typed command to the service. Other changes use `apply(request: Command, file: Vec<u8>)`. Only `AttachFile` takes bytes in the separate `file` parameter. The plugin uses the signed-in account and checks the session around asynchronous operations. For new spaces, pages and attachments the browser generates a random 16-byte receipt token encoded in hex. The service retains the last 16 nonempty tokens and assigned IDs per account and rejects a duplicate in this window. The plugin resolves the assigned ID using `receipt` because the host returns a transaction ID. For an ambiguous submission, check the receipt and the current listing before retrying.

### Editing without lost updates

`Edit` holds `prefix: u16`, `suffix: u16`, `deflated: bool` and `data: Vec<u8>`. The counts refer to bytes retained at each end of the previous UTF-8 Markdown. The middle bytes can be raw or a single raw DEFLATE stream. For instance, changing `cat` to `cot` keeps one byte at each end and sends the middle byte `o`. Zero counts replace the whole document. An edit can split a multibyte character as long as the result is valid UTF-8.

The browser computes a common prefix and suffix. It attempts compression for a changed middle of at least 80 bytes, keeping it only if smaller. The native service checks access and `base_revision`, reconstructs the authorized base and applies bounded decompression. Overlapping retained bytes, incomplete streams, trailing compressed data, oversized output and invalid UTF-8 are rejected. The service independently encodes the resulting revision for storage. On a stale revision, preserve the draft, load the new head and require review before submitting a new edit.

A parent must belong to the same space. Wiki rejects cycles and requires moving or trashing active children before trashing their parent. A restored page whose old parent is unavailable becomes a root. Former titles remain reserved, including those of trashed pages.

## Storage and retrieval

### Revision bodies

Each revision has immutable payload bytes. Revisions 1, 9, 17 and so on are independent checkpoints or direct references to them. Intermediate revisions can reuse the previous body. The codec stores a splice when more than four bytes are retained, which covers the two 16-bit counts. Raw DEFLATE is attempted for fragments of 80 bytes or more and kept only when smaller.

| First byte | Remaining bytes |
|---|---|
| `0` or `1` | Complete raw or deflated body. |
| `2` or `3` | Little-endian prefix and suffix lengths followed by the raw or deflated changed middle. |
| `4` | Little-endian page ID and revision of a full checkpoint in this space. |
| `6` | Empty. The previous text is unchanged. |

For candidate rows of at least 96 bytes, the codec can reuse a checkpoint indexed by the SHA-256 digest of the original text in the same space. It verifies the referenced content before reuse. References point directly to independent rows. Reconstruction visits at most eight revisions plus one direct checkpoint lookup. The `bytes` and `storedBytes` fields measure source and encoded payload only. Storage keys, metadata, indexes, notifications and transaction history add overhead.

### Search and directories

The `x2` inverted index stores sets of page IDs for one-, two- and three-byte sequences of lowercased UTF-8. A block covers 64 page IDs. Sparse shards hold presence masks and compact bitmaps. Identical bitmaps can share a representation. A revision updates only changed shards in its own transaction. Renames preserve redirect matches and trash removes active postings.

Search intersects up to eight sampled postings per block. It then verifies the exact lowercase substring and current page visibility. Hash collisions can add candidates but cannot create a reported match. One call checks up to 32 blocks and at most 12 candidates. The cursor advances by examined page IDs. A frequent term can require multiple calls. Directory pages and title lookups have their own indexes. Backlink lookup reads active summaries and their outgoing links.

### Images and Files

The browser resizes and re-encodes JPEG, PNG or WebP input. The attachment is published independently from the Markdown edit that inserts its reference. Discarding a draft can leave an attachment available to historical revisions.

- **Members-only uploads** use `Attach`. The service checks the MIME allowlist, binary signature and length. Each attachment has a separate authorized ID. Inline objects with identical bytes share a digest-keyed blob. A lookup starts with an authorized page and attachment ID.
- **Public uploads** use `AttachFile` through the `ipfs.apps` binding. After confirmation the plugin checks for the same CID at `images/<SHA-256 hex>` in the uploader's Wiki app folder. An existing match can be reused. For a new object, the plugin requests an 8 MiB app-folder grant if no grant exists. The Files app controls approval and quota. The plugin stages the folder write and Wiki action in the same transaction. The CID is a 36-byte raw CIDv1 with a SHA-256 digest. Wiki records the identity and metadata. The SDK's Files tier keeps the content on-chain, replicated by nodes. This saves duplicate object storage while retaining the network cost of the initial upload.
- **Reading a Files image** uses the uploader's account and the digest-derived path. The plugin verifies the returned bytes against the CID and the view checks the expected size. A direct service caller can reference a syntactically valid CID without ensuring availability. Removing the object in Files can break a reference. Public images should be treated as published even if the space later restricts readers.

## Live updates and notices

The contract-2 plugin follows one `pulse` stream per signed-in session. Guest views use snapshots. A web-view selection carries a nine-byte local header with a scope byte and two little-endian IDs. This header chooses wakeups only. The plugin forwards the compiled PQL request to the service, which checks access independently.

Event 0 carries an eight-byte payload with the space and page IDs. Page zero refreshes the space, including older notices affected by access or visibility changes. Events for restricted spaces target members, including a newly removed account for the revocation event. Restricting a public space also wakes previous public views. Event 1 wakes only affected inboxes. Reconnecting refreshes selections to cover missed events.

For the main article view, a live header selection asks for metadata, comments, watch state and attachment metadata. The bridge loads text once for the indicated revision and combines it only with the corresponding header. Identical binary responses skip redraws. Changes to a discussion can update the header without retransmitting the article. The view drops its text cache on cancellation or failed access. For a consecutive revision, the reader requests a typed binary patch. The service reads the immutable row and inflates only the inserted fragment for a delta. It returns the retained UTF-8 prefix and suffix lengths and the new bytes. A base revision of zero and two zero lengths mean a complete replacement. A missed revision triggers an exact snapshot read. The client checks the base, output length and UTF-8 before display. This design still transfers selected metadata on a refresh.

The creator automatically watches a page. Watchers and newly mentioned members can receive notices. Mention and watch overlap produces one notice, and the actor is excluded. New grants can also notify the account. Inbox and read state reside in Wiki. Home controls device notifications. Badge notices use generic wording and a deep link, omitting article title, text and actor.

## Capacity and upgrades

Lengths below are UTF-8 bytes for text and raw bytes for images.

| Resource | Limit |
|---|---|
| Space name, description and roster | 80 bytes, 500 bytes and 128 members including the owner |
| Title, summary and reconstructed article | 140 bytes, 240 bytes and 48 KiB |
| Tags | 12 per page, 36 bytes each |
| Outgoing links, redirects and parent traversal | 64 distinct linked titles per revision, 24 redirects per page and 64 ancestor checks on a move |
| Search | 160 bytes after trimming and lowercasing |
| Active comments | 4,096 per page, 2 KiB each |
| Watchers and mention processing | 128 watchers per page, up to 16 distinct mention names per text |
| Images | 64 attachments per page, 120 bytes per filename |
| Encoded image sizes | Service limits of 64 KiB inline and 1 MiB per Files reference. The browser targets at most 60 KiB inline and 480 KiB through Files. |
| Inbox | Last 200 notices per account, including currently hidden entries |

Upgrade the action service, query service, plugin, prepared plans and web view together. Clients built for the previous string-based API need the updated package. Preserve the PSSZ record layouts and existing key names. Retain old body decoders and the fallback for legacy inline images. Older pages without `x2` coverage receive bounded exact searches until an edit or admin `Backfill` adds them to the index. Run the operation once per legacy page to avoid leaving broad scans on upgraded spaces.

Before rollout, test on a copy of existing state. Verify earlier revisions and attachments, role changes, public visibility transitions, search before and after backfill, and the uploader's Files grant. Confirm capacity and backup arrangements for both Wiki state and public files. The [project guide](../README.md) covers build, schema regeneration and local acceptance tests.
