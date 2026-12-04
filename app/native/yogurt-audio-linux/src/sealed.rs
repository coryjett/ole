//! Ole (#204 follow-up): the call audio sealed while it records, in Ole's format (app/src/main/ole/yogurt/fileCrypt.ts).
//! With --sealed, Yogurt sends keys on stdin before anything else, never in argv or env:
//!   key NAME HEX      the 32-byte key of a sealed file already in DIR (join and inspect read it)
//!   new KEY HEADER    a fresh key and its 78-byte header (hex), one per file this run creates
//!   go                the end of the keys (record's commands follow)
//! A new file is the header, then records: plain length n (u32 BE, 1 to 1 MiB) | ciphertext | 16-byte tag, record i
//! sealed with AES-256-GCM under the file's key, IV 4 zero bytes then i (u64 BE). Each write is one record, so a crash
//! cuts at most the last one, and a reader keeps every whole record before it. Yogurt turns the stream into a finished
//! file (version 1: 64 KiB blocks, plain size in the header) when the recording ends; this reads both. Keys are never
//! logged.
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{self, BufRead, Write};
use std::path::Path;
#[cfg(not(test))]
use std::sync::Mutex;

use aes_gcm::aead::AeadInPlace;
use aes_gcm::{Aes256Gcm, KeyInit, Nonce, Tag};

pub const HEADER: usize = 78;
const MAGIC: &[u8; 8] = b"OLEFILE\0";
const TAG: usize = 16;
pub const RECORD_MAX: usize = 1 << 20;

#[derive(Default)]
pub struct Keys {
    /// on: this run writes and reads sealed files
    pub on: bool,
    known: HashMap<String, [u8; 32]>,
    fresh: Vec<([u8; 32], Vec<u8>)>,
}

#[cfg(not(test))]
static KEYS: Mutex<Option<Keys>> = Mutex::new(None);
#[cfg(not(test))]
fn with_keys<R>(f: impl FnOnce(&mut Option<Keys>) -> R) -> R {
    f(&mut KEYS.lock().unwrap_or_else(|e| e.into_inner()))
}
// tests run side by side on threads: each has its own keys, so a sealed test never seals another's files
#[cfg(test)]
thread_local! { static KEYS: std::cell::RefCell<Option<Keys>> = const { std::cell::RefCell::new(None) }; }
#[cfg(test)]
fn with_keys<R>(f: impl FnOnce(&mut Option<Keys>) -> R) -> R {
    KEYS.with(|k| f(&mut k.borrow_mut()))
}

fn bad(m: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, m.to_string())
}

fn hex(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 {
        return None;
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok()).collect()
}

/// The key lines, up to "go" (or the end of input)
pub fn parse(input: &mut impl BufRead) -> io::Result<Keys> {
    let mut k = Keys { on: true, ..Keys::default() };
    let mut line = String::new();
    loop {
        line.clear();
        if input.read_line(&mut line)? == 0 {
            break;
        }
        let p: Vec<&str> = line.trim().split(' ').collect();
        match p.as_slice() {
            ["go"] => break,
            ["key", name, key] => {
                let key: [u8; 32] = hex(key).and_then(|v| v.try_into().ok()).ok_or_else(|| bad("a key line is not a key"))?;
                k.known.insert((*name).to_string(), key);
            }
            ["new", key, header] => {
                let key: [u8; 32] = hex(key).and_then(|v| v.try_into().ok()).ok_or_else(|| bad("a new line is not a key"))?;
                let header = hex(header).filter(|h| h.len() == HEADER && h.starts_with(MAGIC) && h[8] == 2).ok_or_else(|| bad("a new line has no stream header"))?;
                k.fresh.push((key, header));
            }
            _ => return Err(bad("unexpected line among the keys")),
        }
    }
    Ok(k)
}

