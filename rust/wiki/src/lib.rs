//! Wiki chain adapter. All identity comes from the action context. Native
//! writes and events share the transaction's commit or rollback.
mod codec;
mod index;
pub mod model;
pub mod read;
mod store;
#[cfg(test)]
mod tests;
mod write;

use psibase::{native, DbId, KvHandle, KvMode, ServiceWrapper};
pub use store::Store;

pub struct Db {
    handle: KvHandle,
    prefix: Vec<u8>,
}

impl Db {
    pub fn open(mode: KvMode) -> Self {
        let prefix = psio::to_key(&SERVICE);
        Self {
            handle: KvHandle::new(DbId::Service, &prefix, mode),
            prefix,
        }
    }

    fn key(&self, key: &str) -> Vec<u8> {
        [self.prefix.as_slice(), key.as_bytes()].concat()
    }
}

/// Long names cannot be recovered from AccountNumber::to_string, which
/// returns a diagnostic ID for them. Accounts holds the registered spelling
/// and the numbered suffix. Always use that same spelling as an ACL key.
pub fn principal(account: psibase::AccountNumber) -> Option<String> {
    if account.value == 0 {
        return None;
    }
    if !account.is_hashed() {
        return Some(account.to_string());
    }
    psibase::services::accounts::Wrapper::call()
        .getAccount(account)
        .map(|a| a.display_name())
        .filter(|name| !name.is_empty())
}

impl Store for Db {
    fn get(&self, key: &str) -> Option<Vec<u8>> {
        native::kv_get_bytes(&self.handle, &self.key(key))
    }
    fn put(&self, key: &str, data: &[u8]) {
        native::kv_put_bytes(&self.handle, &self.key(key), data);
    }
    fn remove(&self, key: &str) {
        native::kv_remove_bytes(&self.handle, &self.key(key));
    }
    fn canonical(&self, user: &str) -> Option<String> {
        let account = psibase::AccountNumber::from_exact(user).ok()?;
        if account.value == 0 {
            return None;
        }
        let row = psibase::services::accounts::Wrapper::call().getAccount(account)?;
        let registered = if account.is_hashed() {
            row.display_name()
        } else {
            account.to_string()
        };
        if !registered.is_empty()
            && (user == registered || (user.starts_with('#') && user == account.to_string()))
        {
            Some(registered)
        } else {
            None
        }
    }
}

#[psibase::service(name = "wiki")]
#[allow(non_snake_case)]
pub mod service {
    use crate::{write, Db};
    use event_wire::Audience;
    use psibase::*;

    fn emit(audience: Audience, index: u8, bytes: &[u8]) {
        let packed = event_wire::pack(&audience, index, bytes);
        unsafe {
            native_raw::emitEvent(0, packed.as_ptr(), packed.len() as u32);
        }
    }

    fn targeted<'a>(names: impl Iterator<Item = &'a String>, index: u8, data: &[u8]) {
        let readers: Vec<_> = names
            .filter_map(|name| AccountNumber::from_exact(name).ok().map(|x| x.value))
            .collect();
        for chunk in readers.chunks(event_wire::MAX_READERS) {
            emit(Audience::of(chunk), index, data);
        }
    }

    /// Execute one typed wiki command. Returns the affected space, page,
    /// comment or attachment id. No caller-supplied identity is accepted.
    #[action]
    fn apply(request: wiki_command::Command) -> u32 {
        let Some(sender) = crate::principal(get_sender()) else {
            abort_message("Sign in to make changes");
        };
        // Only the block time is needed. Leave producer claims in the host buffer.
        let act = services::transact::Wrapper::pack_from(get_service()).currentBlock();
        let header = call_or_abort(act.sender, act.service, act.method, &act.rawData, 0);
        let time = psio::PsszView::<BlockHeader>::trusted(&header).time();
        let now = u32::from_le_bytes(time.bytes().try_into().unwrap());
        let db = Db::open(KvMode::ReadWrite);
        let change = match write::execute(&db, &sender, now, request) {
            Ok(change) => change,
            Err(message) => abort_message(message),
        };
        // No article content, account or role data in a public invalidation.
        let mut ids = [0u8; 8];
        ids[..4].copy_from_slice(&change.space.to_le_bytes());
        ids[4..].copy_from_slice(&change.page.to_le_bytes());
        if change.space != 0 {
            if let Some(names) = change.audience {
                targeted(names.iter(), 0, &ids);
            } else {
                emit(Audience::Public, 0, &ids);
            }
        }
        targeted(change.notify.iter(), 1, &[]);
        change.id
    }
}
