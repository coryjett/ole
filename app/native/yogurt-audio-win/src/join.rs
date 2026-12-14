//! join and inspect, as the Mac helper does them, for Ogg Opus parts:
//! join stitches me.ogg, me.1.ogg, ... (and them) into one me.ogg and one them.ogg on meeting time (silence in the gaps),
//! keeps every exact input under original/, and removes the part files only after the new file checks out.
use std::fs;
use std::path::{Path, PathBuf};

use crate::oggopus::{self, Part};
use crate::out;
use crate::track::Track;

pub const TRACKS: [&str; 2] = ["me", "them"];

/// Parts of one track, in order: (part number, file, meeting time its file starts at; NaN when part.N.json is missing)
pub fn parts_of(name: &str, dir: &Path) -> Vec<(u32, PathBuf, f64)> {
    let mut out = Vec::new();
    let main = dir.join(format!("{name}.ogg"));
    if main.exists() {
        out.push((0, main, 0.0));
    }
    if let Ok(rd) = fs::read_dir(dir) {
        for e in rd.flatten() {
            let f = e.file_name().to_string_lossy().to_string();
            let c: Vec<&str> = f.split('.').collect();
            if c.len() != 3 || c[0] != name || c[2] != "ogg" {
                continue;
            }
            let Ok(n) = c[1].parse::<u32>() else { continue };
            if n == 0 {
                continue;
            }
            let start = fs::read_to_string(dir.join(format!("part.{n}.json"))).ok().and_then(|j| start_ms(&j)).unwrap_or(f64::NAN);
            out.push((n, e.path(), start));
        }
    }
    out.sort_by_key(|p| p.0);
    out
}

/// startMs from part.N.json ({"startMs":X})
pub fn start_ms(json: &str) -> Option<f64> {
    let i = json.find("\"startMs\"")?;
    let rest = json[i + 9..].trim_start().strip_prefix(':')?.trim_start();
    let end = rest.find(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-' || c == 'e' || c == 'E' || c == '+')).unwrap_or(rest.len());
    rest[..end].parse().ok()
}

fn unique() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let x = t as u64 ^ ((std::process::id() as u64) << 32) ^ N.fetch_add(1, Ordering::SeqCst).wrapping_mul(0x9e37_79b9_7f4a_7c15);
    format!("{:016X}-{:08X}", x, (t >> 64) as u32 ^ N.load(Ordering::SeqCst) as u32)
}

/// A copy of an input under original/, before anything replaces it (a hard link where the disk allows)
fn retain(file: &Path, dir: &Path) -> std::io::Result<()> {
    let originals = dir.join("original");
    fs::create_dir_all(&originals)?;
    let to = originals.join(format!("{}-{}", unique(), file.file_name().unwrap_or_default().to_string_lossy()));
    if fs::hard_link(file, &to).is_err() {
        fs::copy(file, &to)?;
    }
    Ok(())
}

fn duration_ms(p: &Path) -> Option<f64> {
    oggopus::info(p).map(|i| i.duration_ms)
}

/// Yogurt's join: each part's packets go into one new file as they are, with silence up to where the part starts
fn join_stitched(parts: &[(u32, PathBuf, f64)], tmp: &Path) -> Result<(), String> {
    let read: Option<Vec<(Part, i64)>> = parts
        .iter()
        .map(|(n, file, start)| {
            let part = Part::read(file);
            if part.is_none() {
                out::log(&format!("join: unreadable {} (part {n}); keeping all parts", file.display()));
            }
            Some((part?, (start * 48.0) as i64))
        })
        .collect();
    let Some(read) = read else {
        return Err("an unreadable part".into());
    };
    // as long as the timeline says, worked out from the parts' own lengths and read back from the disk before anything
    // is replaced (a part with no audio adds nothing)
    let expected = parts.iter().fold(0.0, |end: f64, p| match duration_ms(&p.1) {
        Some(d) if d > 0.0 => end.max(p.2) + d,
        _ => end,
    });
    let wrote = oggopus::stitch(&read, tmp);
    let got = oggopus::intact(tmp);
    if wrote.is_err() || got.is_none_or(|ms| (ms - expected).abs() > 1000.0) {
        return Err(wrote.err().map_or(format!("{got:?} ms, expected {expected}"), |e| e.to_string()));
    }
    Ok(())
}