/// --sealed: reads the keys from stdin before anything else
pub fn read_from_stdin() -> io::Result<()> {
    let k = parse(&mut io::stdin().lock())?;
    install(k);
    Ok(())
}

pub fn install(k: Keys) {
    with_keys(|g| *g = Some(k));
}

/// whether this run writes sealed files
pub fn on() -> bool {
    with_keys(|g| g.as_ref().is_some_and(|k| k.on))
}

fn name_of(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()
}

/// the key Yogurt gave for this file (by its name), if any
fn key_for(path: &Path) -> Option<[u8; 32]> {
    with_keys(|g| g.as_ref().and_then(|k| k.known.get(&name_of(path)).copied()))
}

fn take_fresh(path: &Path) -> io::Result<([u8; 32], Vec<u8>)> {
    with_keys(|g| {
        let k = g.as_mut().ok_or_else(|| bad("no keys"))?;
        if k.fresh.is_empty() {
            return Err(bad("no fresh key left for a sealed file"));
        }
        let f = k.fresh.remove(0);
        // this run may read back what it wrote (a join checks its new file)
        k.known.insert(name_of(path), f.0);
        Ok(f)
    })
}

/// a file renamed in this run (a join's new track over the old one): its key goes with it
pub fn moved(from: &Path, to: &Path) {
    with_keys(|g| {
        if let Some(k) = g.as_mut() {
            if let Some(key) = k.known.remove(&name_of(from)) {
                k.known.insert(name_of(to), key);
            }
        }
    })
}

fn iv(i: u64) -> [u8; 12] {
    let mut iv = [0u8; 12];
    iv[4..].copy_from_slice(&i.to_be_bytes());
    iv
}

/// A file being written sealed: each write is a record
pub struct SealedWriter {
    file: File,
    cipher: Aes256Gcm,
    index: u64,
}

impl SealedWriter {
    /// a new sealed file with the next fresh key; replace false refuses a file that is there
    pub fn create(path: &Path, replace: bool) -> io::Result<SealedWriter> {
        let (key, header) = take_fresh(path)?;
        let mut o = OpenOptions::new();
        o.write(true);
        if replace {
            o.create(true).truncate(true);
        } else {
            o.create_new(true);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            o.mode(0o600);
        }
        let mut file = o.open(path)?;
        file.write_all(&header)?;
        Ok(SealedWriter { file, cipher: Aes256Gcm::new_from_slice(&key).map_err(|_| bad("key"))?, index: 0 })
    }

    fn record(&mut self, plain: &[u8]) -> io::Result<()> {
        let mut buf = Vec::with_capacity(4 + plain.len() + TAG);
        buf.extend_from_slice(&(plain.len() as u32).to_be_bytes());
        buf.extend_from_slice(plain);
        let tag = self.cipher.encrypt_in_place_detached(Nonce::from_slice(&iv(self.index)), b"", &mut buf[4..]).map_err(|_| bad("seal"))?;
        buf.extend_from_slice(&tag);
        self.file.write_all(&buf)?;
        self.index += 1;
        Ok(())
    }

}

