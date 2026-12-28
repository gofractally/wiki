//! Persistent records and access checks shared by writes and queries.
use crate::store::*;
use psio::{PsszPack, PsszUnpack, ToPsszSchema};

pub const READ: u8 = 1;
pub const EDIT: u8 = 2;
pub const ADMIN: u8 = 3;
pub const OWNER: u8 = 4;
pub const ROLES: [&str; 5] = ["none", "reader", "editor", "admin", "owner"];
pub const MAX_NOTICES: u32 = 200;
pub const MAX_BODY: usize = 48 * 1024;

#[cfg_attr(test, derive(serde::Serialize))]
#[derive(Default, Clone, psio::GraphqlObject, PsszPack, PsszUnpack, ToPsszSchema)]
#[cfg_attr(test, serde(rename_all = "camelCase"))]
pub struct Space {
    pub id: u32,
    pub name: String,
    pub description: String,
    pub public: bool,
    pub owner: String,
    pub created_at: u32,
    pub updated_at: u32,
}

#[cfg_attr(test, derive(serde::Serialize))]
#[derive(Clone, psio::GraphqlObject, PsszPack, PsszUnpack, ToPsszSchema)]
pub struct Member {
    pub account: String,
    pub role: String,
}

#[cfg_attr(test, derive(serde::Serialize))]
#[derive(Default, Clone, psio::GraphqlObject, PsszPack, PsszUnpack, ToPsszSchema)]
#[cfg_attr(test, serde(rename_all = "camelCase"))]
pub struct Page {
    pub id: u32,
    pub space_id: u32,
    pub title: String,
    pub parent_id: u32,
    pub tags: Vec<String>,
    pub links: Vec<String>,
    pub aliases: Vec<String>,
    pub created_at: u32,
    pub created_by: String,
    pub updated_at: u32,
    pub updated_by: String,
    pub revision: u32,
    pub summary: String,
    pub protected: bool,
    pub deleted: bool,
    pub bytes: u32,
    pub stored_bytes: u32,
}

#[cfg_attr(test, derive(serde::Serialize))]
#[derive(psio::GraphqlObject, PsszPack, PsszUnpack, ToPsszSchema)]
#[cfg_attr(test, serde(rename_all = "camelCase"))]
pub struct Comment {
    pub id: u32,
    pub author: String,
    pub created_at: u32,
    pub body: String,
}
#[cfg_attr(test, derive(serde::Serialize))]
#[derive(psio::GraphqlObject, PsszPack, PsszUnpack, ToPsszSchema)]
#[cfg_attr(test, serde(rename_all = "camelCase"))]
pub struct Attachment {
    pub id: u32,
    pub author: String,
    pub created_at: u32,
    pub name: String,
    pub mime: String,
}

#[cfg_attr(test, derive(serde::Serialize))]
#[derive(psio::GraphqlObject, PsszPack, PsszUnpack, ToPsszSchema)]
#[cfg_attr(test, serde(rename_all = "camelCase"))]
pub struct Event {
    pub id: u32,
    pub actor: String,
    pub kind: String,
    pub page_id: u32,
    pub title: String,
    pub created_at: u32,
    pub space_id: u32,
}

pub fn role(db: &impl Store, sid: u32, user: &str) -> u8 {
    if user.is_empty() {
        0
    } else {
        read(db, &format!("m/{sid}/{user}")).unwrap_or(0)
    }
}
pub fn members(db: &impl Store, sid: u32) -> Vec<Member> {
    read(db, &format!("m/{sid}")).unwrap_or_default()
}
pub fn watchers(db: &impl Store, sid: u32, pid: u32) -> Vec<String> {
    read(db, &format!("w/{sid}/{pid}")).unwrap_or_default()
}
pub fn space(db: &impl Store, sid: u32, user: &str) -> Result<(Space, u8)> {
    let s: Space = read(db, &format!("s/{sid}")).ok_or("Space unavailable")?;
    let access = role(db, sid, user);
    if !s.public && access < READ {
        return Err("Space unavailable");
    }
    Ok((s, access))
}
pub fn page(db: &impl Store, sid: u32, pid: u32, access: u8) -> Result<Page> {
    let p: Page = read(db, &format!("p/{sid}/{pid}")).ok_or("Page unavailable")?;
    if p.deleted && access < ADMIN {
        return Err("Page unavailable");
    }
    Ok(p)
}
pub fn version(db: &impl Store, p: &Page, revision: u32) -> Result<Page> {
    if p.revision == revision {
        return Ok(p.clone());
    }
    read(db, &format!("v/{}/{}/{revision}", p.space_id, p.id)).ok_or("Revision unavailable")
}
pub fn can_edit(access: u8, p: &Page) -> Result<()> {
    if p.deleted {
        return Err("Recover this page before editing");
    }
    if access < EDIT {
        return Err("Editing requires an editor or admin");
    }
    if access < ADMIN && p.protected {
        return Err("Only admins can edit a protected page");
    }
    Ok(())
}
