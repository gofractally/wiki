//! Point reads and compact PSSZ metadata. Body and image payloads have their
//! own byte rows and are never read by a listing or a history summary.
use psio::{
    pssz::{PsszPack, PsszUnpack},
    Pssz,
};
pub type Result<T> = std::result::Result<T, &'static str>;

pub trait Store {
    fn get(&self, key: &str) -> Option<Vec<u8>>;
    fn put(&self, key: &str, value: &[u8]);
    fn remove(&self, key: &str);
    fn canonical(&self, account: &str) -> Option<String>;
}

pub fn read<T: PsszPack<Pssz> + PsszUnpack<Pssz>>(db: &impl Store, key: &str) -> Option<T> {
    db.get(key)
        .map(|v| psio::from_pssz::<T>(&v).expect("valid stored row"))
}
pub fn save<T: PsszPack<Pssz>>(db: &impl Store, key: &str, v: &T) {
    db.put(key, &psio::to_pssz(v))
}
pub fn count(db: &impl Store, key: &str) -> u32 {
    read(db, key).unwrap_or(0)
}
pub fn next(db: &impl Store, key: &str) -> Result<u32> {
    let val = count(db, key)
        .checked_add(1)
        .ok_or("No more IDs available")?;
    save(db, key, &val);
    Ok(val)
}

/// Dense secondary index. Position and inverse position make an ACL
/// change constant cost and let an arbitrary page start with one lookup.
/// Removing an entry fills its slot with the final id. Consumers refresh
/// from the start of a collection on a live membership event.
pub fn index(db: &impl Store, key: &str, id: u32, present: bool) -> Result<()> {
    let pos_key = format!("{key}/i/{id}");
    let pos = count(db, &pos_key);
    if present && pos == 0 {
        let n = next(db, key)?;
        save(db, &pos_key, &n);
        save(db, &format!("{key}/{n}"), &id);
    } else if !present && pos != 0 {
        let n = count(db, key);
        let last = format!("{key}/{n}");
        if pos != n {
            let moved = count(db, &last);
            save(db, &format!("{key}/{pos}"), &moved);
            save(db, &format!("{key}/i/{moved}"), &pos);
        }
        db.remove(&last);
        db.remove(&pos_key);
        save(db, key, &(n - 1));
    }
    Ok(())
}

pub fn range(offset: u32, n: u32, limit: u32) -> std::ops::Range<u32> {
    offset..offset.saturating_add(limit).min(n)
}
