//! Offline native workload. Uses the real typed action codec and service
//! modules with an instrumented in-memory database and serialized commits.
//! Run from the Wiki project root with
//! bash tests/native-core/run.sh /path/to/psibase --benchmark
#![allow(dead_code)]
mod codec;
mod index;
mod model;
mod store;
mod write;

use flate2::{write::DeflateEncoder, Compression};
use serde_json::{json, Value};
use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    io::Write,
    sync::{Barrier, Mutex},
    time::Instant,
};
use store::Store;
use wiki_command::{Command, Edit};

const OWNER: &str = "alice";
const RARE: &str = "littoral phytoplankton";
const COMMON: &str = "calibration notes";

#[derive(Default)]
struct Db {
    rows: RefCell<BTreeMap<String, Vec<u8>>>,
    reads: Cell<usize>,
    bytes_read: Cell<usize>,
    body_rows: Cell<usize>,
    writes: Cell<usize>,
    index_writes: Cell<usize>,
}

impl Store for Db {
    fn get(&self, key: &str) -> Option<Vec<u8>> {
        let rows = self.rows.borrow();
        self.reads.set(self.reads.get() + 1);
        self.body_rows
            .set(self.body_rows.get() + usize::from(key.starts_with("b/")));
        let data = rows.get(key)?;
        self.bytes_read.set(self.bytes_read.get() + data.len());
        Some(data.clone())
    }
    fn put(&self, key: &str, bytes: &[u8]) {
        self.writes.set(self.writes.get() + 1);
        self.index_writes
            .set(self.index_writes.get() + usize::from(key.starts_with("x2/")));
        self.rows.borrow_mut().insert(key.into(), bytes.to_vec());
    }
    fn remove(&self, key: &str) {
        self.writes.set(self.writes.get() + 1);
        self.index_writes
            .set(self.index_writes.get() + usize::from(key.starts_with("x2/")));
        self.rows.borrow_mut().remove(key);
    }
    fn canonical(&self, name: &str) -> Option<String> {
        Some(name.into()) // Synthetic accounts registered by this harness.
    }
}

impl Db {
    fn commit(&self, user: &str, command: Command) -> store::Result<(u32, usize)> {
        // Encode and decode the same typed arguments passed to wiki::apply.
        let data = psio::to_pssz(&(command,));
        let (command,): (Command,) = psio::from_pssz(&data).unwrap();
        let writes = self.writes.get();
        let result = write::execute(self, user, 1_800_000_000, command);
        // Only stale edits may fail here. Verify they fail before any write.
        if result.is_err() {
            assert_eq!(self.writes.get(), writes);
        }
        Ok((result?.id, data.len()))
    }

    fn sizes(&self) -> Value {
        let rows = self.rows.borrow();
        let size = |prefix: &str| -> usize {
            rows.iter()
                .filter(|(k, _)| k.starts_with(prefix))
                .map(|(k, v)| k.len() + v.len())
                .sum()
        };
        json!({
            "keyAndValueBytes": size(""),
            "rows": rows.len(),
            "searchKeyAndValueBytes": size("x2/"),
            "revisionKeyAndValueBytes": size("b/"),
            "pageAndHistoryMetadataBytes": size("p/") + size("v/")
        })
    }
}

fn config(name: &str, default: u32, min: u32, max: u32) -> u32 {
    let n = std::env::var(name)
        .map(|n| n.parse().expect("expected an integer"))
        .unwrap_or(default);
    assert!((min..=max).contains(&n), "{name} must be in {min}..={max}");
    n
}

fn document(id: u32, total: u32) -> String {
    // Deterministic generated Markdown with varying vocabulary and numbers.
    let mut seed = id;
    let mut number = || {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        seed >> 8
    };
    let sites = [
        "estuary", "trench", "reef", "shore", "inlet", "lagoon", "marsh", "delta",
    ];
    let sensors = [
        "suspended solids",
        "dissolved oxygen",
        "conductivity",
        "turbidity",
        "current speed",
        "temperature",
        "acidity",
        "sediment",
    ];
    let mut text = format!("## Station {id}\n\n{COMMON} for the winter survey.\n\n");
    for n in 0..24 {
        let site = sites[number() as usize % sites.len()];
        let sensor = sensors[number() as usize % sensors.len()];
        text.push_str(&format!(
            "- Reading {n} at the {site} → {sensor} sample {} / {}\n",
            number() % 999,
            number() % 999
        ));
    }
    if id == total {
        text.push_str(RARE);
    }
    text
}

