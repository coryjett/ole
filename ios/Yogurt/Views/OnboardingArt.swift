import SwiftUI
import YogurtKit

// The actual recording meter and transcript, at their normal size. The copy explains them to VoiceOver.
enum OnboardingArtKind { case microphone, speech }

struct OnboardingArt: View {
    let kind: OnboardingArtKind

    var body: some View {
        Group {
            switch kind {
            case .microphone: MicArt()
            case .speech: SpeechArt()
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

private struct MicArt: View {
    @Environment(\.accessibilityReduceMotion) private var still
    @State private var level = 0.0
    @State private var startedAt = Date()

    var body: some View {
        RecordingMeter(elapsedAt: { still ? 24 : 24 + $0.timeIntervalSince(startedAt) },
                       level: { still ? 0.55 : level }, still: false)
        .task(id: still) {
            guard !still else { return }
            do {
                while !Task.isCancelled {
                    for sample in OnboardingSpeechLevels.phrase() {
                        try Task.checkCancellation()
                        level = sample.level
                        try await Task.sleep(for: .milliseconds(sample.milliseconds))
                    }
                }
            } catch is CancellationError { return }
            catch { level = 0 }
        }
    }
}

private struct SpeechArt: View {
    @Environment(\.accessibilityReduceMotion) private var still
    @State private var text = ["", ""]

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            row(speaker: S.me, at: 12_000, example: S.artLine1, text: text[0])
            row(speaker: S.them, at: 18_000, example: S.artLine2, text: text[1])
        }
        .task(id: still) {
            text = ["", ""]
            guard !still else { return }
            do {
                try await Task.sleep(for: .milliseconds(600))
                for (row, example) in [S.artLine1, S.artLine2].enumerated() {
                    for prefix in OnboardingTranscript.prefixes(example) {
                        try Task.checkCancellation()
                        text[row] = prefix
                        try await Task.sleep(for: .milliseconds(320))
                    }
                    try await Task.sleep(for: .milliseconds(800))
                }
            } catch is CancellationError { return }
            catch { text = [S.artLine1, S.artLine2] }
        }
    }

    private func row(speaker: String, at ms: Int, example: String, text: String) -> some View {
        // Reserve each finished row so wrapping words cannot move either speaker or the example's centre.
        TranscriptRow(speaker: speaker, startMs: ms, text: example)
            .hidden()
            .overlay(alignment: .topLeading) {
                TranscriptRow(speaker: speaker, startMs: ms, text: still ? example : text)
            }
    }
}

/// Use the recording transcript's word boundaries, including languages without spaces.
enum OnboardingTranscript {
    static func prefixes(_ text: String) -> [String] {
        var arrivals = LiveWordArrivals()
        arrivals.update(text, at: .distantPast)
        var prefix = ""
        return arrivals.words.map { prefix += $0.text; return prefix }
    }
}

/// Uneven syllables at 4–6 Hz, separated by word gaps and a longer breath between phrases.
enum OnboardingSpeechLevels {
    static func phrase() -> [(level: Double, milliseconds: Int)] {
        var samples: [(level: Double, milliseconds: Int)] = []
        for _ in 0..<Int.random(in: 3...6) {
            for _ in 0..<Int.random(in: 1...4) {
                let beat = Int.random(in: 170...250)
                let attack = Int.random(in: 65...105)
                samples.append((Double.random(in: 0.3...1), attack))
                samples.append((Double.random(in: 0.01...0.09), beat - attack))
            }
            samples.append((0, Int.random(in: 130...280)))
        }
        samples.append((0, Int.random(in: 650...1_400)))
        return samples
    }
}
