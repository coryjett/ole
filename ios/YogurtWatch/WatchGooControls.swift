import SwiftUI

struct WatchGooControls: View, Animatable {
    var progress: Double
    let paused: Bool
    let saving: Bool
    let compact: Bool
    let single: CGFloat
    let seconds: Double
    let bands: SIMD3<Double>
    let reduceMotion: Bool
    let action: (WatchAction) -> Void

    nonisolated var animatableData: Double {
        get { progress }
        set { progress = newValue }
    }

    private var split: CGFloat { compact ? 64 : 70 }
    private var separation: CGFloat { compact ? 78 : 86 }
    private var p: Double { min(1, max(0, progress)) }

    var body: some View {
        GeometryReader { geometry in
            let center = CGPoint(x: geometry.size.width / 2, y: geometry.size.height / 2)
            ZStack {
                Canvas { context, _ in
                    if reduceMotion {
                        draw(0, alpha: 1 - p, center: center, context: context)
                        draw(1, alpha: p, center: center, context: context)
                    } else {
                        draw(p, alpha: 1, center: center, context: context)
                    }
                }
                .allowsHitTesting(false)
                .accessibilityHidden(true)
                let reveal = reduceMotion ? p : min(1, max(0, (p - 0.3) / 0.4))
                control("pause.fill", label: "Pause", diameter: single, command: .pause)
                    .position(center)
                    .opacity(1 - reveal)
                    .allowsHitTesting(!paused && !saving)
                    .accessibilityHidden(paused)
                    .handGestureShortcut(.primaryAction, isEnabled: !paused && !saving)
                let shift = separation / 2 * (reduceMotion ? 1 : p)
                control("play.fill", label: "Resume", diameter: split, command: .resume)
                    .position(x: center.x - shift, y: center.y)
                    .opacity(reveal)
                    .allowsHitTesting(paused && !saving && (reduceMotion || p >= 0.85))
                    .accessibilityHidden(!paused)
                    .handGestureShortcut(.primaryAction, isEnabled: paused && !saving)
                control("stop.fill", label: "Stop", diameter: split, command: .stop)
                    .position(x: center.x + shift, y: center.y)
                    .opacity(reveal)
                    .allowsHitTesting(paused && !saving && (reduceMotion || p >= 0.85))
                    .accessibilityHidden(!paused)
            }
        }
        .frame(height: single)
    }

    private func control(_ symbol: String, label: String, diameter: CGFloat, command: WatchAction) -> some View {
        Button { action(command) } label: {
            Group {
                if saving && command == .stop {
                    ProgressView().tint(.white).frame(width: 20, height: 20)
                } else {
                    Image(systemName: symbol)
                        .font(.system(size: command == .pause ? 26 : 20, weight: .semibold))
                }
            }
                .foregroundStyle(.white)
                .frame(width: diameter, height: diameter)
                .contentShape(Circle())
        }
        .buttonStyle(WatchRoundButtonStyle())
        .disabled(saving)
        .accessibilityLabel(saving && command == .stop ? "Saving recording" : label)
        .accessibilityHint(command == .stop ? "Saves the recording on this watch." : "")
    }

    private func draw(_ progress: Double, alpha: Double, center: CGPoint, context: GraphicsContext) {
        guard alpha > 0 else { return }
        var context = context
        context.opacity = alpha
        let paths = WatchGooGeometry.paths(progress: progress, single: single, split: split,
                                            separation: separation, seconds: seconds, bands: bands)
        var surface = Path()
        for points in paths {
            surface.addLines(points.map { CGPoint(x: $0.x + center.x, y: $0.y + center.y) })
            surface.closeSubpath()
        }
        let diameter = single + (split - single) * progress
        let width = diameter + separation * progress
        let bounds = CGRect(x: center.x - width / 2, y: center.y - diameter / 2, width: width, height: diameter)
        YogurtOrb.draw(surface, in: context, bounds: bounds, seconds: seconds)
    }
}