fn save(pid: u32, base: u32, title: &str, old: &str, new: &str) -> Command {
    let mut body = Edit::between(old, new);
    if body.data.len() >= 80 {
        let mut encoder = DeflateEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(&body.data).unwrap();
        let compressed = encoder.finish().unwrap();
        if compressed.len() < body.data.len() {
            body.data = compressed;
            body.deflated = true;
        }
    }
    Command::Save {
        space_id: 1,
        page_id: pid,
        base_revision: base,
        title: title.into(),
        parent_id: 0,
        tags: vec!["Survey".into()],
        summary: "Review".into(),
        body,
        receipt: if pid == 0 {
            format!("new-{title}").replace(' ', "-")
        } else {
            String::new()
        },
    }
}

fn populate(db: &Db, total: u32) -> Value {
    db.commit(
        OWNER,
        Command::CreateSpace {
            name: "Field notes".into(),
            description: String::new(),
            public: false,
            receipt: "setup".into(),
        },
    )
    .unwrap();
    let start = Instant::now();
    let mut input = 0;
    let mut payload = 0;
    for id in 1..=total {
        let body = document(id, total);
        input += body.len();
        let command = save(0, 0, &format!("Station {id}"), "", &body);
        let (saved, bytes) = db.commit(OWNER, command).unwrap();
        assert_eq!(saved, id);
        payload += bytes;
    }
    json!({
        "pages": total, "markdownBytes": input, "encodedSaveArgsBytes": payload,
        "elapsedMs": start.elapsed().as_millis() as u64, "state": db.sizes()
    })
}

fn search(db: &Db, query: &str, total: u32, indexed: bool, expected: usize) -> Value {
    db.reads.set(0);
    db.bytes_read.set(0);
    db.body_rows.set(0);
    let start = Instant::now();
    let mut ids = Vec::new();
    let mut batches = 0;
    if indexed {
        let mut cursor = 0;
        loop {
            batches += 1;
            let _ = model::space(db, 1, OWNER).unwrap();
            let (pages, more, next) = index::search(db, 1, query, cursor).unwrap();
            ids.extend(pages.into_iter().map(|p| p.id));
            if !more {
                break;
            }
            assert!(next > cursor);
            cursor = next;
        }
    } else {
        // Exact linear reference with no pagination or per-row directory
        // lookup. This intentionally favors the scan as a baseline.
        let (_, access) = model::space(db, 1, OWNER).unwrap();
        for id in 1..=total {
            let p = model::page(db, 1, id, access).unwrap();
            if p.title.to_lowercase().contains(query)
                || p.tags
                    .iter()
                    .chain(&p.aliases)
                    .any(|s| s.to_lowercase().contains(query))
                || codec::body(db, 1, id, p.revision)
                    .unwrap()
                    .to_lowercase()
                    .contains(query)
            {
                ids.push(id);
            }
        }
        batches = 1;
    }
    let micros = start.elapsed().as_micros() as u64;
    assert_eq!(ids.len(), expected);
    if expected == 1 {
        assert_eq!(ids[0], total);
    }
    json!({
        "hits": ids.len(), "batches": batches, "elapsedUs": micros,
        "lookups": db.reads.get(), "valuesReadBytes": db.bytes_read.get(),
        "bodyRowsRead": db.body_rows.get()
    })
}

