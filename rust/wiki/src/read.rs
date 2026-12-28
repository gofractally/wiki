//! All fields run with the current session's authority, including older
//! revisions, notifications generated before revocation and media. The PQL
//! engine projects these typed results straight to the selected PSSZ fields.
use crate::{codec, model::*, store::*};
use std::{
    cell::OnceCell,
    collections::{BTreeMap, BTreeSet},
};

/// A request borrows its snapshot. No user name is accepted as a query
/// argument. The same root serves the native adapter and in-memory tests.
pub struct Query<'a> {
    pub db: &'a dyn Store,
    pub user: &'a str,
}

// A type-erased reference keeps database types out of the published schema.
impl Store for &dyn Store {
    fn get(&self, key: &str) -> Option<Vec<u8>> {
        (**self).get(key)
    }
    fn canonical(&self, account: &str) -> Option<String> {
        (**self).canonical(account)
    }
    fn put(&self, _: &str, _: &[u8]) {
        unreachable!("read-only Wiki query")
    }
    fn remove(&self, _: &str) {
        unreachable!("read-only Wiki query")
    }
}

#[derive(psio::GraphqlObject)]
#[cfg_attr(test, derive(serde::Serialize))]
struct SpaceInfo {
    #[graphql(flatten)]
    #[cfg_attr(test, serde(flatten))]
    space: Space,
    role: String,
}
impl SpaceInfo {
    fn new(space: Space, access: u8) -> Self {
        Self {
            space,
            role: ROLES[access as usize].into(),
        }
    }
}

#[derive(psio::GraphqlObject)]
#[cfg_attr(test, derive(serde::Serialize))]
#[cfg_attr(test, serde(rename_all = "camelCase"))]
struct Directory {
    user: String,
    spaces: Vec<SpaceInfo>,
    more: bool,
}

#[derive(psio::GraphqlObject)]
#[cfg_attr(test, derive(serde::Serialize))]
#[cfg_attr(test, serde(rename_all = "camelCase"))]
struct Notice {
    #[graphql(flatten)]
    #[cfg_attr(test, serde(flatten))]
    event: Event,
    read: bool,
    space_name: String,
}

#[derive(psio::GraphqlObject)]
#[cfg_attr(test, derive(serde::Serialize))]
#[cfg_attr(test, serde(rename_all = "camelCase"))]
struct Inbox {
    count: u32,
    notices: Vec<Notice>,
    more: bool,
}

#[derive(psio::GraphqlObject, Clone)]
#[cfg_attr(test, derive(serde::Serialize))]
#[cfg_attr(test, serde(rename_all = "camelCase"))]
struct PageLink {
    id: u32,
    title: String,
}

#[derive(psio::GraphqlObject)]
#[cfg_attr(test, derive(serde::Serialize))]
#[cfg_attr(test, serde(rename_all = "camelCase"))]
struct Connections {
    links: Vec<PageLink>,
    children: Vec<PageLink>,
    more: bool,
    next_offset: u32,
}

#[derive(psio::GraphqlObject)]
#[cfg_attr(test, derive(serde::Serialize))]
#[cfg_attr(test, serde(rename_all = "camelCase"))]
struct Receipt {
    id: u32,
}

#[derive(psio::GraphqlObject)]
#[cfg_attr(test, derive(serde::Serialize))]
#[cfg_attr(test, serde(rename_all = "camelCase"))]
struct Resolution {
    page: Option<Page>,
}

#[derive(psio::GraphqlObject)]
#[cfg_attr(test, derive(serde::Serialize))]
#[cfg_attr(test, serde(rename_all = "camelCase"))]
struct DirectoryPage {
    space: SpaceInfo,
    members: Vec<Member>,
    pages: Vec<Page>,
    more: bool,
    next_offset: u32,
}

#[derive(psio::GraphqlObject)]
#[cfg_attr(test, derive(serde::Serialize))]
#[cfg_attr(test, serde(rename_all = "camelCase"))]
struct SearchResults {
    pages: Vec<Page>,
    more: bool,
    next_offset: u32,
}

