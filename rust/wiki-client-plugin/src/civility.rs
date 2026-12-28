//! Identical module in every application. The host stamps which app is calling.
//! View code receives only a decision, never the user's scores or preferences.
use psibase_client_plugin::{self as pcp, envelope, host, Error, Remote, Result};

pcp::interface! {
    pub trait Api = "local.civility" {
        /// Open a private draft. Only Civility can confirm a report.
        fn civility_report(author: String, scope: String, item: String, description: String) -> bool;
        /// Subscribe only after the view has installed both review handlers.
        fn civility_ready() -> bool;
        /// Answer the one paused action. Never grants a future exemption.
        fn civility_answer(id: String, proceed: bool) -> bool;
        /// Check authored text for the current view.
        fn civility(text: String, author: String, scope: String, item: String, outgoing: bool) -> u8;
    }
}
pub mod events {
    psibase_client_plugin::interface! {
        pub trait Api = "local.civility.events" {
            /// A check was advisory or unavailable. Contains no message content.
            fn civility_notice(action: u8);
            fn civility_warning(id: String, owner: String, level: u8, categories: u32, scope: String);
            fn civility_done(id: String);
        }
    }
}

#[derive(psio::PsszPack, psio::PsszUnpack)]
struct Decision {
    action: u8,
    categories: u32,
    scores: Vec<u8>,
    policy_version: u32,
    model_version: u32,
}
const LIMIT: usize = 64 * 1024;
const UNAVAILABLE: u8 = 4;

pub struct Local;
impl ApiHandler for Local {
    async fn civility_ready(&self) -> Result<bool> {
        require_view()?;
        WEB.with(|ready| ready.set(true));
        Ok(true)
    }
    async fn civility_answer(&self, id: String, proceed: bool) -> Result<bool> {
        require_view()?;
        let current = PENDING.with(|slot| slot.borrow().clone());
        let Some(prompt) = current else {
            return Ok(false);
        };
        if prompt.id != id
            || prompt.owner != host::user()
            || pcp::now_ms() >= prompt.until
            || prompt.answer.get().is_some()
        {
            return Ok(false);
        }
        prompt.answer.set(Some(proceed));
        prompt.signal.notify_all();
        Ok(true)
    }
    async fn civility_report(
        &self,
        author: String,
        scope: String,
        item: String,
        description: String,
    ) -> Result<bool> {
        if host::origin() != host::service() || !envelope::is_view(&host::sender()) {
            return Err(Error::new("Reports must be opened by this app’s own view."));
        }
        if author.len() > 64 || scope.len() > 256 || item.len() > 512 || description.len() > 2048 {
            return Err(Error::new("Report metadata is too long."));
        }
        let args = psio::to_pssz(&(author, scope, item, description));
        let reply = Remote::new("civility")
            .timeout(120_000)
            .call_raw("open_report", args)
            .await?;
        psio::from_pssz(&reply).map_err(|_| Error::new("Invalid report draft response."))
    }
    async fn civility(
        &self,
        text: String,
        author: String,
        scope: String,
        item: String,
        outgoing: bool,
    ) -> Result<u8> {
        if host::origin() != host::service() || !envelope::is_view(&host::sender()) {
            return Err(Error::new(
                "Only the app’s own view may request a local decision.",
            ));
        }
        if text.len() > LIMIT || author.len() > 64 || scope.len() > 256 || item.len() > 512 {
            return Err(Error::new("Unsupported text selection."));
        }
        let (author, item) = if outgoing {
            (host::user(), String::new())
        } else {
            (author, item)
        };
        Ok(decide(text, author, scope, item, outgoing)
            .await
            .map_or(UNAVAILABLE, |d| d.action))
    }
}

async fn decide(
    text: String,
    author: String,
    scope: String,
    item: String,
    outgoing: bool,
) -> Option<Decision> {
    let request = psio::to_pssz(&(text, author, scope, item, outgoing));
    let reply = Remote::new("civility")
        .timeout(120_000)
        .call_raw("moderate", request)
        .await
        .ok()?;
    psio::from_pssz::<Decision>(&reply)
        .ok()
        .filter(|d| d.action <= UNAVAILABLE)
}

use std::{
    cell::{Cell, RefCell},
    future::{poll_fn, Future},
    rc::Rc,
    task::Poll,
};

pub fn handles(method: &str) -> bool {
    matches!(
        method,
        "civility" | "civility_report" | "civility_ready" | "civility_answer"
    )
}

fn require_view() -> Result<()> {
    if host::origin() != host::service()
        || host::sender() != envelope::view_address(&host::service())
    {
        return Err(Error::new(
            "Only this app’s own view can answer a Civility warning.",
        ));
    }
    Ok(())
}

// Compare against three example filters, never a sample of other people's settings.
// Model 1 scores are 0..255. The strict example includes Civility's default
// gray band. The relaxed example requires ten more percentage points.
const DEFAULT: [u32; 8] = [85, 79, 66, 72, 79, 80, 87, 77];
const LABELS: [&str; 8] = [
    "profanity",
    "insults",
    "threats",
    "hate",
    "violence",
    "sexual content",
    "toxicity",
    "harassment",
];

