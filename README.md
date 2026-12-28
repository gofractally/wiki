# Wiki for PsiDE

Wiki is a shared Markdown knowledge base for Psi Home. It uses the active Psi account, signed actions, two Rust services, a contract-2 client plugin and a responsive web view. Each space has its own owner and access list.

## How the data moves

Wiki uses compiled PQL for all application reads. [The named selections](tools/selections.mjs) define the fields and arguments. The [web view](site/selections.js) binds values with the SDK's typed runtime. [The plugin](rust/wiki-client-plugin/src/lib.rs) forwards those bytes to the query service and returns the stamped PSSZ answer. No client-side schema fetch or JSON parsing is needed for these results.

One authenticated event stream wakes affected live queries. Each article view listens for metadata, comments and attachment references. It fetches text on first display, applies byte splices for consecutive revisions, discards superseded results and clears its cache on access loss. After a gap it requests a fresh snapshot. A new comment does not download the article again. The [command contract](rust/wiki-command/src/lib.rs) is shared by the service and plugin. Small edits send changed bytes and two offsets, checked against a base revision. Public image uploads use Files in the same transaction as the attachment record.

- [Service and permission reference](docs/Service.md) covers typed reads, action variants, search, storage, limits and the upgrade path.
- [Wire format and interoperability tests](docs/Wire.md) follows a browser-generated edit through native decoding and persistence.
- [Performance measurements](docs/Benchmarks.md) compare packed bytes, storage and search work, with repeatable 4,096 and 32,768 page workloads.

## Open it