fn revisions(db: &Db, total: u32) -> Value {
    let before = db.sizes();
    let edits = 128;
    let mut text = document(1, total);
    let mut args = 0;
    let mut prior = 0;
    let mut stored = 0;
    let mut full_text = 0;
    db.index_writes.set(0);
    let start = Instant::now();
    for base in 1..=edits {
        let mut bytes = text.as_bytes().to_vec();
        let digits: Vec<_> = bytes
            .iter()
            .enumerate()
            .filter(|(i, b)| *i > 80 && b.is_ascii_digit())
            .map(|(i, _)| i)
            .collect();
        let i = digits[base as usize * 19 % digits.len()];
        bytes[i] = b'0' + (bytes[i] - b'0' + 1) % 10;
        let next = String::from_utf8(bytes).unwrap();
        let command = save(1, base, "Station 1", &text, &next);
        full_text += next.len();
        // Compare the old and new arguments before transaction framing.
        let old = json!({"op":"save","spaceId":1,"pageId":1,"baseRevision":base,
            "title":"Station 1","parentId":0,"tags":["Survey"],"summary":"Review","body":next});
        prior += psio::to_pssz(&(old.to_string(),)).len();
        args += db.commit(OWNER, command).unwrap().1;
        stored += model::page(db, 1, 1, model::OWNER).unwrap().stored_bytes;
        text = next;
    }
    let ms = start.elapsed().as_millis() as u64;
    assert_eq!(codec::body(db, 1, 1, edits + 1).unwrap(), text);
    let after = db.sizes();
    let change = |field: &str| after[field].as_i64().unwrap() - before[field].as_i64().unwrap();
    json!({
        "edits": edits, "elapsedMs": ms, "markdownBytesAcrossEdits": full_text,
        "priorJsonArgsBytes": prior, "typedSpliceArgsBytes": args, "revisionPayloadBytes": stored,
        "indexWrites": db.index_writes.get(), "growthKeyAndValueBytes": change("keyAndValueBytes"),
        "indexGrowthKeyAndValueBytes": change("searchKeyAndValueBytes"),
        "historyMetadataGrowthBytes": change("pageAndHistoryMetadataBytes")
    })
}

fn contention(db: Db, editors: u32) -> Value {
    for n in 0..editors {
        db.commit(
            OWNER,
            Command::SetRole {
                space_id: 1,
                account: format!("editor{n}"),
                role: "editor".into(),
            },
        )
        .unwrap();
    }
    let db = Mutex::new(db);
    let ready = Barrier::new(editors as usize);
    // Every worker reads the same committed version before the barrier.
    // Only the commit section is serialized, like ordered chain execution.
    let prepare = |n: u32| {
        let (p, text) = {
            let db = db.lock().unwrap();
            let who = format!("editor{n}");
            let (_, role) = model::space(&*db, 1, &who).unwrap();
            let p = model::page(&*db, 1, 2, role).unwrap();
            let text = codec::body(&*db, 1, 2, p.revision).unwrap();
            (p, text)
        };
        let next = format!("{text}\nReview by editor {n}.\n");
        save(2, p.revision, &p.title, &text, &next)
    };
    let start = Instant::now();
    let outcomes = std::thread::scope(|scope| {
        let mut tasks = Vec::new();
        for n in 0..editors {
            let (db, ready, prepare) = (&db, &ready, &prepare);
            tasks.push(scope.spawn(move || {
                let command = prepare(n);
                ready.wait();
                let result = db.lock().unwrap().commit(&format!("editor{n}"), command);
                match result {
                    Ok(_) => None,
                    Err(error) if error.contains("Revision conflict") => Some(n),
                    Err(error) => panic!("unexpected failure: {error}"),
                }
            }));
        }
        tasks
            .into_iter()
            .filter_map(|t| t.join().unwrap())
            .collect::<Vec<_>>()
    });
    let contested = start.elapsed().as_micros() as u64;
    assert_eq!(outcomes.len(), editors as usize - 1);
    // Simulate each editor reviewing the new text and explicitly resubmitting
    // their non-overlapping addition. There is no implicit last-writer-wins.
    let retry = Instant::now();
    for &n in &outcomes {
        let command = prepare(n);
        db.lock()
            .unwrap()
            .commit(&format!("editor{n}"), command)
            .unwrap();
    }
    let retry_us = retry.elapsed().as_micros() as u64;
    let db = db.into_inner().unwrap();
    let p = model::page(&db, 1, 2, model::OWNER).unwrap();
    assert_eq!(p.revision, 1 + editors);
    let current = codec::body(&db, 1, 2, p.revision).unwrap();
    for n in 0..editors {
        assert_eq!(
            current.matches(&format!("Review by editor {n}.")).count(),
            1
        );
    }
    json!({
        "threads": editors, "committedFirstTry": 1, "conflicts": outcomes.len(),
        "committedAfterReview": outcomes.len(), "finalRevision": p.revision,
        "allEditsPresentOnce": true, "contestedElapsedUs": contested, "retryElapsedUs": retry_us
    })
}

