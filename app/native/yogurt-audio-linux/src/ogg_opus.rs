//! Ogg Opus files (RFC 7845), mono 48 kHz: what the recorder writes and what join and inspect read.
//! A page goes to disk every second, so a crash loses at most about a second (the Mac's m4a keeps 5 s fragments).

use ogg::reading::PacketReader;
use ogg::writing::{PacketWriteEndInfo, PacketWriter};
use opus::{Application, Bitrate, Channels, Decoder, Encoder};
use crate::sealed::{self, Sink};
use std::fs::File;
use std::io::{self, BufReader, Cursor};
use std::path::Path;

pub const RATE: u64 = 48000;
const FRAME: usize = 960; // 20 ms
const PACKETS_PER_PAGE: u32 = 50; // 1 s
/// about the size of the Mac's HE-AAC 16 kb/s, and clear for voices
pub const BITRATE: i32 = 20000;

fn bad(e: impl std::fmt::Display) -> io::Error { io::Error::new(io::ErrorKind::Other, e.to_string()) }

fn encoder() -> io::Result<Encoder> {
    let mut enc = Encoder::new(RATE as u32, Channels::Mono, Application::Audio).map_err(bad)?;
    enc.set_bitrate(Bitrate::Bits(BITRATE)).map_err(bad)?;
    Ok(enc)
}

/// A new file with its two header pages written, and the stream's serial number
fn start(path: &Path, pre_skip: u64) -> io::Result<(PacketWriter<'static, File>, u32)> {
    let mut pw = PacketWriter::new(File::create(path)?);
    let serial = std::process::id() ^ (crate::random_u32());
    let mut head = b"OpusHead".to_vec();
    head.push(1); // version
    head.push(1); // channels
    head.extend_from_slice(&(pre_skip as u16).to_le_bytes());
    head.extend_from_slice(&(RATE as u32).to_le_bytes());
    head.extend_from_slice(&0i16.to_le_bytes()); // gain
    head.push(0); // mapping family
    pw.write_packet(head, serial, PacketWriteEndInfo::EndPage, 0)?;
    let vendor = b"Yogurt";
    let mut tags = b"OpusTags".to_vec();
    tags.extend_from_slice(&(vendor.len() as u32).to_le_bytes());
    tags.extend_from_slice(vendor);
    tags.extend_from_slice(&0u32.to_le_bytes());
    pw.write_packet(tags, serial, PacketWriteEndInfo::EndPage, 0)?;
    Ok((pw, serial))
}

pub struct OpusWriter {
    /// Ole (#204 follow-up): sealed from the first byte in a sealed run (each write one record), plain otherwise
    pw: PacketWriter<'static, Sink>,
    enc: Encoder,
    serial: u32,
    pre_skip: u64,
    frame: Vec<f32>,
    /// samples given to the encoder, padding included: the granule position after the last packet
    encoded: u64,
    /// samples of real audio written (silence the recorder pads with counts: it is meeting time)
    total: u64,
    in_page: u32,
    out: Vec<u8>,
}

impl OpusWriter {
    pub fn create(path: &Path) -> io::Result<Self> {
        let mut enc = encoder()?;
        let pre_skip = enc.get_lookahead().map_err(bad)?.max(0) as u64;
        let file = Sink::create(path, true)?;
        let serial = std::process::id() ^ (crate::random_u32());
        let mut w = OpusWriter { pw: PacketWriter::new(file), enc, serial, pre_skip, frame: Vec::with_capacity(FRAME), encoded: 0, total: 0, in_page: 0, out: vec![0; 4000] };
        let mut head = b"OpusHead".to_vec();
        head.push(1); // version
        head.push(1); // channels
        head.extend_from_slice(&(pre_skip as u16).to_le_bytes());
        head.extend_from_slice(&(RATE as u32).to_le_bytes());
        head.extend_from_slice(&0i16.to_le_bytes()); // gain
        head.push(0); // mapping family
        w.pw.write_packet(head, serial, PacketWriteEndInfo::EndPage, 0)?;
        let vendor = b"Yogurt";
        let mut tags = b"OpusTags".to_vec();
        tags.extend_from_slice(&(vendor.len() as u32).to_le_bytes());
        tags.extend_from_slice(vendor);
        tags.extend_from_slice(&0u32.to_le_bytes());
        w.pw.write_packet(tags, serial, PacketWriteEndInfo::EndPage, 0)?;
        Ok(w)
    }

    /// samples of audio in the file so far (48 kHz)
    pub fn samples(&self) -> u64 { self.total }

    pub fn write(&mut self, samples: &[f32]) -> io::Result<()> {
        let mut rest = samples;
        while !rest.is_empty() {
            let take = (FRAME - self.frame.len()).min(rest.len());
            self.frame.extend_from_slice(&rest[..take]);
            rest = &rest[take..];
            self.total += take as u64;
            if self.frame.len() == FRAME { self.packet(false)? }
        }
        Ok(())
    }

