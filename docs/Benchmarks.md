# Benchmarks for Wiki

The [standard run](benchmark.json) and [larger run](benchmark-large.json) measure the Wiki Rust service with an instrumented in-memory store. They exercise the production command format, write logic, codec, access checks and search index. They use synthetic accounts and a repeatable corpus of generated field notes, with a mix of common phrases, Unicode and varying measurements.

## Reproduce the measurements

Use a local Psibase checkout matching the SDK, with `external/psio` initialized and the Rust dependencies in the offline Cargo cache. Run from the Wiki project root. The harness creates a temporary Cargo project and prints a JSON report to stdout.

```sh
bash tests/native-core/run.sh /path/to/psibase --benchmark

WIKI_BENCH_PAGES=32768 WIKI_BENCH_EDITORS=32 \
  bash tests/native-core/run.sh /path/to/psibase --benchmark
```

The defaults are 4,096 pages and eight editors. The supported ranges are 128–100,000 pages and 2–32 editors. These runs used Rust 1.100.0 in release mode on an Apple M5 Max running macOS. Rerun on the target hardware. Time measurements vary with the machine, compiler, compression backend and other work running at the same time.

## Application payloads

Sizes below are in bytes. Both versions use the PSSZ codec to pack the single action argument. The older argument is a JSON string and the new one is a typed command. Measurements exclude signatures, transaction headers, HTTP framing, consensus messages and any transport compression.

| Workload | Previous argument bytes | New argument bytes | Reduction |
|---|---:|---:|---:|
| Change one byte in the 5,440-byte Orbit example | 5,710 | 87 | 98.5% |
| 128 one-byte edits in different places on a 1,513-byte page | 215,444 | 8,960 | 95.8% |
| Attach the bundled 8,386-byte PNG | 11,326 | 8,472 | 25.2% |

The Orbit edit changes `café` to `cafè`. Matching metadata includes a title, three submitted tags, a revision guard and an edit summary. The old JSON object uses the default root parent and has no creation receipt. Its 5,702 UTF-8 bytes become 5,710 bytes after packing. The new typed argument includes the root parent explicitly. The unchanged prefix and suffix let the sender supply one replacement byte. Replacing a whole page still requires sending the new text, compressed when beneficial.

In the native run the first Orbit revision occupied 150 payload bytes. An identical second page used a nine-byte reference to the first snapshot. Editing the first page required six more revision payload bytes. The test reads both pages after the edit. Two authorized attachments of the same PNG shared a single blob and retained separate page references. Upload arguments still carried the bytes for each inline attachment.

## Search and service state

The rare phrase occurs in the body of the final page only. The reference scan reads each page by ID directly with no pagination. The indexed path checks current space access on each batch and verifies a candidate against the original text. Each search continues to completion, including empty batches.

| Measurement | 4,096 pages | 32,768 pages |
|---|---:|---:|
| Original Markdown bytes | 6,063,966 | 48,542,010 |
| Service keys plus values in bytes | 4,377,087 | 35,340,847 |
| Search keys plus values, included above | 991,594 | 7,966,846 |
| Rare phrase, body rows read with index | 1 | 1 |
| Rare phrase, body rows read by reference scan | 4,096 | 32,768 |
| Rare phrase, indexed batches | 2 | 16 |
| Rare phrase, indexed lookup time | 50 µs | 588 µs |
| Rare phrase, reference scan time | 40,263 µs | 308,659 µs |
| Phrase in every body, indexed batches | 342 | 2,731 |

The rare query particularly favors the index. A phrase in every article still needs every body and pagination. Short phrases, common grams, highly varied text and unindexed legacy records can all increase verification work. The timings include the Rust search and map reads. Browser rendering, PQL encoding, network round trips, VM execution and block production are outside these measurements.

State sizes count the lengths of the actual key strings and values in the store. The totals include the search index, receipts, audit records, watchers, history and other metadata. They exclude service prefixes, database structures, historical transactions, node replication and filesystem overhead. For example, the 128 edits grew the 4,096-page map by 32,418 bytes. Of that growth 8,328 bytes were revision payloads, 13,972 bytes were page and history metadata, and 96 bytes were net search growth. The index updated 524 rows across those edits.

## Concurrent saves and maximum-size articles

Each editor thread reads the same initial version. A barrier releases the writers together and a mutex serializes commits in chain order. In the 32-editor run one submission succeeded immediately. The service rejected the 31 stale submissions before any write. The harness simulated review by rereading and explicitly appending each independent contribution to the newest text. Revision 33 contained every addition exactly once. The eight-editor run finished at revision 9. The test measures revision safety under contention. It does not simulate a network of validators or automate merging in the app.

The stress test alternates 32 low-redundancy 48 KiB article replacements with 32 single-byte changes. It reconstructs each revision and verifies a search near the changed byte. In the standard run the small edits used 68 argument bytes each and changed at most four search rows. Replacements used 30,936–31,179 argument bytes and changed at most 74 search rows. The 95th percentile times were 684 µs for edits and 1,437 µs for replacements, including client-side splice construction, encoding, decoding and service execution.

For real signed transactions, PQL and Home sessions, run [the local network suite](../tests/lab.mjs) as described in the [project guide](../README.md). Before choosing production capacity, benchmark representative content, the installed VM, the actual chain's resource costs and live subscriber counts.
