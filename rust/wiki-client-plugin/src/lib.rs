//! Contract-2 bridge. The web view and this plugin share prepared PQL.
//! The host forwards the packed request and stamped PSSZ answer unchanged.
mod files;
mod generated;
mod inbox;
mod subscriptions;
mod veil;

use psibase_client_plugin::{
    self as pcp, badge, card, envelope, host, kind, live::Live, method, Error, Result,
};
use psio::graphql::prepared::{self, Answer, Values};
use wiki_command::Command;

mod interface {
    psibase_client_plugin::interface! {
        pub trait Api = "wiki" {
            fn login(user: String, service: String, chain: String);
            fn card() -> psibase_client_plugin::card::Card;
            fn badge() -> psibase_client_plugin::badge::Badge;
            fn live(query: Vec<u8>) -> psibase_client_plugin::live::Live;
            fn apply(request: wiki_command::Command, file: Vec<u8>) -> u32;
            /// Only the local client sees the complete draft supplied for review.
            fn apply_page(request: wiki_command::Command, draft: String) -> u32;
            fn image(account: String, cid: Vec<u8>) -> Vec<u8>;
        }
    }
    pub mod events {
        psibase_client_plugin::interface! {
            pub trait Api = "wiki.events" {
                fn badge_changed(badge: psibase_client_plugin::badge::Badge);
            }
        }
    }
}

const SERVICE: &str = "wiki";
struct Wiki;

fn own_view() -> Result<()> {
    if host::service() != SERVICE
        || host::origin() != SERVICE
        || !envelope::is_view(&host::sender())
    {
        return Err(Error::new("Open Wiki in Home to make this request."));
    }
    Ok(())
}

fn same_user(user: &str) -> Result<()> {
    if user != host::user() {
        return Err(Error::new(
            "The Wiki account changed. Check its current state before retrying.",
        ));
    }
    Ok(())
}

/// Query formatting, argument order and output shape are checked at build time.
/// No GraphQL parser or JSON response conversion in the plugin.
async fn read(body: Vec<u8>) -> Result<(u32, Vec<u8>)> {
    let stamped = host::proxy().read(host::Query::pql(body)).await?;
    Ok((stamped.block.map_or(0, |b| b.number), stamped.body))
}

#[derive(psio::PsszPack, psio::PsszUnpack, psio::ToPsszSchema)]
struct Receipt {
    id: u32,
}
#[derive(psio::PsszPack, psio::PsszUnpack, psio::ToPsszSchema)]
struct Created {
    receipt: Receipt,
}

async fn lookup(token: String) -> Result<u32> {
    let mut fields = Values::new(1);
    fields.value(&token);
    let mut query = generated::RECEIPT.to_vec();
    query.extend_from_slice(&fields.finish().map_err(Error::new)?);
    let (_, answer) = read(query).await?;
    match prepared::read::<Created>(&answer) {
        Ok(Answer::Data {
            data: Some(result),
            errors,
        }) if errors.is_empty() && result.receipt.id != 0 => Ok(result.receipt.id),
        _ => Err(Error::new(
            "Saved, but the new ID is unavailable. Refresh Wiki before retrying.",
        )),
    }
}

impl interface::ApiHandler for Wiki {
    async fn login(&self, _user: String, _service: String, _chain: String) -> Result<()> {
        if host::sender() != envelope::HOST {
            return Err(Error::new("Only Home can sign you in."));
        }
        subscriptions::start();
        Ok(())
    }

    async fn card(&self) -> Result<card::Card> {
        if !card::for_this_caller() {
            return Err(Error::new(
                "Only the landing page or Wiki may read this card.",
            ));
        }
        let mut card = card::Card {
            title: "Wiki".into(),
            ..Default::default()
        };
        let user = host::user();
        if user.is_empty() {
            card.lines.push("Browse public spaces".into());
        } else {
            let count = inbox::now().await?.count;
            same_user(&user)?;
            card.lines.push(match count {
                0 => "No unread updates".into(),
                1 => "1 unread update".into(),
                n => format!("{n} unread updates"),
            });
        }
        Ok(card)
    }

    async fn badge(&self) -> Result<badge::Badge> {
        own_view()?;
        let user = host::user();
        badge::answer(&user, inbox::now().await?)
    }

