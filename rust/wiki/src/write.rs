//! Transaction logic. The adapter aborts on every error so records and
//! secondary indexes change atomically. Neither guest nor UI-supplied
//! identity can reach an authenticated write.
use crate::{codec, model::*, store::*};
use std::collections::BTreeSet;
use wiki_command::Command;
use wiki_command::Command::Comment;
use wiki_command::Command::*;

#[derive(Default)]
pub struct Change {
    pub id: u32,
    pub space: u32,
    pub page: u32,
    pub notify: BTreeSet<String>,
    /// For restricted mutations scoped to the current readers. A change
    /// from public to private invalidates public views as well.
    pub audience: Option<Vec<String>>,
}

struct Action<'a, D> {
    db: &'a D,
    user: &'a str,
    now: u32,
    change: Change,
}

fn name(text: &str, max: usize) -> Result<String> {
    let text = text.trim();
    if text.is_empty() || text.len() > max || text.chars().any(char::is_control) {
        return Err("Name is missing, too long or contains control characters");
    }
    Ok(text.to_owned())
}

fn links(body: &str) -> Result<Vec<String>> {
    let mut unique = BTreeSet::new();
    let mut links = Vec::new();
    for l in body.split("[[").skip(1) {
        let Some((part, _)) = l.split_once("]]") else {
            continue;
        };
        let title = part.split(['|', '#']).next().unwrap_or("").trim();
        if title.is_empty() || title.len() > 140 || title.chars().any(char::is_control) {
            continue;
        }
        if unique.insert(title.to_lowercase()) {
            links.push(title.to_owned());
        }
        if links.len() > 64 {
            return Err("At most 64 distinct links per page");
        }
    }
    Ok(links)
}

fn mentions(text: &str) -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    for (pos, _) in text.match_indices('@') {
        if pos != 0 && !text[..pos].ends_with(|c: char| c.is_whitespace() || "([>".contains(c)) {
            continue;
        }
        let user = text[pos + 1..]
            .split(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '+'))
            .next()
            .unwrap_or("");
        if !user.is_empty() && user.len() <= 32 {
            names.insert(user.to_owned());
        }
        if names.len() >= 16 {
            break;
        }
    }
    names
}

fn require_admin(access: u8) -> Result<()> {
    if access < ADMIN {
        return Err("Admins only");
    }
    Ok(())
}

