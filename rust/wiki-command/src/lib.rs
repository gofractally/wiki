//! Wiki's write contract. The plugin and the service use this same enum,
//! with no text-wrapped request. Append new alternatives to preserve tags.
use psio::{JsonText, PsszPack, PsszUnpack, ToPsszSchema};

/// Keep prefix and suffix byte counts of the authorized base revision,
/// replacing the middle with data. Counts may split a UTF-8 character.
/// Only the final reassembled page must be valid UTF-8. If deflated, data
/// is one raw DEFLATE stream. Empty prefixes and suffixes replace everything.
#[derive(Debug, Clone, PartialEq, Eq, JsonText, PsszPack, PsszUnpack, ToPsszSchema)]
pub struct Edit {
    pub prefix: u16,
    pub suffix: u16,
    pub deflated: bool,
    #[psio(max = 49152)]
    pub data: Vec<u8>,
}

impl Edit {
    /// Native clients and benchmarks can use this plain splice. Browser
    /// clients additionally compress the inserted bytes where profitable.
    pub fn between(old: &str, new: &str) -> Self {
        let old = old.as_bytes();
        let new = new.as_bytes();
        let prefix = old
            .iter()
            .zip(new)
            .take_while(|(a, b)| a == b)
            .count()
            .min(u16::MAX as usize);
        let suffix = old[prefix..]
            .iter()
            .rev()
            .zip(new[prefix..].iter().rev())
            .take_while(|(a, b)| a == b)
            .count()
            .min(u16::MAX as usize);
        Edit {
            prefix: prefix as u16,
            suffix: suffix as u16,
            deflated: false,
            data: new[prefix..new.len() - suffix].to_vec(),
        }
    }
}

/// Exactly one action variant. No sender field is accepted. Receipts are
/// actor-scoped and only needed where a fresh ID is assigned by the service.
#[derive(Debug, Clone, PartialEq, Eq, JsonText, PsszPack, PsszUnpack, ToPsszSchema)]
pub enum Command {
    CreateSpace {
        #[psio(max = 80)]
        name: String,
        #[psio(max = 500)]
        description: String,
        public: bool,
        #[psio(max = 64)]
        receipt: String,
    },
    UpdateSpace {
        space_id: u32,
        #[psio(max = 80)]
        name: String,
        #[psio(max = 500)]
        description: String,
        public: bool,
    },
    SetRole {
        space_id: u32,
        #[psio(max = 64)]
        account: String,
        #[psio(max = 8)]
        role: String,
    },
    Save {
        space_id: u32,
        page_id: u32,
        base_revision: u32,
        #[psio(max = 140)]
        title: String,
        parent_id: u32,
        #[psio(max = 12, element(max = 36))]
        tags: Vec<String>,
        #[psio(max = 240)]
        summary: String,
        body: Edit,
        #[psio(max = 64)]
        receipt: String,
    },
    Restore {
        space_id: u32,
        page_id: u32,
        base_revision: u32,
        revision: u32,
    },
    Protect {
        space_id: u32,
        page_id: u32,
        base_revision: u32,
        protected: bool,
    },
    Trash {
        space_id: u32,
        page_id: u32,
        base_revision: u32,
    },
    Undelete {
        space_id: u32,
        page_id: u32,
        base_revision: u32,
    },
    Watch {
        space_id: u32,
        page_id: u32,
        watching: bool,
    },
    Comment {
        space_id: u32,
        page_id: u32,
        #[psio(max = 2048)]
        body: String,
    },
    RemoveComment {
        space_id: u32,
        page_id: u32,
        comment_id: u32,
    },
    MarkRead {
        notice_id: u32,
    },
    /// Attach a private or public image to the page, inline in Wiki's store.
    Attach {
        space_id: u32,
        page_id: u32,
        #[psio(max = 120)]
        name: String,
        #[psio(max = 16)]
        mime: String,
        #[psio(max = 65536)]
        data: Vec<u8>,
        #[psio(max = 64)]
        receipt: String,
    },
    /// Point at a public raw file in Files. The host stores the bytes
    /// separately. The immutable CID remains valid across path changes.
    AttachFile {
        space_id: u32,
        page_id: u32,
        #[psio(max = 120)]
        name: String,
        #[psio(max = 16)]
        mime: String,
        #[psio(max = 36)]
        cid: Vec<u8>,
        size: u32,
        #[psio(max = 64)]
        receipt: String,
    },
    /// Repair one posting list membership on an upgraded service.
    Backfill {
        space_id: u32,
        page_id: u32,
    },
}

impl Command {
    pub fn receipt(&self) -> Option<&str> {
        match self {
            Self::CreateSpace { receipt, .. }
            | Self::Save {
                page_id: 0,
                receipt,
                ..
            }
            | Self::Attach { receipt, .. }
            | Self::AttachFile { receipt, .. } => Some(receipt),
            _ => None,
        }
    }

    pub fn target(&self) -> u32 {
        use Command::*;
        match *self {
            CreateSpace { .. } | MarkRead { .. } => 0,
            UpdateSpace { space_id, .. } | SetRole { space_id, .. } => space_id,
            Save { page_id, .. }
            | Protect { page_id, .. }
            | Restore { page_id, .. }
            | Trash { page_id, .. }
            | Undelete { page_id, .. }
            | Comment { page_id, .. }
            | RemoveComment { page_id, .. }
            | Watch { page_id, .. }
            | Attach { page_id, .. }
            | AttachFile { page_id, .. }
            | Backfill { page_id, .. } => page_id,
        }
    }

    pub fn role_assignment(&self) -> Option<(&str, &str)> {
        match self {
            Self::SetRole { account, role, .. } => Some((account, role)),
            _ => None,
        }
    }
}
