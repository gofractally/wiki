//! Incremental, space-local inverted index for exact substring search.
//!
//! The index maps grams of lowercased UTF-8 to posting bitmaps, one bit
//! per page. Hash collisions only admit candidates. We always verify the
//! original field and the page's current visibility before returning it.
//! Keys and the slot function are versioned together. A space with no x2
//! keys is readable immediately. Edits or admin backfill cover old pages.
use crate::{codec, model::*, store::*};

// 64 consecutive page IDs share a block. A shard holds 128 postings,
// addressed by a 16-byte presence mask followed by nonempty u64 bitmaps
// in slot order. Identical postings share one bitmap. Empty shards cost
// no rows. Each block uses at most 74 * 1040 bytes plus an 8-byte
// coverage bitmap. No posting grows with space size.
const SHARDS: usize = 2 + 8 + 64;
const INVALID: &str = "Damaged search index";
type Signature = [u128; SHARDS];

fn slot(gram: &[u8]) -> usize {
    // A stable multiplicative hash for short byte sequences. Independent
    // ranges keep frequent single letters out of the trigram postings.
    match gram {
        [a] => *a as usize,
        [a, b] => {
            let n = u32::from_le_bytes([*a, *b, 0, 0]);
            256 + (n.wrapping_mul(0x9e37_79b9) >> 22) as usize
        }
        [a, b, c] => {
            let n = u32::from_le_bytes([*a, *b, *c, 0]);
            1280 + (n.wrapping_mul(0x9e37_79b9) >> 19) as usize
        }
        _ => unreachable!(),
    }
}

fn fields(p: &Page) -> impl Iterator<Item = &String> {
    std::iter::once(&p.title).chain(&p.tags).chain(&p.aliases)
}

fn signature(p: &Page, body: &str) -> Signature {
    let mut terms = [0; SHARDS];
    if p.id == 0 || p.deleted {
        return terms;
    }
    for field in fields(p).map(String::as_str).chain([body]) {
        let text = field.to_lowercase();
        for size in 1..=3 {
            for gram in text.as_bytes().windows(size) {
                let n = slot(gram);
                terms[n / 128] |= 1 << (n % 128);
            }
        }
    }
    terms
}

struct Postings {
    present: u128,
    bytes: Vec<u8>,
}

impl Postings {
    fn load(db: &impl Store, key: &str) -> Result<Self> {
        let Some(bytes) = db.get(key) else {
            return Ok(Self {
                present: 0,
                bytes: Vec::new(),
            });
        };
        let present = u128::from_le_bytes(*bytes.first_chunk::<16>().ok_or(INVALID)?);
        if present == 0
            || (bytes.len() != 24 && bytes.len() != 16 + 8 * present.count_ones() as usize)
        {
            return Err(INVALID);
        }
        Ok(Self { present, bytes })
    }

    fn posting(&self, bit: u128) -> u64 {
        if self.present & bit == 0 {
            return 0;
        }
        // The constructor checked the length against the presence mask.
        let at = if self.bytes.len() == 24 {
            16
        } else {
            16 + (self.present & (bit - 1)).count_ones() as usize * 8
        };
        u64::from_le_bytes(*self.bytes[at..].first_chunk::<8>().unwrap())
    }

    fn revise(&self, db: &impl Store, key: &str, page: u64, changed: u128, new: u128) {
        let mut present = 0u128;
        let mut union = 0u64;
        let mut intersection = u64::MAX;
        let mut bytes = Vec::with_capacity(1040);
        bytes.resize(16, 0);
        let mut mask = self.present | changed;
        while mask != 0 {
            let bit = mask & mask.wrapping_neg();
            mask &= mask - 1;
            let mut ids = self.posting(bit);
            if changed & bit != 0 {
                ids = if new & bit != 0 {
                    ids | page
                } else {
                    ids & !page
                };
            }
            if ids != 0 {
                union |= ids;
                intersection &= ids;
                present |= bit;
                bytes.extend_from_slice(&ids.to_le_bytes());
            }
        }
        if present == 0 {
            db.remove(key);
        } else {
            // Common for newly created spaces and repeated templates.
            // Every marked gram maps to the same set of pages.
            if union == intersection {
                bytes.truncate(24);
            }
            bytes[..16].copy_from_slice(&present.to_le_bytes());
            db.put(key, &bytes);
        }
    }
}

