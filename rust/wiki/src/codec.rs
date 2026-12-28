//! One immutable payload per revision. A full checkpoint every 8 writes
//! bounds reconstruction to 8 revisions and at most one direct alias. Between checkpoints we keep a changed
//! middle with two u16 splice lengths when that is cheaper than raw text.
//! The middle (or checkpoint) gets raw DEFLATE only when it saves space.
//! Byte splices may bisect UTF-8, so validate UTF-8 only after reassembly.
use crate::model::MAX_BODY;
use crate::store::*;
use flate2::{write::DeflateEncoder, Compression, Decompress, FlushDecompress, Status};
use sha2::{Digest, Sha256};
use std::io::Write;
use wiki_command::Edit;

const DELTA: u8 = 2;
const DEFLATE: u8 = 1;
const COMPRESSED_DELTA: u8 = DELTA | DEFLATE;
const REFERENCE: u8 = 4;
const UNCHANGED: u8 = 6;
const INTERVAL: u32 = 8;
const INVALID: &str = "Stored revision is incomplete";

fn encode(rev: u32, old: &[u8], new: &[u8]) -> Result<Vec<u8>> {
    if new.len() > MAX_BODY {
        return Err("Page exceeds 48 KiB");
    }
    let mut record = vec![0u8];
    let mut fragment = new;
    if (rev - 1) % INTERVAL != 0 {
        if old == new {
            return Ok(vec![UNCHANGED]);
        }
        let prefix = old.iter().zip(new).take_while(|(a, b)| a == b).count();
        let suffix = old[prefix..]
            .iter()
            .rev()
            .zip(new[prefix..].iter().rev())
            .take_while(|(a, b)| a == b)
            .count();
        if prefix + suffix > 4 {
            record[0] = DELTA;
            record.extend_from_slice(&(prefix as u16).to_le_bytes());
            record.extend_from_slice(&(suffix as u16).to_le_bytes());
            fragment = &new[prefix..new.len() - suffix];
        }
    }
    if fragment.len() >= 80 {
        let mut compressor = DeflateEncoder::new(Vec::new(), Compression::fast());
        compressor
            .write_all(fragment)
            .map_err(|_| "Compression failed")?;
        let compressed = compressor.finish().map_err(|_| "Compression failed")?;
        if compressed.len() < fragment.len() {
            record[0] |= DEFLATE;
            record.extend(compressed);
            return Ok(record);
        }
    }
    record.extend_from_slice(fragment);
    Ok(record)
}

/// One bounded decompression path for both immutable rows and untrusted
/// actions. No trailing stream, overlap, truncated input or partial UTF-8.
fn splice(
    base: &[u8],
    prefix: usize,
    suffix: usize,
    deflated: bool,
    data: &[u8],
) -> Result<Vec<u8>> {
    let kept = prefix + suffix;
    if kept > base.len() || kept > MAX_BODY || data.len() > MAX_BODY {
        return Err(INVALID);
    }
    let mut out = base[..prefix].to_vec();
    if deflated {
        let mut inflater = Decompress::new(false);
        // One byte of slack distinguishes an exact fit from an overrun.
        out.resize(MAX_BODY - suffix + 1, 0);
        let status = inflater
            .decompress(data, &mut out[prefix..], FlushDecompress::Finish)
            .map_err(|_| INVALID)?;
        if status != Status::StreamEnd || inflater.total_in() as usize != data.len() {
            return Err(INVALID);
        }
        out.truncate(prefix + inflater.total_out() as usize);
    } else {
        out.extend_from_slice(data);
    }
    if out.len() + suffix > MAX_BODY {
        return Err(INVALID);
    }
    out.extend_from_slice(&base[base.len() - suffix..]);
    Ok(out)
}

/// Call only after checking edit rights and base revision. A splice need
/// not be minimal, because the service computes its own canonical storage.
pub fn apply_edit(previous: &str, edit: &Edit) -> Result<String> {
    let bytes = splice(
        previous.as_bytes(),
        edit.prefix as usize,
        edit.suffix as usize,
        edit.deflated,
        &edit.data,
    )
    .map_err(|_| "Invalid or oversized page patch")?;
    String::from_utf8(bytes).map_err(|_| "Page patch does not reconstruct UTF-8")
}

