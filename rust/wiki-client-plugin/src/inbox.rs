//! Home receives a count and at most eight deep links. Avoid titles, body
//! text and actor names in system notifications on a locked device.
use super::{generated, prepared, read, Answer};
use psibase_client_plugin::{
    self as pcp,
    badge::{self, Badge, Notice},
    host, Error, Result, Watcher,
};
use psio::{PsszPack, PsszUnpack, ToPsszSchema};
// These fields mirror the prepared badge projection, in wire order.
#[derive(PsszPack, PsszUnpack, ToPsszSchema)]
struct Notification {
    id: u32,
    kind: String,
    page_id: u32,
    space_id: u32,
    created_at: u32,
}
#[derive(PsszPack, PsszUnpack, ToPsszSchema)]
struct Counts {
    count: u32,
    notices: Vec<Notification>,
}
#[derive(PsszPack, PsszUnpack, ToPsszSchema)]
struct Received {
    badge: Option<Counts>,
}

pub async fn now() -> Result<Badge> {
    if host::user().is_empty() {
        return Ok(Badge::default());
    }
    let (_, bytes) = read(generated::BADGE.to_vec()).await?;
    let Ok(Answer::Data {
        data: Some(Received { badge: Some(data) }),
        errors,
    }) = prepared::read::<Received>(&bytes)
    else {
        return Err(Error::new("Invalid Wiki notification response."));
    };
    if !errors.is_empty() {
        return Err(Error::new("Could not load Wiki notifications."));
    }
    let mut notices = Vec::new();
    for n in data.notices {
        let (space, page) = (n.space_id, n.page_id);
        let text = match n.kind.as_str() {
            "mentioned" => "You were mentioned in Wiki",
            "commented" => "A page you watch has a new comment",
            "role" => "Your access to a space changed",
            _ => "A page you watch changed",
        };
        let path = match (space, page) {
            (0, _) => "/#inbox".to_string(),
            (s, 0) => format!("/#s/{s}"),
            (s, p) => format!("/#s/{s}/p/{p}"),
        };
        notices.push(Notice {
            id: n.id as u64,
            at: n.created_at,
            title: "Wiki".into(),
            text: text.into(),
            path,
        });
    }
    Badge::of(data.count, notices)
}

thread_local! {
    static UPDATES: Watcher = Watcher::new();
}

/// Serialize and coalesce bursts. The keeper sends badge_changed only when
/// the value changes and only to the account it was read for.
pub fn refresh() {
    let watcher = UPDATES.with(Clone::clone);
    pcp::spawn(async move {
        watcher
            .run(|| async {
                let user = host::user();
                let value = now().await?;
                badge::say(&user, &value);
                Ok(())
            })
            .await
    });
}
