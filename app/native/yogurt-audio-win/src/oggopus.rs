//! Ogg Opus files (RFC 7845), 48 kHz mono. A page goes to disk every second, so a crash loses at most that.
use std::fs::File;
use std::io::{self, Write};
use std::path::Path;

use crate::ogg::{self, PageWriter};
use crate::opus::{self, Decoder, Encoder, FRAME};
use crate::sealed::{self, Sink};

/// Packets per page: 50 x 20 ms
const PAGE_PACKETS: usize = 50;

pub struct OpusWriter {
    /// Ole (#204 follow-up): sealed from the first byte in a sealed run (each page one record), plain otherwise
    file: Sink,
    pages: PageWriter,
    enc: Encoder,
    preskip: u16,
    buf: Vec<f32>,
    /// samples sent through the encoder in whole frames
    encoded: u64,
    /// samples given to the file (the end is trimmed to this)
    real: u64,
}

fn serial() -> u32 {
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(0);
    (t ^ (t >> 32) ^ (std::process::id() as u64).wrapping_mul(0x9e37_79b9)) as u32
}

pub fn head(preskip: u16) -> Vec<u8> {
    let mut h = b"OpusHead".to_vec();
    h.push(1); // version
    h.push(1); // channels
    h.extend_from_slice(&preskip.to_le_bytes());
    h.extend_from_slice(&48_000u32.to_le_bytes());
    h.extend_from_slice(&0i16.to_le_bytes()); // output gain
    h.push(0); // mapping family: mono/stereo
    h
}

pub fn tags() -> Vec<u8> {
    let vendor = b"yogurt-audio";
    let mut t = b"OpusTags".to_vec();
    t.extend_from_slice(&(vendor.len() as u32).to_le_bytes());
    t.extend_from_slice(vendor);
    t.extend_from_slice(&0u32.to_le_bytes());
    t
}

impl OpusWriter {
    /// new: false refuses to replace a file that is there (a later part never touches what exists)
    pub fn create(path: &Path, replace: bool) -> io::Result<OpusWriter> {
        let enc = Encoder::new().ok_or_else(|| io::Error::new(io::ErrorKind::Other, "opus encoder"))?;
        let mut file = Sink::create(path, replace)?;
        let preskip = enc.lookahead();
        let mut pages = PageWriter::new(serial());
        pages.add(&head(preskip));
        let mut bytes = pages.page(0, ogg::BOS);
        pages.add(&tags());
        bytes.extend(pages.page(0, 0));
        file.write_all(&bytes)?;
        file.flush()?;
        Ok(OpusWriter { file, pages, enc, preskip, buf: Vec::with_capacity(FRAME * 2), encoded: 0, real: 0 })
    }

    pub fn write(&mut self, samples: &[f32]) -> io::Result<()> {
        self.real += samples.len() as u64;
        self.buf.extend_from_slice(samples);
        let mut at = 0;
        while self.buf.len() - at >= FRAME {
            let frame: Vec<f32> = self.buf[at..at + FRAME].to_vec();
            at += FRAME;
            self.packet(&frame)?;
        }
        self.buf.drain(..at);
        Ok(())
    }

    fn packet(&mut self, frame: &[f32]) -> io::Result<()> {
        let p = self.enc.encode(frame).ok_or_else(|| io::Error::new(io::ErrorKind::Other, "opus encode"))?;
        if !self.pages.fits(p.len()) {
            self.flush_page(0)?;
        }
        self.pages.add(&p);
        self.encoded += FRAME as u64;
        if self.pages.packets() >= PAGE_PACKETS {
            self.flush_page(0)?;
        }
        Ok(())
    }

    fn flush_page(&mut self, flags: u8) -> io::Result<()> {
        // granule: samples decoded through this page, the pre-skip included; the last page trims the end back to what was written
        let granule = (if flags & ogg::EOS != 0 { self.preskip as u64 + self.real } else { self.encoded }) as i64;
        let page = self.pages.page(granule, flags);
        self.file.write_all(&page)?;
        self.file.flush()
    }