fn large_pages() -> Value {
    // Low-redundancy ASCII stresses both the index and DEFLATE at the
    // 48 KiB body limit. The varying alphabet also forces posting removals.
    let db = Db::default();
    db.commit(
        OWNER,
        Command::CreateSpace {
            name: "Large pages".into(),
            description: String::new(),
            public: false,
            receipt: "large".into(),
        },
    )
    .unwrap();
    let mut seed: u32 = 37;
    let mut generate = |start: u8| {
        (0..model::MAX_BODY)
            .map(|_| {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                (start + ((seed >> 16) % 31) as u8) as char
            })
            .collect::<String>()
    };
    let mut old = String::new();
    let mut replacements = Vec::new();
    let mut splices = Vec::new();
    for base in 0..64 {
        let mut next;
        if base % 2 == 0 {
            next = generate(if base % 4 == 0 { 33 } else { 94 });
        } else {
            next = old.clone();
            next.replace_range(15000..15001, "Q");
        }
        db.index_writes.set(0);
        let start = Instant::now();
        let command = save(u32::from(base > 0), base, "Maximum", &old, &next);
        let (_, size) = db.commit(OWNER, command).unwrap();
        let micros = start.elapsed().as_micros() as u64;
        let samples = if base % 2 == 0 {
            &mut replacements
        } else {
            &mut splices
        };
        samples.push((micros, size, db.index_writes.get()));
        assert_eq!(codec::body(&db, 1, 1, base + 1).unwrap(), next);
        assert_eq!(
            index::search(&db, 1, &next[14997..15008], 0)
                .unwrap()
                .0
                .len(),
            1
        );
        old = next;
    }
    let summarize = |mut a: Vec<(u64, usize, usize)>| {
        a.sort_unstable();
        let n = a.len();
        json!({
            "samples": n, "medianUs": a[n / 2].0, "p95Us": a[(n*95).div_ceil(100)-1].0,
            "minArgsBytes": a.iter().map(|s| s.1).min(), "maxArgsBytes": a.iter().map(|s| s.1).max(),
            "maxSearchRowsChanged": a.iter().map(|s| s.2).max()
        })
    };
    json!({"bodyBytes": model::MAX_BODY, "replacement": summarize(replacements),
           "oneByteChange": summarize(splices), "state": db.sizes()})
}

