// Compiled by check-pause-transcript.py with the unmodified production LiveTranscriber.swift, LiveTranscript.swift and
// RoomBubble.swift. Speech is this Mac's own on-device recognizer, fed spoken audio the way the iPhone's microphone does.
@preconcurrency import AVFoundation
import Foundation
@preconcurrency import Speech

enum S {
    static func transcriptDownloading(_ language: String) -> String { "Getting \(language)" }
    static let transcriptNeedsSpeech = "Speech is off"
    static let transcriptUnavailable = "No transcript"
}
enum SpokenLanguage { static func name(of locale: Locale, in display: Locale) -> String { locale.identifier } }
public enum LocalRecording {
    public struct Line: Sendable, Hashable {
        public var startMs: Int
        public var endMs: Int
        public var text: String
        public init(startMs: Int, endMs: Int, text: String) { self.startMs = startMs; self.endMs = endMs; self.text = text }
    }
}
enum ShareExport { static let newTurnAfterMs = 30_000 }

/// Shadows Speech's: the check never downloads a language.
enum AssetInventory {
    enum Status { case installed }
    struct Request { func downloadAndInstall() async throws { fatalError("the check never downloads") } }
    static func status(forModules: [SpeechTranscriber]) async -> Status { .installed }
    static func assetInstallationRequest(supporting: [SpeechTranscriber]) async throws -> Request? { nil }
}

// PRODUCTION TRANSCRIPT

@MainActor final class Screen {
    var transcript = LiveTranscript()
    var settled: String { transcript.lines.map(\.text).joined(separator: " ").lowercased() }
    var shown: String { transcript.settled.map(\.text).joined(separator: " ").lowercased() }
}

@MainActor func check(_ condition: Bool, _ message: String, _ screen: Screen) {
    guard !condition else { return }
    // the check's own fictional sentences, never a meeting's
    print("FAIL: \(message)\n  settled: \(screen.settled)\n  shown:   \(screen.shown)")
    exit(1)
}

@MainActor func waitFor(seconds: Double, _ done: () -> Bool) async -> Bool {
    let end = Date().addingTimeInterval(seconds)
    while Date() < end {
        if done() { return true }
        try? await Task.sleep(for: .milliseconds(100))
    }
    return done()
}

/// The microphone's tap: 4096-frame buffers of 48 kHz mono float, in real time. Returns the audio's length in ms.
@MainActor func speak(_ url: URL, into relay: TranscriberRelay) async throws -> Int {
    let file = try AVAudioFile(forReading: url)
    let format = file.processingFormat
    precondition(format.sampleRate == 48_000 && format.channelCount == 1 && format.commonFormat == .pcmFormatFloat32)
    while file.framePosition < file.length {
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4096)!
        try file.read(into: buffer, frameCount: 4096)
        relay.append(buffer)
        try await Task.sleep(for: .milliseconds(85))
    }
    return Int(Double(file.length) / format.sampleRate * 1000)
}

@MainActor func silence(seconds: Double, into relay: TranscriberRelay) async throws -> Int {
    let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48_000, channels: 1, interleaved: false)!
    let buffers = Int(seconds * 48_000 / 4096)
    for _ in 0..<buffers {
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4096)!
        buffer.frameLength = 4096
        memset(buffer.floatChannelData![0], 0, 4096 * MemoryLayout<Float>.size)
        relay.append(buffer)
        try await Task.sleep(for: .milliseconds(85))
    }
    return Int(Double(buffers * 4096) / 48)
}

@main struct Check {
    @MainActor static func main() async throws {
        setvbuf(stdout, nil, _IONBF, 0)
        let folder = URL(fileURLWithPath: CommandLine.arguments[1])
        guard SpeechTranscriber.isAvailable,
              await SpeechTranscriber.installedLocales.contains(where: { $0.identifier(.bcp47) == "en-US" }) else {
            print("SKIP: this Mac has no on-device US English speech model (the check never downloads one)")
            return
        }
        let screen = Screen()
        let events = TranscriberEvents(result: { text, start, end, final in
            screen.transcript.update(text, startMs: start, endMs: end, isFinal: final)
        })
        let relay = TranscriberRelay()
        let transcription = Task { await LiveTranscription.start(locale: Locale(identifier: "en-US"), events: events, relay: relay) }

        // Pause and Resume before a word, then talking, then Pause while the sentence is still being transcribed.
        relay.pause()
        _ = await waitFor(seconds: 2) { relay.current != nil }
        relay.pause()
        var recordedMs = try await speak(folder.appending(path: "before.wav"), into: relay)
        relay.pause()
        let settled = await waitFor(seconds: 3) { screen.settled.contains("design team") }
        check(settled, "the words said before Pause must settle while paused, not wait for Resume", screen)
        print("PASS: the sentence said before Pause settles while paused")

        // Resume: the next words are transcribed cleanly, after the first, on the recording's clock.
        let resumedAtMs = recordedMs
        recordedMs += try await speak(folder.appending(path: "after.wav"), into: relay)
        // Pause twice, then Resume and Pause in silence a few times in a row, then Stop.
        relay.pause()
        relay.pause()
        for _ in 0..<3 {
            recordedMs += try await silence(seconds: 0.5, into: relay)
            relay.pause()
        }
        let stopping = Date()
        await relay.current?.finish()
        let stopMs = Int(Date().timeIntervalSince(stopping) * 1000)
        check(stopMs < 3_000, "Stop after Pause must not wait (\(stopMs) ms)", screen)
        transcription.cancel()

        let text = screen.settled
        check(screen.transcript.volatile.isEmpty, "Stop settles everything", screen)
        check(text.components(separatedBy: "design team").count == 2, "the paused sentence appears once, not again after Resume", screen)
        check(text.contains("support queue") && text.contains("billing"), "the words after Resume are transcribed cleanly", screen)
        check(text.range(of: "design team")!.lowerBound < text.range(of: "support queue")!.lowerBound, "the transcript keeps its order", screen)
        let lines = screen.transcript.lines
        check(zip(lines, lines.dropFirst()).allSatisfy { $0.endMs <= $1.startMs && $1.startMs <= $1.endMs }, "times only go forward", screen)
        let resumed = lines.first { $0.text.lowercased().contains("support queue") }!
        check(resumed.startMs >= resumedAtMs - 500 && resumed.endMs <= recordedMs + 500,
              "words after Resume keep the recording's clock (\(resumed.startMs)–\(resumed.endMs) ms, resumed at \(resumedAtMs) ms)", screen)
        print("PASS: Resume adds the next words once, in order, on the recording's clock; repeated Pause and Stop don't wait")
    }
}