    async fn live(&self, query: Vec<u8>) -> Result<Live> {
        own_view()?;
        let (scope, body) = query
            .split_first_chunk::<9>()
            .ok_or_else(|| Error::new("Missing live query scope."))?;
        if body.len() < 16 || body.len() > 16384 {
            return Err(Error::new("Invalid prepared Wiki selection."));
        }
        let reader = subscriptions::Reader::open(scope)?;
        let user = host::user();
        // serve registers the wake before evaluating. An event during a read
        // schedules one further read, even if multiple events arrive together.
        pcp::live::serve(&reader.signal, || async {
            let (block, answer) = read(body.to_vec()).await?;
            same_user(&user)?;
            Ok(Live {
                block,
                answer,
                pending: false,
                followed: subscriptions::following(),
            })
        })
        .await
    }

    async fn image(&self, account: String, cid: Vec<u8>) -> Result<Vec<u8>> {
        own_view()?;
        let user = host::user();
        let bytes = files::read(account, cid).await?;
        same_user(&user)?;
        Ok(bytes)
    }

    async fn apply(&self, request: Command, file: Vec<u8>) -> Result<u32> {
        submit(request, file, None).await
    }
    async fn apply_page(&self, request: Command, draft: String) -> Result<u32> {
        if !matches!(request, Command::Save { .. } | Command::Restore { .. })
            || draft.len() > 64 * 1024
        {
            return Err(Error::new("Invalid page draft."));
        }
        submit(request, Vec::new(), Some(draft)).await
    }
}

async fn submit(request: Command, file: Vec<u8>, draft: Option<String>) -> Result<u32> {
    own_view()?;
    let user = host::user();
    if user.is_empty() {
        return Err(Error::of(kind::NOT_SIGNED_IN, "Sign in to change Wiki."));
    }
    if let Some((name, role)) = request.role_assignment() {
        if role != "none" {
            host::account_of(name)
                .await?
                .ok_or_else(|| Error::new("That account is not registered."))?;
        }
    }
    let receipt = request.receipt().map(str::to_owned);
    if receipt.as_deref() == Some("") {
        return Err(Error::new("Missing creation receipt token."));
    }
    match &request {
        Command::CreateSpace {
            name, description, ..
        }
        | Command::UpdateSpace {
            name, description, ..
        } => {
            civility::before("space", &format!("{name}\n{description}")).await?;
        }
        Command::Comment { body, .. } => civility::before("comment", body).await?,
        Command::Save {
            title,
            tags,
            summary,
            body,
            ..
        } => {
            let text = match draft.as_deref() {
                Some(text) => text,
                None if !body.deflated && body.prefix == 0 && body.suffix == 0 => {
                    std::str::from_utf8(&body.data).map_err(|_| Error::new("Invalid page text."))?
                }
                None => {
                    return Err(Error::new(
                        "Use apply_page to review the full draft before saving a splice.",
                    ))
                }
            };
            civility::before(
                "page",
                &format!("{title}\n{}\n{summary}\n{text}", tags.join(" ")),
            )
            .await?;
        }
        Command::Restore { .. } => {
            let text = draft
                .as_deref()
                .ok_or_else(|| Error::new("Review the version before restoring."))?;
            civility::before("page", text).await?;
        }
        Command::Attach { data, .. } => veil::check_image(data.clone()).await?,
        Command::AttachFile { .. } => veil::check_image(file.clone()).await?,
        _ => {}
    }
    let target = request.target();
    same_user(&user)?;
    let _applied = if matches!(request, Command::AttachFile { .. }) {
        files::publish(&user, &request, file).await?
    } else {
        if !file.is_empty() {
            return Err(Error::new("Unexpected file bytes."));
        }
        let mut tx = host::transaction();
        tx.add(method!("apply"), psio::to_pssz(&(request,)));
        tx.submit().await?
    };
    same_user(&user)?;
    subscriptions::submitted();
    // These Home builds do not include action results in the receipt.
    if let Some(token) = receipt {
        let id = lookup(token).await?;
        same_user(&user)?;
        return Ok(id);
    }
    Ok(target)
}

mod civility;

psibase_client_plugin::export! {
    contract: 6,
    interfaces: [interface::api::Tag, interface::events::api::Tag, civility::api::Tag, civility::events::api::Tag],
    tables: [],
    dispatch: |m: psibase_client_plugin::Incoming| async move {
        if civility::handles(&m.method) {
            return civility::api_dispatch(&civility::Local, &m.method, &m.body).await;
        }

        interface::api_dispatch(&Wiki, &m.method, &m.body).await
    },
}
