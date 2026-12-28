//! Transactional map for running the real command/query engines in isolation.
//! No production account, disk data, or disposable chain is needed.
use crate::{
    codec, read,
    store::{Result, Store},
    write,
};
use serde_json::{json, Value};
use std::{cell::RefCell, collections::BTreeMap};

#[derive(Default)]
struct Memory(RefCell<BTreeMap<String, Vec<u8>>>);

impl Store for Memory {
    fn get(&self, key: &str) -> Option<Vec<u8>> {
        self.0.borrow().get(key).cloned()
    }
    fn put(&self, key: &str, value: &[u8]) {
        self.0.borrow_mut().insert(key.to_string(), value.to_vec());
    }
    fn remove(&self, key: &str) {
        self.0.borrow_mut().remove(key);
    }
    fn canonical(&self, account: &str) -> Option<String> {
        match account {
            "alice" | "bob" | "charlie" | "dan" | "erin" | "1" | "alice+2" => Some(account.into()),
            "this-is-a-long-account" | "#longid" => Some("this-is-a-long-account".into()),
            _ => None,
        }
    }
}

impl Memory {
    fn apply(&self, user: &str, args: Value) -> Result<write::Change> {
        let snapshot = self.0.borrow().clone();
        let result = write::apply(self, user, 1_808_000_000, &args.to_string());
        if result.is_err() {
            self.0.replace(snapshot);
        }
        result
    }
    fn act(&self, user: &str, args: Value) -> u32 {
        self.apply(user, args).unwrap().id
    }
    fn q(&self, user: &str, args: Value) -> Value {
        read::query(self, user, &args.to_string()).unwrap()
    }
    fn grant(&self, user: &str, role: &str) {
        self.act(
            "alice",
            json!({"op":"setRole","spaceId":1,"account":user,"role":role}),
        );
    }
    fn read_page(&self, user: &str) -> Value {
        self.q(user, json!({"op":"page","spaceId":1,"pageId":1}))
    }
}

fn wiki(public: bool) -> Memory {
    let db = Memory::default();
    let id = db.act(
        "alice",
        json!({"op":"createSpace","name":"Library","public":public,"_receipt":"initial"}),
    );
    assert_eq!(id, 1);
    db
}
fn draft(title: &str, body: &str) -> Value {
    json!({"op":"save","spaceId":1,"pageId":0,"title":title,"body":body,"summary":"First draft","tags":["Garden","garden","Team"],"baseRevision":0,"parentId":0})
}
fn edit(rev: u32, title: &str, body: &str) -> Value {
    let mut save = draft(title, body);
    save["pageId"] = json!(1);
    save["baseRevision"] = json!(rev);
    save
}

#[test]
fn public_discovery_and_guest_boundaries() {
    let db = wiki(true);
    db.act("alice", draft("Welcome", "Hello"));
    let dir = db.q("", json!({"op":"spaces"}));
    assert_eq!(dir["spaces"][0]["role"], "none");
    assert_eq!(dir["user"], "");
    assert_eq!(db.read_page("")["body"], "Hello");
    assert_eq!(
        db.q("", json!({"op":"space","spaceId":1}))["members"],
        json!([])
    );
    assert!(db.apply("", draft("Unpublished", "Content")).is_err());
    assert!(db.apply("bob", edit(1, "Welcome", "Bad edit")).is_err());
    assert!(db
        .apply(
            "bob",
            json!({"op":"comment","spaceId":1,"pageId":1,"body":"hello"})
        )
        .is_err());
    assert!(db
        .apply(
            "bob",
            json!({"op":"watch","spaceId":1,"pageId":1,"watching":true})
        )
        .is_ok());
}

#[test]
fn directory_privacy_flips_and_membership_changes() {
    let db = wiki(false);
    db.grant("bob", "reader");
    db.grant("1", "reader");
    db.act(
        "alice",
        json!({"op":"createSpace","name":"Visible","public":true}),
    );
    let spaces = |u: &str| {
        db.q(u, json!({"op":"spaces"}))["spaces"]
            .as_array()
            .unwrap()
            .clone()
    };
    assert_eq!(spaces("").len(), 1);
    assert_eq!(spaces("1").len(), 2);
    assert_eq!(spaces("bob")[0]["role"], "reader");
    assert_eq!(spaces("alice")[0]["role"], "owner");
    let update = |public| json!({"op":"updateSpace","spaceId":1,"public":public,"name":"Library"});
    db.act("alice", update(true));
    assert_eq!(spaces("").len(), 2);
    assert_eq!(spaces("bob").len(), 2);
    let event = db.apply("alice", update(false)).unwrap();
    assert!(event.audience.is_none());
    db.grant("bob", "none");
    assert_eq!(spaces("bob").len(), 1);
    assert_eq!(spaces("1").len(), 2);
}

