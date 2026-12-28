//! One event stream per broker session. Only notifications targeted to this
//! account refresh its inbox. A role or visibility edit invalidates the whole
//! affected space, including its history, search results and active readers.
use super::{inbox, SERVICE};
use psibase_client_plugin::{self as pcp, host, Error, Result, Signal};

use std::{cell::RefCell, collections::BTreeMap};

#[derive(Clone, Copy)]
enum Scope {
    Directory,
    Inbox,
    Space(u32),
    Page(u32, u32),
}

impl Scope {
    // This prefix filters wakeups only. Each read is independently authorized
    // by the query service, including when the caller supplies a false scope.
    fn parse(frame: &[u8; 9]) -> Result<Self> {
        let sid = u32::from_le_bytes(frame[1..5].try_into().unwrap());
        let pid = u32::from_le_bytes(frame[5..9].try_into().unwrap());
        match frame[0] {
            0 => Ok(Self::Directory),
            1 => Ok(Self::Inbox),
            2 if sid != 0 => Ok(Self::Space(sid)),
            3 if sid != 0 && pid != 0 => Ok(Self::Page(sid, pid)),
            _ => Err(Error::new("Unknown Wiki live selection.")),
        }
    }
    fn affected(self, space: u32, page: u32) -> bool {
        match self {
            Self::Directory => true,
            Self::Inbox => page == 0,
            Self::Space(s) => s == space || space == 0,
            Self::Page(s, p) => (s == space || space == 0) && (p == page || page == 0),
        }
    }
}

#[derive(Default)]
struct State {
    started: bool,
    following: bool,
    sequence: u64,
    readers: BTreeMap<u64, (Scope, Signal)>,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::default());
}

pub struct Reader {
    id: u64,
    pub signal: Signal,
}

impl Reader {
    pub fn open(request: &[u8; 9]) -> Result<Self> {
        let scope = Scope::parse(request)?;
        let signal = Signal::new();
        let id = STATE.with(|cell| {
            let mut state = cell.borrow_mut();
            state.sequence += 1;
            let id = state.sequence;
            state.readers.insert(id, (scope, signal.clone()));
            id
        });
        Ok(Self { id, signal })
    }
}

impl Drop for Reader {
    fn drop(&mut self) {
        // Cancellation drops the live task and forgets this selection.
        let _ = STATE.try_with(|cell| {
            if let Ok(mut state) = cell.try_borrow_mut() {
                state.readers.remove(&self.id);
            }
        });
    }
}

pub fn following() -> bool {
    STATE.with(|cell| cell.borrow().following)
}

fn invalidate(changes: &[(u32, u32)], inbox_changed: bool) {
    STATE.with(|cell| {
        for &(scope, ref signal) in cell.borrow().readers.values() {
            if (inbox_changed && matches!(scope, Scope::Inbox))
                || changes.iter().any(|&(s, p)| scope.affected(s, p))
            {
                signal.notify_all();
            }
        }
    });
    if inbox_changed || changes.iter().any(|&(_, p)| p == 0) {
        inbox::refresh();
    }
}

pub fn submitted() {
    // While the node is at its subscriber limit, refresh on the account's
    // own submissions. Otherwise wait for the matching event, never poll.
    if !following() {
        invalidate(&[(0, 0)], true);
    }
}

pub fn start() {
    // The supervisor allows guests to read public snapshots, but reserves
    // per-service event subscriptions for signed-in accounts.
    if host::user().is_empty() {
        return;
    }
    let running = STATE.with(|cell| std::mem::replace(&mut cell.borrow_mut().started, true));
    if running {
        invalidate(&[(0, 0)], true);
    } else {
        pcp::spawn(follow());
    }
}

async fn follow() -> Result<()> {
    let service = pcp::AccountNumber::from_text(SERVICE)
        .ok_or_else(|| Error::new("Invalid Wiki service name."))?
        .value;
    loop {
        let mut stream = host::subscribe_pql(super::generated::PULSE.to_vec());
        let mut answered = false;
        while let Some(Ok(update)) = stream.next().await {
            if update.answer.is_some() {
                // Close the gap between an initial snapshot and the first
                // subscribed block, and recover missed changes after a loss.
                answered = true;
                STATE.with(|cell| cell.borrow_mut().following = true);
                invalidate(&[(0, 0)], true);
                continue;
            }
            if update.events.is_empty() {
                continue;
            }
            let mut changes = Vec::new();
            let mut inbox_changed = false;
            for bytes in &update.events {
                let Some((sender, index, data)) = event_wire::unpack_body(bytes) else {
                    continue;
                };
                if sender != service {
                    continue;
                }
                match index {
                    0 if data.len() == 8 => {
                        let space = u32::from_le_bytes(data[..4].try_into().unwrap());
                        let page = u32::from_le_bytes(data[4..].try_into().unwrap());
                        changes.push((space, page));
                    }
                    1 => inbox_changed = true,
                    // Unknown event shape on a service upgrade: reauthorize
                    // and refresh rather than leaving a stale screen.
                    _ => changes.push((0, 0)),
                }
            }
            invalidate(&changes, inbox_changed);
        }
        STATE.with(|cell| cell.borrow_mut().following = false);
        // The host paces reconnect attempts. Throttle only on older hosts
        // which may refuse immediately without returning a snapshot.
        if !answered {
            let _ = host::sleep(2_000).await;
        }
    }
}
