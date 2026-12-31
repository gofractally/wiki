//! Public images use Files' app folder, keyed by the digest of the original
//! encoded bytes. The broker supplies the caller, so paths are Wiki-relative.
//! This is a minimal binding to ipfs.apps in the locked PsiDE Files SDK.
use psibase_client_plugin::{host, method, Error, Remote, Result};
use psio::{JsonText, PsszPack, PsszUnpack, ToPsszSchema};
use sha2::{Digest, Sha256};
use wiki_command::Command;

#[derive(Clone, Debug, JsonText, PsszPack, PsszUnpack, ToPsszSchema)]
pub struct Usage {
    pub granted: bool,
    pub quota: u64,
    pub used: u64,
}

psibase_client_plugin::interface! {
    pub trait Api = "ipfs.apps" {
        fn app_request(tier: u8, bytes: u64) -> Usage;
        fn app_write_into(path: String, bytes: Vec<u8>) -> [u8; 36];
        fn app_read_of(account: String, path: String) -> Option<Vec<u8>>;
        fn app_id_of(account: String, path: String) -> Option<[u8; 36]>;
    }
}

fn files() -> api::Proxy<Remote> {
    api::Proxy(Remote::new("ipfs").timeout(0))
}

fn path(cid: &[u8]) -> Result<String> {
    if cid.len() != 36 || !cid.starts_with(&[1, 0x55, 0x12, 0x20]) {
        return Err(Error::new("Invalid Files image identifier."));
    }
    use std::fmt::Write;
    let mut key = String::from("images/");
    for b in &cid[4..] {
        let _ = write!(key, "{b:02x}");
    }
    Ok(key)
}

fn matches(bytes: &[u8], cid: &[u8]) -> bool {
    !bytes.is_empty() && bytes.len() <= 1_048_576 && &Sha256::digest(bytes)[..] == &cid[4..]
}

pub async fn read(account: String, cid: Vec<u8>) -> Result<Vec<u8>> {
    let key = path(&cid)?;
    let bytes = files()
        .app_read_of(account, key)
        .await?
        .ok_or_else(|| Error::new("The uploader no longer keeps this image in Files."))?;
    if !matches(&bytes, &cid) {
        return Err(Error::new("Files image content changed."));
    }
    Ok(bytes)
}

/// The Files action and the public-space check in Wiki are in ONE transaction.
/// A permission change, missing page or rejected edit rolls the upload back.
pub async fn publish(user: &str, request: &Command, bytes: Vec<u8>) -> Result<host::Applied> {
    let Command::AttachFile {
        cid, size, mime, ..
    } = request
    else {
        return Err(Error::new("Expected a Files attachment."));
    };
    let key = path(cid)?;
    let raster = match mime.as_str() {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(&[255, 216, 255]),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        _ => false,
    };
    if !raster || *size as usize != bytes.len() || !matches(&bytes, cid) {
        return Err(Error::new(
            "This image does not match its Files identifier.",
        ));
    }
    let existing = files().app_id_of(user.to_owned(), key.clone()).await?;
    let duplicate = existing.as_ref().is_some_and(|id| &id[..] == cid);
    if !duplicate {
        let usage = files().app_request(0, 8 * 1024 * 1024).await?;
        if !usage.granted {
            return Err(Error::new("Allow Wiki to store public images in Files."));
        }
    }
    super::same_user(user)?;
    let tx = host::open_transaction().await?;
    let staged = async {
        if !duplicate {
            let id = files().app_write_into(key, bytes).await?;
            if id.as_slice() != cid {
                return Err(Error::new("Files returned a different content identifier."));
            }
        }
        super::same_user(user)?;
        tx.add(method!("apply"), psio::to_pssz(&(request.clone(),)))
            .await?;
        super::same_user(user)
    }
    .await;
    if let Err(err) = staged {
        let _ = tx.drop().await;
        return Err(err);
    }
    tx.submit().await
}