impl<D: Store> Action<'_, D> {
    fn audit(&self, sid: u32, pid: u32, title: &str, kind: &str) -> Result<()> {
        let id = next(self.db, &format!("a/{sid}"))?;
        let event = Event {
            id,
            actor: self.user.into(),
            kind: kind.into(),
            page_id: pid,
            title: title.into(),
            created_at: self.now,
            space_id: sid,
        };
        save(self.db, &format!("a/{sid}/{id}"), &event);
        Ok(())
    }

    fn notice(&mut self, who: &str, sid: u32, pid: u32, title: &str, kind: &str) -> Result<()> {
        if who == self.user {
            return Ok(());
        }
        let id = next(self.db, &format!("n/{who}"))?;
        let event = Event {
            id,
            actor: self.user.into(),
            kind: kind.into(),
            page_id: pid,
            title: title.into(),
            created_at: self.now,
            space_id: sid,
        };
        save(self.db, &format!("n/{who}/{id}"), &event);
        if id > MAX_NOTICES {
            let expired = id - MAX_NOTICES;
            self.db.remove(&format!("n/{who}/{expired}"));
            self.db.remove(&format!("seen/{who}/{expired}"));
        }
        self.change.notify.insert(who.into());
        Ok(())
    }

    fn announce(&mut self, s: &Space, p: &Page, kind: &str, body: &str, old: &str) -> Result<()> {
        self.audit(s.id, p.id, &p.title, kind)?;
        let mut mentions = mentions(body)
            .difference(&mentions(old))
            .cloned()
            .collect::<BTreeSet<_>>();
        // An arbitrary @name may not be used to spam non-members.
        mentions.retain(|user| role(self.db, s.id, user) >= READ);
        let mut recipients = mentions.clone();
        let mut list = watchers(self.db, s.id, p.id);
        if !s.public {
            let old_len = list.len();
            list.retain(|user| role(self.db, s.id, user) >= READ);
            if list.len() != old_len {
                save(self.db, &format!("w/{}/{}", s.id, p.id), &list);
            }
        }
        recipients.extend(list);
        for user in recipients {
            let access = role(self.db, s.id, &user);
            if (!s.public && access < READ) || (p.deleted && access < ADMIN) {
                continue;
            }
            self.notice(
                &user,
                s.id,
                p.id,
                &p.title,
                if mentions.contains(&user) {
                    "mentioned"
                } else {
                    kind
                },
            )?;
        }
        Ok(())
    }

    fn settings(
        &mut self,
        target: Option<u32>,
        title: String,
        description: String,
        public: bool,
    ) -> Result<u32> {
        let db = self.db;
        let user = self.user;
        let title = name(&title, 80)?;
        if description.len() > 500 {
            return Err("Description exceeds 500 bytes");
        }
        let create = target.is_none();
        let mut s = if let Some(sid) = target {
            let (s, access) = space(db, sid, user)?;
            require_admin(access)?;
            s
        } else {
            let id = next(db, "spaces")?;
            save(db, &format!("m/{id}/{user}"), &OWNER);
            save(
                db,
                &format!("m/{id}"),
                &vec![Member {
                    account: user.into(),
                    role: "owner".into(),
                }],
            );
            Space {
                id,
                owner: user.into(),
                created_at: self.now,
                ..Space::default()
            }
        };
        let sid = s.id;
        self.change.space = sid;
        if !public && !s.public {
            self.change.audience = Some(members(db, sid).into_iter().map(|m| m.account).collect());
        }
        if create || public != s.public {
            index(db, "dir", sid, public)?;
            for member in members(db, sid) {
                index(db, &format!("private/{}", member.account), sid, !public)?;
                self.change.notify.insert(member.account);
            }
        }
        s.public = public;
        s.name = title;
        s.description = description;
        s.updated_at = self.now;
        save(db, &format!("s/{sid}"), &s);
        self.audit(
            sid,
            0,
            &s.name,
            if create {
                "space created"
            } else if public {
                "space updated (public)"
            } else {
                "space updated (members)"
            },
        )?;
        Ok(sid)
    }

    fn assign(&mut self, s: &Space, access: u8, account: &str, desired: &str) -> Result<u32> {
        require_admin(access)?;
        let sid = s.id;
        let db = self.db;
        let user = account;
        let new = ROLES
            .iter()
            .position(|&x| x == desired)
            .ok_or("Unknown role")? as u8;
        let current = role(db, sid, user);
        if current >= access || new >= access {
            return Err("You may only manage lower roles");
        }
        if new == 0 && current == 0 {
            return Err("Unknown space member");
        }
        if current == new {
            return Ok(sid);
        }
        let mut roster = members(db, sid);
        roster.retain(|m| m.account != user);
        if new == 0 {
            db.remove(&format!("m/{sid}/{user}"));
        } else {
            if roster.len() >= 128 {
                return Err("Space membership limit reached");
            }
            roster.push(Member {
                account: user.into(),
                role: desired.to_owned(),
            });
            save(db, &format!("m/{sid}/{user}"), &new);
        }
        save(db, &format!("m/{sid}"), &roster);
        if !s.public {
            index(db, &format!("private/{user}"), sid, new > 0)?;
        }
        self.audit(sid, 0, &format!("@{user} → {}", desired), "role")?;
        self.change.notify.insert(user.into());
        if new != 0 {
            self.notice(user, sid, 0, &s.name, "role")?;
        }
        Ok(sid)
    }

    fn mark(&mut self, id: u32) -> Result<u32> {
        let user = self.user;
        let latest = count(self.db, &format!("n/{user}"));
        if id == 0 {
            save(self.db, &format!("seen/{user}"), &latest);
        } else {
            if id > latest || latest - id >= MAX_NOTICES {
                return Err("Notification unavailable");
            }
            self.db.put(&format!("seen/{user}/{id}"), &[1]);
        }
        self.change.notify.insert(user.into());
        Ok(id)
    }

    fn watch(&self, sid: u32, pid: u32, enable: bool) -> Result<u32> {
        let mut watching = watchers(self.db, sid, pid);
        watching.retain(|who| who != self.user);
        if enable {
            if watching.len() >= 128 && !space(self.db, sid, self.user)?.0.public {
                watching.retain(|user| role(self.db, sid, user) >= READ);
            }
            if watching.len() >= 128 {
                return Err("Page watch list is full");
            }
            watching.push(self.user.to_string());
        }
        save(self.db, &format!("w/{sid}/{pid}"), &watching);
        Ok(pid)
    }

    fn discuss(&mut self, s: &Space, p: &Page, access: u8, command: Command) -> Result<u32> {
        if p.deleted || access < READ {
            return Err("Only members can discuss active pages");
        }
        let db = self.db;
        let (sid, pid) = (s.id, p.id);
        let key = format!("comments/{sid}/{pid}");
        let mut ids: Vec<u32> = read(db, &key).unwrap_or_default();
        match command {
            RemoveComment { comment_id: id, .. } => {
                let record = format!("c/{sid}/{pid}/{id}");
                let c: crate::model::Comment = read(db, &record).ok_or("Comment unavailable")?;
                if c.author != self.user {
                    require_admin(access)?;
                }
                ids.retain(|&n| n != id);
                save(db, &key, &ids);
                db.remove(&record);
                self.audit(sid, pid, &p.title, "comment removed")?;
                Ok(id)
            }
            Comment { body, .. } => {
                if body.trim().is_empty() || body.len() > 2048 {
                    return Err("Enter a comment up to 2048 bytes");
                }
                if ids.len() >= 4096 {
                    return Err("Discussion is full");
                }
                let id = next(db, &format!("c/{sid}/{pid}"))?;
                let c = crate::model::Comment {
                    id,
                    author: self.user.into(),
                    created_at: self.now,
                    body,
                };
                save(db, &format!("c/{sid}/{pid}/{id}"), &c);
                ids.push(id);
                save(db, &key, &ids);
                self.announce(s, p, "commented", &c.body, "")?;
                Ok(id)
            }

            _ => Err("Expected discussion action"),
        }
    }

    fn attach(&mut self, s: &Space, p: &Page, access: u8, command: Command) -> Result<u32> {
        can_edit(access, p)?;
        let sid = s.id;
        let list = format!("f/{sid}/{}", p.id);
        let mut items: Vec<Attachment> = read(self.db, &list).unwrap_or_default();
        if items.len() >= 64 {
            return Err("At most 64 images per page");
        }
        let id = next(self.db, "files")?;
        let (filename, mime) = match command {
            Attach {
                name, mime, data, ..
            } => {
                if data.len() > 65536 {
                    return Err("Image exceeds 64 KiB");
                }
                let matches = match mime.as_str() {
                    "image/png" => data.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10]),
                    "image/jpeg" => data.starts_with(&[255, 216, 255]),
                    "image/webp" => data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP"),
                    _ => false,
                };
                if !matches {
                    return Err("Use a PNG, JPEG or WebP image");
                }
                codec::put_image(self.db, id, &data)?;
                (name, mime)
            }
            AttachFile {
                name,
                mime,
                cid,
                size,
                ..
            } => {
                if !s.public {
                    return Err("Files uploads are only available in public spaces");
                }
                if !matches!(mime.as_str(), "image/png" | "image/jpeg" | "image/webp") {
                    return Err("Use a PNG, JPEG or WebP image");
                }
                codec::put_file(self.db, id, &cid, size)?;
                (name, mime)
            }
            _ => return Err("Expected attachment action"),
        };
        let name = name(&filename, 120)?;
        items.push(Attachment {
            id,
            name,
            author: self.user.into(),
            created_at: self.now,
            mime,
        });
        save(self.db, &list, &items);
        self.audit(sid, p.id, &p.title, "image added")?;
        Ok(id)
    }

    /// Reject cycles before changing either edge count. When an old parent
    /// was trashed, its restored child becomes a root so it stays reachable.
    fn move_page(&self, before: &Page, p: &mut Page, restoring: bool) -> Result<()> {
        let sid = p.space_id;
        let old = if before.deleted { 0 } else { before.parent_id };
        if p.deleted && count(self.db, &format!("kids/{sid}/{}", p.id)) > 0 {
            return Err("Move or trash this page's children first");
        }
        if restoring && p.parent_id != 0 && page(self.db, sid, p.parent_id, READ).is_err() {
            p.parent_id = 0;
        }
        let new = if p.deleted { 0 } else { p.parent_id };
        if old == new {
            return Ok(());
        }
        let mut parent = new;
        let mut depth = 0;
        while parent != 0 {
            if parent == p.id {
                return Err("A page cannot be its own ancestor");
            }
            depth += 1;
            if depth > 64 {
                return Err("Choose a parent closer to the root");
            }
            parent = page(self.db, sid, parent, READ)?.parent_id;
        }
        if old != 0 {
            let key = format!("kids/{sid}/{old}");
            let remaining = count(self.db, &key)
                .checked_sub(1)
                .ok_or("Child index inconsistent")?;
            save(self.db, &key, &remaining);
        }
        if new != 0 {
            next(self.db, &format!("kids/{sid}/{new}"))?;
        }
        Ok(())
    }

    fn title(&self, p: &mut Page, title: &str) -> Result<()> {
        let title = name(title, 140)?;
        if title.contains(['[', ']', '#', '|']) {
            return Err("A title cannot contain brackets, # or |");
        }
        let normalized = title.to_lowercase();
        let key = format!("t/{}/{normalized}", p.space_id);
        let existing = count(self.db, &key);
        if existing != 0 && existing != p.id {
            return Err("Title already used by a page, redirect or trashed page");
        }
        if !p.title.is_empty() && p.title.to_lowercase() != normalized {
            p.aliases.retain(|old| old.to_lowercase() != normalized);
            if p.aliases.len() >= 24 {
                return Err("This page has reached 24 redirects. Choose a former title");
            }
            p.aliases.push(p.title.clone());
        }
        p.title = title;
        if existing == 0 {
            save(self.db, &key, &p.id);
        }
        Ok(())
    }

    fn revise(&mut self, s: &mut Space, access: u8, before: Page, command: Command) -> Result<u32> {
        let db = self.db;
        let sid = s.id;
        let create = before.id == 0;
        let editing = matches!(command, Save { .. } | Restore { .. });
        let restoring = matches!(command, Restore { .. } | Undelete { .. });
        let trash = matches!(command, Trash { .. });
        let base_revision = match command {
            Save { base_revision, .. }
            | Protect { base_revision, .. }
            | Restore { base_revision, .. }
            | Trash { base_revision, .. }
            | Undelete { base_revision, .. } => base_revision,
            _ => return Err("Expected revision action"),
        };
        if base_revision != before.revision {
            return Err("Revision conflict. Review the latest version before saving.");
        }
        if editing {
            can_edit(access, &before)?;
        } else {
            require_admin(access)?;
        }
        let mut p = before.clone();
        if create {
            p.id = next(db, &format!("p/{sid}"))?;
            p.space_id = sid;
            p.created_at = self.now;
            p.created_by = self.user.into();
        }
        let pid = p.id;
        self.change.page = pid;
        let previous = if create {
            String::new()
        } else {
            codec::body(db, sid, pid, before.revision)?
        };
        let (kind, body) = match command {
            Save {
                body,
                title,
                tags,
                summary,
                parent_id,
                ..
            } => {
                let body = codec::apply_edit(&previous, &body)?;
                if body.trim().is_empty() {
                    return Err("Write something on the page before publishing");
                }
                if body.len() > MAX_BODY {
                    return Err("Page exceeds 48 KiB");
                }
                if summary.len() > 240 {
                    return Err("Summary exceeds 240 bytes");
                }
                if tags.len() > 12 {
                    return Err("Choose at most twelve tags");
                }
                self.title(&mut p, &title)?;
                p.parent_id = parent_id;
                p.tags.clear();
                let mut seen = BTreeSet::new();
                for tag in tags {
                    let tag = name(&tag, 36)?;
                    if seen.insert(tag.to_lowercase()) {
                        p.tags.push(tag);
                    }
                }
                p.links = links(&body)?;
                p.summary = summary;
                (if create { "created" } else { "edited" }, body)
            }
            Restore { revision, .. } => {
                let snapshot = version(db, &before, revision)?;
                self.title(&mut p, &snapshot.title)?;
                p.tags = snapshot.tags;
                p.links = snapshot.links;
                p.parent_id = snapshot.parent_id;
                // Restoring text never rolls back administrative protection.
                p.summary = format!("Restored revision {}", snapshot.revision);
                ("restored", codec::body(db, sid, pid, snapshot.revision)?)
            }
            Protect { protected, .. } => {
                if p.deleted {
                    return Err("Recover the page first");
                }
                p.protected = protected;
                p.summary = if p.protected {
                    "Protected page"
                } else {
                    "Removed protection"
                }
                .into();
                (
                    if p.protected {
                        "protected"
                    } else {
                        "unprotected"
                    },
                    previous.clone(),
                )
            }
            Trash { .. } | Undelete { .. } => {
                // Re-authorize historical inbox entries on visibility changes.
                self.change.page = 0;
                if p.deleted == trash {
                    return Err("Page already in that state");
                }
                p.deleted = trash;
                p.summary = if trash {
                    "Moved to trash"
                } else {
                    "Recovered from trash"
                }
                .into();
                (
                    if trash { "trashed" } else { "undeleted" },
                    previous.clone(),
                )
            }
            _ => return Err("Unknown action"),
        };
        self.move_page(&before, &mut p, restoring)?;
        if create || p.deleted != before.deleted {
            index(db, &format!("active/{sid}"), pid, !p.deleted)?;
        }
        if !create {
            save(db, &format!("v/{sid}/{pid}/{}", before.revision), &before);
        }
        p.updated_by = self.user.into();
        p.updated_at = self.now;
        p.revision = p.revision.checked_add(1).ok_or("Revision limit reached")?;
        p.bytes = body.len() as u32;
        p.stored_bytes = codec::store(db, sid, pid, p.revision, &previous, &body)?;
        crate::index::update(db, &before, &previous, &p, &body)?;
        save(db, &format!("p/{sid}/{pid}"), &p);
        s.updated_at = self.now;
        save(db, &format!("s/{sid}"), s);
        if create {
            self.watch(sid, pid, true)?;
        }
        self.announce(s, &p, kind, &body, &previous)?;
        Ok(pid)
    }

    fn dispatch(&mut self, command: Command) -> Result<u32> {
        let sid = match command {
            CreateSpace {
                name,
                description,
                public,
                ..
            } => return self.settings(None, name, description, public),
            UpdateSpace {
                space_id,
                name,
                description,
                public,
            } => return self.settings(Some(space_id), name, description, public),
            MarkRead { notice_id } => return self.mark(notice_id),
            SetRole { space_id, .. }
            | Backfill { space_id, .. }
            | Save { space_id, .. }
            | Protect { space_id, .. }
            | Restore { space_id, .. }
            | Trash { space_id, .. }
            | Undelete { space_id, .. }
            | Watch { space_id, .. }
            | Comment { space_id, .. }
            | RemoveComment { space_id, .. }
            | Attach { space_id, .. }
            | AttachFile { space_id, .. } => space_id,
        };
        self.change.space = sid;
        let (mut s, access) = space(self.db, sid, self.user)?;
        let mut audience = if matches!(command, Watch { .. }) {
            Some(vec![self.user.into()])
        } else if !s.public {
            // Capture the old membership too, so a revoked member's active
            // views are forced to ask again and receive an access error.
            Some(
                members(self.db, sid)
                    .into_iter()
                    .map(|m| m.account)
                    .collect::<Vec<_>>(),
            )
        } else {
            None
        };
        if let SetRole { account, role, .. } = command {
            require_admin(access)?;
            let account = if role != "none" || account.starts_with('#') {
                self.db.canonical(&account).ok_or("No such Psi account")?
            } else {
                account
            };
            if let Some(names) = audience.as_mut() {
                if !names.contains(&account) {
                    names.push(account.clone());
                }
            }
            self.change.audience = audience;
            return self.assign(&s, access, &account, &role);
        }
        self.change.audience = audience;
        let pid = command.target();
        if matches!(command, Backfill { .. }) {
            require_admin(access)?;
            crate::index::backfill(self.db, sid, pid)?;
            return Ok(pid);
        }
        self.change.page = pid;
        let p = if pid == 0 && matches!(command, Save { .. }) {
            Page::default()
        } else {
            page(self.db, sid, pid, access)?
        };
        match command {
            Watch { watching, .. } => self.watch(sid, pid, watching),
            Comment { .. } | RemoveComment { .. } => self.discuss(&s, &p, access, command),
            Attach { .. } | AttachFile { .. } => self.attach(&s, &p, access, command),
            _ => self.revise(&mut s, access, p, command),
        }
    }
}

