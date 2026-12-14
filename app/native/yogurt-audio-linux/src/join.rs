//! join and inspect, as the Mac helper does them, on Ogg Opus files:
//! join stitches me.ogg, me.1.ogg, ... (and them) into one me.ogg and one them.ogg on meeting time (silence in the gaps),
//! keeps every original in original/ and removes the part files only after the new file checked out.

use crate::json::{n, J};
use crate::ogg_opus::{self, Part, RATE};
use crate::track::Track;
use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub const EXT: &str = "ogg";

/// Parts of one track, in order: (part number, file, meeting time its file starts at; NaN if unknown)
pub fn parts_of(name: &str, dir: &Path) -> Vec<(u32, PathBuf, f64)> {
    let mut out = Vec::new();
    let main = dir.join(format!("{name}.{EXT}"));
    if main.exists() { out.push((0, main, 0.0)) }
    for e in fs::read_dir(dir).into_iter().flatten().flatten() {
        let f = e.file_name().to_string_lossy().to_string();
        let c: Vec<&str> = f.split('.').collect();
        if c.len() != 3 || c[0] != name || c[2] != EXT { continue }
        let Ok(k) = c[1].parse::<u32>() else { continue };
        if k == 0 { continue }
        let start = fs::read_to_string(dir.join(format!("part.{k}.json"))).ok()
            .and_then(|t| crate::json::number_field(&t, "startMs")).unwrap_or(f64::NAN);
        out.push((k, dir.join(&f), start));
    }
    out.sort_by_key(|p| p.0);
    out
}

fn seconds(p: &Path) -> Option<f64> { ogg_opus::info(p).ok().map(|i| i.samples as f64 / RATE as f64) }

fn retain(file: &Path, dir: &Path) -> io::Result<()> {
    let originals = dir.join("original");
    fs::create_dir_all(&originals)?;
    let base = file.file_name().unwrap().to_string_lossy();
    fs::hard_link(file, originals.join(format!("{}-{base}", crate::uuid())))
}

/// Yogurt's join: each part's packets go into one new file as they are, with silence up to where the part starts
fn join_stitched(parts: &[(u32, PathBuf, f64)], tmp: &Path) -> io::Result<()> {
    let read: io::Result<Vec<(Part, u64)>> = parts.iter().map(|(k, url, start_ms)| {
        let part = Part::read(url).inspect_err(|e| eprintln!("join: unreadable part {k} ({}): {e}; keeping all parts", url.display()))?;
        Ok((part, (start_ms * 48.0) as u64))
    }).collect();
    let read = read?;
    // as long as the timeline says, worked out from the parts' own lengths and read back from the disk before anything
    // is replaced (a part with no audio adds nothing)
    let expected = parts.iter().fold(0.0, |end: f64, p| match seconds(&p.1) {
        Some(s) if s > 0.0 => end.max(p.2 / 1000.0) + s,
        _ => end,
    });
    ogg_opus::stitch(read, tmp)?;
    let got = ogg_opus::intact(tmp)? as f64 / RATE as f64;
    if (got - expected).abs() <= 1.0 { Ok(()) } else { Err(io::Error::other(format!("{got} s, expected {expected} s"))) }
}

/// Ole (#204 follow-up): decode each part and write it into one new file (sealed in a sealed run), with silence up to
/// where each part starts
fn join_decoded(name: &'static str, parts: &[(u32, PathBuf, f64)], tmp: &Path) -> io::Result<()> {
    let mut out = Track::file(name, tmp.to_path_buf());
    if !out.open_writer() { return Err(io::Error::other("can't open the joined file")) }
    let mut used = 0;
    for (k, url, start_ms) in parts {
        let target = (start_ms * 48.0) as u64;
        out.pad_to(target);
        if out.pts < target { out.cancel(); return Err(io::Error::other("padding failed")) }
        let r = ogg_opus::decode(url, |s| {
            let before = out.pts;
            out.write(s);
            if out.pts - before != s.len() as u64 { return Err(io::Error::new(io::ErrorKind::Other, "write failed")) }
            Ok(())
        });
        if let Err(e) = r { eprintln!("join: unreadable part {k} ({}): {e}; keeping all parts", url.display()); out.cancel(); return Err(e) }
        used += 1;
    }
    if used == 0 { out.cancel(); return Err(io::Error::other(format!("nothing readable for {name}"))) }
    let written = out.pts;
    let finished = out.finish();
    let decoded = ogg_opus::decode(tmp, |_| Ok(())).ok();
    if finished && decoded.map(|d| (d as f64 - written as f64).abs() / 48.0 <= 1000.0).unwrap_or(false) { Ok(()) }
    else { Err(io::Error::other("the joined file did not read back")) }
}