#[test]
fn admin_boundaries_and_real_account_checks() {
    let db = wiki(false);
    db.grant("bob", "admin");
    db.grant("charlie", "admin");
    let assign = |account, role| json!({"op":"setRole","spaceId":1,"account":account,"role":role});
    for (user, target, role) in [
        ("alice", "alice", "none"),
        ("alice", "missing", "reader"),
        ("bob", "charlie", "editor"),
        ("bob", "alice", "reader"),
        ("bob", "dan", "admin"),
        ("bob", "bob", "none"),
        ("alice", "bob", "owner"),
    ] {
        assert!(db.apply(user, assign(target, role)).is_err());
    }
    db.act("bob", assign("dan", "editor"));
    db.act("dan", draft("Proposal", "Ready"));
    assert!(db.apply("dan", assign("erin", "reader")).is_err());
    assert!(read::query(&db, "dan", r#"{"op":"activity","spaceId":1}"#).is_err());
    assert_eq!(
        db.q("alice", json!({"op":"activity","spaceId":1}))["activity"][0]["kind"],
        "created"
    );
}

#[test]
fn revocation_rechecks_every_read_path() {
    let db = wiki(false);
    db.grant("bob", "reader");
    db.act("alice", draft("Plans", "Ask @bob for input"));
    assert_eq!(db.q("bob", json!({"op":"badge"}))["count"], 2);
    let revoked = db
        .apply(
            "alice",
            json!({"op":"setRole","spaceId":1,"account":"bob","role":"none"}),
        )
        .unwrap();
    assert!(revoked.audience.unwrap().contains(&"bob".into()));
    assert!(revoked.notify.contains("bob"));
    for op in [
        "page",
        "history",
        "revision",
        "space",
        "activity",
        "attachment",
        "search",
    ] {
        let q = json!({"op":op,"spaceId":1,"pageId":1,"revision":1,"attachmentId":1,"query":"ask","user":"alice"});
        assert!(read::query(&db, "bob", &q.to_string()).is_err());
    }
    assert_eq!(db.q("bob", json!({"op":"badge"}))["count"], 0);
    assert_eq!(db.q("bob", json!({"op":"notices"}))["notices"], json!([]));
}

#[test]
fn role_protection_conflicts_and_restore() {
    let db = wiki(false);
    db.grant("bob", "editor");
    db.grant("dan", "reader");
    db.act("alice", draft("Title", "Original"));
    db.act("bob", edit(1, "Title", "Revision two"));
    assert!(db.apply("alice", edit(1, "No", "Lost update")).is_err());
    let lock = json!({"op":"protect","spaceId":1,"pageId":1,"protected":true,"baseRevision":2});
    assert!(db.apply("bob", lock.clone()).is_err());
    db.act("alice", lock);
    assert!(db.apply("bob", edit(3, "Title", "Oops")).is_err());
    let restore = json!({"op":"restore","spaceId":1,"pageId":1,"revision":1,"baseRevision":3});
    assert!(db.apply("bob", restore.clone()).is_err());
    db.act("alice", restore);
    let result = db.read_page("dan");
    assert_eq!(result["page"]["protected"], true);
    assert_eq!(result["body"], "Original");
    assert_eq!(result["page"]["revision"], 4);
    let v = db.q(
        "bob",
        json!({"op":"revision","spaceId":1,"pageId":1,"revision":2}),
    );
    assert_eq!(v["body"], "Revision two");
    assert_eq!(v["page"]["updatedBy"], "bob");
}

#[test]
fn rename_redirects_and_titles_in_trash() {
    let db = wiki(true);
    db.act(
        "alice",
        draft(
            "Startup",
            "See [[Tools|tools]], [[tools]] and [[Guide#Heading]].",
        ),
    );
    let p = db.read_page("");
    assert_eq!(p["page"]["links"], json!(["Tools", "Guide"]));
    assert_eq!(p["page"]["tags"], json!(["Garden", "Team"]));
    db.act("alice", edit(1, "Getting started", "Ready"));
    assert_eq!(db.read_page("")["page"]["aliases"], json!(["Startup"]));
    assert!(db.apply("alice", draft("STARTUP", "Collision")).is_err());
    db.act(
        "alice",
        json!({"op":"trash","spaceId":1,"pageId":1,"baseRevision":2}),
    );
    assert!(db
        .apply("alice", draft("getting started", "Collision"))
        .is_err());
    assert_eq!(
        db.q("", json!({"op":"space","spaceId":1}))["pages"],
        json!([])
    );
    assert_eq!(
        db.q("alice", json!({"op":"space","spaceId":1}))["pages"][0]["deleted"],
        true
    );
    db.act(
        "alice",
        json!({"op":"undelete","spaceId":1,"pageId":1,"baseRevision":3}),
    );
    db.act("alice", edit(4, "Startup", "Ready"));
    assert_eq!(
        db.read_page("")["page"]["aliases"],
        json!(["Getting started"])
    );
}

#[test]
fn hierarchy_cycles_and_recovery() {
    let db = wiki(true);
    db.act("alice", draft("Parent", "One"));
    let mut child = draft("Child", "Two");
    child["parentId"] = json!(1);
    db.act("alice", child);
    let mut cycle = edit(1, "Parent", "Three");
    cycle["parentId"] = json!(2);
    assert!(db.apply("alice", cycle).is_err());
    let trash = |id| json!({"op":"trash","spaceId":1,"pageId":id,"baseRevision":1});
    assert!(db.apply("alice", trash(1)).is_err());
    db.act("alice", trash(2));
    db.act("alice", trash(1));
    db.act(
        "alice",
        json!({"op":"undelete","spaceId":1,"pageId":2,"baseRevision":2}),
    );
    assert_eq!(
        db.q("", json!({"op":"page","spaceId":1,"pageId":2}))["page"]["parentId"],
        0
    );
}

#[test]
fn mention_and_watch_dedupe_inbox_and_moderation() {
    let db = wiki(true);
    db.grant("bob", "reader");
    db.grant("dan", "editor");
    db.act("alice", draft("Guide", "alpha"));
    db.act("bob", json!({"op":"markRead","noticeId":0}));
    db.act(
        "bob",
        json!({"op":"watch","spaceId":1,"pageId":1,"watching":true}),
    );
    db.act("alice", edit(1, "Guide", "alpha @bob @bob @unregistered"));
    let notices = |user: &str| db.q(user, json!({"op":"badge"}));
    assert_eq!(notices("bob")["count"], 1);
    assert_eq!(notices("bob")["notices"][0]["kind"], "mentioned");
    assert_eq!(notices("unregistered")["count"], 0);
    db.act("bob", json!({"op":"markRead","noticeId":2}));
    assert_eq!(notices("bob")["count"], 0);
    db.act(
        "bob",
        json!({"op":"comment","spaceId":1,"pageId":1,"body":"Thanks!"}),
    );
    assert_eq!(notices("alice")["count"], 1);
    assert_eq!(notices("bob")["count"], 0);
    let remove = json!({"op":"removeComment","spaceId":1,"pageId":1,"commentId":1});
    assert!(db.apply("dan", remove.clone()).is_err());
    db.act("alice", remove);
    assert_eq!(db.read_page("")["comments"], json!([]));
}

#[test]
fn receipt_idempotency_and_per_caller_isolation() {
    let db = wiki(true);
    let query = json!({"op":"receipt","token":"initial"});
    assert_eq!(db.q("alice", query.clone())["id"], 1);
    assert_eq!(db.q("bob", query)["id"], 0);
    let mut page = draft("Hello", "First");
    page["_receipt"] = json!("initial");
    assert!(db.apply("alice", page).is_err());
    assert_eq!(db.act("alice", draft("Hello", "First")), 1);
}

#[test]
fn bounded_inputs_and_unknown_fields() {
    let db = wiki(true);
    let mut forged = draft("Hello", "First");
    forged["user"] = json!("bob");
    assert!(db.apply("alice", forged).is_err());
    for invalid in [
        draft("Bad|Title", "First"),
        draft("Title", " "),
        draft("Title", &"x".repeat(49153)),
        draft(&"x".repeat(141), "Text"),
    ] {
        assert!(db.apply("alice", invalid).is_err());
    }
    assert_eq!(db.act("alice", draft("Title", &"x".repeat(49152))), 1);
}

#[test]
fn image_scope_and_restricted_edits() {
    let db = wiki(true);
    db.grant("bob", "reader");
    db.act("alice", draft("Image", "Logo"));
    db.act("alice", draft("Other", "Separate"));
    let data="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    let file = json!({"op":"attach","spaceId":1,"pageId":1,"name":"logo.png","data":data});
    assert!(db.apply("bob", file.clone()).is_err());
    db.act("alice", file);
    let query = |id| json!({"op":"attachment","spaceId":1,"pageId":id,"attachmentId":1});
    assert_eq!(db.q("", query(1))["data"], data);
    assert!(read::query(&db, "alice", &query(2).to_string()).is_err());
    assert!(db.apply("alice",json!({"op":"attach","spaceId":1,"pageId":1,"name":"bad.png","data":"data:image/png;base64,SGVsbG8="})).is_err());
}

#[test]
fn paginated_search_and_revision_lists() {
    let db = wiki(true);
    for i in 1..=15 {
        db.act(
            "alice",
            draft(
                &format!("Note {i}"),
                if i == 13 { "needle" } else { "haystack" },
            ),
        );
    }
    let q = |offset| {
        db.q(
            "",
            json!({"op":"search","spaceId":1,"query":"NEEDLE","offset":offset}),
        )
    };
    assert_eq!(q(0)["pages"][0]["title"], "Note 13");
    assert_eq!(q(0)["nextOffset"], 15);
    assert_eq!(q(0)["more"], false);
    for i in 1..=40 {
        db.act("alice", edit(i, "Note 1", &format!("Edition {i}")));
    }
    let h = |offset| {
        db.q(
            "",
            json!({"op":"history","spaceId":1,"pageId":1,"offset":offset}),
        )
    };
    assert_eq!(h(0)["more"], true);
    assert_eq!(h(40)["history"][0]["revision"], 1);
    assert_eq!(h(40)["more"], false);
    assert_eq!(h(u32::MAX)["history"], json!([]));
}

#[test]
fn checkpoints_delta_utf8_and_corruption() {
    let db = Memory::default();
    let mut old = String::new();
    let mut history = Vec::new();
    let mut input = 0;
    let mut stored = 0;
    for i in 1..=40 {
        let current = format!(
            "{} {} {}",
            "你好".repeat(500),
            if i % 2 == 0 { "ë" } else { "é" },
            "🌍".repeat(1000)
        );
        input += current.len();
        stored += codec::store(&db, 1, 1, i, &old, &current).unwrap() as usize;
        old = current.clone();
        history.push(current);
    }
    eprintln!("40-revision UTF-8 fixture: {input} source bytes, {stored} stored body bytes");
    assert!(stored < input / 8);
    for (idx, expected) in history.iter().enumerate() {
        assert_eq!(codec::body(&db, 1, 1, idx as u32 + 1).unwrap(), *expected);
    }
    db.remove("b/1/1/8");
    assert!(codec::body(&db, 1, 1, 8).is_err());
    assert_eq!(codec::body(&db, 1, 1, 9).unwrap(), history[8]);
    db.put("b/1/1/10", &[2, 255, 255, 255, 255]);
    assert!(codec::body(&db, 1, 1, 10).is_err());
}

#[test]
fn registered_spelling_and_numbered_accounts_share_consistent_roles() {
    let db = wiki(false);
    db.grant("#longid", "editor");
    db.grant("alice+2", "reader");
    assert_eq!(
        db.q("this-is-a-long-account", json!({"op":"space","spaceId":1}))["space"]["role"],
        "editor"
    );
    assert_eq!(
        db.q("alice+2", json!({"op":"space","spaceId":1}))["space"]["role"],
        "reader"
    );
    db.act(
        "this-is-a-long-account",
        draft("One", "@alice+2 please read"),
    );
    assert_eq!(
        db.read_page("alice+2")["page"]["updatedBy"],
        "this-is-a-long-account"
    );
    assert_eq!(db.q("alice+2", json!({"op":"badge"}))["count"], 2);
}

#[test]
fn indexed_resolution_handles_aliases_and_hidden_pages() {
    let db = wiki(true);
    db.act("alice", draft("One", "First"));
    db.act("alice", edit(1, "Two", "Second"));
    let lookup = |title: &str| db.q("", json!({"op":"resolve","spaceId":1,"title":title}));
    assert_eq!(lookup("  oNe ")["page"]["id"], 1);
    assert_eq!(lookup("Two")["page"]["id"], 1);
    assert_eq!(lookup("Three")["page"], Value::Null);
    db.act(
        "alice",
        json!({"op":"trash","spaceId":1,"pageId":1,"baseRevision":2}),
    );
    assert_eq!(lookup("One")["page"], Value::Null);
}

#[test]
fn inbox_retention_pagination_and_visibility_changes() {
    let db = wiki(false);
    db.grant("bob", "reader");
    db.act("alice", draft("Signal", "Initial"));
    db.act(
        "bob",
        json!({"op":"watch","spaceId":1,"pageId":1,"watching":true}),
    );
    for i in 0..205 {
        db.act(
            "alice",
            json!({"op":"comment","spaceId":1,"pageId":1,"body":format!("Comment {i}")}),
        );
    }
    let fetch = |op: &str, offset| db.q("bob", json!({"op":op,"offset":offset}));
    let badge = fetch("badge", 0);
    assert_eq!(badge["count"], 200);
    assert_eq!(badge["notices"].as_array().unwrap().len(), 8);
    let first = fetch("notices", 0);
    assert_eq!(first["count"], 200);
    assert_eq!(first["notices"][0]["id"], 206);
    assert_eq!(first["more"], true);
    let last = fetch("notices", 150);
    assert_eq!(last["notices"][49]["id"], 7);
    assert_eq!(last["more"], false);
    let old = json!({"op":"markRead","noticeId":6});
    assert!(db.apply("bob", old).is_err());
    let trashed = db
        .apply(
            "alice",
            json!({"op":"trash","spaceId":1,"pageId":1,"baseRevision":1}),
        )
        .unwrap();
    assert_eq!(trashed.page, 0);
    assert_eq!(fetch("badge", 0)["count"], 0);
    db.act(
        "alice",
        json!({"op":"undelete","spaceId":1,"pageId":1,"baseRevision":2}),
    );
    assert_eq!(fetch("badge", 0)["count"], 200);
    db.act("bob", json!({"op":"markRead","noticeId":0}));
    assert_eq!(fetch("badge", 0)["count"], 0);
    let page = db.q(
        "bob",
        json!({"op":"page","spaceId":1,"pageId":1,"offset":180}),
    );
    assert_eq!(page["comments"].as_array().unwrap().len(), 25);
    assert_eq!(page["comments"][0]["body"], "Comment 24");
}

#[test]
fn media_access_is_rechecked_on_role_and_visibility_changes() {
    let db = wiki(true);
    db.act("alice", draft("Photos", "Image"));
    db.grant("bob", "reader");
    let data="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    let file = json!({"op":"attach","spaceId":1,"pageId":1,"name":"photo.png","data":data});
    db.act("alice", file);
    let request = r#"{"op":"attachment","spaceId":1,"pageId":1,"attachmentId":1}"#;
    assert!(read::query(&db, "", request).is_ok());
    db.act(
        "alice",
        json!({"op":"updateSpace","name":"Photos","spaceId":1,"public":false}),
    );
    assert!(read::query(&db, "", request).is_err());
    assert!(read::query(&db, "bob", request).is_ok());
    db.grant("bob", "none");
    assert!(read::query(&db, "bob", request).is_err());
}

#[test]
fn page_and_space_directory_overflow_and_removals() {
    let db = wiki(true);
    for id in 2..=66 {
        db.act(
            "alice",
            json!({"op":"createSpace","name":format!("Workspace {id}"),"public":true}),
        );
    }
    for id in 1..=103 {
        db.act("alice", draft(&format!("Article {id}"), "Read"));
    }
    db.act(
        "alice",
        json!({"op":"trash","spaceId":1,"pageId":52,"baseRevision":1}),
    );
    let spaces = db.q("", json!({"op":"spaces","offset":64}));
    assert_eq!(spaces["spaces"].as_array().unwrap().len(), 2);
    let first = db.q("", json!({"op":"space","spaceId":1}));
    let next = db.q(
        "",
        json!({"op":"space","spaceId":1,"offset":first["nextOffset"]}),
    );
    let mut all: Vec<_> = first["pages"]
        .as_array()
        .unwrap()
        .iter()
        .chain(next["pages"].as_array().unwrap())
        .map(|p| p["id"].as_u64().unwrap())
        .collect();
    all.sort();
    assert_eq!(all, (1..=103).filter(|id| *id != 52).collect::<Vec<u64>>());
    assert_eq!(next["more"], false);
    let own = db.q("alice", json!({"op":"space","spaceId":1,"offset":100}));
    assert_eq!(own["pages"].as_array().unwrap().len(), 3);
}

#[test]
fn short_and_long_edits_remain_independently_readable() {
    let db = Memory::default();
    let mut old = String::new();
    let mut states = Vec::new();
    let mut random = 0x3f21_8315u32;
    for revision in 1..=121 {
        let mut rand = || {
            random = random.wrapping_mul(1664525).wrapping_add(1013904223);
            random as usize
        };
        let mut text = old.chars().collect::<Vec<_>>();
        let start = rand() % (text.len() + 1);
        let end = (start + rand() % 20).min(text.len());
        let symbols = ['ß', '?', 'ê', '😃', '😀', 'é', '！', 'a', '\n', '中'];
        let replacement = (0..rand() % 50).map(|_| symbols[rand() % symbols.len()]);
        text.splice(start..end, replacement);
        let new: String = text.into_iter().collect();
        let size = codec::store(&db, 1, 1, revision, &old, &new).unwrap() as usize;
        assert!(size <= new.len() + 1);
        assert_eq!(codec::body(&db, 1, 1, revision).unwrap(), new);
        states.push(new.clone());
        old = new;
    }
    for (idx, expected) in states.iter().enumerate().rev() {
        assert_eq!(codec::body(&db, 1, 1, idx as u32 + 1).unwrap(), *expected);
    }
}

#[test]
fn related_pages_scan_beyond_first_directory_batch_without_reading_bodies() {
    let db = wiki(true);
    db.act("alice", draft("Original", "[[Original]]"));
    db.act("alice", edit(1, "Current", "[[Current]]"));
    for n in 2..=100 {
        db.act("alice", draft(&format!("Other {n}"), "No links"));
    }
    let mut child = draft("Subpage", "[[ORIGINAL|old name]] and [[Current]]");
    child["parentId"] = json!(1);
    db.act("alice", child);
    db.act("alice", draft("Reference", "[[current#heading]]"));
    let mut child = draft("Another subpage", "Hello");
    child["parentId"] = json!(1);
    db.act("alice", child);
    // This query should still succeed when *every* body row is unavailable.
    db.0.borrow_mut().retain(|key, _| !key.starts_with("b/"));
    let fetch = |offset| {
        db.q(
            "",
            json!({"op":"related","spaceId":1,"pageId":1,"offset":offset}),
        )
    };
    let first = fetch(0);
    assert_eq!(
        first,
        json!({"links":[],"children":[],"more":true,"nextOffset":100})
    );
    let second = fetch(100);
    assert_eq!(
        second["links"],
        json!([{"id":101,"title":"Subpage"},{"id":102,"title":"Reference"}])
    );
    assert_eq!(
        second["children"],
        json!([{"id":101,"title":"Subpage"},{"id":103,"title":"Another subpage"}])
    );
    assert_eq!(second["more"], false);
    assert_eq!(second["nextOffset"], 103);
    assert_eq!(fetch(u32::MAX)["links"], json!([]));
}

#[test]
fn related_pages_recheck_access_and_hide_trashed_sources() {
    let db = wiki(false);
    db.grant("bob", "reader");
    db.act("alice", draft("Target", "Content"));
    db.act("alice", draft("Source", "[[Target]]"));
    let q = r#"{"op":"related","spaceId":1,"pageId":1}"#;
    assert!(read::query(&db, "", q).is_err());
    assert_eq!(read::query(&db, "bob", q).unwrap()["links"][0]["id"], 2);
    db.act(
        "alice",
        json!({"op":"trash","spaceId":1,"pageId":2,"baseRevision":1}),
    );
    for user in ["alice", "bob"] {
        assert_eq!(read::query(&db, user, q).unwrap()["links"], json!([]));
    }
    db.act(
        "alice",
        json!({"op":"trash","spaceId":1,"pageId":1,"baseRevision":1}),
    );
    assert!(read::query(&db, "bob", q).is_err());
    db.act(
        "alice",
        json!({"op":"undelete","spaceId":1,"pageId":1,"baseRevision":2}),
    );
    db.grant("bob", "none");
    assert!(read::query(&db, "bob", q).is_err());
}