fn coverage(db: &impl Store, key: &str) -> Result<u64> {
    match db.get(key) {
        None => Ok(0),
        Some(bytes) => Ok(u64::from_le_bytes(bytes.try_into().map_err(|_| INVALID)?)),
    }
}

/// Called within the same transaction as the new page and its revision.
/// A one-character change usually affects only a handful of shards.
pub fn update(db: &impl Store, before: &Page, old: &str, p: &Page, body: &str) -> Result<()> {
    let pos = p.id.checked_sub(1).ok_or("Invalid page ID")?;
    let key = format!("x2/{}/{}", p.space_id, pos / 64);
    let bit = 1u64 << (pos % 64);
    let covered = coverage(db, &key)?;
    let known = covered & bit != 0;
    if known
        && before.deleted == p.deleted
        && before.title == p.title
        && before.tags == p.tags
        && before.aliases == p.aliases
        && old == body
    {
        return Ok(());
    }
    let prior = if known {
        signature(before, old)
    } else {
        [0; SHARDS]
    };
    let next = signature(p, body);
    for (i, (&a, &b)) in prior.iter().zip(next.iter()).enumerate() {
        if a != b {
            let shard = format!("{key}/{i}");
            Postings::load(db, &shard)?.revise(db, &shard, bit, a ^ b, b);
        }
    }
    if !known {
        db.put(&key, &(covered | bit).to_le_bytes());
    }
    Ok(())
}

/// The caller has already checked administrator access. Idempotent and
/// bounded to one page so a migration can run alongside normal writes.
pub fn backfill(db: &impl Store, sid: u32, pid: u32) -> Result<()> {
    let p = page(db, sid, pid, ADMIN)?;
    let pos = pid.checked_sub(1).ok_or("Invalid page ID")?;
    if coverage(db, &format!("x2/{sid}/{}", pos / 64))? & (1 << (pos % 64)) == 0 {
        let text = if p.deleted {
            String::new()
        } else {
            codec::body(db, sid, pid, p.revision)?
        };
        update(db, &Page::default(), "", &p, &text)?;
    }
    Ok(())
}

fn probes(query: &str) -> Vec<(usize, u128)> {
    // At most eight distinct posting reads per block even for a 160-byte
    // phrase. Sampling can only increase false positives, never lose hits.
    let text = query.as_bytes();
    let width = text.len().min(3);
    let last = text.len() - width;
    let mut out = Vec::new();
    let steps = last.min(7);
    for i in 0..=steps {
        let at = i * last / steps.max(1);
        let n = slot(&text[at..at + width]);
        let probe = (n / 128, 1u128 << (n % 128));
        if !out.contains(&probe) {
            out.push(probe);
        }
    }
    out
}

