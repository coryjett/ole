import SwiftUI

@MainActor @Observable
final class UnlockRevealState {
    var began: Date?

    @ObservationIgnored private(set) weak var recordTarget: RecordRevealTarget?
    @ObservationIgnored private weak var destinationWindow: UIWindow?
    @ObservationIgnored private var hadLanding = false
    var lostLanding: Bool { hadLanding && landing == nil }
    var landing: CGRect? { destinationWindow.flatMap { recordTarget?.frame(in: $0) } }

    func start(in window: UIWindow) {
        recordTarget = RecordRevealTarget.find(in: window)
        destinationWindow = window
        hadLanding = recordTarget != nil
        began = .now
    }

    func cancel() {
        began = nil
        recordTarget = nil
        destinationWindow = nil
        hadLanding = false
    }
}

/// The real lock cover, released only after its window has hidden.
struct UnlockReveal: View {
    let state: UnlockRevealState
    let finished: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 120, paused: state.began == nil)) { tick in
            let elapsed = state.began.map { tick.date.timeIntervalSince($0) } ?? 0
            if state.lostLanding {
                // Navigation removed the destination mid-flight; never re-cover revealed content.
                Color.clear.onAppear(perform: finished)
            } else {
                UnlockRevealSurface(elapsed: elapsed, reduceMotion: reduceMotion, landing: state.landing)
            }
        }
        .accessibilityHidden(true)
        .sensoryFeedback(.impact(weight: .light), trigger: state.began != nil) { _, began in began }
        .task(id: state.began) {
            guard state.began != nil else { return }
            do { try await Task.sleep(for: .seconds(reduceMotion ? UnlockMotion.fade : UnlockMotion.duration)) }
            catch { return }
            finished()
        }
        .onChange(of: reduceMotion) { _, _ in
            if state.began != nil { finished() }
        }
    }
}

struct UnlockRevealSurface: View {
    let elapsed: Double
    var reduceMotion = false
    var landing: CGRect?

    var body: some View {
        Group {
            if reduceMotion {
                LaunchCover().opacity(UnlockMotion.opacity(elapsed: elapsed))
            } else {
                UnlockButtonSurface(progress: min(1, max(0, elapsed / UnlockMotion.duration)), landing: landing)
            }
        }
        .ignoresSafeArea()
    }
}

struct UnlockButtonSurface: View {
    let progress: Double
    let landing: CGRect?

    var body: some View {
        GeometryReader { viewport in
            let size = viewport.size
            let fall = UnlockMotion.fall(progress, height: size.height)
            let travel = UnlockMotion.smooth(progress / 0.86)
            let markX = landing.map { size.width / 2 + ($0.midX - size.width / 2) * travel } ?? size.width / 2
            let markY = landing.map { size.height / 2 + ($0.midY - size.height / 2) * travel } ?? (size.height / 2 + fall)
            ZStack {
                LockBackground()
                LockLogo()
                    .opacity(landing == nil ? 1 : 1 - UnlockMotion.smooth((progress - 0.5) / 0.3))
                    .position(x: markX, y: markY)
            }
            .compositingGroup()
            .mask {
                UnlockButtonShape(progress: progress, landing: landing)
            }
            // The material reaches the exact capsule before exposing the real label.
            .opacity(landing == nil ? 1 : 1 - UnlockMotion.smooth((progress - 0.9) / 0.1))
        }
        .accessibilityHidden(true)
    }
}

struct UnlockButtonShape: Shape {
    let progress: Double
    let landing: CGRect?

    func path(in rect: CGRect) -> Path {
        UnlockMotion.buttonFlow(progress: progress, landing: landing, in: rect)
    }
}

enum UnlockMotion {
    // The approved Review drip timing and shape, now shared by every app configuration.
    static let duration = 0.64
    static let fade = 0.2

    static func opacity(elapsed: Double) -> Double {
        1 - min(1, max(0, elapsed / fade))
    }

    static func smooth(_ value: Double) -> Double {
        let p = min(1, max(0, value))
        return p * p * (3 - 2 * p)
    }

    static func fall(_ progress: Double, height: CGFloat) -> CGFloat {
        pow(min(1, max(0, progress)), 2) * (height * 1.22 + 1)
    }

    static func buttonFlow(progress: Double, landing: CGRect?, in rect: CGRect) -> Path {
        let p = min(1, max(0, progress))
        if p == 0 { return Path(rect) }
        if let landing, p >= 0.86 { return Capsule().path(in: landing) }
        let travel = smooth(p / 0.86)
        let gather = smooth((p - 0.45) / 0.41)
        let left = landing.map { rect.minX - 1 + ($0.minX - rect.minX + 1) * gather } ?? (rect.minX - 1)
        let right = landing.map { rect.maxX + 1 + ($0.maxX - rect.maxX - 1) * gather } ?? (rect.maxX + 1)
        let depth = rect.height * 0.32 * smooth(p / 0.15) * (landing == nil ? 1 : 1 - travel)
        let top = landing.map { rect.minY - 1 + ($0.minY - rect.minY + 1) * travel } ?? (rect.minY + fall(p, height: rect.height) + depth)
        let bottom = landing.map { rect.maxY + 1 + ($0.maxY - rect.maxY - 1) * gather } ?? (rect.maxY + fall(p, height: rect.height) + 1)
        let radius = landing.map { $0.height / 2 * gather } ?? 0
        let width = right - left - radius * 2
        func point(_ x: Double, _ rise: Double) -> CGPoint { CGPoint(x: left + radius + x * width, y: top - rise * depth) }
        let body = CGRect(x: left, y: top, width: right - left, height: bottom - top)
        var path = RoundedRectangle(cornerRadius: radius, style: .circular).path(in: body)
        path.move(to: point(0, 0))
        path.addCurve(to: point(0.5, 1), control1: point(0.38, 0), control2: point(0.29, 1))
        path.addCurve(to: point(1, 0), control1: point(0.71, 1), control2: point(0.62, 0))
        path.closeSubpath()
        return path
    }
}