    fn packet(&mut self, last: bool) -> io::Result<()> {
        self.frame.resize(FRAME, 0.0);
        let n = self.enc.encode_float(&self.frame, &mut self.out).map_err(bad)?;
        self.frame.clear();
        self.encoded += FRAME as u64;
        self.in_page += 1;
        // the last page's granule says where the audio really ends, so the padding at the end is cut off on playback
        let (end, gp) = if last { (PacketWriteEndInfo::EndStream, self.pre_skip + self.total) }
            else if self.in_page >= PACKETS_PER_PAGE { (PacketWriteEndInfo::EndPage, self.encoded) }
            else { (PacketWriteEndInfo::NormalPacket, self.encoded) };
        if end != PacketWriteEndInfo::NormalPacket { self.in_page = 0 }
        self.pw.write_packet(self.out[..n].to_vec(), self.serial, end, gp)
    }

    /// The rest of the audio, the encoder's look-ahead flushed with silence, and the end of the stream
    pub fn finish(mut self) -> io::Result<()> {
        let needed = self.pre_skip + self.total;
        loop {
            let after = self.encoded + FRAME as u64;
            let last = after >= needed;
            self.packet(last)?;
            if last { break }
        }
        self.pw.inner_mut().sync_data()
    }
}

/// What a file holds: audio samples (48 kHz) by its pages' granule positions, without decoding
pub struct Info { pub samples: u64, pub bytes: u64, pub channels: u8 }

fn head(data: &[u8]) -> io::Result<(u8, u64)> {
    if data.len() < 19 || &data[..8] != b"OpusHead" { return Err(bad("not an Ogg Opus file")) }
    Ok((data[9], u16::from_le_bytes([data[10], data[11]]) as u64))
}

pub fn info(path: &Path) -> io::Result<Info> {
    // Ole (#204 follow-up): a sealed file is opened in memory with the key Yogurt gave
    if let Some(b) = sealed::read_if_sealed(path)? { return info_from(Cursor::new(b.clone()), b.len() as u64) }
    info_from(BufReader::new(File::open(path)?), std::fs::metadata(path)?.len())
}

fn info_from<R: io::Read + io::Seek>(input: R, bytes: u64) -> io::Result<Info> {
    let mut r = PacketReader::new(input);
    let first = r.read_packet().map_err(bad)?.ok_or_else(|| bad("empty file"))?;
    let (channels, pre_skip) = head(&first.data)?;
    let mut last_gp = 0u64;
    // a file a crash cut short ends at its last whole page
    while let Ok(Some(p)) = r.read_packet() {
        if p.last_in_page() && p.absgp_page() != u64::MAX { last_gp = last_gp.max(p.absgp_page()) }
    }
    Ok(Info { samples: last_gp.saturating_sub(pre_skip), bytes, channels })
}

fn samples(packet: &[u8]) -> io::Result<u64> { Ok(opus::packet::get_nb_samples(packet, RATE as u32).map_err(bad)? as u64) }

/// One part read for stitching: its audio packets as they are, each with the samples it decodes to
pub struct Part {
    pre_skip: u64,
    packets: Vec<(Vec<u8>, u64)>,
    /// samples up to where the file says its audio ends, the pre-skip included (the last packet can run past it)
    end: u64,
}

impl Part {
    /// An error when the file can't be copied a packet at a time: not Ogg Opus, or not mono at the recorder's own gain.
    /// A file a crash cut short gives its whole pages.
    pub fn read(path: &Path) -> io::Result<Part> {
        let mut r = PacketReader::new(BufReader::new(File::open(path)?));
        let first = r.read_packet().map_err(bad)?.ok_or_else(|| bad("empty file"))?;
        let (channels, pre_skip) = head(&first.data)?;
        let tags = r.read_packet().map_err(bad)?.is_some_and(|p| p.data.starts_with(b"OpusTags"));
        if channels != 1 || first.data[16..19] != [0, 0, 0] || !tags { return Err(bad("not a mono recording")) }
        let (mut all, mut last) = (Vec::new(), 0u64);
        while let Ok(Some(p)) = r.read_packet() {
            if p.last_in_page() && p.absgp_page() != u64::MAX { last = last.max(p.absgp_page()) }
            all.push(p.data);
        }
        let mut part = Part { pre_skip, packets: Vec::new(), end: 0 };
        for p in all {
            if part.end >= last { break }
            let n = samples(&p)?;
            part.end += n;
            part.packets.push((p, n));
        }
        part.end = part.end.min(last);
        Ok(part)
    }
}