    /// The last frame padded out, and the end trimmed back to what was written
    pub fn finish(mut self) -> io::Result<()> {
        // the encoder holds pre-skip samples back: push silence through until every written sample is out
        let need = self.buf.len() + self.preskip as usize;
        let mut rest = std::mem::take(&mut self.buf);
        rest.resize(need.div_ceil(FRAME) * FRAME, 0.0);
        for f in rest.chunks(FRAME) {
            self.packet(f)?;
        }
        self.flush_page(ogg::EOS)?;
        self.file.sync_all()
    }
}

/// What a file says about itself without decoding: its length and size
pub struct Info {
    pub duration_ms: f64,
    pub bytes: u64,
}

fn preskip_of(head: &[u8]) -> Option<u16> {
    if head.len() < 19 || &head[..8] != b"OpusHead" {
        return None;
    }
    Some(u16::from_le_bytes([head[10], head[11]]))
}

/// Length from the last intact page's granule position; None when it is not an Ogg Opus file
pub fn info(path: &Path) -> Option<Info> {
    // Ole (#204 follow-up): a sealed file is opened with the key Yogurt gave (sealed::read), in memory only
    let b = sealed::read(path).ok()?;
    let ps = ogg::pages(&b);
    let first = ps.first()?;
    let preskip = preskip_of(ogg::packets(std::slice::from_ref(first)).first()?)? as i64;
    let last = ps.iter().rev().find(|p| p.granule > 0).map(|p| p.granule).unwrap_or(preskip);
    Some(Info { duration_ms: ((last - preskip).max(0) as f64) / 48.0, bytes: b.len() as u64 })
}

/// One part read for stitching: its audio packets as they are, each with the samples it decodes to
pub struct Part {
    preskip: i64,
    packets: Vec<(Vec<u8>, i64)>,
    /// samples up to where the file says its audio ends, the pre-skip included (the last packet can run past it)
    end: i64,
}

impl Part {
    /// None when the file can't be copied a packet at a time: not Ogg Opus, or not mono at the recorder's own gain.
    /// A file a crash cut short gives its whole pages.
    pub fn read(path: &Path) -> Option<Part> {
        let b = std::fs::read(path).ok()?;
        let ps = ogg::pages(&b);
        let packets = ogg::packets(&ps);
        let head = packets.first()?;
        let preskip = preskip_of(head)? as i64;
        if head[9] != 1 || head[16..19] != [0, 0, 0] || !packets.get(1)?.starts_with(b"OpusTags") {
            return None;
        }
        let last = ps.iter().rev().find(|p| p.granule > 0).map_or(0, |p| p.granule);
        let mut part = Part { preskip, packets: Vec::new(), end: 0 };
        for p in &packets[2..] {
            if part.end >= last {
                break;
            }
            let n = opus::samples(p)?;
            part.end += n;
            part.packets.push((p.clone(), n));
        }
        part.end = part.end.min(last);
        Some(part)
    }
}

/// The file stitch is writing: whole packets, a page a second
struct Stitched {
    pages: PageWriter,
    bytes: Vec<u8>,
    /// samples in the packets so far: the granule position
    at: i64,
}

impl Stitched {
    fn put(&mut self, packet: &[u8], samples: i64) {
        if self.pages.packets() >= PAGE_PACKETS || !self.pages.fits(packet.len()) {
            self.bytes.extend(self.pages.page(self.at, 0));
        }
        self.pages.add(packet);
        self.at += samples;
    }

    /// Silence as the encoder writes it. Once it gives the same packet twice running, that packet repeats, so an
    /// hour's pause takes no longer than a second's.
    fn silence(&mut self, samples: i64) -> io::Result<()> {
        let mut enc = Encoder::new().ok_or_else(|| io::Error::other("opus encoder"))?;
        let zeros = [0f32; FRAME];
        let (mut last, mut settled) = (Vec::new(), false);
        let mut left = samples;
        while left > 0 {
            // what is not whole 20 ms frames goes first, in shorter ones
            let n = [120, 240, 480].into_iter().find(|n| left % (n * 2) != 0).unwrap_or(FRAME as i64);
            if !settled {
                let p = enc.encode(&zeros[..n as usize]).ok_or_else(|| io::Error::other("opus encode"))?;
                settled = n == FRAME as i64 && p == last;
                last = p;
            }
            self.put(&last, n);
            left -= n;
        }
        Ok(())
    }
}