/// A reader holding exactly the preceding version can reuse both ends
/// of its UTF-8 buffer. Only the literal middle crosses the network.
/// Keep storage flags and references private, including aliased checkpoints.
pub fn change(db: &impl Store, page: &crate::model::Page) -> Result<(u32, u32, Vec<u8>)> {
    let (sid, pid, rev) = (page.space_id, page.id, page.revision);
    let row = db.get(&format!("b/{sid}/{pid}/{rev}")).ok_or(INVALID)?;
    let (&flags, raw) = row.split_first().ok_or(INVALID)?;
    let change = match flags {
        UNCHANGED if rev > 1 && raw.is_empty() => (page.bytes, 0, Vec::new()),
        REFERENCE => {
            let (other, version) = checkpoint(raw)?;
            let checkpoint = direct_checkpoint(db, sid, other, version)?;
            (0, 0, expand(&checkpoint, &[])?)
        }
        DELTA | COMPRESSED_DELTA if rev > 1 => {
            let (&[a, b, c, d], delta) = raw.split_first_chunk::<4>().ok_or(INVALID)?;
            let prefix = u16::from_le_bytes([a, b]) as u32;
            let suffix = u16::from_le_bytes([c, d]) as u32;
            (
                prefix,
                suffix,
                splice(&[], 0, 0, flags & DEFLATE != 0, delta)?,
            )
        }
        0 | DEFLATE => (0, 0, expand(&row, &[])?),
        _ => return Err(INVALID),
    };
    if change.0 as usize + change.1 as usize + change.2.len() != page.bytes as usize
        || page.bytes as usize > MAX_BODY
    {
        return Err(INVALID);
    }
    Ok(change)
}

fn expand(row: &[u8], base: &[u8]) -> Result<Vec<u8>> {
    let (&flags, mut data) = row.split_first().ok_or(INVALID)?;
    if flags > 3 {
        return Err(INVALID);
    }
    let (prefix, suffix) = if flags & DELTA != 0 {
        let &[a, b, c, d] = data.first_chunk::<4>().ok_or(INVALID)?;
        data = &data[4..];
        (
            u16::from_le_bytes([a, b]) as usize,
            u16::from_le_bytes([c, d]) as usize,
        )
    } else {
        (0, 0)
    };
    splice(base, prefix, suffix, flags & DEFLATE != 0, data)
}

pub fn body(db: &impl Store, sid: u32, pid: u32, revision: u32) -> Result<String> {
    if revision == 0 {
        return Err(INVALID);
    }
    let mut rows = Vec::new();
    for i in (1..=revision).rev().take(INTERVAL as usize) {
        let mut row = db.get(&format!("b/{sid}/{pid}/{i}")).ok_or(INVALID)?;
        if row.first() == Some(&REFERENCE) {
            let (target_page, target_revision) = checkpoint(&row[1..])?;
            row = direct_checkpoint(db, sid, target_page, target_revision)?;
        }
        let delta = row.first().ok_or(INVALID)? & DELTA != 0;
        rows.push(row);
        if !delta {
            break;
        }
    }
    if rows.last().ok_or(INVALID)?[0] & DELTA != 0 {
        return Err(INVALID);
    }
    let mut out = Vec::new();
    for row in rows.into_iter().rev() {
        if row != [UNCHANGED] {
            out = expand(&row, &out)?;
        }
    }
    String::from_utf8(out).map_err(|_| INVALID)
}

