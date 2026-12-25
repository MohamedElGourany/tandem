//! One append-only file per document.
//!
//! ```text
//! file    "TANDEM", version 1, "\n", then records
//! record  u32 length, u32 checksum, update
//! ```
//!
//! Numbers are little-endian. The checksum is the CRC-32 of the length and the update.

use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::FileExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::wire::{Op, decode_update};

const MAGIC: &[u8; 8] = b"TANDEM\x01\n";
const HEADER: u64 = 8;

/// Where the update of a record is in the file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Place {
    pub offset: u64,
    pub len: u32,
}

#[derive(Debug)]
pub struct Log {
    path: PathBuf,
    /// `None` until something is written, so that looking at a link creates no file.
    file: Option<Arc<File>>,
    /// The length of the part of the file that is known to be good.
    len: u64,
}

fn checksum(len: [u8; 4], update: &[u8]) -> [u8; 4] {
    let mut hasher = crc32fast::Hasher::new();
    hasher.update(&len);
    hasher.update(update);
    hasher.finalize().to_le_bytes()
}

/// Makes a new or renamed file survive a power cut, which needs its folder to be synced too.
fn sync_parent(path: &Path) -> io::Result<()> {
    File::open(path.parent().unwrap_or(Path::new(".")))?.sync_all()
}

/// Reads the record at the start of `bytes`, if there is a whole and undamaged one.
fn read_record(bytes: &[u8]) -> Option<(u32, Vec<Op>)> {
    let len: [u8; 4] = bytes.get(..4)?.try_into().ok()?;
    let sum = bytes.get(4..8)?;
    let size = u32::from_le_bytes(len);
    let update = bytes[8..].get(..size as usize)?;
    if checksum(len, update) != sum {
        return None;
    }
    Some((size, decode_update(update).ok()?))
}

impl Log {
    /// Opens a log and passes the operations of every record to `visit`.
    ///
    /// After a crash the last record may be incomplete. Reading stops at the first
    /// record that is damaged, and what follows is moved to a file next to the log.
    /// Nobody loses text through this as long as one person who has it comes back,
    /// because clients send whatever the server lacks.
    pub fn open(path: PathBuf, mut visit: impl FnMut(Place, Vec<Op>)) -> io::Result<Log> {
        let mut file = match OpenOptions::new().read(true).write(true).open(&path) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Ok(Log {
                    path,
                    file: None,
                    len: 0,
                });
            }
            Err(error) => return Err(error),
        };
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;

        let mut len = 0;
        if bytes.starts_with(MAGIC) {
            len = HEADER;
            while let Some((size, ops)) = read_record(&bytes[len as usize..]) {
                let offset = len + 8;
                visit(Place { offset, len: size }, ops);
                len = offset + u64::from(size);
            }
        } else if !MAGIC.starts_with(&bytes) {
            // Not a torn header, so perhaps not ours or from a later version. Hands off.
            let message = format!("{} is not a log of this version", path.display());
            return Err(io::Error::new(io::ErrorKind::InvalidData, message));
        }

        let rest = &bytes[len as usize..];
        if !rest.is_empty() {
            let aside = unused_name(&path)?;
            let mut copy = File::create_new(&aside)?;
            copy.write_all(rest)?;
            copy.sync_all()?;
            sync_parent(&aside)?;
            file.set_len(len)?;
            file.sync_all()?;
            eprintln!(
                "moved {} damaged bytes to {}",
                rest.len(),
                aside.file_name().unwrap_or_default().display()
            );
        }
        if len == 0 {
            // Written again together with the first record.
            return Ok(Log {
                path,
                file: None,
                len: 0,
            });
        }
        Ok(Log {
            path,
            file: Some(Arc::new(file)),
            len,
        })
    }

    pub fn len(&self) -> u64 {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// The file, to read records from while others are appended.
    pub fn reader(&self) -> Option<Arc<File>> {
        self.file.clone()
    }

    /// Appends updates and returns once they are on disk. After an error the log
    /// must not be used any more: it is unknown what the disk holds.
    pub fn append(&mut self, updates: &[impl AsRef<[u8]>]) -> io::Result<Vec<Place>> {
        let is_new = self.file.is_none();
        if is_new {
            let file = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(&self.path)?;
            self.file = Some(Arc::new(file));
        }
        let mut bytes = Vec::new();
        if is_new {
            bytes.extend_from_slice(MAGIC);
        }
        let mut places = Vec::with_capacity(updates.len());
        for update in updates {
            let update = update.as_ref();
            let size = u32::try_from(update.len()).map_err(io::Error::other)?;
            let len = size.to_le_bytes();
            bytes.extend_from_slice(&len);
            bytes.extend_from_slice(&checksum(len, update));
            places.push(Place {
                offset: self.len + bytes.len() as u64,
                len: size,
            });
            bytes.extend_from_slice(update);
        }
        let file = self.file.as_ref().expect("opened above");
        file.write_all_at(&bytes, self.len)?;
        file.sync_data()?;
        if is_new {
            sync_parent(&self.path)?;
        }
        self.len += bytes.len() as u64;
        Ok(places)
    }
}