/// Only called after space authorization. Cursor is the zero-based position
/// after the last examined page ID, never a count of hits. Even an empty
/// partial result advances. Old pages without an index share the same limit
/// of 12 exact checks, so upgrading does not require a blocking re-index.
pub fn search(
    db: &impl Store,
    sid: u32,
    input: &str,
    offset: u32,
) -> Result<(Vec<Page>, bool, u32)> {
    if input.len() > 4096 {
        return Err("Query too large");
    }
    let query = input.trim().to_lowercase();
    if query.is_empty() || query.len() > 160 {
        return Err("Enter a search up to 160 bytes");
    }
    let total = count(db, &format!("p/{sid}"));
    let probes = probes(&query);
    let mut cursor = offset.min(total);
    let mut pages = Vec::new();
    let mut checked = 0;
    let mut budget = 0;
    for _ in 0..32 {
        if cursor == total {
            break;
        }
        let base = cursor / 64 * 64;
        let end = base.saturating_add(64).min(total);
        let window = (u64::MAX << (cursor - base)) & (u64::MAX >> (64 - (end - base)));
        let key = format!("x2/{sid}/{}", base / 64);
        let known = coverage(db, &key)?;
        let mut candidates = known & window;
        for &(shard, bit) in &probes {
            if candidates == 0 {
                break;
            }
            candidates &= Postings::load(db, &format!("{key}/{shard}"))?.posting(bit);
        }
        candidates |= window & !known;
        while candidates != 0 {
            let id = base + candidates.trailing_zeros() + 1;
            candidates &= candidates - 1;
            checked += 1;
            // Check current visibility even for admins. Ignore tombstones
            // that predate the index, stale postings and hash collisions.
            if let Ok(p) = page(db, sid, id, READ) {
                if fields(&p).any(|s| s.to_lowercase().contains(&query))
                    || codec::body(db, sid, id, p.revision)?
                        .to_lowercase()
                        .contains(&query)
                {
                    budget += p
                        .links
                        .iter()
                        .chain(&p.aliases)
                        .map(String::len)
                        .sum::<usize>()
                        + 1024;
                    pages.push(p);
                }
            }
            if checked == 12 || budget >= 120 * 1024 {
                return Ok((pages, id < total, id));
            }
        }
        cursor = end;
    }
    Ok((pages, cursor < total, cursor))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        cell::{Cell, RefCell},
        collections::BTreeMap,
    };

    #[derive(Default)]
    struct Db {
        rows: RefCell<BTreeMap<String, Vec<u8>>>,
        bodies: Cell<u32>,
        writes: Cell<u32>,
    }

    impl Store for Db {
        fn get(&self, key: &str) -> Option<Vec<u8>> {
            if key.starts_with("b/") {
                self.bodies.set(self.bodies.get() + 1);
            }
            self.rows.borrow().get(key).cloned()
        }
        fn put(&self, key: &str, data: &[u8]) {
            if key.starts_with("x2/") {
                self.writes.set(self.writes.get() + 1);
            }
            self.rows.borrow_mut().insert(key.into(), data.to_vec());
        }
        fn remove(&self, key: &str) {
            self.writes.set(self.writes.get() + 1);
            self.rows.borrow_mut().remove(key);
        }
        fn canonical(&self, name: &str) -> Option<String> {
            Some(name.into())
        }
    }

    impl Db {
        fn insert(&self, title: &str, text: &str, indexed: bool) -> Page {
            let p = Page {
                space_id: 1,
                id: next(self, "p/1").unwrap(),
                revision: 1,
                title: title.into(),
                ..Page::default()
            };
            codec::store(self, 1, p.id, 1, "", text).unwrap();
            save(self, &format!("p/1/{}", p.id), &p);
            if indexed {
                update(self, &Page::default(), "", &p, text).unwrap();
            }
            p
        }
        fn ids(&self, q: &str) -> Vec<u32> {
            let mut all = Vec::new();
            let mut offset = 0;
            loop {
                let (pages, more, cursor) = search(self, 1, q, offset).unwrap();
                all.extend(pages.into_iter().map(|p| p.id));
                if !more {
                    return all;
                }
                assert!(cursor > offset);
                offset = cursor;
            }
        }
    }

    #[test]
    fn exact_utf8_across_blocks_and_continuations() {
        let db = Db::default();
        for id in 1..=137 {
            let text = if [1, 64, 65, 127, 128, 137].contains(&id) {
                "Café 漢字 🍃 Alpha-Beta"
            } else {
                "Broad search document"
            };
            db.insert(&format!("Doc {id}"), text, true);
        }
        let hits = [1, 64, 65, 127, 128, 137];
        for q in [
            "É",
            "  AFÉ ",
            " 漢",
            "字 🍃",
            "A-b",
            "alpha-beta",
            "β",
            "🍃",
        ] {
            assert_eq!(db.ids(q), if q == "β" { &[][..] } else { &hits[..] });
        }
        assert_eq!(db.ids("d"), (1..=137).collect::<Vec<_>>());
        assert_eq!(db.ids("oc"), (1..=137).collect::<Vec<_>>());
        db.bodies.set(0);
        assert!(db.ids("quasar-8102").is_empty());
        assert_eq!(db.bodies.get(), 0);
        assert!(search(&db, 1, " ", 0).is_err());
        assert!(search(&db, 1, &"a".repeat(161), 0).is_err());
        assert!(!search(&db, 1, "Doc", u32::MAX).unwrap().1);
    }

    #[test]
    fn removal_recovery_renames_and_changed_shards() {
        let db = Db::default();
        let old = db.insert("First", "Textual material", true);
        let mut p = old.clone();
        p.aliases.push("First".into());
        p.title = "Later name".into();
        p.tags = vec!["Research".into()];
        p.revision = 2;
        let body = "Textual materiel";
        codec::store(&db, 1, 1, 2, "Textual material", body).unwrap();
        update(&db, &old, "Textual material", &p, body).unwrap();
        save(&db, "p/1/1", &p);
        for q in ["ﬁrst", "Textual material"] {
            assert!(db.ids(q).is_empty());
        }
        for q in ["first", "later", "research", "materiel"] {
            assert_eq!(db.ids(q), [1]);
        }
        db.writes.set(0);
        update(&db, &p, body, &p, body).unwrap();
        assert_eq!(db.writes.get(), 0);
        update(&db, &p, body, &p, "Textual material").unwrap();
        assert!((1..=12).contains(&db.writes.get()));
        update(&db, &p, "Textual material", &p, body).unwrap();
        let mut deleted = p.clone();
        deleted.deleted = true;
        update(&db, &p, body, &deleted, body).unwrap();
        save(&db, "p/1/1", &deleted);
        assert!(db.ids("materiel").is_empty());
        assert_eq!(
            db.rows
                .borrow()
                .keys()
                .filter(|k| k.starts_with("x2/"))
                .count(),
            1
        );
        update(&db, &deleted, body, &p, body).unwrap();
        save(&db, "p/1/1", &p);
        assert_eq!(db.ids("materiel"), [1]);
    }

    #[test]
    fn mixed_upgrade_and_idempotent_backfill() {
        let db = Db::default();
        for id in 1..=25 {
            db.insert("Note", if id == 19 { "bridge" } else { "old" }, id % 2 == 0);
        }
        db.bodies.set(0);
        assert_eq!(db.ids("bridge"), [19]);
        assert_eq!(db.bodies.get(), 13);
        for id in 1..=25 {
            backfill(&db, 1, id).unwrap();
        }
        db.writes.set(0);
        db.bodies.set(0);
        backfill(&db, 1, 19).unwrap();
        assert_eq!(db.writes.get(), 0);
        assert_eq!(db.ids("bridge"), [19]);
        assert_eq!(db.bodies.get(), 1);
    }

    #[test]
    fn collisions_and_malformed_rows_cannot_supply_matches() {
        let db = Db::default();
        db.insert("Example", "abcd bcdX cdXY dXYZ", true);
        assert!(db.ids("abcdXYZ").is_empty());
        assert_eq!(db.bodies.get(), 1); // every gram was present
        let first = probes("abcd")[0].0;
        db.put(&format!("x2/1/0/{first}"), &[255; 16]);
        assert!(matches!(search(&db, 1, "abcd", 0), Err(INVALID)));
        db.put("x2/1/0", &[1]);
        assert!(matches!(search(&db, 1, "abcd", 0), Err(INVALID)));
    }
}
