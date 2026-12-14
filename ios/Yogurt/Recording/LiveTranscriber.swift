@preconcurrency import AVFoundation
import os
@preconcurrency import Speech
import YogurtKit

private let log = Logger(subsystem: "so.yogurt.ios", category: "transcript")

/// What the screen hears from the live transcript. Called on the main actor.
struct TranscriberEvents: Sendable {
    /// text, start and end in ms of audio recorded, and whether it is settled
    var result: @MainActor @Sendable (String, Int, Int, Bool) -> Void = { _, _, _, _ in }
    /// a plain sentence about the transcript, nil once there is nothing to say
    var notice: @MainActor @Sendable (String?) -> Void = { _ in }
}

/// Speech to text on this iPhone, fed the recorder's buffers. Nothing goes to a server.
protocol LiveTranscriber: AnyObject, Sendable {
    /// on the audio thread
    func append(_ buffer: AVAudioPCMBuffer)
    /// the microphone paused: what it heard settles now, not when it hears more
    func pause()
    /// the last words settle; returns once they have (or soon after)
    func finish() async
}

/// Holds the recorder's first buffers while the transcriber gets ready, then passes them on, so the start of the
/// meeting is in the transcript too.
final class TranscriberRelay: @unchecked Sendable {
    private let lock = NSLock()
    private var target: LiveTranscriber?
    private var waiting: [AVAudioPCMBuffer] = []
    private var off = false
    /// paused since the last buffer waiting: the transcriber is told once it has them
    private var pausedWaiting = false
    /// about a minute and a half of 4096-frame buffers at 48 kHz
    private let keep = 1000

    func append(_ buffer: AVAudioPCMBuffer) {
        let to: LiveTranscriber? = lock.withLock {
            if let target { return target }
            if !off, let copy = buffer.copied() {
                pausedWaiting = false
                waiting.append(copy)
                // dropped in batches: one at a time would copy the whole list each buffer
                if waiting.count > keep { waiting.removeFirst(100) }
            }
            return nil
        }
        to?.append(buffer)
    }

    func attach(_ t: LiveTranscriber?) -> Bool {
        let queued: (buffers: [AVAudioPCMBuffer], paused: Bool)? = lock.withLock {
            guard !Task.isCancelled else { return nil }
            target = t
            off = t == nil
            defer { waiting = []; pausedWaiting = false }
            return (waiting, pausedWaiting)
        }
        guard let queued else { return false }
        for b in queued.buffers {
            guard !Task.isCancelled else { return false }
            t?.append(b)
        }
        if queued.paused { t?.pause() }
        return true
    }

    /// Pause, by you, the Live Activity or a call: the microphone has stopped.
    func pause() {
        let to: LiveTranscriber? = lock.withLock {
            if target == nil { pausedWaiting = true }
            return target
        }
        to?.pause()
    }

    var current: LiveTranscriber? { lock.withLock { target } }

    /// The microphone keeps running and buffers the new language while its recognizer starts.
    func restart() -> LiveTranscriber? {
        lock.withLock {
            let previous = target
            target = nil
            waiting.removeAll()
            off = false
            return previous
        }
    }
}

enum LiveTranscription {
    /// The best transcriber this iPhone has for the language: SpeechAnalyzer, else the older on-device recogniser.
    /// nil when neither can run here; the notice then says why.
    static func start(locale: Locale, events: TranscriberEvents, relay: TranscriberRelay) async {
        if let analyzer = await AnalyzerTranscriber.make(locale: locale, events: events) {
            guard relay.attach(analyzer) else { return }
            do {
                try await analyzer.run()
                return
            } catch {
                log.error("SpeechAnalyzer failed: \(String(describing: error), privacy: .public)")
            }
        }
        guard !Task.isCancelled else { return }
        if let older = await RecognizerTranscriber.make(locale: locale, events: events) {
            guard relay.attach(older) else { return }
            await events.notice(nil)
            return
        }
        guard relay.attach(nil) else { return }
        let speechOff = SFSpeechRecognizer.authorizationStatus() == .denied || SFSpeechRecognizer.authorizationStatus() == .restricted
        await events.notice(speechOff ? S.transcriptNeedsSpeech : S.transcriptUnavailable)
    }
}

// MARK: - SpeechAnalyzer (iOS 26)

/// SpeechAnalyzer holds back the last words it heard until it hears more. So Pause finishes the analyzer listening, the
/// way Stop does, and those words settle while paused; the next audio starts another, on the recording's clock. (One
/// told to finalize mid-run and then fed more audio transcribes what follows badly.)
final class AnalyzerTranscriber: LiveTranscriber, @unchecked Sendable {
    private let transcriber: SpeechTranscriber
    private let format: AVAudioFormat
    private let locale: Locale
    private let events: TranscriberEvents
    /// the first analyzer's audio: the meeting keeps recording while the language downloads, so it waits here (about
    /// 10 min at most)
    private let stream: AsyncStream<AnalyzerInput>
    private let input: AsyncStream<AnalyzerInput>.Continuation
    private let lock = NSLock()
    private var converter: AVAudioConverter?
    // under the lock
    /// the language is on the iPhone, so analyzers can start
    private var ready = false
    /// paused before then
    private var pausedEarly = false
    /// the analyzer hearing the audio; none after a pause until the next audio
    private var current: Pass?
    /// analyzers a pause finished: Stop waits for their last words too
    private var settling: [Task<Void, Never>] = []
    /// the audio heard so far, in the analyzer's frames: where the next one's clock starts
    private var heard: Int64 = 0
    /// Stop: a buffer still on its way starts no analyzer, which would never finish
    private var stopped = false