/// One file per track on meeting time. 0 when everything that had parts was joined.
pub fn join_parts(dir: &Path) -> i32 {
    let mut failed = false;
    let mut joined: Vec<u32> = Vec::new();
    for name in ["me", "them"] {
        let parts = parts_of(name, dir);
        if !parts.iter().any(|p| p.0 > 0) { continue }
        if !parts.iter().all(|p| p.2.is_finite() && p.2 >= 0.0) { eprintln!("join: missing or invalid part timeline"); failed = true; continue }
        // a join that died after replacing the main file but before removing the parts: the main file already covers
        // every part, so appending them again would repeat audio. Just clean up.
        if parts[0].0 == 0 {
            if let Some(main_end) = seconds(&parts[0].1) {
                let covered = parts[1..].iter().all(|p| match seconds(&p.1) {
                    Some(d) => p.2 / 1000.0 < main_end - 0.001 && p.2 / 1000.0 + d <= main_end + 0.1,
                    None => false,
                });
                if covered {
                    let r: io::Result<()> = (|| {
                        for p in &parts[1..] { retain(&p.1, dir)? }
                        for p in &parts[1..] { fs::remove_file(&p.1)?; joined.push(p.0) }
                        Ok(())
                    })();
                    if let Err(e) = r { eprintln!("join: couldn't retain recovered parts: {e}"); failed = true }
                    continue;
                }
            }
        }
        let tmp = dir.join(format!("{name}.joined.{EXT}"));
        let _ = fs::remove_file(&tmp);
        // Ole (#204 follow-up): a sealed run's parts are sealed files the packet copy can't read; they are decoded and
        // written again into a sealed file, as before Yogurt's packet copy
        let checked = if crate::sealed::on() { join_decoded(name, &parts, &tmp) } else { join_stitched(&parts, &tmp) };
        if let Err(e) = checked { eprintln!("join: could not write the joined file for {name}: {e}"); failed = true; let _ = fs::remove_file(&tmp); continue }
        let main = dir.join(format!("{name}.{EXT}"));
        let r: io::Result<()> = (|| {
            // every exact input is kept before anything is replaced
            for p in &parts { retain(&p.1, dir)? }
            fs::rename(&tmp, &main)
        })();
        if let Err(e) = r { eprintln!("join: can't write {}: {e}", main.display()); failed = true; continue }
        crate::sealed::moved(&tmp, &main);
        // part.N.json is shared by both tracks, so it goes after the last one
        for p in &parts { if p.0 > 0 { let _ = fs::remove_file(&p.1); joined.push(p.0) } }
    }
    if !failed { for k in joined { let _ = fs::remove_file(dir.join(format!("part.{k}.json"))); } }
    if failed { 1 } else { 0 }
}