/// Ole (#204 follow-up): decode each part and write it into one new file (sealed in a sealed run), padding with silence
/// up to where the part starts
fn join_decoded(name: &'static str, parts: &[(u32, PathBuf, f64)], tmp: &Path) -> Result<(), String> {
    let mut t = Track::with_file(name, tmp.to_path_buf());
    t.stream = false;
    t.open_writer();
    if !t.has_writer() {
        return Err("can't open the joined file".into());
    }
    let mut used = 0;
    for (n, file, start) in parts {
        let target = (start * 48.0) as i64;
        t.pad_to(target);
        if t.pts < target {
            t.cancel();
            return Err("padding failed".into());
        }
        let mut wrote_all = true;
        let got = oggopus::decode(file, |s| {
            let before = t.pts;
            t.write(s);
            wrote_all = t.pts - before == s.len() as i64;
            wrote_all
        });
        if got.is_none() || !wrote_all {
            out::log(&format!("join: unreadable {} (part {n}); keeping all parts", file.display()));
            t.cancel();
            return Err("an unreadable part".into());
        }
        used += 1;
    }
    if used == 0 {
        t.cancel();
        return Err(format!("nothing readable for {name}"));
    }
    let pts = t.pts;
    let ok = t.finish();
    let decoded = oggopus::decode(tmp, |_| true);
    if !ok || decoded.map_or(true, |d| (d as f64 / 48.0 - pts as f64 / 48.0).abs() > 1000.0) {
        return Err("the joined file did not read back".into());
    }
    Ok(())
}

/// One file per track on meeting time. Exit code 0 when everything that had parts was joined.
pub fn join(dir: &Path) -> i32 {
    let mut failed = false;
    let mut joined: Vec<u32> = Vec::new();
    for name in TRACKS {
        let parts = parts_of(name, dir);
        if !parts.iter().any(|p| p.0 > 0) {
            continue;
        }
        if !parts.iter().all(|p| p.2.is_finite() && p.2 >= 0.0) {
            out::log("join: missing or invalid part timeline");
            failed = true;
            continue;
        }
        // a join that died after replacing the main file but before removing the parts: the main file already covers
        // every part, so appending them again would repeat audio. Just clean up.
        if parts[0].0 == 0 {
            if let Some(main_end) = duration_ms(&parts[0].1) {
                let covered = parts[1..].iter().all(|p| match duration_ms(&p.1) {
                    Some(d) => p.2 < main_end - 1.0 && p.2 + d <= main_end + 100.0,
                    None => false,
                });
                if covered {
                    let mut ok = true;
                    for p in &parts[1..] {
                        if retain(&p.1, dir).and_then(|_| fs::remove_file(&p.1)).is_err() {
                            ok = false;
                            break;
                        }
                        joined.push(p.0);
                    }
                    if !ok {
                        out::log("join: couldn't retain recovered parts");
                        failed = true;
                    }
                    continue;
                }
            }
        }
        let tmp = dir.join(format!("{name}.joined.ogg"));
        let _ = fs::remove_file(&tmp);
        // Ole (#204 follow-up): a sealed run's parts are sealed files the packet copy can't read; they are decoded and
        // written again into a sealed file, as before Yogurt's packet copy
        let checked = if crate::sealed::on() { join_decoded(name, &parts, &tmp) } else { join_stitched(&parts, &tmp) };
        if let Err(why) = checked {
            out::log(&format!("join: could not write the joined file for {name}: {why}"));
            failed = true;
            let _ = fs::remove_file(&tmp);
            continue;
        }
        let main = dir.join(format!("{name}.ogg"));
        // every exact input is kept before anything is replaced
        let kept = parts.iter().try_for_each(|p| retain(&p.1, dir));
        if let Err(e) = kept.and_then(|_| fs::rename(&tmp, &main)) {
            out::log(&format!("join: can't write {}: {e}", main.display()));
            failed = true;
            continue;
        }
        crate::sealed::moved(&tmp, &main);
        // part.N.json is shared by both tracks, so it goes after the last one
        for p in &parts[..] {
            if p.0 > 0 {
                let _ = fs::remove_file(&p.1);
                joined.push(p.0);
            }
        }
    }
    if !failed {
        for n in joined {
            let _ = fs::remove_file(dir.join(format!("part.{n}.json")));
        }
    }
    if failed {
        1
    } else {
        0
    }
}