impl Write for SealedWriter {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        for c in b.chunks(RECORD_MAX) {
            self.record(c)?;
        }
        Ok(b.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

/// Where a track's file goes: plain, or sealed in a sealed run
pub enum Sink {
    Plain(File),
    Sealed(SealedWriter),
}

impl Sink {
    /// a new file: sealed when this run is, plain otherwise (exactly as before)
    pub fn create(path: &Path, replace: bool) -> io::Result<Sink> {
        if on() {
            return SealedWriter::create(path, replace).map(Sink::Sealed);
        }
        let mut o = OpenOptions::new();
        o.write(true);
        if replace {
            o.create(true).truncate(true);
        } else {
            o.create_new(true);
        }
        o.open(path).map(Sink::Plain)
    }
    pub fn sync_data(&self) -> io::Result<()> {
        match self {
            Sink::Plain(f) => f.sync_data(),
            Sink::Sealed(s) => s.file.sync_data(),
        }
    }
}

impl Write for Sink {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        match self {
            Sink::Plain(f) => f.write(b),
            Sink::Sealed(s) => s.write(b),
        }
    }
    fn flush(&mut self) -> io::Result<()> {
        match self {
            Sink::Plain(f) => f.flush(),
            Sink::Sealed(s) => s.flush(),
        }
    }
}

fn open_block(cipher: &Aes256Gcm, i: u64, sealed: &[u8]) -> Option<Vec<u8>> {
    if sealed.len() < TAG {
        return None;
    }
    let (body, tag) = sealed.split_at(sealed.len() - TAG);
    let mut plain = body.to_vec();
    cipher.decrypt_in_place_detached(Nonce::from_slice(&iv(i)), b"", &mut plain, Tag::from_slice(tag)).ok()?;
    Some(plain)
}

/// A sealed file's plain bytes, from either version. A stream cut by a crash gives every whole record before the cut.
pub fn open_bytes(b: &[u8], key: &[u8; 32]) -> io::Result<Vec<u8>> {
    if b.len() < HEADER || &b[..8] != MAGIC {
        return Err(bad("not sealed"));
    }
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| bad("key"))?;
    let mut out = Vec::new();
    match b[8] {
        1 => {
            let log2 = b[9] as u32;
            if !(12..=24).contains(&log2) {
                return Err(bad("damaged"));
            }
            let block = 1usize << log2;
            let size = u64::from_be_bytes(b[10..18].try_into().unwrap()) as usize;
            let mut at = HEADER;
            let mut left = size;
            let mut i = 0u64;
            while left > 0 {
                let n = left.min(block);
                let end = at.checked_add(n + TAG).filter(|e| *e <= b.len()).ok_or_else(|| bad("damaged"))?;
                out.extend(open_block(&cipher, i, &b[at..end]).ok_or_else(|| bad("damaged"))?);
                at = end;
                left -= n;
                i += 1;
            }
            if at != b.len() {
                return Err(bad("damaged"));
            }
        }
        2 => {
            let mut at = HEADER;
            let mut i = 0u64;
            while at < b.len() {
                if b.len() - at < 4 {
                    break;
                }
                let n = u32::from_be_bytes(b[at..at + 4].try_into().unwrap()) as usize;
                let end = at + 4 + n + TAG;
                // a cut last record (too short, zeros, or a tag that fails at the very end) is where a crash stopped
                if n == 0 || end > b.len() {
                    if n > RECORD_MAX && end < b.len() {
                        return Err(bad("damaged"));
                    }
                    break;
                }
                if n > RECORD_MAX {
                    return Err(bad("damaged"));
                }
                match open_block(&cipher, i, &b[at + 4..end]) {
                    Some(p) => out.extend(p),
                    None if end == b.len() => break,
                    None => return Err(bad("damaged")),
                }
                at = end;
                i += 1;
            }
        }
        _ => return Err(bad("damaged")),
    }
    Ok(out)
}

/// A sealed file's plain bytes when Yogurt gave its key, None for a file read as it is on disk
#[allow(dead_code)]
pub fn read_if_sealed(path: &Path) -> io::Result<Option<Vec<u8>>> {
    match key_for(path) {
        Some(k) => open_bytes(&std::fs::read(path)?, &k).map(Some),
        None => Ok(None),
    }
}

