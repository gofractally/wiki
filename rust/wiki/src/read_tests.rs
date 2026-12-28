//! Test fixture adapters and PQL protocol tests. None are part of a service.
use super::*;
use serde_json::{json, Value};

/// Preserve the compact vocabulary of the existing policy tests. Dispatch to
/// the exact typed resolvers used in production. A fixture is never a PQL API.
pub(crate) fn query(db: &impl Store, user: &str, request: &str) -> Result<Value> {
    #[derive(Default, serde::Deserialize)]
    #[serde(default, rename_all = "camelCase")]
    struct Request {
        op: String,
        space_id: u32,
        page_id: u32,
        revision: u32,
        attachment_id: u32,
        offset: Option<u32>,
        since_revision: Option<u32>,
        query: String,
        title: String,
        token: String,
    }
    let r: Request = serde_json::from_str(request).map_err(|_| "Malformed test request")?;
    let q = Query { db, user };
    let (sid, pid, offset) = (r.space_id, r.page_id, r.offset);
    Ok(match r.op.as_str() {
        "receipt" => json!(q.receipt(r.token)),
        "spaces" => json!(q.spaces(offset)?),
        "space" => json!(q.space(sid, offset)?),
        "notices" => json!(q.notices(offset)?),
        "badge" => json!(q.badge()?),
        "resolve" => json!(q.resolve(sid, r.title)?),
        "search" => json!(q.search(sid, offset, r.query)?),
        "activity" => json!(q.activity(sid, offset)?),
        "related" => json!(q.related(sid, pid, offset)?),
        "history" => json!(q.history(sid, pid, offset)?),
        "revision" => {
            let view = q.revision(sid, pid, r.revision)?;
            json!({"page":view.page(),"body":view.body()?})
        }
        "page" => {
            let view = q.page(sid, pid, offset, r.since_revision)?;
            json!({"page":view.page(),"body":view.body()?,"comments":view.comments(),
                "watching":view.watching(),"more":view.more(),"attachments":view.attachments(),
                "commentCount":view.comment_count(),"lastComment":view.last_comment()})
        }
        "attachment" => {
            use base64::{engine::general_purpose::STANDARD, Engine};
            let file = q.attachment(sid, pid, r.attachment_id)?;
            let mut v = json!(file);
            if file.cid.is_empty() {
                let data = q.media(sid, pid, r.attachment_id)?;
                v["data"] = json!(format!(
                    "data:{};base64,{}",
                    file.attachment.mime,
                    STANDARD.encode(data)
                ));
            }
            v
        }
        "media" => json!(q.media(sid, pid, r.attachment_id)?),
        _ => return Err("Unknown test request"),
    })
}

// Record every storage read, including reads that find no matching row.
#[derive(Default)]
struct Probe {
    data: std::cell::RefCell<BTreeMap<String, Vec<u8>>>,
    keys: std::cell::RefCell<Vec<String>>,
}
impl Store for Probe {
    fn get(&self, k: &str) -> Option<Vec<u8>> {
        self.keys.borrow_mut().push(k.to_string());
        self.data.borrow().get(k).cloned()
    }
    fn put(&self, k: &str, v: &[u8]) {
        self.data.borrow_mut().insert(k.to_string(), v.to_vec());
    }
    fn remove(&self, k: &str) {
        self.data.borrow_mut().remove(k);
    }
    fn canonical(&self, _: &str) -> Option<String> {
        None
    }
}
impl Probe {
    fn sample() -> Self {
        let db = Self::default();
        save(
            &db,
            "s/1",
            &Space {
                id: 1,
                public: true,
                ..Default::default()
            },
        );
        save(
            &db,
            "p/1/1",
            &Page {
                id: 1,
                space_id: 1,
                title: "Orchid".into(),
                revision: 1,
                ..Default::default()
            },
        );
        codec::store(&db, 1, 1, 1, "", "Fresh text").unwrap();
        db
    }
    fn run(&self, text: &str) -> Value {
        use psio::graphql::*;
        let root = super::Query { db: self, user: "" };
        let schema = schema_of::<super::Query>().unwrap();
        self.keys.borrow_mut().clear();
        let result = run(&root, &schema, text, &Default::default(), None);
        serde_json::from_str(&result).unwrap()
    }
}

#[test]
fn typed_pql_projects_and_conditionally_omits_body_rows() {
    let db = Probe::sample();
    let x = db.run("query { page(spaceId:1,pageId:1) { page { title } } }");
    assert_eq!(x, json!({"data":{"page":{"page":{"title":"Orchid"}}}}));
    assert_eq!(*db.keys.borrow(), ["s/1", "p/1/1"]);
    let x = db.run("query { page(spaceId:1,pageId:1,sinceRevision:1) { body } }");
    assert_eq!(x, json!({"data":{"page":{"body":null}}}));
    assert_eq!(*db.keys.borrow(), ["s/1", "p/1/1"]);
    let x = db.run("query { page(spaceId:1,pageId:1,sinceRevision:0) { body } }");
    assert_eq!(x, json!({"data":{"page":{"body":"Fresh text"}}}));
    assert_eq!(*db.keys.borrow(), ["s/1", "p/1/1", "b/1/1/1"]);
    let x = db.run("query { revision(spaceId:1,pageId:1,revision:1) {page {revision}} }");
    assert_eq!(x, json!({"data":{"revision":{"page":{"revision":1}}}}));
    assert_eq!(*db.keys.borrow(), ["s/1", "p/1/1"]);
}

#[test]
fn pql_image_access_checks_the_current_space_before_reading_bytes() {
    let db = Probe::sample();
    let items = vec![Attachment {
        id: 7,
        author: "alice".into(),
        created_at: 1,
        name: "icon".into(),
        mime: "image/png".into(),
    }];
    save(&db, "f/1/1", &items);
    codec::put_image(&db, 7, &[0, 42, 255]).unwrap();
    let text = "query {media(spaceId:1,pageId:1,attachmentId:7)}";
    assert_eq!(db.run(text), json!({"data":{"media":[0,42,255]}}));
    let x = db.run("query {attachment(spaceId:1,pageId:1,attachmentId:7){id size cid}}");
    assert_eq!(x, json!({"data":{"attachment":{"id":7,"size":3,"cid":[]}}}));
    assert!(!db.keys.borrow().iter().any(|k| k.starts_with("blob/")));
    save(
        &db,
        "s/1",
        &Space {
            id: 1,
            public: false,
            ..Default::default()
        },
    );
    let x = db.run(text);
    assert_eq!(x["errors"][0]["message"], "Space unavailable");
    assert_eq!(x["data"]["media"], Value::Null);
    assert_eq!(*db.keys.borrow(), ["s/1"]);
}

/// Verify the schema used for the shipped client plans. Explicit export
/// supports intentional field changes without running a development node.
#[test]
fn published_schema_matches_the_client() {
    let (bytes, _) = psio::graphql::service::published_schema::<Query>().unwrap();
    if let Some(path) = std::env::var_os("WIKI_SCHEMA_OUT").filter(|p| !p.is_empty()) {
        std::fs::write(path, bytes).expect("Write Wiki PQL schema");
    } else if let Some(path) = std::env::var_os("WIKI_SCHEMA_CHECK") {
        let saved = std::fs::read(path).expect("Read Wiki PQL schema");
        assert!(saved==bytes,"PQL changed. Run native tests with WIKI_SCHEMA_OUT=tools/schema.bin and regenerate client plans.");
    }
}