/// Replaces a log by a shorter one with the same operations.
///
/// The new file is complete and on disk before it takes the name of the old one, so
/// a crash leaves one or the other. Nobody may have the log open.
pub fn rewrite(path: &Path, updates: &[impl AsRef<[u8]>]) -> io::Result<()> {
    let new = path.with_extension("new");
    match std::fs::remove_file(&new) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
        _ => {} // left over from a crash, or not there
    }
    let mut log = Log::open(new.clone(), |_, _| {})?;
    log.append(updates)?;
    std::fs::rename(&new, path)?;
    sync_parent(path)
}

pub fn read(file: &File, place: Place) -> io::Result<Vec<u8>> {
    let mut bytes = vec![0; place.len as usize];
    file.read_exact_at(&mut bytes, place.offset)?;
    Ok(bytes)
}

fn unused_name(path: &Path) -> io::Result<PathBuf> {
    for n in 1.. {
        let candidate = path.with_extension(format!("damaged-{n}"));
        if !candidate.try_exists()? {
            return Ok(candidate);
        }
    }
    unreachable!()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::{Action, Side, encode_update};

    fn update(clock: u64, text: &str) -> Vec<u8> {
        encode_update(&[Op {
            client: 7,
            clock,
            len: text.len() as u64,
            action: Action::Insert {
                text: text.into(),
                side: Side::Right,
                parent: None,
            },
        }])
    }

    fn texts(path: &Path) -> Vec<String> {
        let mut found = Vec::new();
        Log::open(path.into(), |_, ops| {
            for op in ops {
                if let Action::Insert { text, .. } = op.action {
                    found.push(text);
                }
            }
        })
        .unwrap();
        found
    }

    fn sample(path: &Path) -> Vec<Place> {
        let mut log = Log::open(path.into(), |_, _| panic!("new")).unwrap();
        assert!(!path.exists());
        let mut places = log.append(&[update(0, "one"), update(3, "two")]).unwrap();
        places.extend(log.append(&[update(6, "three")]).unwrap());
        assert_eq!(log.len(), path.metadata().unwrap().len());
        let reader = log.reader().unwrap();
        assert_eq!(read(&reader, places[1]).unwrap(), update(3, "two"));
        places
    }

    #[test]
    fn keeps_what_was_appended() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.log");
        sample(&path);
        assert_eq!(texts(&path), ["one", "two", "three"]);
        let mut log = Log::open(path.clone(), |_, _| {}).unwrap();
        log.append(&[update(11, "four")]).unwrap();
        assert_eq!(texts(&path), ["one", "two", "three", "four"]);
    }

    #[test]
    fn a_crash_at_any_byte_loses_only_what_was_not_finished() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.log");
        let places = sample(&path);
        let whole = std::fs::read(&path).unwrap();
        for cut in 0..whole.len() {
            let torn = dir.path().join(format!("{cut}.log"));
            std::fs::write(&torn, &whole[..cut]).unwrap();
            let complete = places
                .iter()
                .filter(|place| place.offset + u64::from(place.len) <= cut as u64)
                .count();
            assert_eq!(texts(&torn), ["one", "two", "three"][..complete], "{cut}");
            // The log can be written to again, and nothing was thrown away.
            let mut log = Log::open(torn.clone(), |_, _| {}).unwrap();
            log.append(&[update(20, "new")]).unwrap();
            assert_eq!(texts(&torn).last().unwrap(), "new");
            let good = places[..complete]
                .last()
                .map_or(HEADER, |place| place.offset + u64::from(place.len));
            let aside = torn.with_extension("damaged-1");
            assert_eq!(aside.exists(), cut as u64 > good || (1..8).contains(&cut));
        }
    }

    #[test]
    fn one_changed_bit_is_noticed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.log");
        let places = sample(&path);
        let whole = std::fs::read(&path).unwrap();
        for bit in 8 * HEADER as usize..8 * whole.len() {
            let mut bytes = whole.clone();
            bytes[bit / 8] ^= 1 << (bit % 8);
            std::fs::write(&path, &bytes).unwrap();
            let intact = places
                .iter()
                .filter(|place| place.offset + u64::from(place.len) <= bit as u64 / 8)
                .count();
            assert_eq!(texts(&path), ["one", "two", "three"][..intact]);
            for entry in std::fs::read_dir(dir.path()).unwrap() {
                std::fs::remove_file(entry.unwrap().path()).unwrap();
            }
        }
    }

    #[test]
    fn leaves_other_files_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.log");
        std::fs::write(&path, "TANDEM\x02\nfrom the future").unwrap();
        assert!(Log::open(path.clone(), |_, _| {}).is_err());
        assert_eq!(
            std::fs::read(&path).unwrap(),
            b"TANDEM\x02\nfrom the future"
        );
    }
}