#[derive(psio::GraphqlObject)]
#[cfg_attr(test, derive(serde::Serialize))]
#[cfg_attr(test, serde(rename_all = "camelCase"))]
struct ActivityLog {
    activity: Vec<Event>,
    more: bool,
}

#[derive(psio::GraphqlObject)]
#[cfg_attr(test, derive(serde::Serialize))]
#[cfg_attr(test, serde(rename_all = "camelCase"))]
struct History {
    history: Vec<Page>,
    more: bool,
}

/// The CID is 36 raw bytes for a public Files object and empty for inline media.
#[derive(psio::GraphqlObject)]
#[cfg_attr(test, derive(serde::Serialize))]
#[cfg_attr(test, serde(rename_all = "camelCase"))]
struct MediaInfo {
    #[graphql(flatten)]
    #[cfg_attr(test, serde(flatten))]
    attachment: Attachment,
    cid: Vec<u8>,
    size: u32,
}

impl MediaInfo {
    fn new(db: &impl Store, attachment: Attachment) -> Self {
        let id = attachment.id;
        let (raw, size) = codec::file_info(db, id);
        let cid = raw.unwrap_or_default();
        Self {
            attachment,
            cid,
            size,
        }
    }
}

fn images(db: &impl Store, sid: u32, pid: u32) -> Vec<Attachment> {
    read(db, &format!("f/{sid}/{pid}")).unwrap_or_default()
}

struct Article<'a> {
    db: &'a dyn Store,
    user: &'a str,
    page: Page,
    offset: u32,
    since_revision: Option<u32>,
    ids: OnceCell<Vec<u32>>,
}
impl Article<'_> {
    fn comment_ids(&self) -> &[u32] {
        self.ids.get_or_init(|| {
            read(
                &self.db,
                &format!("comments/{}/{}", self.page.space_id, self.page.id),
            )
            .unwrap_or_default()
        })
    }
}

/// Metadata, text, discussion and uploads can be selected separately. A
/// metadata-only selection does not open any body, comment or media rows.
#[psio::graphql_object]
impl<'a> Article<'a> {
    fn page(&self) -> &Page {
        &self.page
    }
    /// Null when the caller already has the selected revision.
    fn body(&self) -> Result<Option<String>> {
        let p = &self.page;
        if self.since_revision == Some(p.revision) {
            return Ok(None);
        }
        codec::body(&self.db, p.space_id, p.id, p.revision).map(Some)
    }
    fn watching(&self) -> bool {
        !self.user.is_empty()
            && watchers(&self.db, self.page.space_id, self.page.id)
                .iter()
                .any(|u| u == self.user)
    }
    /// Most recent first. Moderated comments are absent from this index.
    fn comments(&self) -> Vec<Comment> {
        self.comment_ids()
            .iter()
            .rev()
            .skip(self.offset as usize)
            .take(30)
            .filter_map(|id| {
                read(
                    &self.db,
                    &format!("c/{}/{}/{id}", self.page.space_id, self.page.id),
                )
            })
            .collect()
    }
    fn more(&self) -> bool {
        self.offset.saturating_add(30) < self.comment_ids().len() as u32
    }
    fn comment_count(&self) -> u32 {
        self.comment_ids().len() as u32
    }
    fn last_comment(&self) -> u32 {
        count(
            &self.db,
            &format!("c/{}/{}", self.page.space_id, self.page.id),
        )
    }
    fn attachments(&self) -> Vec<MediaInfo> {
        images(&self.db, self.page.space_id, self.page.id)
            .into_iter()
            .map(|item| MediaInfo::new(&self.db, item))
            .collect()
    }
}

/// Reuse UTF-8 byte counts from baseRevision and insert the raw middle.
/// When both counts are zero this is a complete replacement.
#[derive(psio::GraphqlObject)]
struct TextPatch {
    base_revision: u32,
    prefix: u32,
    suffix: u32,
    data: Vec<u8>,
}