/// Replay the original one-byte acceptance edit with matching parameters
/// across the two wire encodings. Also exercise shared image storage with
/// a valid PNG from this repository instead of an invented binary blob.
fn fixtures() -> Value {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let db = Db::default();
    db.commit(
        OWNER,
        Command::CreateSpace {
            name: "Fixtures".into(),
            description: String::new(),
            public: false,
            receipt: "setup".into(),
        },
    )
    .unwrap();
    let old = format!(
        "## Orbit\n\n{}\nSee [[Checklist|Next steps]].",
        "The orbit is measured in days. Δ and café.\n".repeat(120)
    );
    let next = old.replacen("café", "cafè", 1);
    assert_eq!(old.len(), 5440);
    let title = "Lunar handbook";
    let tags = vec![String::from("Space"), "space".into(), "Team".into()];
    for (i, name) in [title, "Duplicate"].iter().enumerate() {
        let mut command = save(0, 0, name, "", &old);
        if let Command::Save { tags: t, .. } = &mut command {
            *t = tags.clone();
        }
        db.commit(OWNER, command).unwrap();
        assert_eq!(codec::body(&db, 1, i as u32 + 1, 1).unwrap(), old);
    }
    let full = model::page(&db, 1, 1, model::OWNER).unwrap().stored_bytes;
    let shared = model::page(&db, 1, 2, model::OWNER).unwrap().stored_bytes;
    assert!(shared < full);
    let legacy = json!({"op":"save","spaceId":1,"pageId":1,"baseRevision":1,
        "title":title,"tags":tags,"summary":"Review","body":next});
    let prior = psio::to_pssz(&(legacy.to_string(),)).len();
    let mut action = save(1, 1, title, &old, &next);
    if let Command::Save { tags: t, .. } = &mut action {
        *t = tags;
    }
    let (_, splice) = db.commit(OWNER, action).unwrap();
    assert_eq!(codec::body(&db, 1, 1, 2).unwrap(), next);
    assert_eq!(codec::body(&db, 1, 2, 1).unwrap(), old);
    let delta = model::page(&db, 1, 1, model::OWNER).unwrap().stored_bytes;
    assert!(splice < prior);
    let image = include_bytes!("fixture.png");
    let mut args = 0;
    let token = "0123456789abcdef0123456789abcdef";
    for id in 1..=2 {
        let command = Command::Attach {
            space_id: 1,
            page_id: id,
            name: "icon.png".into(),
            mime: "image/png".into(),
            data: image.to_vec(),
            receipt: if id == 1 {
                token.into()
            } else {
                "second".into()
            },
        };
        let (handle, bytes) = db.commit(OWNER, command).unwrap();
        assert_eq!(codec::image(&db, handle).unwrap(), image);
        if id == 1 {
            args = bytes;
        }
    }
    let legacy_image = json!({"op":"attach","spaceId":1,"pageId":1,"name":"icon.png","_receipt":token,
        "data":format!("data:image/png;base64,{}",STANDARD.encode(image))});
    let prior_image = psio::to_pssz(&(legacy_image.to_string(),)).len();
    let copies = db
        .rows
        .borrow()
        .keys()
        .filter(|k| k.starts_with("blob/"))
        .count();
    assert_eq!(copies, 1);
    assert!(args < prior_image);
    json!({
        "markdownBytes": old.len(), "firstBodyBytes":full,"secondIdenticalBodyBytes":shared,
        "oneByteChange":{"oldJsonBytes":legacy.to_string().len(),"oldPsszArgsBytes":prior,
            "newPsszArgsBytes":splice,"storedBodyBytes":delta},
        "png":{"fileBytes":image.len(),"oldPsszArgsBytes":prior_image,"newPsszArgsBytes":args,
            "pageReferences":2,"distinctImageRows":copies}
    })
}

fn main() {
    let pages = config("WIKI_BENCH_PAGES", 4096, 128, 100_000);
    let writers = config("WIKI_BENCH_EDITORS", 8, 2, 32);
    let db = Db::default();
    let corpus = populate(&db, pages);
    let rare = search(&db, RARE, pages, true, 1);
    let baseline = search(&db, RARE, pages, false, 1);
    let common = search(&db, COMMON, pages, true, pages as usize);
    assert!(rare["bodyRowsRead"].as_u64() < baseline["bodyRowsRead"].as_u64());
    let small_edits = revisions(&db, pages);
    let competing = contention(db, writers);
    let max = large_pages();
    let report = json!({
        "scope": "Optimized native Rust with an instrumented memory map. Sizes exclude transaction envelopes, signatures, history outside service state and database overhead.",
        "target": format!("{}-{}",std::env::consts::ARCH,std::env::consts::OS),
        "corpus": corpus, "rareIndexed": rare, "rareLinear": baseline,
        "commonIndexed": common, "oneByteEdits": small_edits,
        "concurrentEditors": competing, "maxSizePages": max, "fixtures": fixtures()
    });
    println!("{}", serde_json::to_string_pretty(&report).unwrap());
}