/// Parts, each with the sample of meeting time it starts at, into one file without decoding or encoding them: every
/// packet is copied as it is and the time between parts is silence.
///
/// What happens where two parts meet:
/// - Packets are whole 2.5 ms steps and can't be cut, so a part sits on the step nearest its time: up to 1.25 ms off,
///   each part on its own, so it never adds up over a recording.
/// - A part's pre-skip (6.5 ms the decoder would drop at the start of a file) can't be dropped mid-stream. It plays,
///   near silent, in the gap just before the part, and the part's audio still starts on its time.
/// - A part ends inside its last packet. The rest of that packet (zeros the recorder padded with) plays into the gap.
/// - With no gap to hold those two (a part that starts where the last one ended, or before), the part follows the last
///   packet whole: up to 27 ms late, and nothing of either part is lost. The next gap takes that back, so it only adds
///   up over parts that each start where the last one ended.
/// - The decoder reaches a part's first packet with the state the silence left, not a fresh one: a few ms may decode
///   a little differently than the part alone did.
pub fn stitch(parts: &[(Part, i64)], path: &Path) -> io::Result<()> {
    let preskip = parts.first().map_or(0, |p| p.0.preskip);
    let mut pages = PageWriter::new(serial());
    pages.add(&head(preskip as u16));
    let mut bytes = pages.page(0, ogg::BOS);
    pages.add(&tags());
    bytes.extend(pages.page(0, 0));
    let mut out = Stitched { pages, bytes, at: 0 };
    let mut end = 0;
    for (part, start) in parts {
        if part.packets.is_empty() {
            continue;
        }
        let gap = (preskip + start - part.preskip - out.at + 60).div_euclid(120) * 120;
        out.silence(gap)?;
        end = out.at + part.end;
        for (p, n) in &part.packets {
            out.put(p, *n);
        }
    }
    if out.at == 0 {
        return Err(io::Error::other("no audio in any part"));
    }
    // the last page trims the end back to where the last part's audio ends
    out.bytes.extend(out.pages.page(end, ogg::EOS));
    let mut file = File::create(path)?;
    file.write_all(&out.bytes)?;
    file.sync_all()
}

/// A joined file checked as it is on disk, without decoding it (an hour decodes in seconds, this reads it in a blink):
/// every byte belongs to a page whose checksum holds, the stream has its headers and its end, and every packet is
/// Opus that together hold the audio the last page names. Its length in ms.
pub fn intact(path: &Path) -> Option<f64> {
    let b = std::fs::read(path).ok()?;
    let ps = ogg::pages(&b);
    let (first, last) = (ps.first()?, ps.last()?);
    let whole = ps.iter().map(|p| 27 + p.segs.len() + p.data.len()).sum::<usize>() == b.len();
    let packets = ogg::packets(&ps);
    let preskip = preskip_of(packets.first()?)? as i64;
    if !whole || first.flags & ogg::BOS == 0 || last.flags & ogg::EOS == 0 || !packets.get(1)?.starts_with(b"OpusTags") {
        return None;
    }
    let held = packets[2..].iter().map(|p| opus::samples(p)).sum::<Option<i64>>()?;
    (last.granule > preskip && last.granule <= held).then_some((last.granule - preskip) as f64 / 48.0)
}

/// Decodes a file a packet at a time into each(samples); the number of samples, None when it can't be read
pub fn decode(path: &Path, each: impl FnMut(&[f32]) -> bool) -> Option<u64> {
    let b = sealed::read(path).ok()?;
    decode_bytes(&b, each)
}