struct Snapshot<'a> {
    db: &'a dyn Store,
    page: Page,
}
#[psio::graphql_object]
impl<'a> Snapshot<'a> {
    /// A single step from the previous version. A checkpoint has a zero base.
    fn patch(&self) -> Result<TextPatch> {
        let (prefix, suffix, data) = codec::change(&self.db, &self.page)?;
        Ok(TextPatch {
            base_revision: if prefix == 0 && suffix == 0 {
                0
            } else {
                self.page.revision - 1
            },
            prefix,
            suffix,
            data,
        })
    }
    fn page(&self) -> &Page {
        &self.page
    }
    fn body(&self) -> Result<String> {
        let p = &self.page;
        codec::body(&self.db, p.space_id, p.id, p.revision)
    }
}

fn directory(db: &impl Store, user: &str, offset: u32) -> Result<Directory> {
    // A public directory and a per-member private directory are disjoint.
    let mine = format!("private/{user}");
    let private = if user.is_empty() { 0 } else { count(db, &mine) };
    let total = private.saturating_add(count(db, "dir"));
    let mut spaces = Vec::new();
    let window = range(offset, total, 64);
    let more = window.end < total;
    for pos in window {
        let sid = if pos < private {
            count(db, &format!("{mine}/{}", pos + 1))
        } else {
            count(db, &format!("dir/{}", pos - private + 1))
        };
        let (s, access) = space(db, sid, user)?;
        spaces.push(SpaceInfo::new(s, access));
    }
    Ok(Directory {
        user: user.to_owned(),
        spaces,
        more,
    })
}

fn notices(db: &impl Store, user: &str, offset: u32, badge: bool) -> Result<Inbox> {
    let latest = count(db, &format!("n/{user}"));
    let through = count(db, &format!("seen/{user}"));
    let mut spaces = BTreeMap::new();
    let mut active = BTreeMap::new();
    let mut notices = Vec::new();
    let mut visible = 0;
    let mut unread = 0;
    let mut more = false;
    for i in 0..latest.min(MAX_NOTICES) {
        let id = latest - i;
        if badge && id <= through {
            break;
        }
        let seen = id <= through || db.get(&format!("seen/{user}/{id}")).is_some();
        if badge && seen {
            continue;
        }
        let Some(e) = read::<Event>(db, &format!("n/{user}/{id}")) else {
            continue;
        };
        let Ok((s, access)) = spaces
            .entry(e.space_id)
            .or_insert_with(|| space(db, e.space_id, user))
        else {
            continue;
        };
        if e.page_id != 0
            && !*active
                .entry((e.space_id, e.page_id))
                .or_insert_with(|| page(db, e.space_id, e.page_id, *access).is_ok())
        {
            continue;
        }
        if !seen {
            unread += 1;
        }
        visible += 1;
        if visible <= offset {
            continue;
        }
        if notices.len() >= if badge { 8 } else { 50 } {
            more = true;
            continue;
        }
        notices.push(Notice {
            event: e,
            read: seen,
            space_name: s.name.clone(),
        });
    }
    Ok(Inbox {
        count: unread,
        notices,
        more,
    })
}

/// Reverse links and immediate children for a page already authorized by
/// the caller. Scan the active index, even for administrators, so trash
/// never appears as a live referring page. The cursor counts rows visited,
/// including non-matches. No body, history, attachment or comment reads.
fn related(db: &impl Store, target: &Page, offset: u32) -> Result<Connections> {
    let names: BTreeSet<String> = std::iter::once(&target.title)
        .chain(&target.aliases)
        .map(|name| name.trim().to_lowercase())
        .collect();
    let sid = target.space_id;
    let key = format!("active/{sid}");
    let total = count(db, &key);
    let window = range(offset, total, 100);
    let mut end = window.end;
    let mut links = Vec::new();
    let mut children = Vec::new();
    let mut link_bytes = 0;
    for pos in window {
        let id = count(db, &format!("{key}/{}", pos + 1));
        if id == target.id {
            continue;
        }
        let candidate = page(db, sid, id, READ)?;
        let child = candidate.parent_id == target.id;
        let refers = candidate
            .links
            .iter()
            .any(|name| names.contains(&name.trim().to_lowercase()));
        if child || refers {
            let row = PageLink {
                id,
                title: candidate.title,
            };
            if child {
                children.push(row.clone());
            }
            if refers {
                links.push(row);
            }
        }
        // Also limit the work on articles with long link lists.
        link_bytes += candidate.links.iter().map(String::len).sum::<usize>();
        if link_bytes >= 256 * 1024 {
            end = pos + 1;
            break;
        }
    }
    Ok(Connections {
        links,
        children,
        more: end < total,
        next_offset: end,
    })
}