/// A file's bytes as the audio readers see them: opened with its key when Yogurt gave one, else as it is on disk
#[allow(dead_code)]
pub fn read(path: &Path) -> io::Result<Vec<u8>> {
    let b = std::fs::read(path)?;
    match key_for(path) {
        Some(k) => open_bytes(&b, &k),
        None => Ok(b),
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// a sealed run with n fresh keys, as Yogurt would start one
    pub fn sealed_run(n: usize) -> Vec<[u8; 32]> {
        let mut k = Keys { on: true, ..Keys::default() };
        let mut keys = Vec::new();
        for j in 0..n {
            let key = [j as u8 + 1; 32];
            let mut header = MAGIC.to_vec();
            header.push(2);
            header.push(16);
            header.resize(HEADER, 0xab);
            header[10..18].copy_from_slice(&0u64.to_be_bytes());
            k.fresh.push((key, header));
            keys.push(key);
        }
        install(k);
        keys
    }

    pub fn plain_run() {
        install(Keys::default());
    }

    #[test]
    fn key_lines_are_read_up_to_go_and_bad_ones_refused() {
        let key = "11".repeat(32);
        let header = format!("{}02{}", "4f4c4546494c4500", "10".repeat(HEADER - 9));
        let input = format!("key me.ogg {key}\nnew {key} {header}\ngo\npause\n");
        let mut r = io::Cursor::new(input.into_bytes());
        let k = parse(&mut r).unwrap();
        assert!(k.on);
        assert_eq!(k.known.get("me.ogg"), Some(&[0x11; 32]));
        assert_eq!(k.fresh.len(), 1);
        // the commands after go are left for record
        let mut rest = String::new();
        r.read_line(&mut rest).unwrap();
        assert_eq!(rest, "pause\n");
        assert!(parse(&mut io::Cursor::new(b"key me.ogg 12\n".to_vec())).is_err());
        assert!(parse(&mut io::Cursor::new(format!("new {key} 00\n").into_bytes())).is_err());
        assert!(parse(&mut io::Cursor::new(b"hello\n".to_vec())).is_err());
    }

    #[test]
    fn a_stream_reads_back_and_a_cut_one_keeps_its_whole_records() {
        let dir = std::env::temp_dir().join(format!("yogurt-sealed-{}-{}", std::process::id(), crate::random_u32()));
        std::fs::create_dir_all(&dir).unwrap();
        let keys = sealed_run(1);
        let p = dir.join("me.ogg");
        let mut w = SealedWriter::create(&p, true).unwrap();
        w.write_all(b"first page").unwrap();
        w.write_all(b"second page").unwrap();
        w.write_all(b"third").unwrap();
        drop(w);
        let all = std::fs::read(&p).unwrap();
        assert!(!all.windows(5).any(|x| x == b"first"));
        assert_eq!(read(&p).unwrap(), b"first pagesecond pagethird");
        for cut in [all.len() - 1, all.len() - 20, all.len() - 25] {
            assert_eq!(open_bytes(&all[..cut], &keys[0]).unwrap(), b"first pagesecond page", "{cut}");
        }
        // a changed record before the end is damage
        let mut changed = all.clone();
        changed[HEADER + 6] ^= 1;
        assert!(open_bytes(&changed, &keys[0]).is_err());
        assert!(open_bytes(&all, &[9; 32]).is_err());
        plain_run();
    }

    #[test]
    fn a_finished_file_reads_block_by_block() {
        // version 1, as fileCrypt.ts writes it: 64 KiB blocks and the plain size in the header
        let key = [5u8; 32];
        let cipher = Aes256Gcm::new_from_slice(&key).unwrap();
        let plain: Vec<u8> = (0..70_000u32).map(|i| (i % 251) as u8).collect();
        let mut b = MAGIC.to_vec();
        b.push(1);
        b.push(16);
        b.extend_from_slice(&(plain.len() as u64).to_be_bytes());
        b.resize(HEADER, 0);
        for (i, c) in plain.chunks(65_536).enumerate() {
            let mut body = c.to_vec();
            let tag = cipher.encrypt_in_place_detached(Nonce::from_slice(&iv(i as u64)), b"", &mut body).unwrap();
            b.extend(body);
            b.extend_from_slice(&tag);
        }
        assert_eq!(open_bytes(&b, &key).unwrap(), plain);
        assert!(open_bytes(&b[..b.len() - 1], &key).is_err());
    }
}