/// decode, on a file's bytes already in memory (Ole #204: a sealed recording, decrypted by Yogurt, comes in on stdin)
pub fn decode_bytes(b: &[u8], mut each: impl FnMut(&[f32]) -> bool) -> Option<u64> {
    let ps = ogg::pages(b);
    let packets = ogg::packets(&ps);
    let preskip = preskip_of(packets.first()?)? as u64;
    if packets.len() < 2 || &packets[1].get(..8)? != b"OpusTags" {
        return None;
    }
    let last = ps.iter().rev().find(|p| p.granule > 0).map(|p| p.granule as u64).unwrap_or(preskip);
    let total = last.saturating_sub(preskip);
    let mut dec = Decoder::new()?;
    let mut skip = preskip;
    let mut given = 0u64;
    for p in &packets[2..] {
        let s = dec.decode(p)?;
        let mut s = &s[..];
        if skip > 0 {
            let k = (skip as usize).min(s.len());
            s = &s[k..];
            skip -= k as u64;
        }
        let left = total - given;
        if (s.len() as u64) > left {
            s = &s[..left as usize];
        }
        if !s.is_empty() {
            if !each(s) {
                return None;
            }
            given += s.len() as u64;
        }
        if given >= total {
            break;
        }
    }
    Some(given)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(n: usize) -> Vec<f32> {
        (0..n).map(|i| (i as f32 * 2.0 * std::f32::consts::PI * 440.0 / 48_000.0).sin() * 0.3).collect()
    }

    #[test]
    fn a_file_decodes_to_exactly_what_was_written() {
        let dir = crate::testdir("oggopus-exact");
        let path = dir.join("me.ogg");
        let mut w = OpusWriter::create(&path, true).unwrap();
        // odd sizes, as devices deliver them
        let all = tone(48_000 * 3 + 123);
        for c in all.chunks(441) {
            w.write(c).unwrap();
        }
        w.finish().unwrap();
        let i = info(&path).unwrap();
        assert!((i.duration_ms - (48_000.0 * 3.0 + 123.0) / 48.0).abs() < 0.01, "{}", i.duration_ms);
        let mut out = Vec::new();
        let n = decode(&path, |s| { out.extend_from_slice(s); true }).unwrap();
        assert_eq!(n as usize, all.len());
        // lossy, but the tone is there at about its level
        let rms = |v: &[f32]| (v.iter().map(|x| (x * x) as f64).sum::<f64>() / v.len() as f64).sqrt();
        let (a, b) = (rms(&all[4800..all.len() - 4800]), rms(&out[4800..out.len() - 4800]));
        assert!((a - b).abs() < 0.05, "{a} {b}");
        // Ole (#204): the same bytes from memory (decode -, stdin) decode to exactly the same samples
        let mut mem = Vec::new();
        assert_eq!(decode_bytes(&std::fs::read(&path).unwrap(), |s| { mem.extend_from_slice(s); true }), Some(n));
        assert_eq!(mem, out);
    }

    #[test]
    fn a_crash_keeps_every_whole_second() {
        let dir = crate::testdir("oggopus-crash");
        let path = dir.join("them.ogg");
        let mut w = OpusWriter::create(&path, true).unwrap();
        w.write(&tone(48_000 * 2 + 500)).unwrap();
        // never finished: the process went away
        std::mem::forget(w);
        let preskip = Encoder::new().unwrap().lookahead() as u64;
        let i = info(&path).unwrap();
        assert_eq!(i.duration_ms, (96_000 - preskip) as f64 / 48.0);
        assert_eq!(decode(&path, |_| true), Some(96_000 - preskip));
    }

    #[test]
    fn a_later_part_never_replaces_a_file() {
        let dir = crate::testdir("oggopus-new");
        let path = dir.join("me.1.ogg");
        std::fs::write(&path, b"keep").unwrap();
        assert!(OpusWriter::create(&path, false).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"keep");
    }

    #[test]
    fn the_header_is_ogg_opus() {
        let h = head(312);
        assert_eq!(h.len(), 19);
        assert_eq!(preskip_of(&h), Some(312));
        assert_eq!(&tags()[..8], b"OpusTags");
    }
}