    static func make(locale: Locale, events: TranscriberEvents) async -> AnalyzerTranscriber? {
        guard SpeechTranscriber.isAvailable, let supported = await SpeechTranscriber.supportedLocale(equivalentTo: locale) else { return nil }
        let t = module(supported)
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [t]) else { return nil }
        return AnalyzerTranscriber(transcriber: t, format: format, locale: supported, events: events)
    }

    private static func module(_ locale: Locale) -> SpeechTranscriber {
        SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults], attributeOptions: [.audioTimeRange])
    }

    private init(transcriber: SpeechTranscriber, format: AVAudioFormat, locale: Locale, events: TranscriberEvents) {
        self.transcriber = transcriber
        self.format = format
        self.locale = locale
        self.events = events
        (stream, input) = AsyncStream.makeStream(of: AnalyzerInput.self, bufferingPolicy: .bufferingNewest(7_000))
    }

    /// Gets the language's model onto the iPhone the first time, then listens until finish().
    func run() async throws {
        if await AssetInventory.status(forModules: [transcriber]) != .installed {
            await events.notice(S.transcriptDownloading(SpokenLanguage.name(of: locale, in: .current)))
            if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
                try await request.downloadAndInstall()
            }
            await events.notice(nil)
        }
        try Task.checkCancellation()
        let first = Pass(transcriber, from: 0, rate: format.sampleRate, report: events.result, audio: (stream, input))
        lock.withLock {
            ready = true
            current = first
            if pausedEarly { settle() }
        }
        _ = try await first.running.value
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        guard let converted = convert(buffer) else { return }
        lock.withLock {
            guard !stopped else { return }
            pausedEarly = false
            if ready, current == nil {
                current = Pass(Self.module(locale), from: heard, rate: format.sampleRate, report: events.result)
            }
            (current?.input ?? input).yield(AnalyzerInput(buffer: converted))
            heard += Int64(converted.frameLength)
        }
    }

    func pause() {
        lock.withLock { settle() }
    }

    func finish() async {
        let waits = lock.withLock {
            settle()
            stopped = true
            return settling
        }
        for w in waits { await w.value }
    }

    /// Under the lock. The analyzer hearing the audio finishes, so what it heard settles now. One that has heard nothing
    /// is left: it has nothing to settle, and its results would never end.
    private func settle() {
        guard ready else { pausedEarly = true; return }
        guard let pass = current, heard > pass.from else { return }
        current = nil
        settling.append(Task { await pass.finish() })
    }

    /// One analyzer, from Record or Resume until Pause or Stop. Its clock starts at zero, `from` frames into the audio.
    private final class Pass: Sendable {
        let from: Int64
        let input: AsyncStream<AnalyzerInput>.Continuation
        private let analyzer: SpeechAnalyzer
        /// starts the analyzer, then gives the task reading its results
        let running: Task<Task<Void, Never>, any Error>

        init(_ transcriber: SpeechTranscriber, from: Int64, rate: Double, report: @escaping @MainActor @Sendable (String, Int, Int, Bool) -> Void,
             audio: (AsyncStream<AnalyzerInput>, AsyncStream<AnalyzerInput>.Continuation) = AsyncStream.makeStream(of: AnalyzerInput.self)) {
            let analyzer = SpeechAnalyzer(modules: [transcriber], options: .init(priority: .userInitiated, modelRetention: .whileInUse))
            let atMs = Int(Double(from) / rate * 1000)
            self.from = from
            self.analyzer = analyzer
            input = audio.1
            running = Task { [stream = audio.0] in
                let results = Task {
                    do {
                        for try await r in transcriber.results {
                            await report(String(r.text.characters), atMs + ms(r.range.start), atMs + ms(r.range.end), r.isFinal)
                        }
                    } catch {
                        log.error("transcript results ended: \(String(describing: error), privacy: .public)")
                    }
                }
                do { try await analyzer.start(inputSequence: stream) } catch {
                    results.cancel()
                    throw error
                }
                return results
            }
        }

        /// Its last words settle, as at Stop; returns once they have.
        func finish() async {
            input.finish()
            // one that couldn't start has nothing to settle, and finishing it would wait for good
            guard let results = try? await running.value else { return }
            do { try await analyzer.finalizeAndFinishThroughEndOfInput() } catch {
                log.error("finishing the transcript failed: \(String(describing: error), privacy: .public)")
            }
            await results.value
        }
    }

    private func convert(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        if buffer.format == format { return buffer.copied() }
        return lock.withLock {
            if converter?.inputFormat != buffer.format { converter = AVAudioConverter(from: buffer.format, to: format) }
            guard let converter else { return nil }
            return converter.convertOnce(buffer, to: format)
        }
    }
}