impl<'a> Query<'a> {
    fn checked_page(&self, sid: u32, pid: u32) -> Result<Page> {
        let (_, access) = space(&self.db, sid, self.user)?;
        page(&self.db, sid, pid, access)
    }
    fn checked_image(&self, sid: u32, pid: u32, id: u32) -> Result<Attachment> {
        self.checked_page(sid, pid)?;
        images(&self.db, sid, pid)
            .into_iter()
            .find(|file| file.id == id)
            .ok_or("Attachment unavailable")
    }
}

/// The identity comes from the authenticated Wiki host. Read access and
/// visibility are checked again for each selection and each live update.
#[psio::graphql_object]
impl<'a> Query<'a> {
    /// Subscription anchor for Wiki events.
    fn pulse(&self) -> u32 {
        0
    }

    /// Assigned ID for one of the caller's recently submitted commands.
    fn receipt(&self, token: String) -> Receipt {
        let ids: Vec<(String, u32)> =
            read(&self.db, &format!("receipts/{}", self.user)).unwrap_or_default();
        Receipt {
            id: ids
                .into_iter()
                .find(|(t, _)| t == &token)
                .map_or(0, |(_, id)| id),
        }
    }
    /// Public spaces plus restricted spaces in which the caller is a member.
    fn spaces(&self, offset: Option<u32>) -> Result<Directory> {
        directory(&self.db, self.user, offset.unwrap_or(0))
    }
    /// Unread count and up to eight recent unread events.
    fn badge(&self) -> Result<Inbox> {
        notices(&self.db, self.user, 0, true)
    }
    /// Recent notifications visible to the current account.
    fn notices(&self, offset: Option<u32>) -> Result<Inbox> {
        notices(&self.db, self.user, offset.unwrap_or(0), false)
    }

