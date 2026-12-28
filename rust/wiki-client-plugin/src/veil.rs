//! Local check before a caller sends, stores or seals an image.
//! Veil owns decoding, model policy and rejection of unsupported formats.
use psibase_client_plugin::{Error, Remote, Result};

pub const MAX_IMAGE: usize = 16 << 20;
/// Keep at least this much of the first piece when sniffing a stream.
pub const HEAD: usize = 512;

fn image_name(name: &str) -> bool {
    let name = name.strip_suffix(".br").unwrap_or(name);
    if let Some((_, ext)) = name.rsplit_once('.') {
        if matches!(
            ext.to_ascii_lowercase().as_str(),
            "jpg"
                | "jpeg"
                | "jpe"
                | "jfif"
                | "png"
                | "apng"
                | "gif"
                | "webp"
                | "svg"
                | "svgz"
                | "bmp"
                | "ico"
                | "cur"
                | "tif"
                | "tiff"
                | "heic"
                | "heif"
                | "avif"
                | "avifs"
                | "jxl"
                | "jp2"
                | "jxr"
                | "psd"
                | "qoi"
        ) {
            return true;
        }
    }
    false
}

pub fn is_image(name: &str, mime: &str, head: &[u8]) -> bool {
    if mime
        .trim_start()
        .get(..6)
        .is_some_and(|s| s.eq_ignore_ascii_case("image/"))
    {
        return true;
    }
    // App paths may be URLs or raw filenames containing a literal # or ?.
    let name = name.trim_end();
    let path = name.split(['?', '#']).next().unwrap_or(name).trim_end();
    if image_name(name) || (path != name && image_name(path)) {
        return true;
    }
    let b = &head[..head.len().min(HEAD)];
    if b.starts_with(b"\xff\xd8\xff")
        || b.starts_with(b"\x89PNG\r\n\x1a\n")
        || b.starts_with(b"GIF87a")
        || b.starts_with(b"GIF89a")
        || (b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP"))
        || b.starts_with(b"II*\0")
        || b.starts_with(b"MM\0*")
        || b.starts_with(b"8BPS")
        || b.starts_with(b"qoif")
        || b.starts_with(b"\x00\x00\x00\x0cJXL \r\n\x87\n")
        || b.starts_with(b"\x00\x00\x00\x0cjP  \r\n\x87\n")
        || (b.starts_with(b"BM") && b.get(6..10) == Some(&[0; 4]))
        || ((b.starts_with(b"\0\0\x01\0") || b.starts_with(b"\0\0\x02\0"))
            && b.len() >= 22
            && b[4] != 0
            && b[5] == 0
            && b[9] == 0)
        || (b.get(4..8) == Some(b"ftyp")
            && matches!(
                b.get(8..12),
                Some(b"avif" | b"avis" | b"mif1" | b"msf1" | b"heic" | b"heix" | b"hevc" | b"hevx")
            ))
    {
        return true;
    }
    let mut text = b
        .strip_prefix(b"\xef\xbb\xbf")
        .unwrap_or(b)
        .trim_ascii_start();
    // Only an SVG root counts. Ordinary HTML can contain inline SVG icons.
    while text.starts_with(b"<?") || text.starts_with(b"<!") {
        let Some(end) = text.iter().position(|&c| c == b'>') else {
            return false;
        };
        text = text[end + 1..].trim_ascii_start();
    }
    text.get(..4)
        .is_some_and(|s| s.eq_ignore_ascii_case(b"<svg"))
}

/// Only a positive one-byte response may authorize these exact image bytes.
pub async fn check(name: &str, mime: &str, bytes: &[u8]) -> Result<()> {
    if is_image(name, mime, bytes) {
        if bytes.len() > MAX_IMAGE {
            return Err(Error::new("Veil checks images up to 16 MiB."));
        }
        check_image(bytes.to_vec()).await?;
    }
    Ok(())
}

pub async fn check_image(bytes: Vec<u8>) -> Result<()> {
    if bytes.is_empty() || bytes.len() > MAX_IMAGE {
        return Err(Error::new("Veil needs a nonempty image of at most 16 MiB."));
    }
    let unavailable = || Error::new("Veil could not check this image. The image was not sent.");
    let reply = Remote::new("veil")
        .call_raw("check", bytes)
        .await
        .map_err(|_| unavailable())?;
    match reply.as_slice() {
        [1] => Ok(()),
        [0] => Err(Error::new(
            "Veil blocked this image. Choose a different image.",
        )),
        _ => Err(unavailable()),
    }
}