/// Read-only append offset: {"durationMs","tracks":{me,them}}. Err when parts are still unjoined or a file can't be read.
pub fn inspect(dir: &Path) -> Result<String, String> {
    let mut duration = 0f64;
    let mut tracks = BTreeMap::new();
    for name in ["me", "them"] {
        let parts = parts_of(name, dir);
        if parts.iter().any(|p| p.0 > 0) { return Err("inspect: recording still has unjoined parts".into()) }
        for (_, url, _) in parts {
            let Ok(i) = ogg_opus::info(&url) else { return Err(format!("inspect: unreadable {}", url.file_name().unwrap().to_string_lossy())) };
            let ms = i.samples as f64 / 48.0;
            duration = duration.max(ms);
            let bps = if ms > 0.0 { (i.bytes as f64 * 8.0 / (ms / 1000.0)).round() } else { 0.0 };
            // formatID: Core Audio's code for Opus ('opus'), so the fields mean what they mean on a Mac
            tracks.insert(name.to_string(), crate::json::obj([("formatID", n(0x6f707573 as f64)), ("sampleRate", n(RATE as f64)),
                ("channels", n(i.channels as f64)), ("bitsPerSecond", n(bps)), ("durationMs", n(ms))]));
        }
    }
    let meta = fs::read_dir(dir).into_iter().flatten().flatten()
        .any(|e| { let f = e.file_name().to_string_lossy().to_string(); f.starts_with("part.") && f.ends_with(".json") });
    if meta { return Err("inspect: recording still has part metadata".into()) }
    Ok(crate::json::obj([("durationMs", n(duration.ceil())), ("tracks", J::Obj(tracks))]).text())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ogg_opus::OpusWriter;

    fn dir() -> PathBuf {
        let d = std::env::temp_dir().join(format!("yogurt-join-{}-{}", std::process::id(), crate::random_u32()));
        fs::create_dir_all(&d).unwrap();
        d
    }
    fn write(p: &Path, ms: u64, v: f32) {
        let mut w = OpusWriter::create(p).unwrap();
        w.write(&vec![v; (ms * 48) as usize]).unwrap();
        w.finish().unwrap();
    }
    fn dur(p: &Path) -> f64 { ogg_opus::info(p).unwrap().samples as f64 / 48.0 }

    #[test]
    fn stitches_parts_on_meeting_time() {
        let d = dir();
        for t in ["me", "them"] { write(&d.join(format!("{t}.ogg")), 2000, 0.0); write(&d.join(format!("{t}.1.ogg")), 1500, 0.0) }
        // the restart came 3 s in: a second of silence between the parts
        fs::write(d.join("part.1.json"), r#"{"startMs":3000}"#).unwrap();
        assert!(inspect(&d).unwrap_err().contains("unjoined parts"));
        assert_eq!(join_parts(&d), 0);
        for t in ["me", "them"] {
            assert_eq!(dur(&d.join(format!("{t}.ogg"))), 4500.0);
            assert!(!d.join(format!("{t}.1.ogg")).exists());
        }
        assert!(!d.join("part.1.json").exists());
        assert_eq!(fs::read_dir(d.join("original")).unwrap().count(), 4);
        let j = inspect(&d).unwrap();
        assert!(j.starts_with(r#"{"durationMs":4500,"tracks":{"me":{"bitsPerSecond":"#), "{j}");
        assert!(j.contains(r#""channels":1,"durationMs":4500,"formatID":1869641075,"sampleRate":48000"#), "{j}");
        // nothing left to join
        assert_eq!(join_parts(&d), 0);
    }

    #[test]
    fn a_part_without_its_start_is_left_alone() {
        let d = dir();
        write(&d.join("me.ogg"), 1000, 0.0);
        write(&d.join("me.1.ogg"), 1000, 0.0);
        assert_eq!(join_parts(&d), 1);
        assert!(d.join("me.1.ogg").exists());
        assert_eq!(dur(&d.join("me.ogg")), 1000.0);
    }

    #[test]
    fn an_unreadable_part_keeps_everything() {
        let d = dir();
        write(&d.join("me.ogg"), 1000, 0.0);
        fs::write(d.join("me.1.ogg"), b"broken").unwrap();
        fs::write(d.join("part.1.json"), r#"{"startMs":1000}"#).unwrap();
        assert_eq!(join_parts(&d), 1);
        assert!(d.join("me.1.ogg").exists() && d.join("part.1.json").exists());
        assert!(!d.join("me.joined.ogg").exists());
        assert_eq!(dur(&d.join("me.ogg")), 1000.0);
    }

    #[test]
    fn a_join_that_died_after_the_swap_only_cleans_up() {
        let d = dir();
        // the main file already holds both parts
        write(&d.join("me.ogg"), 3000, 0.0);
        write(&d.join("me.1.ogg"), 1000, 0.0);
        fs::write(d.join("part.1.json"), r#"{"startMs":2000}"#).unwrap();
        assert_eq!(join_parts(&d), 0);
        assert_eq!(dur(&d.join("me.ogg")), 3000.0);
        assert!(!d.join("me.1.ogg").exists() && !d.join("part.1.json").exists());
        assert_eq!(fs::read_dir(d.join("original")).unwrap().count(), 1);
    }

    fn tone(p: &Path, ms: u64, finish: bool) {
        let mut w = OpusWriter::create(p).unwrap();
        w.write(&(0..ms * 48).map(|i| 0.3 * (i as f32 * 0.05).sin()).collect::<Vec<f32>>()).unwrap();
        // not finished: what a crash leaves
        if finish { w.finish().unwrap() }
    }
    fn packets_of(p: &Path) -> Vec<Vec<u8>> {
        let mut r = ogg::reading::PacketReader::new(std::io::BufReader::new(fs::File::open(p).unwrap()));
        let mut out = Vec::new();
        while let Ok(Some(k)) = r.read_packet() { out.push(k.data) }
        out.split_off(2)
    }
    fn decoded(p: &Path) -> Vec<f32> {
        let mut all = Vec::new();
        ogg_opus::decode(p, |s| { all.extend_from_slice(s); Ok(()) }).unwrap();
        all
    }
    fn rms(s: &[f32]) -> f64 { (s.iter().map(|x| (*x as f64).powi(2)).sum::<f64>() / s.len() as f64).sqrt() }
    /// where sound first comes back after from_ms, in ms
    fn onset_after(all: &[f32], from_ms: usize) -> f64 {
        (from_ms * 48 + all[from_ms * 48..].iter().position(|x| x.abs() > 0.05).unwrap()) as f64 / 48.0
    }

    #[test]
    fn a_join_copies_the_packets_of_each_part_instead_of_encoding_them_again() {
        let d = dir();
        tone(&d.join("me.ogg"), 60_000, true);
        tone(&d.join("me.1.ogg"), 5_000, true);
        fs::write(d.join("part.1.json"), r#"{"startMs":70000}"#).unwrap();
        let (a, b) = (packets_of(&d.join("me.ogg")), packets_of(&d.join("me.1.ogg")));
        assert_eq!(join_parts(&d), 0);
        let j = packets_of(&d.join("me.ogg"));
        assert!(j[..a.len()] == a[..], "the first part's packets are not the ones recorded");
        assert!(j[j.len() - b.len()..] == b[..], "the second part's packets are not the ones recorded");
        // the gap is the encoder's own silence, settled on one packet that repeats: a long pause costs no encoding
        let mut gap = j[a.len()..j.len() - b.len()].to_vec();
        assert!(gap.len() > 400, "{}", gap.len());
        gap.dedup();
        assert!(gap.len() < 20, "{}", gap.len());
        assert_eq!(dur(&d.join("me.ogg")), 75_000.0);
        let all = decoded(&d.join("me.ogg"));
        assert_eq!(all.len(), 75_000 * 48);
        assert!(rms(&all[60_100 * 48..69_900 * 48]) < 0.001);
        assert!(rms(&all[70_100 * 48..74_900 * 48]) > 0.1);
    }

    #[test]
    fn a_part_off_the_packet_grid_lands_within_a_packet_step_of_its_time() {
        let d = dir();
        // ends inside a packet, as recordings do
        tone(&d.join("me.ogg"), 1234, true);
        tone(&d.join("me.1.ogg"), 1000, true);
        fs::write(d.join("part.1.json"), r#"{"startMs":2503}"#).unwrap();
        assert_eq!(join_parts(&d), 0);
        // packets are whole 2.5 ms steps, so the part sits on the nearest one
        let ms = dur(&d.join("me.ogg"));
        assert!((ms - 3503.0).abs() <= 1.25, "{ms}");
        let all = decoded(&d.join("me.ogg"));
        assert_eq!(all.len() as f64 / 48.0, ms);
        let on = onset_after(&all, 1400);
        assert!((on - 2503.0).abs() < 5.0, "{on}");
        assert!(rms(&all[1300 * 48..2490 * 48]) < 0.01);
    }

    #[test]
    fn many_parts_each_start_on_their_own_time() {
        let d = dir();
        tone(&d.join("me.ogg"), 1000, true);
        tone(&d.join("me.1.ogg"), 777, true);
        // cut short by a crash: it ends at its last whole second
        tone(&d.join("me.2.ogg"), 2500, false);
        tone(&d.join("me.3.ogg"), 500, true);
        for (k, at) in [(1, 2000), (2, 5000), (3, 9000)] { fs::write(d.join(format!("part.{k}.json")), format!(r#"{{"startMs":{at}}}"#)).unwrap() }
        let crashed = dur(&d.join("me.2.ogg"));
        assert!(crashed > 1900.0 && crashed < 2000.0, "{crashed}");
        assert_eq!(join_parts(&d), 0);
        assert_eq!(dur(&d.join("me.ogg")), 9500.0);
        let all = decoded(&d.join("me.ogg"));
        assert_eq!(all.len(), 9500 * 48);
        // a slip at one part would carry into the ones after it
        for (from, at) in [(1100, 2000.0), (2900, 5000.0), (7100, 9000.0)] {
            let on = onset_after(&all, from);
            assert!((on - at).abs() < 5.0, "{on} for {at}");
        }
        assert!(rms(&all[2800 * 48..4990 * 48]) < 0.01);
        assert!(rms(&all[7000 * 48..8990 * 48]) < 0.01);
        assert_eq!(fs::read_dir(d.join("original")).unwrap().count(), 4);
    }

    #[test]
    fn a_part_that_starts_where_the_last_one_ended_follows_it_at_once() {
        let d = dir();
        tone(&d.join("me.ogg"), 1234, true);
        tone(&d.join("me.1.ogg"), 1000, true);
        // Resume after a stop starts the next part at the length inspect gave
        fs::write(d.join("part.1.json"), r#"{"startMs":1234}"#).unwrap();
        assert_eq!(join_parts(&d), 0);
        // nothing of either part is cut: the rest of the first part's last packet and the second part's lead-in
        // stay between them, under 27 ms
        let ms = dur(&d.join("me.ogg"));
        assert!((2234.0..2261.0).contains(&ms), "{ms}");
        let all = decoded(&d.join("me.ogg"));
        assert_eq!(all.len() as f64 / 48.0, ms);
        assert!(rms(&all[100 * 48..1200 * 48]) > 0.1);
        assert!(rms(&all[1300 * 48..all.len() - 4800]) > 0.1);
    }

    #[test]
    fn a_part_that_cannot_be_copied_keeps_everything() {
        let d = dir();
        tone(&d.join("me.ogg"), 500, true);
        // a stereo file: its packets do not belong in a mono stream
        let mut bytes = fs::read(d.join("me.ogg")).unwrap();
        bytes[28 + 9] = 2;
        // the first page's checksum, worked out again (Ogg's CRC-32 over the page with the field zeroed)
        let end = 27 + 1 + 19;
        bytes[22..26].fill(0);
        let mut crc = 0u32;
        for &b in &bytes[..end] {
            crc ^= (b as u32) << 24;
            for _ in 0..8 { crc = if crc & 0x8000_0000 != 0 { (crc << 1) ^ 0x04c1_1db7 } else { crc << 1 } }
        }
        bytes[22..26].copy_from_slice(&crc.to_le_bytes());
        fs::write(d.join("me.1.ogg"), bytes).unwrap();
        assert_eq!(ogg_opus::info(&d.join("me.1.ogg")).unwrap().channels, 2);
        fs::write(d.join("part.1.json"), r#"{"startMs":1000}"#).unwrap();
        assert_eq!(join_parts(&d), 1);
        assert!(d.join("me.1.ogg").exists() && d.join("part.1.json").exists());
        assert!(!d.join("me.joined.ogg").exists() && !d.join("original").exists());
        assert_eq!(dur(&d.join("me.ogg")), 500.0);
    }

    #[test]
    fn a_sealed_recording_joins_sealed_and_a_crash_cut_part_keeps_its_whole_pages() {
        // Ole (#204 follow-up): four fresh keys for the recording's files, two for the join's
        crate::sealed::tests::sealed_run(6);
        let d = dir();
        for t in ["me", "them"] { write(&d.join(format!("{t}.ogg")), 2000, 0.2) }
        write(&d.join("me.1.ogg"), 1500, 0.2);
        // them.1.ogg: the recorder died with 2.5 s written and no last page, and mid-record
        let mut w = OpusWriter::create(&d.join("them.1.ogg")).unwrap();
        w.write(&vec![0.2; 2500 * 48]).unwrap();
        drop(w);
        let cut = d.join("them.1.ogg");
        let b = fs::read(&cut).unwrap();
        fs::write(&cut, &b[..b.len() - 5]).unwrap();
        fs::write(d.join("part.1.json"), r#"{"startMs":3000}"#).unwrap();
        for e in fs::read_dir(&d).unwrap().flatten() {
            let b = fs::read(e.path()).unwrap();
            assert!(!b.windows(4).any(|w| w == b"OggS"), "{}", e.path().display());
        }
        assert_eq!(join_parts(&d), 0);
        for t in ["me.ogg", "them.ogg"] {
            let raw = fs::read(d.join(t)).unwrap();
            assert!(raw.starts_with(b"OLEFILE\0") && !raw.windows(4).any(|w| w == b"OggS"), "{t}");
        }
        assert_eq!(dur(&d.join("me.ogg")), 4500.0);
        // the cut part's whole pages: its unfinished last second and the cut page are lost, the rest is there
        let them = dur(&d.join("them.ogg"));
        assert!((3900.0..5500.0).contains(&them), "{them}");
        assert!(inspect(&d).unwrap().starts_with(r#"{"durationMs":4500,"#));
        crate::sealed::tests::plain_run();
    }

    #[test]
    fn inspect_an_empty_folder_and_a_bad_file() {
        let d = dir();
        assert_eq!(inspect(&d).unwrap(), r#"{"durationMs":0,"tracks":{}}"#);
        fs::write(d.join("them.ogg"), b"nope").unwrap();
        assert_eq!(inspect(&d).unwrap_err(), "inspect: unreadable them.ogg");
    }
}