fn digest(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

fn checkpoint(bytes: &[u8]) -> Result<(u32, u32)> {
    // Fixed pair. Never follow a chain of references.
    let raw: [u8; 8] = bytes.try_into().map_err(|_| INVALID)?;
    Ok((
        u32::from_le_bytes(raw[..4].try_into().unwrap()),
        u32::from_le_bytes(raw[4..].try_into().unwrap()),
    ))
}

fn direct_checkpoint(db: &impl Store, sid: u32, pid: u32, revision: u32) -> Result<Vec<u8>> {
    let row = db
        .get(&format!("b/{sid}/{pid}/{revision}"))
        .ok_or(INVALID)?;
    if !matches!(row.first(), Some(0) | Some(&DEFLATE)) {
        return Err(INVALID);
    }
    Ok(row)
}

pub fn store(
    db: &impl Store,
    sid: u32,
    pid: u32,
    revision: u32,
    previous: &str,
    new: &str,
) -> Result<u32> {
    if revision == 0 || new.len() > MAX_BODY {
        return Err(INVALID);
    }
    let mut row = encode(revision, previous.as_bytes(), new.as_bytes())?;
    // A hash entry would cost more than it saves on tiny splices. Index
    // only independent full snapshots, within this space's access boundary.
    // Large restores can reuse an earlier checkpoint instead of a new diff.
    if row.len() >= 96 {
        let key = format!("blocks/{sid}/{}", digest(new.as_bytes()));
        if let Some(target) = db.get(&key) {
            let (page, rev) = checkpoint(&target)?;
            let direct = direct_checkpoint(db, sid, page, rev)?;
            if expand(&direct, &[])? != new.as_bytes() {
                return Err("Checkpoint mismatch");
            }
            row.clear();
            row.push(REFERENCE);
            row.extend_from_slice(&target);
        } else if row[0] & DELTA == 0 {
            let target = [pid.to_le_bytes(), revision.to_le_bytes()].concat();
            db.put(&key, &target);
        }
    }
    db.put(&format!("b/{sid}/{pid}/{revision}"), &row);
    Ok(row.len() as u32)
}

// Image bytes are immutable. Each page has an authorized attachment ID,
// never a caller-provided lookup by digest. Deleting a shared blob on
// trash would break another page or an old revision.
const INLINE: u8 = 0;
const FILES: u8 = 1;

pub fn put_image(db: &impl Store, id: u32, bytes: &[u8]) -> Result<()> {
    let digest = Sha256::digest(bytes);
    let key = format!("blob/{digest:x}");
    if let Some(known) = db.get(&key) {
        if known != bytes {
            return Err("Image content mismatch");
        }
    } else {
        db.put(&key, bytes);
    }
    media(db, id, INLINE, bytes.len() as u32, &digest);
    Ok(())
}

/// The accepted format is a single-chunk CIDv1 with the raw codec and
/// 32-byte SHA-256 digest. An external path cannot redirect a reference.
pub fn put_file(db: &impl Store, id: u32, cid: &[u8], size: u32) -> Result<()> {
    if cid.len() != 36 || !cid.starts_with(&[1, 0x55, 0x12, 32]) || !(1..=1_048_576).contains(&size)
    {
        return Err("Invalid Files content ID or size");
    }
    media(db, id, FILES, size, cid);
    Ok(())
}

fn media(db: &impl Store, id: u32, kind: u8, size: u32, key: &[u8]) {
    let mut record = vec![kind];
    record.extend_from_slice(&size.to_le_bytes());
    record.extend_from_slice(key);
    db.put(&format!("media/{id}"), &record);
}

/// Metadata only: no blob read on the listing path. v1 references
/// did not record their size and return zero here.
pub fn file_info(db: &impl Store, id: u32) -> (Option<Vec<u8>>, u32) {
    let Some(record) = db.get(&format!("media/{id}")) else {
        return (None, 0);
    };
    let Some(size) = record
        .get(1..5)
        .and_then(|b| b.try_into().ok().map(u32::from_le_bytes))
    else {
        return (None, 0);
    };
    let cid = (record.len() == 41 && record[0] == FILES).then(|| record[5..].to_vec());
    (cid, size)
}

pub fn image(db: &impl Store, id: u32) -> Result<Vec<u8>> {
    const MISSING: &str = "Image unavailable";
    let Some(record) = db.get(&format!("media/{id}")) else {
        // Legacy v1 attachments keep their original immutable byte row.
        return db.get(&format!("file/{id}")).ok_or(MISSING);
    };
    if record.len() != 37 || record[0] != INLINE {
        return Err(MISSING);
    }
    let mut key = String::with_capacity(69);
    key.push_str("blob/");
    for byte in &record[5..] {
        use std::fmt::Write;
        write!(&mut key, "{byte:02x}").unwrap();
    }
    db.get(&key).ok_or(MISSING)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, collections::BTreeMap};
    use wiki_command::Command;

    #[derive(Default)]
    struct Map(RefCell<BTreeMap<String, Vec<u8>>>);
    impl Store for Map {
        fn get(&self, key: &str) -> Option<Vec<u8>> {
            self.0.borrow().get(key).cloned()
        }
        fn put(&self, key: &str, bytes: &[u8]) {
            self.0.borrow_mut().insert(key.to_string(), bytes.to_vec());
        }
        fn remove(&self, key: &str) {
            self.0.borrow_mut().remove(key);
        }
        fn canonical(&self, u: &str) -> Option<String> {
            Some(u.to_owned())
        }
    }

    #[test]
    fn wire_utf8_splice_and_command_round_trip() {
        let before = "café wins";
        let after = "cafè wins";
        let edit = Edit::between(before, after);
        assert_eq!(edit.data, vec![0xa8]);
        assert_eq!(apply_edit(before, &edit).unwrap(), after);
        let save = Command::Save {
            space_id: 5,
            page_id: 3,
            base_revision: 4,
            title: "Test".into(),
            parent_id: 0,
            tags: vec![],
            summary: String::new(),
            body: edit,
            receipt: String::new(),
        };
        let value = (save,);
        let bytes = psio::to_pssz(&value);
        assert!(bytes.len() < 100);
        assert_eq!(psio::from_pssz::<(Command,)>(&bytes).unwrap(), value);
        assert!(psio::from_pssz::<(Command,)>(&bytes[..bytes.len() - 1]).is_err());
        assert_eq!(value.0.receipt(), None);
        assert_eq!(value.0.target(), 3);
        assert_eq!(
            psio::from_ijson::<Command>(psio::to_ijson(&value.0)).unwrap(),
            value.0
        );
    }

    #[test]
    fn patch_limits_and_deflate_framing() {
        fn compressed(count: usize) -> Edit {
            let mut deflater = DeflateEncoder::new(Vec::new(), Compression::fast());
            deflater.write_all(&vec![b'a'; count]).unwrap();
            Edit {
                prefix: 0,
                suffix: 0,
                deflated: true,
                data: deflater.finish().unwrap(),
            }
        }
        let mut e = compressed(MAX_BODY);
        assert_eq!(apply_edit("", &e).unwrap().len(), MAX_BODY);
        assert!(apply_edit("", &compressed(MAX_BODY + 1)).is_err());
        e.prefix = 1;
        assert!(apply_edit("x", &e).is_err());
        e.prefix = 0;
        e.data.push(0);
        assert!(apply_edit("", &e).is_err());
        e.data.truncate(e.data.len() - 3);
        assert!(apply_edit("", &e).is_err());
        let mut e = Edit {
            prefix: 2,
            suffix: 2,
            deflated: false,
            data: vec![],
        };
        assert!(apply_edit("abc", &e).is_err());
        e.prefix = 1;
        assert!(apply_edit("é__", &e).is_err());
    }

    #[test]
    fn live_steps_round_trip_unicode_compressed_fragments_noops_and_shared_checkpoints() {
        let db = Map::default();
        let mut text = String::new();
        let initial = (0..250)
            .map(|i| format!("Guideline {i} café\n"))
            .collect::<String>();
        let edited = initial.replacen("café", "cafè", 1);
        let long = edited.replacen("line", "line repeated ".repeat(50).as_str(), 1);
        for (index, body) in [
            &initial, &edited, &long, &long, &initial, &edited, &initial, &edited, &initial,
        ]
        .into_iter()
        .enumerate()
        {
            let rev = index as u32 + 1;
            store(&db, 1, 1, rev, &text, body).unwrap();
            let p = crate::model::Page {
                space_id: 1,
                id: 1,
                bytes: body.len() as u32,
                revision: rev,
                ..Default::default()
            };
            let (prefix, suffix, data) = change(&db, &p).unwrap();
            if rev == 2 {
                assert_eq!(data.len(), 1);
            }
            if rev == 4 {
                assert!(data.is_empty());
            }
            if rev == 9 {
                assert_eq!((prefix, suffix), (0, 0));
            }
            let edit = Edit {
                prefix: prefix as u16,
                suffix: suffix as u16,
                deflated: false,
                data,
            };
            text = apply_edit(&text, &edit).unwrap();
            assert_eq!(&text, body);
        }
    }

    #[test]
    fn checkpoints_share_only_direct_payloads_and_keep_independent_history() {
        let db = Map::default();
        let body = (0..500).map(|i| format!("Line {i}\n")).collect::<String>();
        let original = store(&db, 1, 1, 1, "", &body).unwrap();
        assert!(original > 96);
        assert_eq!(store(&db, 1, 2, 1, "", &body).unwrap(), 9);
        assert_eq!(store(&db, 2, 1, 1, "", &body).unwrap(), original);
        for rev in 2..=17 {
            assert_eq!(
                store(&db, 1, 2, rev, &body, &body).unwrap(),
                if rev % 8 == 1 { 9 } else { 1 }
            );
            assert_eq!(super::body(&db, 1, 2, rev).unwrap(), body);
        }
        let bad = db.get("b/1/2/1").unwrap();
        db.put("b/1/1/1", &bad);
        assert!(super::body(&db, 1, 2, 1).is_err());
        assert_eq!(super::body(&db, 2, 1, 1).unwrap(), body);
    }

    #[test]
    fn shared_inline_blobs_keep_separate_ids_and_legacy_records_work() {
        let db = Map::default();
        put_image(&db, 1, b"shared").unwrap();
        put_image(&db, 2, b"shared").unwrap();
        let blobs =
            db.0.borrow()
                .keys()
                .filter(|k| k.starts_with("blob/"))
                .count();
        assert_eq!(blobs, 1);
        assert_eq!(image(&db, 2).unwrap(), b"shared");
        assert_eq!(file_info(&db, 1), (None, 6));
        db.remove("media/1");
        assert!(image(&db, 1).is_err());
        assert_eq!(image(&db, 2).unwrap(), b"shared");
        db.put("file/3", b"old image");
        assert_eq!(image(&db, 3).unwrap(), b"old image");
        assert_eq!(file_info(&db, 3), (None, 0));
        let cid = [&[1, 0x55, 0x12, 0x20][..], &[7; 32]].concat();
        assert!(put_file(&db, 4, &cid[1..], 6).is_err());
        assert!(put_file(&db, 4, &cid, 1_048_577).is_err());
        assert!(put_file(&db, 4, &[0; 36], 6).is_err());
        put_file(&db, 4, &cid, 6).unwrap();
        assert_eq!(file_info(&db, 4), (Some(cid), 6));
        assert!(image(&db, 4).is_err());
    }

    fn setup(public: bool) -> Map {
        let db = Map::default();
        crate::write::execute(
            &db,
            "owner",
            1,
            Command::CreateSpace {
                name: "Space".into(),
                description: String::new(),
                public,
                receipt: "space".into(),
            },
        )
        .unwrap();
        crate::write::execute(
            &db,
            "owner",
            1,
            Command::SetRole {
                space_id: 1,
                account: "editor".into(),
                role: "editor".into(),
            },
        )
        .unwrap();
        db
    }

    fn publish(body: Edit, page_id: u32) -> Command {
        Command::Save {
            space_id: 1,
            page_id,
            base_revision: page_id,
            title: "Lunar handbook".into(),
            parent_id: 0,
            tags: vec!["Space".into(), "space".into(), "Team".into()],
            summary: "Review".into(),
            body,
            receipt: if page_id == 0 {
                "0123456789abcdef0123456789abcdef".into()
            } else {
                String::new()
            },
        }
    }

    #[test]
    fn browser_edit_and_native_encoder_agree() {
        use crate::write::execute;
        let db = setup(true);
        let old = format!(
            "## Orbit\n\n{}\nSee [[Checklist|Next steps]].",
            "The orbit is measured in days. Δ and café.\n".repeat(120)
        );
        assert_eq!(old.len(), 5440);
        let new = old.replacen("café", "cafè", 1);
        let expected = publish(Edit::between(&old, &new), 1);
        // The Rust test is standalone, but can be fed the actual JS output
        // to exercise the same call bytes as the browser (docs/Wire.md).
        let (create, patch) = if let Ok(vectors) = std::env::var("WIKI_VECTORS") {
            let data: serde_json::Value = serde_json::from_str(&vectors).unwrap();
            let decode = |key: &str| psio::from_ijson::<Command>(data[key].to_string()).unwrap();
            (decode("publish"), decode("patch"))
        } else {
            (publish(Edit::between("", &old), 0), expected.clone())
        };
        assert_eq!(patch, expected);
        assert_eq!(psio::to_pssz(&(patch.clone(),)).len(), 87);
        for (version, command, expected_body) in [(1, create, &old), (2, patch.clone(), &new)] {
            let packet = psio::to_pssz(&(command,));
            let (parsed,) = psio::from_pssz::<(Command,)>(&packet).unwrap();
            execute(&db, "editor", version, parsed).unwrap();
            assert_eq!(&body(&db, 1, 1, version).unwrap(), expected_body);
            eprintln!("revision {version}: {} UTF-8 bytes, {} PSSZ argument bytes, {} stored payload bytes",
                expected_body.len(),packet.len(),db.get(&format!("b/1/1/{version}")).unwrap().len());
        }
        assert_eq!(db.get("b/1/1/2").unwrap().len(), 6);
        let err = execute(&db, "editor", 3, patch).err().unwrap();
        assert!(err.starts_with("Revision conflict"));
        assert!(db.get("b/1/1/3").is_none());
    }

    #[test]
    fn admin_can_rebuild_legacy_page_coverage_without_revising_it() {
        use crate::write::execute;
        let db = setup(false);
        let text = "An old article";
        execute(&db, "owner", 2, publish(Edit::between("", text), 0)).unwrap();
        db.0.borrow_mut().retain(|key, _| !key.starts_with("x2/"));
        let before = db.get("p/1/1").unwrap();
        let command = Command::Backfill {
            space_id: 1,
            page_id: 1,
        };
        assert_eq!(
            execute(&db, "editor", 3, command.clone()).err(),
            Some("Admins only")
        );
        assert!(db.get("x2/1/0").is_none());
        assert_eq!(crate::index::search(&db, 1, "old", 0).unwrap().0.len(), 1);
        execute(&db, "owner", 4, command.clone()).unwrap();
        assert!(db.get("x2/1/0").is_some());
        execute(&db, "owner", 5, command).unwrap();
        assert_eq!(crate::index::search(&db, 1, "old", 0).unwrap().0.len(), 1);
        assert_eq!(db.get("p/1/1").unwrap(), before);
        assert_eq!(body(&db, 1, 1, 1).unwrap(), text);
    }

    #[test]
    fn files_attachments_require_current_public_and_edit_permissions() {
        use crate::write::execute;
        let cid = [&[1, 0x55, 0x12, 0x20][..], &[7; 32]].concat();
        let command = Command::AttachFile {
            space_id: 1,
            page_id: 1,
            name: "First".into(),
            mime: "image/png".into(),
            cid: cid.clone(),
            size: 64,
            receipt: "image".into(),
        };
        let db = setup(true);
        execute(&db, "owner", 2, publish(Edit::between("", "Test"), 0)).unwrap();
        execute(
            &db,
            "owner",
            3,
            Command::Protect {
                space_id: 1,
                page_id: 1,
                base_revision: 1,
                protected: true,
            },
        )
        .unwrap();
        assert_eq!(
            execute(&db, "editor", 4, command.clone()).err(),
            Some("Only admins can edit a protected page")
        );
        assert!(db.get("media/1").is_none());
        execute(&db, "owner", 4, command.clone()).unwrap();
        assert_eq!(file_info(&db, 1), (Some(cid), 64));
        let db = setup(false);
        execute(&db, "owner", 5, publish(Edit::between("", "Test"), 0)).unwrap();
        assert_eq!(
            execute(&db, "owner", 6, command).err(),
            Some("Files uploads are only available in public spaces")
        );
        assert!(db.get("media/1").is_none());
    }
}