/// Read-only append offset: {"durationMs","tracks":{"me":{...}}}. Existing parts must be joined before another session starts.
pub fn inspect(dir: &Path) -> Result<String, String> {
    let mut duration = 0f64;
    let mut tracks = Vec::new();
    for name in TRACKS {
        let parts = parts_of(name, dir);
        if parts.iter().any(|p| p.0 > 0) {
            return Err("inspect: recording still has unjoined parts".into());
        }
        for (_, file, _) in parts {
            let Some(i) = oggopus::info(&file) else { return Err(format!("inspect: unreadable {}", file.file_name().unwrap_or_default().to_string_lossy())) };
            duration = duration.max(i.duration_ms);
            let bps = if i.duration_ms > 0.0 { (i.bytes as f64 * 8.0 / (i.duration_ms / 1000.0)).round() } else { 0.0 };
            // formatID: Core Audio's 'opus'
            tracks.push(format!(
                "{}:{{\"bitsPerSecond\":{},\"channels\":1,\"durationMs\":{},\"formatID\":{},\"sampleRate\":48000}}",
                out::s(name),
                out::n(bps),
                out::n(i.duration_ms),
                0x6f70_7573u32
            ));
        }
    }
    let pending = fs::read_dir(dir).map(|rd| rd.flatten().any(|e| {
        let f = e.file_name().to_string_lossy().to_string();
        f.starts_with("part.") && f.ends_with(".json")
    }));
    if pending.unwrap_or(false) {
        return Err("inspect: recording still has part metadata".into());
    }
    Ok(format!("{{\"durationMs\":{},\"tracks\":{{{}}}}}", duration.ceil() as i64, tracks.join(",")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::track::Track;

    fn record(dir: &Path, name: &'static str, part: u32, ms: usize, value: f32) {
        let mut t = Track::new(name, dir, part, 0.0);
        t.stream = false;
        t.open_writer();
        let samples: Vec<f32> = (0..ms * 48).map(|i| (i as f32 * 0.05).sin() * value).collect();
        t.write(&samples);
        assert!(t.finish());
    }

    fn rms_between(p: &Path, from_ms: usize, to_ms: usize) -> f64 {
        let mut all = Vec::new();
        oggopus::decode(p, |s| { all.extend_from_slice(s); true }).unwrap();
        let s = &all[from_ms * 48..to_ms * 48];
        (s.iter().map(|x| (*x as f64).powi(2)).sum::<f64>() / s.len() as f64).sqrt()
    }

    #[test]
    fn part_json_is_read() {
        assert_eq!(start_ms("{\"startMs\":20000}"), Some(20000.0));
        assert_eq!(start_ms("{\"startMs\": 1234.5 }"), Some(1234.5));
        assert_eq!(start_ms("{}"), None);
    }

    #[test]
    fn parts_join_on_meeting_time_with_silence_between() {
        let dir = crate::testdir("join-parts");
        record(&dir, "me", 0, 1000, 0.3);
        record(&dir, "them", 0, 1000, 0.3);
        record(&dir, "me", 1, 1000, 0.3);
        record(&dir, "them", 1, 500, 0.3);
        fs::write(dir.join("part.1.json"), "{\"startMs\":3000}").unwrap();
        assert!(inspect(&dir).is_err());
        assert_eq!(join(&dir), 0);
        assert!(!dir.join("me.1.ogg").exists());
        assert!(!dir.join("part.1.json").exists());
        assert_eq!(fs::read_dir(dir.join("original")).unwrap().count(), 4);
        assert_eq!(duration_ms(&dir.join("me.ogg")), Some(4000.0));
        assert_eq!(duration_ms(&dir.join("them.ogg")), Some(3500.0));
        let me = dir.join("me.ogg");
        assert!(rms_between(&me, 100, 900) > 0.1);
        assert!(rms_between(&me, 1100, 2900) < 0.01);
        assert!(rms_between(&me, 3100, 3900) > 0.1);
        let j = inspect(&dir).unwrap();
        assert!(j.starts_with("{\"durationMs\":4000,\"tracks\":{\"me\":{"), "{j}");
        // nothing left to join: nothing changes
        assert_eq!(join(&dir), 0);
    }

    #[test]
    fn a_part_without_its_timeline_is_kept() {
        let dir = crate::testdir("join-missing");
        record(&dir, "me", 0, 500, 0.3);
        record(&dir, "me", 1, 500, 0.3);
        assert_eq!(join(&dir), 1);
        assert!(dir.join("me.1.ogg").exists());
    }

    #[test]
    fn a_join_that_died_after_the_swap_only_cleans_up() {
        let dir = crate::testdir("join-recover");
        record(&dir, "me", 0, 4000, 0.3);
        record(&dir, "me", 1, 1000, 0.3);
        fs::write(dir.join("part.1.json"), "{\"startMs\":3000}").unwrap();
        assert_eq!(join(&dir), 0);
        assert_eq!(duration_ms(&dir.join("me.ogg")), Some(4000.0));
        assert!(!dir.join("me.1.ogg").exists());
        assert_eq!(fs::read_dir(dir.join("original")).unwrap().count(), 1);
    }

    #[test]
    fn an_unreadable_part_keeps_everything() {
        let dir = crate::testdir("join-bad");
        record(&dir, "me", 0, 500, 0.3);
        fs::write(dir.join("me.1.ogg"), b"not audio").unwrap();
        fs::write(dir.join("part.1.json"), "{\"startMs\":1000}").unwrap();
        assert_eq!(join(&dir), 1);
        assert!(dir.join("me.1.ogg").exists());
        assert!(dir.join("part.1.json").exists());
        assert!(!dir.join("me.joined.ogg").exists());
    }

    fn packets_of(p: &Path) -> Vec<Vec<u8>> {
        let b = fs::read(p).unwrap();
        crate::ogg::packets(&crate::ogg::pages(&b)).split_off(2)
    }

    /// Where sound first comes back after from_ms, in ms
    fn onset_after(p: &Path, from_ms: usize) -> f64 {
        let mut all = Vec::new();
        oggopus::decode(p, |s| { all.extend_from_slice(s); true }).unwrap();
        (from_ms * 48 + all[from_ms * 48..].iter().position(|x| x.abs() > 0.05).unwrap()) as f64 / 48.0
    }

    fn decoded(p: &Path) -> f64 {
        oggopus::decode(p, |_| true).unwrap() as f64 / 48.0
    }

    #[test]
    fn a_join_copies_the_packets_of_each_part_instead_of_encoding_them_again() {
        let dir = crate::testdir("join-copy");
        record(&dir, "me", 0, 60_000, 0.3);
        record(&dir, "me", 1, 5_000, 0.2);
        fs::write(dir.join("part.1.json"), "{\"startMs\":70000}").unwrap();
        let (a, b) = (packets_of(&dir.join("me.ogg")), packets_of(&dir.join("me.1.ogg")));
        assert_eq!(join(&dir), 0);
        let j = packets_of(&dir.join("me.ogg"));
        assert!(j[..a.len()] == a[..], "the first part's packets are not the ones recorded");
        assert!(j[j.len() - b.len()..] == b[..], "the second part's packets are not the ones recorded");
        // the gap is the encoder's own silence, settled on one packet that repeats: a long pause costs no encoding
        let mut gap = j[a.len()..j.len() - b.len()].to_vec();
        assert!(gap.len() > 400, "{}", gap.len());
        gap.dedup();
        assert!(gap.len() < 20, "{}", gap.len());
        assert_eq!(duration_ms(&dir.join("me.ogg")), Some(75_000.0));
        assert_eq!(decoded(&dir.join("me.ogg")), 75_000.0);
        assert!(rms_between(&dir.join("me.ogg"), 60_100, 69_900) < 0.001);
    }

    #[test]
    fn a_part_off_the_packet_grid_lands_within_a_packet_step_of_its_time() {
        let dir = crate::testdir("join-grid");
        // ends inside a packet, as recordings do
        record(&dir, "me", 0, 1234, 0.3);
        record(&dir, "me", 1, 1000, 0.3);
        fs::write(dir.join("part.1.json"), "{\"startMs\":2503}").unwrap();
        assert_eq!(join(&dir), 0);
        let me = dir.join("me.ogg");
        // packets are whole 2.5 ms steps, so the part sits on the nearest one
        let d = duration_ms(&me).unwrap();
        assert!((d - 3503.0).abs() <= 1.25, "{d}");
        assert_eq!(decoded(&me), d);
        let on = onset_after(&me, 1400);
        assert!((on - 2503.0).abs() < 5.0, "{on}");
        assert!(rms_between(&me, 1300, 2490) < 0.01);
    }

    #[test]
    fn many_parts_each_start_on_their_own_time() {
        let dir = crate::testdir("join-many");
        record(&dir, "me", 0, 1000, 0.3);
        record(&dir, "me", 1, 777, 0.3);
        // what a crash leaves: no last page, and the part ends at its last whole second
        let mut t = Track::new("me", &dir, 2, 0.0);
        t.stream = false;
        t.open_writer();
        t.write(&(0..48 * 2500).map(|i| (i as f32 * 0.05).sin() * 0.3).collect::<Vec<f32>>());
        std::mem::forget(t);
        record(&dir, "me", 3, 500, 0.3);
        for (n, at) in [(1, 2000), (2, 5000), (3, 9000)] {
            fs::write(dir.join(format!("part.{n}.json")), format!("{{\"startMs\":{at}}}")).unwrap();
        }
        let crashed = duration_ms(&dir.join("me.2.ogg")).unwrap();
        assert!(crashed > 1900.0 && crashed < 2000.0, "{crashed}");
        assert_eq!(join(&dir), 0);
        let me = dir.join("me.ogg");
        assert_eq!(duration_ms(&me), Some(9500.0));
        assert_eq!(decoded(&me), 9500.0);
        // a slip at one part would carry into the ones after it
        for (from, at) in [(1100, 2000.0), (2900, 5000.0), (7100, 9000.0)] {
            let on = onset_after(&me, from);
            assert!((on - at).abs() < 5.0, "{on} for {at}");
        }
        assert!(rms_between(&me, 2800, 4990) < 0.01);
        assert!(rms_between(&me, 7000, 8990) < 0.01);
        assert_eq!(fs::read_dir(dir.join("original")).unwrap().count(), 4);
    }

    #[test]
    fn a_part_that_starts_where_the_last_one_ended_follows_it_at_once() {
        let dir = crate::testdir("join-abut");
        record(&dir, "me", 0, 1234, 0.3);
        record(&dir, "me", 1, 1000, 0.3);
        // Resume after a stop starts the next part at the length inspect gave
        fs::write(dir.join("part.1.json"), "{\"startMs\":1234}").unwrap();
        assert_eq!(join(&dir), 0);
        let me = dir.join("me.ogg");
        // nothing of either part is cut: the rest of the first part's last packet and the second part's lead-in
        // stay between them, under 27 ms
        let d = duration_ms(&me).unwrap();
        assert!((2234.0..2261.0).contains(&d), "{d}");
        assert_eq!(decoded(&me), d);
        assert!(rms_between(&me, 100, 1200) > 0.1);
        assert!(rms_between(&me, 1300, d as usize - 100) > 0.1);
    }

    #[test]
    fn a_part_that_cannot_be_copied_keeps_everything() {
        let dir = crate::testdir("join-stereo");
        record(&dir, "me", 0, 500, 0.3);
        // a stereo file: its packets do not belong in a mono stream
        let mut head = oggopus::head(312);
        head[9] = 2;
        let mut w = crate::ogg::PageWriter::new(1);
        w.add(&head);
        let mut bytes = w.page(0, crate::ogg::BOS);
        w.add(&oggopus::tags());
        bytes.extend(w.page(0, 0));
        w.add(&packets_of(&dir.join("me.ogg"))[0]);
        bytes.extend(w.page(960, crate::ogg::EOS));
        fs::write(dir.join("me.1.ogg"), bytes).unwrap();
        fs::write(dir.join("part.1.json"), "{\"startMs\":1000}").unwrap();
        assert_eq!(join(&dir), 1);
        assert!(dir.join("me.1.ogg").exists() && dir.join("part.1.json").exists());
        assert!(!dir.join("me.joined.ogg").exists() && !dir.join("original").exists());
        assert_eq!(duration_ms(&dir.join("me.ogg")), Some(500.0));
    }

    #[test]
    fn a_sealed_recording_joins_sealed_and_a_crash_cut_part_keeps_its_whole_pages() {
        // Ole (#204 follow-up): four fresh keys for the recording's files, two for the join's
        crate::sealed::tests::sealed_run(6);
        let dir = crate::testdir("join-sealed");
        record(&dir, "me", 0, 1000, 0.3);
        record(&dir, "them", 0, 1000, 0.3);
        record(&dir, "me", 1, 1000, 0.3);
        record(&dir, "them", 1, 2000, 0.3);
        fs::write(dir.join("part.1.json"), "{\"startMs\":3000}").unwrap();
        // the recorder died mid-page: them.1.ogg lost its last record
        let cut = dir.join("them.1.ogg");
        let b = fs::read(&cut).unwrap();
        fs::write(&cut, &b[..b.len() - 7]).unwrap();
        for e in fs::read_dir(&dir).unwrap().flatten() {
            let b = fs::read(e.path()).unwrap_or_default();
            assert!(!b.windows(4).any(|w| w == b"OggS"), "{}", e.path().display());
        }
        assert_eq!(join(&dir), 0);
        for f in ["me.ogg", "them.ogg"] {
            let raw = fs::read(dir.join(f)).unwrap();
            assert!(raw.starts_with(b"OLEFILE\0") && !raw.windows(4).any(|w| w == b"OggS"), "{f}");
        }
        assert_eq!(fs::read_dir(dir.join("original")).unwrap().count(), 4);
        assert_eq!(duration_ms(&dir.join("me.ogg")), Some(4000.0));
        // every whole page of the cut part: up to a second short of the 2 s it had
        let them = duration_ms(&dir.join("them.ogg")).unwrap();
        assert!((4000.0..5000.0).contains(&them), "{them}");
        assert!(rms_between(&dir.join("me.ogg"), 3100, 3900) > 0.1);
        let j = inspect(&dir).unwrap();
        assert!(j.starts_with("{\"durationMs\":4"), "{j}");
        crate::sealed::tests::plain_run();
    }

    #[test]
    fn inspect_reads_an_empty_folder_as_nothing_recorded() {
        let dir = crate::testdir("inspect-empty");
        assert_eq!(inspect(&dir).unwrap(), "{\"durationMs\":0,\"tracks\":{}}");
    }
}