pub fn execute(db: &impl Store, user: &str, now: u32, command: Command) -> Result<Change> {
    if user.is_empty() {
        return Err("Sign in to make changes");
    }
    let token = command.receipt().unwrap_or_default().to_owned();
    let key = format!("receipts/{user}");
    let mut receipts = Vec::<(String, u32)>::new();
    if !token.is_empty() {
        if token.len() > 64
            || !token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err("Invalid receipt token");
        }
        receipts = read(db, &key).unwrap_or_default();
        if receipts.iter().any(|(prior, _)| prior == &token) {
            return Err("Already saved. Refresh to see your changes.");
        }
    }
    let mut action = Action {
        db,
        user,
        now,
        change: Change::default(),
    };
    let id = action.dispatch(command)?;
    if !token.is_empty() {
        if receipts.len() >= 16 {
            receipts.remove(0);
        }
        receipts.push((token, id));
        save(db, &key, &receipts);
    }
    action.change.id = id;
    Ok(action.change)
}

// Old fixture vocabulary is confined to the offline test build. Running
// this shim through execute exercises the same action engine as the chain.
#[cfg(test)]
pub fn apply(db: &impl Store, user: &str, now: u32, request: &str) -> Result<Change> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use serde::Deserialize;
    use wiki_command::Edit;
    #[derive(Deserialize, Default)]
    #[serde(rename_all = "camelCase", default, deny_unknown_fields)]
    struct Request {
        op: String,
        space_id: u32,
        page_id: u32,
        revision: u32,
        base_revision: u32,
        parent_id: u32,
        notice_id: Option<u32>,
        comment_id: u32,
        name: String,
        description: String,
        public: Option<bool>,
        account: String,
        role: String,
        title: String,
        body: String,
        summary: String,
        tags: Vec<String>,
        protected: Option<bool>,
        watching: Option<bool>,
        data: String,
        #[serde(rename = "_receipt")]
        receipt: String,
    }

    let r: Request = serde_json::from_str(request).map_err(|_| "Malformed wiki action")?;
    let Request {
        op,
        space_id,
        page_id,
        revision,
        base_revision,
        parent_id,
        notice_id,
        comment_id,
        name,
        description,
        public,
        account,
        role,
        title,
        body,
        summary,
        tags,
        protected,
        watching,
        data,
        receipt,
    } = r;
    let command = match op.as_str() {
        "createSpace" => CreateSpace {
            name,
            description,
            public: public.ok_or("Specify a visibility")?,
            receipt,
        },
        "updateSpace" => UpdateSpace {
            space_id,
            name,
            description,
            public: public.ok_or("Specify a visibility")?,
        },
        "setRole" => SetRole {
            space_id,
            account,
            role,
        },
        "save" => Save {
            space_id,
            page_id,
            base_revision,
            title,
            parent_id,
            tags,
            summary,
            body: Edit::between("", &body),
            receipt,
        },
        "protect" => Protect {
            space_id,
            page_id,
            base_revision,
            protected: protected.ok_or("Specify protection")?,
        },
        "restore" => Restore {
            space_id,
            page_id,
            base_revision,
            revision,
        },
        "trash" => Trash {
            space_id,
            page_id,
            base_revision,
        },
        "undelete" => Undelete {
            space_id,
            page_id,
            base_revision,
        },
        "watch" => Watch {
            space_id,
            page_id,
            watching: watching.ok_or("Specify watch status")?,
        },
        "comment" => Comment {
            space_id,
            page_id,
            body,
        },
        "removeComment" => RemoveComment {
            space_id,
            page_id,
            comment_id,
        },
        "markRead" => MarkRead {
            notice_id: notice_id.ok_or("Specify the notice ID")?,
        },
        "attach" => {
            let (mime, encoded) = data
                .strip_prefix("data:")
                .and_then(|s| s.split_once(";base64,"))
                .ok_or("Expected image data URL")?;
            Attach {
                space_id,
                page_id,
                name,
                mime: mime.to_owned(),
                data: STANDARD.decode(encoded).map_err(|_| "Invalid image data")?,
                receipt,
            }
        }
        "backfill" => Backfill { space_id, page_id },
        _ => return Err("Unknown wiki action"),
    };
    execute(db, user, now, command)
}