// MARK: - SFSpeechRecognizer, on the device only

/// For when SpeechAnalyzer or its language isn't there. One request covers under a minute of audio, then the next
/// takes over, which keeps each result small and its times close.
final class RecognizerTranscriber: LiveTranscriber, @unchecked Sendable {
    private let recognizer: SFSpeechRecognizer
    private let events: TranscriberEvents
    private let lock = NSLock()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var tasks: [SFSpeechRecognitionTask] = []
    private var requestStartMs = 0
    private var heardMs = 0
    private var open = 0
    private static let requestMs = 55_000

    static func make(locale: Locale, events: TranscriberEvents) async -> RecognizerTranscriber? {
        var status = SFSpeechRecognizer.authorizationStatus()
        if status == .notDetermined {
            status = await withCheckedContinuation { c in SFSpeechRecognizer.requestAuthorization { c.resume(returning: $0) } }
        }
        guard status == .authorized, let r = SFSpeechRecognizer(locale: locale), r.supportsOnDeviceRecognition else { return nil }
        return RecognizerTranscriber(recognizer: r, events: events)
    }

    private init(recognizer: SFSpeechRecognizer, events: TranscriberEvents) {
        self.recognizer = recognizer; self.events = events
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        guard let copy = buffer.copied() else { return }
        lock.withLock {
            if request == nil || heardMs - requestStartMs >= Self.requestMs { next() }
            request?.append(copy)
            heardMs += Int(Double(buffer.frameLength) / buffer.format.sampleRate * 1000)
        }
    }

    /// The request ends, so its last words settle now; the next audio starts another.
    func pause() {
        lock.withLock {
            request?.endAudio()
            request = nil
        }
    }

    func finish() async {
        let waiting: Bool = lock.withLock {
            request?.endAudio()
            request = nil
            return open > 0
        }
        guard waiting else { return }
        // the last words settle within a second or two; never wait on them for long
        for _ in 0..<40 {
            if lock.withLock({ open == 0 }) { return }
            try? await Task.sleep(for: .milliseconds(100))
        }
    }

    /// Under the lock.
    private func next() {
        request?.endAudio()
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.requiresOnDeviceRecognition = true
        req.shouldReportPartialResults = true
        req.addsPunctuation = true
        req.taskHint = .dictation
        let base = heardMs
        requestStartMs = base
        request = req
        open += 1
        let report = events.result
        var ended = false
        let task = recognizer.recognitionTask(with: req) { [weak self] result, error in
            if let result {
                let segs = result.bestTranscription.segments
                let start = base + Int((segs.first?.timestamp ?? 0) * 1000)
                let end = base + Int(((segs.last?.timestamp ?? 0) + (segs.last?.duration ?? 0)) * 1000)
                let text = result.bestTranscription.formattedString
                let final = result.isFinal
                Task { @MainActor in report(text, start, max(start, end), final) }
            }
            guard let self, !ended, error != nil || result?.isFinal == true else { return }
            ended = true
            self.lock.withLock { self.open -= 1 }
        }
        tasks.append(task)
        if tasks.count > 3 { tasks.removeFirst() }
    }
}

// MARK: - Helpers

private func ms(_ t: CMTime) -> Int {
    let s = t.seconds
    return s.isFinite ? max(0, Int((s * 1000).rounded())) : 0
}

/// "English", for the notes model's instructions (which are in English).
func languageName(_ locale: Locale) -> String {
    let code = locale.language.languageCode?.identifier ?? "en"
    return Locale(identifier: "en").localizedString(forLanguageCode: code) ?? "English"
}

/// the converter's input block runs on the calling thread, once per call
private final class Fed: @unchecked Sendable { var done = false }

extension AVAudioConverter {
    /// One buffer through, for audio that arrives a buffer at a time (the converter keeps its state between calls).
    func convertOnce(_ buffer: AVAudioPCMBuffer, to format: AVAudioFormat) -> AVAudioPCMBuffer? {
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * format.sampleRate / buffer.format.sampleRate) + 32
        guard let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return nil }
        let fed = Fed()
        var error: NSError?
        convert(to: out, error: &error) { _, status in
            if fed.done { status.pointee = .noDataNow; return nil }
            fed.done = true
            status.pointee = .haveData
            return buffer
        }
        return error == nil && out.frameLength > 0 ? out : nil
    }
}

extension AVAudioPCMBuffer {
    /// A copy that outlives the engine's buffer.
    func copied() -> AVAudioPCMBuffer? {
        guard let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameLength) else { return nil }
        out.frameLength = frameLength
        let src = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: audioBufferList))
        let dst = UnsafeMutableAudioBufferListPointer(out.mutableAudioBufferList)
        for (s, d) in zip(src, dst) {
            guard let from = s.mData, let to = d.mData else { continue }
            memcpy(to, from, Int(min(s.mDataByteSize, d.mDataByteSize)))
        }
        return out
    }
}