#[derive(Default)]
struct Advice {
    level: u8,
    categories: u32,
}
impl Advice {
    fn include(&mut self, d: &Decision) {
        if matches!(d.action, 1..=3) {
            self.level = self.level.max(1);
            if d.model_version == 1 {
                self.categories |= d.categories & 0xff;
            }
        }
        if d.model_version != 1 || d.scores.len() != DEFAULT.len() {
            return;
        }
        for (i, (score, normal)) in d.scores.iter().zip(DEFAULT).enumerate() {
            let percent = (u32::from(*score) * 100 + 127) / 255;
            let level = if percent >= normal + 10 {
                3
            } else if percent >= normal {
                2
            } else if percent >= normal - 23 {
                1
            } else {
                continue;
            };
            self.level = self.level.max(level);
            self.categories |= 1 << i;
        }
    }
    async fn terminal(&self) -> Result<bool> {
        let labels: Vec<_> = LABELS
            .iter()
            .enumerate()
            .filter(|(i, _)| self.categories & (1 << i) != 0)
            .map(|(_, s)| *s)
            .collect();
        let reason = if labels.is_empty() {
            "potentially sensitive wording".into()
        } else {
            labels.join(", ")
        };
        let reach = ["", "some", "many", "most"][self.level as usize];
        Ok(host::ask(host::Question {
            title: "Reconsider this wording?".into(),
            text: format!("Civility detected {reason}. This may be filtered by {reach} clients. This estimate compares strict, standard and relaxed settings. Learn more in @civility."),
            choices: vec!["Reconsider".into(),"Send anyway".into()],
        }).await? == 1)
    }
}

// Keep only the question in memory. The original async call owns its exact
// command and resumes at most once. No global override, replay or persisted text.
struct Prompt {
    id: String,
    owner: String,
    until: u64,
    signal: pcp::Signal,
    answer: Cell<Option<bool>>,
}
thread_local! {
    static WEB:Cell<bool> = const {Cell::new(false)};
    static NEXT:Cell<u64> = const {Cell::new(0)};
    static PENDING:RefCell<Option<Rc<Prompt>>> = const {RefCell::new(None)};
}
struct Review(Rc<Prompt>);
impl Drop for Review {
    fn drop(&mut self) {
        PENDING.with(|slot| {
            slot.borrow_mut().take();
        });
        events::api::Proxy(pcp::Notify::views()).civility_done(self.0.id.clone());
    }
}
async fn confirm(user: &str, scope: &str, advice: Advice) -> Result<bool> {
    if !WEB.with(Cell::get) {
        return advice.terminal().await;
    }
    if PENDING.with(|p| p.borrow().is_some()) {
        return Err(Error::new("Finish reviewing your current draft first."));
    }
    let now = pcp::now_ms();
    let id = NEXT.with(|n| {
        n.set(n.get() + 1);
        format!("{}-{}-{}", pcp::rt::instance(), now, n.get())
    });
    let prompt = Rc::new(Prompt {
        id: id.clone(),
        owner: user.into(),
        until: now.saturating_add(60_000),
        signal: pcp::Signal::new(),
        answer: Cell::new(None),
    });
    PENDING.with(|slot| *slot.borrow_mut() = Some(prompt.clone()));
    let _guard = Review(prompt.clone());
    let mut answer = std::pin::pin!(prompt.signal.wait());
    // Supervisor caps a single sleep at 60 seconds.
    let mut timer = std::pin::pin!(host::sleep(60_000));
    events::api::Proxy(pcp::Notify::views()).civility_warning(
        id,
        user.into(),
        advice.level,
        advice.categories,
        scope.into(),
    );
    let allowed = poll_fn(|cx| {
        if answer.as_mut().poll(cx).is_ready() {
            return Poll::Ready(prompt.answer.get() == Some(true));
        }
        if timer.as_mut().poll(cx).is_ready() {
            return Poll::Ready(false);
        }
        Poll::Pending
    })
    .await;
    Ok(allowed && pcp::now_ms() < prompt.until)
}

/// User-supplied prose only. Do not pass keys, routing information, code, or attachments.
#[allow(dead_code)]
pub async fn before(scope: &str, mut text: &str) -> Result<()> {
    if text.trim().is_empty() {
        return Ok(());
    }
    let user = host::user();
    let same_user = || {
        if host::user() == user {
            Ok(())
        } else {
            Err(Error::new(
                "Account changed. Review your text before sending again.",
            ))
        }
    };
    let mut advice = Advice::default();
    let mut unavailable = false;
    while !text.is_empty() {
        let mut end = LIMIT.min(text.len());
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        let reply = decide(
            text[..end].to_owned(),
            user.clone(),
            scope.into(),
            String::new(),
            true,
        )
        .await;
        same_user()?;
        match reply {
            Some(d) if d.action != UNAVAILABLE => advice.include(&d),
            _ => unavailable = true,
        }
        text = &text[end..];
    }
    if unavailable {
        events::api::Proxy(pcp::Notify::views()).civility_notice(UNAVAILABLE);
    }
    if advice.level > 0 && !confirm(&user, scope, advice).await? {
        return Err(Error::new("Civility: review your draft before sending."));
    }
    same_user()
}