    /// Active pages and members. Admins also see trashed pages.
    fn space(&self, space_id: u32, offset: Option<u32>) -> Result<DirectoryPage> {
        let db = &self.db;
        let sid = space_id;
        let (s, access) = space(db, sid, self.user)?;
        let all = access >= ADMIN;
        let key = if all {
            format!("p/{sid}")
        } else {
            format!("active/{sid}")
        };
        let total = count(db, &key);
        let window = range(offset.unwrap_or(0), total, 100);
        let mut pages = Vec::new();
        let mut end = window.end;
        let mut budget = 0;
        for pos in window {
            let id = if all {
                pos + 1
            } else {
                count(db, &format!("{key}/{}", pos + 1))
            };
            let p = page(db, sid, id, access)?;
            budget += p.links.iter().map(String::len).sum::<usize>()
                + p.aliases.iter().map(String::len).sum::<usize>()
                + 1024;
            pages.push(p);
            if budget > 120 * 1024 {
                end = pos + 1;
                break;
            }
        }

        Ok(DirectoryPage {
            space: SpaceInfo::new(s, access),
            members: if access >= READ {
                members(db, sid)
            } else {
                Vec::new()
            },
            pages,
            more: end < total,
            next_offset: end,
        })
    }
    /// Title, alias, tag and article search. Resume at nextOffset when more is set.
    fn search(&self, space_id: u32, offset: Option<u32>, query: String) -> Result<SearchResults> {
        space(&self.db, space_id, self.user)?;
        let (pages, more, next_offset) =
            crate::index::search(&self.db, space_id, &query, offset.unwrap_or(0))?;
        Ok(SearchResults {
            pages,
            more,
            next_offset,
        })
    }
    /// Resolve a title or redirect without exposing pages in trash.
    fn resolve(&self, space_id: u32, title: String) -> Result<Resolution> {
        let db = &self.db;
        let sid = space_id;
        space(db, sid, self.user)?;
        let title = title.trim();
        let hit = if !title.is_empty() && title.len() <= 140 {
            let pid = count(db, &format!("t/{sid}/{}", title.to_lowercase()));
            if pid == 0 {
                None
            } else {
                page(db, sid, pid, READ).ok()
            }
        } else {
            None
        };

        Ok(Resolution { page: hit })
    }
    /// Recent administrative activity for this space, newest first.
    fn activity(&self, space_id: u32, offset: Option<u32>) -> Result<ActivityLog> {
        let db = &self.db;
        let sid = space_id;
        let (_, access) = space(db, sid, self.user)?;
        let offset = offset.unwrap_or(0);
        if access < ADMIN {
            return Err("Admins only");
        }
        let n = count(db, &format!("a/{sid}"));
        let window = range(offset, n, 50);
        let more = window.end < n;
        let activity: Vec<Event> = window
            .filter_map(|i| read(db, &format!("a/{sid}/{}", n - i)))
            .collect();

        Ok(ActivityLog { activity, more })
    }
    /// Backlinks and direct children. Continue at nextOffset.
    fn related(&self, space_id: u32, page_id: u32, offset: Option<u32>) -> Result<Connections> {
        related(
            &self.db,
            &self.checked_page(space_id, page_id)?,
            offset.unwrap_or(0),
        )
    }

    /// Load an article, with optional comment paging.
    /// - `sinceRevision`: Revision whose body the reader already has.
    fn page(
        &self,
        space_id: u32,
        page_id: u32,
        offset: Option<u32>,
        since_revision: Option<u32>,
    ) -> Result<Article<'a>> {
        Ok(Article {
            db: self.db,
            user: self.user,
            page: self.checked_page(space_id, page_id)?,
            offset: offset.unwrap_or(0),
            since_revision,
            ids: OnceCell::new(),
        })
    }

    /// Metadata only, newest revisions first.
    fn history(&self, space_id: u32, page_id: u32, offset: Option<u32>) -> Result<History> {
        let db = &self.db;
        let p = self.checked_page(space_id, page_id)?;
        let offset = offset.unwrap_or(0);
        let n = p.revision;
        let mut history = Vec::new();
        let mut size = 0;
        for i in range(offset, n, 40) {
            let h = version(db, &p, n - i)?;
            size += h
                .links
                .iter()
                .chain(h.aliases.iter())
                .map(String::len)
                .sum::<usize>()
                + 1024;
            history.push(h);
            if size > 120 * 1024 {
                break;
            }
        }

        Ok(History {
            more: offset.saturating_add(history.len() as u32) < n,
            history,
        })
    }

    /// Read a past revision under current access rules.
    fn revision(&self, space_id: u32, page_id: u32, revision: u32) -> Result<Snapshot<'a>> {
        let p = self.checked_page(space_id, page_id)?;
        Ok(Snapshot {
            db: self.db,
            page: version(&self.db, &p, revision)?,
        })
    }

    /// Metadata only. Public Files attachments include their content ID.
    fn attachment(&self, space_id: u32, page_id: u32, attachment_id: u32) -> Result<MediaInfo> {
        let item = self.checked_image(space_id, page_id, attachment_id)?;
        Ok(MediaInfo::new(&self.db, item))
    }

    /// Inline image bytes after page membership and attachment ownership checks.
    fn media(&self, space_id: u32, page_id: u32, attachment_id: u32) -> Result<Vec<u8>> {
        self.checked_image(space_id, page_id, attachment_id)?;
        codec::image(&self.db, attachment_id)
    }
}

#[cfg(test)]
#[path = "read_tests.rs"]
mod tests;
#[cfg(test)]
pub(crate) use tests::query;