1. In PsiDE choose **Open from GitHub** and select [gofractally/wiki](https://github.com/gofractally/wiki) or open the folder containing `app.toml` and `pside.lock`.
2. Choose **Build** and **Tests → Run all**. For interactive use install the verified release on a development network with Home, Supervisor, Common API, Civility, Veil and Files.
3. Sign in to Home with a development account. Choose **Create space**, name it and select **Members only** or **Everyone**. Start with a blank page or choose a template.
4. Open **Space settings** to add an existing Psi account. Enter the name with or without an @ sign. Grant a role and select **Add**. Other members open Wiki in their own Home session on the same network.

The editor’s static preview and a local copy of `index.html` cannot provide the supervisor, signed sessions or live streams. Use Home for interactive testing. If `@wiki` already belongs to a different app on a test network, use a fresh development network. A deployment under another name also requires changing service and plugin identities and rebuilding the schemas.

## Everyday use

- **Find and organize.** Search titles, former titles, tags and page text with **⌘K** or **Ctrl K** outside the writing field. Follow the sidebar tree or choose **Pages** for an alphabetical list. Select a parent in the editor to move a page. Long lists and searches have continuation controls.
- **Write.** Press **E** on an editable page. Type `[[` for suggestions, `[[Title]]` for a page or `[[Title|short name]]` for a label. Select an unresolved link to create its destination. Former titles stay reserved as redirects. Add comma-separated tags and an edit summary. **⌘S** or **Ctrl S** publishes.
- **Drafts and conflicts.** Unsaved work is kept per account, space and page in this tab’s session storage. An unpublished draft resumes the next time you create a page in that space. Signing out does not erase this device’s drafts. Closing the tab can clear them. Use **Discard draft** to remove one. If the server revision changes, review the comparison, continue with your draft, incorporate the other writer's changes and save. The service rechecks the revision. There is no automatic merge.
- **Media and portability.** Use **Import Markdown** on a new page. Once published, use **Edit → Attach image** for PNG, JPEG or WebP. Wiki stores a resized copy and inserts a reference. Images remain with the page’s history. Remote images are links so the reader chooses when to contact another server. **Page options → Download Markdown** exports the current text. Local image references still require the original space. Print includes the rendered page.
- **Discuss and follow.** Choose **Discussion** to comment and mention a member using `@account`. Use the bell to watch or mute a page. Authors automatically watch new pages. Notifications and read status belong to your account. Home gets a count and generic notice links. Device alerts depend on Home. Stars are bookmarks on this device. Guest views use snapshots, with a refresh control. Sign in for live changes.
- **Moderate.** Protect a page from editing, moderate comments or move a page to **Trash** through the page controls. Move any active children first. Restoring a revision creates another revision and preserves protection. The admin activity log records changes. Only the owner can grant or revoke admin access.

## Access and storage

**Members only** restricts Wiki responses. The chain itself can retain readable transaction data and historical versions. Do not publish private keys, passwords or data requiring end-to-end confidentiality. Changing a space to public exposes earlier versions of active pages too. The public guest view is read-only. Web inputs are untrusted and write access is enforced again in Rust.

A space supports 128 members. Each page supports 48 KiB of UTF-8 Markdown, 64 attached images, 128 watchers and 4,096 active comments. Each inbox retains the last 200 notices. A read needs at most eight body rows plus one direct reference to an existing checkpoint. Unchanged text can cost a single payload byte between checkpoints. A search uses space-local posting lists and verifies the exact match against the current authorized article. Broad matches still require many reads.

### Images and Files

- **Members only** uses inline compressed raster images. The browser targets 60 KiB and the service accepts up to 64 KiB. Duplicate bytes share one blob. Each attachment is authorized separately. The image stays in Wiki and is never uploaded to the public Files folder by this flow.
- **Everyone** uses the signed-in uploader’s Files app folder. The browser targets 480 KiB per image. On the first new upload Files asks for a quota of 8 MiB, which the uploader can adjust. Grant only what you want to allocate. The Files tier used here replicates bytes on the chain. The binary CID identifies the content. Reattaching an identical image from the same account reuses it.
- The uploader must retain the object in Files. A fresh read reports an unavailable image if it has been removed or changed. Reattaching the same encoded bytes from the same account can restore the object. Restricting a previously public space does not remove its public uploads. Read [the data visibility notes](docs/Service.md#access-and-privacy) before publishing.

## Build and verify

The source has no frontend install or build hook. PsiDE supplies the locked Rust libraries and SDK. Fonts, icons and the Markdown lexer are vendored with licenses. The release ZIP includes a complete `source/` tree. Use **Verify release** in PsiDE to compare a release with a clean rebuild.

Use the [PsiSDK preview](https://github.com/gofractally/psisdk/releases/tag/v0.2.0-preview) with the units profile matching `pside.lock`. Run these commands from the project root with a fresh output directory outside it.

```sh
psidk deps check .
psidk build . --clean --profile release --out ../wiki-build
psidk verify ../wiki-build
psidk test .
```

## Personal filters

The editor sends the complete text and metadata to Wiki’s client plugin for one check when publishing or restoring a revision. Only a compressed edit or revision reference goes into the service action. Space descriptions and comments are checked before submission too. Choose **Reconsider** to keep editing or **Publish anyway** to continue. Readers still use their own policies.

Civility compares local model scores with three example filters. **Some** means the stricter example could filter the draft, **many** includes the standard thresholds, and **most** includes a more permissive setting. These estimates use no recipient data. A personal rule can also trigger a warning. If the classifier is unavailable, the web view gives an advisory and the command can still continue. The confirmation expires after one minute and applies only to the current draft and account. **Learn more** opens Civility in Home.

Reading applies Civility to page text, discussions, titles, search results and comparisons. Public pages and public comments support report links. Restricted or deleted pages never attach a public link. Choosing remote review in Civility can send text to that provider. These controls apply to clients. They do not censor service state.

Wiki requires Veil approval for both inline and Files attachments. Reader images stay hidden until the local model clears them. Install the matching platform assets including `/common/civility.js`, `/common/civility.css`, `/common/veil.js`, the workers and their models.

## Test

**Tests → Run all** runs the offline tests from this checkout. The workspace suite covers routes, navigation, permission-aware controls, Markdown, editing, diffs, validation and subscription lifetimes. The additional tests are independent.

```sh
# Node 22 or later
node --test tests/bridge.test.mjs tests/commands.test.mjs

# A local psibase checkout with external/psio and cached dependencies
WIKI_VECTORS="$(node tests/commands.mjs --vectors)" bash tests/native-core/run.sh /path/to/psibase
bash tests/native-core/run.sh /path/to/psibase --benchmark

# playwright-core and matching Chromium and WebKit browser installations
node --test tests/writing.browser.cjs

# Full development chain acceptance on macOS with Chrome and playwright-core
node tests/lab.mjs
```

For the optional lab, set `PSIDK_HOME` to the SDK installation and `PSIDE_RESOURCES` to an app.toml-compatible PsiDE desktop Resources directory. For browser checks, install `playwright-core` outside the project and point `NODE_PATH` at its containing `node_modules` directory. The full test uses the trusted native PsiDE runtime, Apple's OpenSSL executable and a new temporary directory. It builds twice, boots the private TestUsers network, deploys locally, signs in with temporary identities, exercises both services and Home, then stops and removes the test network. It never needs an existing wallet. Allow several minutes. The lower-level `tests/chain.mjs` and `tests/home.mjs` also accept a running, disposable PsiDE `chain.json` descriptor. Those scripts create test accounts and content that persist until that network is removed.

## Keeping PQL plans in sync

The release includes all the generated plans. Run the following when editing the schema or named selections. The native test exports the same service schema served at `/pql-schema`. The generator uses the SDK locked in `pside.lock`. Review and include both the generated modules and the schema in the release. The regular tests check for drift.

```sh
WIKI_SCHEMA_OUT=tools/schema.bin bash tests/native-core/run.sh /path/to/psibase
PSIDK_HOME=/path/to/installed-sdk node tools/prepare.mjs
PSIDK_HOME=/path/to/installed-sdk node tools/prepare.mjs --check
```

## Maintenance

- `site/app.js` coordinates the active session, navigation, editor and commands. `model.js` contains pure view policies and subscription lifetimes. `views.js` builds the surrounding interface with escaped values. `writing.js` uses a token-based Markdown renderer that constructs allowed DOM nodes. `media.js` bounds uploads and image fetch concurrency.
- `rust/wiki` implements state, authorization, indexes, revisions and transactions. `rust/r-wiki` provides read-only PQL. `rust/wiki-client-plugin` owns the live event stream, signed transaction requests and Home badges. `site/bridge.js` binds the active session. The web view has no wallet key, independent login database or direct transaction endpoint.
- Preserve the storage format and existing service names when upgrading an installation. Review performance under the intended workload, storage funding, backup and restore arrangements, and the network’s data visibility before production use.

The typed PQL runtime comes from the pinned SDK under [its license](site/pql/LICENSE.txt). Other third-party notices are in `site/Lucide-license.txt`, `site/Manrope-license.txt` and the license header of `site/vendor/marked.js`.