/// Silence as the encoder writes it. Once it gives the same packet twice running, that packet repeats, so an hour's
/// pause takes no longer than a second's.
fn silence(samples: u64, mut each: impl FnMut(Vec<u8>, u64)) -> io::Result<()> {
    let mut enc = encoder()?;
    let (zeros, mut buf) = ([0f32; FRAME], [0u8; 4000]);
    let (mut last, mut settled) = (Vec::new(), false);
    let mut left = samples;
    while left > 0 {
        // what is not whole 20 ms frames goes first, in shorter ones
        let n = [120, 240, 480].into_iter().find(|n| left % (n * 2) != 0).unwrap_or(FRAME as u64);
        if !settled {
            let len = enc.encode_float(&zeros[..n as usize], &mut buf).map_err(bad)?;
            settled = n == FRAME as u64 && buf[..len] == last[..];
            last = buf[..len].to_vec();
        }
        each(last.clone(), n);
        left -= n;
    }
    Ok(())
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
pub fn stitch(parts: Vec<(Part, u64)>, path: &Path) -> io::Result<()> {
    let pre_skip = parts.first().map_or(0, |p| p.0.pre_skip);
    // every packet, with the granule position after it
    let mut out: Vec<(Vec<u8>, u64)> = Vec::new();
    let (mut at, mut end) = (0u64, 0u64);
    for (part, start) in parts {
        if part.packets.is_empty() { continue }
        let gap = (pre_skip + start + 60).saturating_sub(part.pre_skip + at) / 120 * 120;
        silence(gap, |p, n| { at += n; out.push((p, at)) })?;
        end = at + part.end;
        for (p, n) in part.packets { at += n; out.push((p, at)) }
    }
    if out.is_empty() { return Err(bad("no audio in any part")) }
    let (mut pw, serial) = start(path, pre_skip)?;
    let count = out.len();
    for (i, (p, gp)) in out.into_iter().enumerate() {
        // the last page trims the end back to where the last part's audio ends
        let (info, gp) = if i + 1 == count { (PacketWriteEndInfo::EndStream, end) }
            else if (i + 1) % PACKETS_PER_PAGE as usize == 0 { (PacketWriteEndInfo::EndPage, gp) }
            else { (PacketWriteEndInfo::NormalPacket, gp) };
        pw.write_packet(p, serial, info, gp)?;
    }
    pw.inner_mut().sync_data()
}

/// A joined file checked as it is on disk, without decoding it (an hour decodes in seconds, this reads it in a blink):
/// every page's checksum holds, the stream has its headers and its end, and every packet is Opus that together hold
/// the audio the last page names. Its samples.
pub fn intact(path: &Path) -> io::Result<u64> {
    let mut r = PacketReader::new(BufReader::new(File::open(path)?));
    let first = r.read_packet().map_err(bad)?.ok_or_else(|| bad("empty file"))?;
    let (_, pre_skip) = head(&first.data)?;
    if !r.read_packet().map_err(bad)?.is_some_and(|p| p.data.starts_with(b"OpusTags")) { return Err(bad("no tags")) }
    let (mut held, mut end) = (0u64, None);
    while let Some(p) = r.read_packet().map_err(bad)? {
        held += samples(&p.data)?;
        end = p.last_in_stream().then(|| p.absgp_page());
    }
    match end {
        Some(e) if e > pre_skip && e <= held => Ok(e - pre_skip),
        _ => Err(bad("the file does not end where it should")),
    }
}

/// Decodes a file into 48 kHz mono, giving the audio to sink in pieces; returns how many samples there were.
/// A file a crash cut short gives what it has.
pub fn decode(path: &Path, sink: impl FnMut(&[f32]) -> io::Result<()>) -> io::Result<u64> {
    if let Some(b) = sealed::read_if_sealed(path)? { return decode_from(Cursor::new(b), &path.display().to_string(), sink) }
    decode_from(BufReader::new(File::open(path)?), &path.display().to_string(), sink)
}

/// decode, from any reader (Ole #204: a sealed recording, decrypted by Yogurt, comes in on stdin); name is for messages
pub fn decode_from<R: io::Read + io::Seek>(input: R, name: &str, mut sink: impl FnMut(&[f32]) -> io::Result<()>) -> io::Result<u64> {
    let mut r = PacketReader::new(input);
    let first = r.read_packet().map_err(bad)?.ok_or_else(|| bad("empty file"))?;
    let (channels, pre_skip) = head(&first.data)?;
    let ch = if channels >= 2 { Channels::Stereo } else { Channels::Mono };
    let nch = if channels >= 2 { 2 } else { 1 };
    let mut dec = Decoder::new(RATE as u32, ch).map_err(bad)?;
    let mut pcm = vec![0f32; 5760 * nch];
    let mut mono = Vec::with_capacity(5760);
    let (mut decoded, mut given, mut tags) = (0u64, 0u64, false);
    loop {
        let p = match r.read_packet() { Ok(Some(p)) => p, Ok(None) => break, Err(e) => { eprintln!("{name}: stops early: {e}"); break } };
        if !tags { tags = true; if p.data.starts_with(b"OpusTags") { continue } }
        let n = match dec.decode_float(&p.data, &mut pcm, false) { Ok(n) => n, Err(e) => { eprintln!("{name}: bad packet: {e}"); break } };
        mono.clear();
        for i in 0..n { mono.push(if nch == 2 { (pcm[2 * i] + pcm[2 * i + 1]) / 2.0 } else { pcm[i] }) }
        let start = decoded;
        decoded += n as u64;
        // the encoder's look-ahead at the start, and the padding past the end the last page names
        let mut lo = pre_skip.saturating_sub(start).min(n as u64) as usize;
        let mut hi = n;
        if p.last_in_stream() && p.absgp_page() != u64::MAX && p.absgp_page() < decoded {
            hi = (p.absgp_page().saturating_sub(start) as usize).min(n);
        }
        if lo > hi { lo = hi }
        if hi > lo { sink(&mono[lo..hi])?; given += (hi - lo) as u64 }
        if p.last_in_stream() { break }
    }
    Ok(given)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("yogurt-ogg-{}-{}", std::process::id(), crate::random_u32()));
        std::fs::create_dir_all(&d).unwrap();
        d.join(name)
    }
    fn tone(n: usize) -> Vec<f32> { (0..n).map(|i| 0.3 * (i as f32 * 0.05).sin()).collect() }

    #[test]
    fn exact_length_back_whatever_the_frame_boundary() {
        for n in [0usize, 1, 959, 960, 961, 48000, 48000 * 3 + 123] {
            let p = tmp("t.ogg");
            let mut w = OpusWriter::create(&p).unwrap();
            for c in tone(n).chunks(1777) { w.write(c).unwrap() }
            assert_eq!(w.samples(), n as u64);
            w.finish().unwrap();
            assert_eq!(info(&p).unwrap().samples, n as u64, "granule for {n}");
            let mut got = 0u64;
            assert_eq!(decode(&p, |s| { got += s.len() as u64; Ok(()) }).unwrap(), n as u64, "decoded {n}");
            assert_eq!(got, n as u64);
        }
    }

    #[test]
    fn sound_survives_and_lines_up() {
        let p = tmp("t.ogg");
        let mut w = OpusWriter::create(&p).unwrap();
        // a second of silence, then a second of tone: the tone must start about 1 s in
        w.write(&vec![0.0; 48000]).unwrap();
        w.write(&tone(48000)).unwrap();
        w.finish().unwrap();
        let mut all = Vec::new();
        decode(&p, |s| { all.extend_from_slice(s); Ok(()) }).unwrap();
        // Ole (#204): the same bytes from memory (decode -, stdin) decode to exactly the same samples
        let mut mem = Vec::new();
        decode_from(io::Cursor::new(std::fs::read(&p).unwrap()), "stdin", |s| { mem.extend_from_slice(s); Ok(()) }).unwrap();
        assert_eq!(mem, all);
        let first = all.iter().position(|v| v.abs() > 0.05).unwrap();
        assert!((first as i64 - 48000).abs() < 480, "tone starts at {first}");
        let rms = (all[50000..90000].iter().map(|v| v * v).sum::<f32>() / 40000.0).sqrt();
        assert!(rms > 0.15, "rms {rms}");
    }

    #[test]
    fn a_crash_keeps_whole_pages() {
        let p = tmp("t.ogg");
        let mut w = OpusWriter::create(&p).unwrap();
        w.write(&tone(48000 * 3 + 500)).unwrap();
        // never finished: what a crash leaves; the pages written so far are on disk
        drop(w);
        let i = info(&p).unwrap();
        assert!(i.samples >= 48000 * 2 && i.samples <= 48000 * 3 + 500, "kept {}", i.samples);
        let got = decode(&p, |_| Ok(())).unwrap();
        assert!(got >= i.samples - 1000 && got <= i.samples + 1000, "decoded {got} vs {}", i.samples);
        // and cut mid-page
        let bytes = std::fs::read(&p).unwrap();
        std::fs::write(&p, &bytes[..bytes.len() - 7]).unwrap();
        assert!(info(&p).is_ok());
        assert!(decode(&p, |_| Ok(())).is_ok());
    }

    #[test]
    fn not_opus_is_an_error() {
        let p = tmp("x.ogg");
        std::fs::write(&p, b"hello").unwrap();
        assert!(info(&p).is_err());
        assert!(decode(&p, |_| Ok(())).is_err());
    }
}
