// Compiled by check-lock.py with the unmodified production controller and phase enum.
import Foundation
import Observation
import SwiftUI

enum ScenePhase { case active, inactive, background }
struct Transaction { var disablesAnimations = false }
func withTransaction(_ transaction: Transaction, _ body: () -> Void) { precondition(transaction.disablesAnimations); body() }
enum Policy { case deviceOwnerAuthentication }
enum S { static let unlockReason = "Unlock test"; static let unlockFailed = "Failed test" }
let lockPurple = 0

@MainActor final class UserDefaults {
    static let standard = UserDefaults()
    var lockEnabled = true
    func bool(forKey key: String) -> Bool {
        precondition(key == "lockWithFaceID"); return lockEnabled
    }
}
struct LAError: Error {
    enum Code { case userCancel, systemCancel, appCancel, authenticationFailed }
    let code: Code
}
@MainActor final class LAContext {
    static var available = true
    static var calls: [LAContext] = []
    var pending: CheckedContinuation<Bool, any Error>?
    var invalidated = false
    func canEvaluatePolicy(_ policy: Policy, error: UnsafeMutablePointer<NSError?>?) -> Bool { Self.available }
    func evaluatePolicy(_ policy: Policy, localizedReason: String) async throws -> Bool {
        precondition(policy == .deviceOwnerAuthentication && localizedReason == S.unlockReason)
        return try await withCheckedThrowingContinuation { pending = $0; Self.calls.append(self) }
    }
    func invalidate() { invalidated = true }
    func finish(_ result: Result<Bool, any Error>) { let done = pending!; pending = nil; done.resume(with: result) }
}

@MainActor class UIScene: NSObject {
    static let didEnterBackgroundNotification = Notification.Name("TestSceneBackground")
}
@MainActor final class UIWindowScene: UIScene { var windows: [UIWindow] = [] }
@MainActor final class UIApplication {
    static let shared = UIApplication()
    var connectedScenes: [UIScene] = [UIWindowScene()]
}
@MainActor class UIView {
    var frame = CGRect(x: 0, y: 0, width: 402, height: 874)
    var bounds: CGRect { CGRect(origin: .zero, size: frame.size) }
    var isHidden = false
    var alpha = 1.0
    var traitCollection = 0
    weak var superview: UIView?
    var subviews: [UIView] = [] { didSet { for child in subviews { child.superview = self } } }
    var window: UIWindow? { (self as? UIWindow) ?? superview?.window }
    func addSubview(_ view: UIView) { subviews.append(view) }
    func convert(_ rect: CGRect, to other: UIView) -> CGRect {
        func origin(_ view: UIView) -> CGPoint {
            let parent = view.superview.map(origin) ?? .zero
            return CGPoint(x: parent.x + view.frame.minX, y: parent.y + view.frame.minY)
        }
        let from = origin(self), to = origin(other)
        return rect.offsetBy(dx: from.x - to.x, dy: from.y - to.y)
    }
    var backgroundColor: UIColor?
    var transform = CGAffineTransform.identity
    var layouts = 0
    func setNeedsLayout() {}
    func layoutIfNeeded() { layouts += 1 }
    static func performWithoutAnimation(_ body: () -> Void) { body() }
}
@MainActor class UIViewController { let view = UIView(); var presentedViewController: UIViewController? }
@MainActor final class UIHostingController<Content>: UIViewController {
    var rootView: Content
    init(rootView: Content) { self.rootView = rootView }
}
struct UIColor: Equatable {
    let value: Int
    init(_ value: Int) { self.value = value }
    init(_ color: Color) { value = 3 }
    func resolvedColor(with traits: Int) -> UIColor { self }
    static let clear = UIColor(0)
}
extension Color { init(_ color: UIColor) { self = .purple } }
enum Theme { static let accent = Color.purple }
@MainActor enum UIAccessibility { static var isVoiceOverRunning = false }
extension Double { static var alert: Double { 2000 }; static var normal: Double { 0 } }
@MainActor final class UIWindow: UIView {
    let windowScene: UIWindowScene?
    var windowLevel = 0.0
    var rootViewController: UIViewController? { didSet { subviews = rootViewController.map { [$0.view] } ?? [] } }
    var isKey = false
    init(windowScene: UIWindowScene) {
        self.windowScene = windowScene
        super.init()
        isHidden = true
        windowScene.windows.append(self)
    }
    func makeKey() { windowScene?.windows.forEach { $0.isKey = false }; isKey = true }
}
@MainActor struct LockLayer { let lock: LockController }
@MainActor struct UnlockReveal { let state: UnlockRevealState; let finished: () -> Void }

// PRODUCTION CONTROLLER

@main struct Checks {
    @MainActor static func waitUntil(_ condition: () -> Bool) async {
        for _ in 0..<10_000 { if condition() { return }; await Task.yield() }
        fatalError("State did not settle")
    }
    @MainActor static func begin(_ lock: LockController) async -> LAContext {
        let count = LAContext.calls.count
        lock.phaseChanged(.active)
        precondition(!lock.presentation.showsControls)
        await waitUntil { LAContext.calls.count > count }
        precondition(lock.presentation == .authenticating && !lock.covered && lock.locked)
        return LAContext.calls.last!
    }
    @MainActor static func main() async {
        precondition(!LockPhase.waiting.showsControls && !LockPhase.authenticating.showsControls && LockPhase.retry.showsControls)
        let outcomes: [Result<Bool, any Error>] = [.success(true), .success(false),
            .failure(LAError(code:.userCancel)), .failure(LAError(code:.systemCancel)),
            .failure(LAError(code:.appCancel)), .failure(LAError(code:.authenticationFailed))]
        for (index,outcome) in outcomes.enumerated() {
            let lock = LockController()
            precondition(lock.presentation == .waiting && lock.locked)
            let attempt = await begin(lock)
            let count = LAContext.calls.count
            lock.phaseChanged(.inactive) // Face ID's own interruption
            precondition(!lock.covered && !lock.presentation.showsControls)
            lock.phaseChanged(.active)
            await lock.authenticate() // A repeated trigger must not start a second attempt.
            precondition(LAContext.calls.count == count)
            attempt.finish(outcome)
            await waitUntil { lock.presentation != .authenticating }
            precondition(lock.locked == (index != 0))
            precondition(lock.presentation.showsControls == (index != 0))
            precondition(lock.failure == (index == 5 ? S.unlockFailed : nil))

            // This is Review's exact Replay sequence, also the background/return sequence.
            lock.phaseChanged(.background)
            precondition(lock.covered && lock.locked && lock.presentation == .waiting)
            let replay = await begin(lock)
            replay.finish(.success(true))
            await waitUntil { !lock.locked }
            precondition(!lock.showing && !lock.presentation.showsControls)
        }

        // A late result from an invalidated attempt cannot affect the new foreground attempt.
        for lateResult in [Result<Bool, any Error>.success(true), .success(false), .failure(LAError(code:.appCancel))] {
            let lock = LockController()
            let old = await begin(lock)
            lock.phaseChanged(.background)
            precondition(old.invalidated && lock.presentation == .waiting)
            let current = await begin(lock)
            old.finish(lateResult)
            for _ in 0..<10 { await Task.yield() }
            precondition(lock.locked && lock.presentation == .authenticating && !lock.presentation.showsControls)
            current.finish(.success(false))
            await waitUntil { lock.presentation == .retry }
            precondition(lock.locked)
        }

        // Background can arrive before the automatic authentication task even starts.
        let queued = LockController()
        let queuedCount = LAContext.calls.count
        queued.phaseChanged(.active)
        queued.phaseChanged(.background)
        for _ in 0..<10 { await Task.yield() }
        precondition(LAContext.calls.count == queuedCount && queued.covered && queued.presentation == .waiting)
        let returned = await begin(queued)
        returned.finish(.success(true))
        await waitUntil { !queued.locked }

        // Every prompt can make the scene inactive; none should cover an unlocked page.
        for enabled in [false,true] {
            UserDefaults.standard.lockEnabled = enabled
            let lock = LockController()
            if enabled {
                let attempt = await begin(lock); attempt.finish(.success(true))
                await waitUntil { !lock.locked }
            } else { lock.phaseChanged(.active) }
            for _ in ["microphone","speech","local network","notifications"] {
                lock.phaseChanged(.inactive)
                precondition(!lock.covered && !lock.showing)
                lock.phaseChanged(.active)
                precondition(!lock.showing)
            }
            // Native notification wiring, immediate visibility and forced layout, with UIKit doubles.
            let scene = UIApplication.shared.connectedScenes[0] as! UIWindowScene
            let window = scene.windows.last { $0.windowLevel == .alert + 1 }!
            let layouts = window.rootViewController!.view.layouts
            NotificationCenter.default.post(name:UIScene.didEnterBackgroundNotification,object:scene)
            precondition(lock.covered == enabled && lock.showing == enabled && window.isHidden == !enabled)
            precondition(window.rootViewController!.view.layouts == layouts + (enabled ? 1 : 0))
        }
        UserDefaults.standard.lockEnabled = true
        LAContext.available = false
        let unavailable = LockController()
        unavailable.phaseChanged(.active); unavailable.phaseChanged(.inactive); unavailable.phaseChanged(.background)
        await unavailable.authenticate()
        precondition(!unavailable.showing && !unavailable.covered && !unavailable.locked)
        LAContext.available = true
        let scene = UIWindowScene()
        UIApplication.shared.connectedScenes = [scene]
        let base = UIWindow(windowScene: scene); base.isHidden = false; base.makeKey()
        let revealLock = LockController(); revealLock.attach()
        let coverWindow = scene.windows.first { $0.windowLevel == .alert + 1 }!
        let revealWindow = scene.windows.last!
        let host = revealWindow.rootViewController as! UIHostingController<UnlockReveal>
        precondition(!coverWindow.isHidden && host.rootView.state.began == nil && !revealLock.revealing)
        let attempt = await begin(revealLock)
        precondition(host.rootView.state.began == nil, "Reveal started while the lock was visible")
        attempt.finish(.success(true))
        await waitUntil { !revealLock.locked }
        precondition(coverWindow.isHidden && host.rootView.state.began != nil && revealLock.revealing)
        precondition(revealWindow.isKey && !base.isKey)
        revealLock.phaseChanged(.inactive)
        precondition(revealLock.revealing && !revealLock.covered, "A temporary alert must not raise a cover")
        revealLock.phaseChanged(.background)
        precondition(!coverWindow.isHidden && revealWindow.isHidden && !revealLock.revealing)
        let nextWindow = scene.windows.last!
        let nextHost = nextWindow.rootViewController as! UIHostingController<UnlockReveal>
        precondition(nextHost.rootView.state.began == nil)
        host.rootView.finished()
        precondition(!nextWindow.isHidden && revealLock.showing, "A stale completion removed the new cover")
        let next = await begin(revealLock)
        next.finish(.success(true)); await waitUntil { !revealLock.locked }
        nextHost.rootView.finished()
        precondition(nextWindow.isHidden && !revealLock.revealing && base.isKey)
        revealLock.phaseChanged(.inactive); revealLock.phaseChanged(.active)
        precondition(!revealLock.revealing && !revealLock.showing, "An alert must not replay a finished reveal")
        revealLock.phaseChanged(.background)
        UserDefaults.standard.lockEnabled = false
        revealLock.phaseChanged(.active)
        precondition(!revealLock.showing && !revealLock.revealing && scene.windows.last!.isHidden && base.isKey)
        UserDefaults.standard.lockEnabled = true
        for present in [true, false] {
            let scene = UIWindowScene()
            UIApplication.shared.connectedScenes = [scene]
            let base = UIWindow(windowScene: scene)
            base.isHidden = false
            base.rootViewController = UIViewController()
            let parent = UIView(); parent.frame = CGRect(x: 7,y: 31,width: 388,height: 840)
            base.rootViewController!.view.addSubview(parent)
            let target = RecordRevealTarget()
            target.frame = CGRect(x: 13,y: 745,width: 362,height: 52)
            target.available = present
            parent.addSubview(target)
            var focused = false
            target.focus = { focused = true }
            UIAccessibility.isVoiceOverRunning = true
            let lock = LockController(); lock.attach()
            let overlay = scene.windows.last!
            let host = overlay.rootViewController as! UIHostingController<UnlockReveal>
            precondition(host.rootView.state.recordTarget == nil, "Do not find a target before auth")
            let attempt = await begin(lock)
            attempt.finish(.success(true)); await waitUntil { !lock.locked }
            let expected = CGRect(x: 20,y: 776,width: 362,height: 52)
            precondition(host.rootView.state.landing == (present ? expected : nil), "Convert from actual view hierarchy, not screen constants")
            if present {
                target.frame.origin.y -= 11
                precondition(host.rootView.state.landing == expected.offsetBy(dx: 0,dy: -11), "Follow current layout, not a stale frame")
                parent.isHidden = true
                precondition(host.rootView.state.landing == nil)
                parent.isHidden = false
                parent.alpha = 0
                precondition(host.rootView.state.landing == nil)
                parent.alpha = 1
                base.rootViewController!.presentedViewController = UIViewController()
                precondition(host.rootView.state.landing == nil, "Do not land behind a presented sheet")
                base.rootViewController!.presentedViewController = nil
                target.available = false
                precondition(host.rootView.state.landing == nil && host.rootView.state.lostLanding, "Navigation or recording removed the button")
                target.available = true
                target.frame.origin.y = 1000
                precondition(host.rootView.state.landing == nil, "Offscreen button is not a destination")
                target.frame.origin.y = 745
            }
            host.rootView.finished()
            await waitUntil { !lock.revealing }
            if present { await waitUntil { focused } }
            else { for _ in 0..<20 { await Task.yield() }; precondition(!focused) }
            precondition(host.rootView.state.landing == nil && host.rootView.state.recordTarget == nil && !host.rootView.state.lostLanding, "Release target on completion")
            // Background cancellation must never move focus behind the lock.
            focused = false
            lock.phaseChanged(.background)
            let next = await begin(lock)
            let interrupted = scene.windows.last!.rootViewController as! UIHostingController<UnlockReveal>
            next.finish(.success(true)); await waitUntil { !lock.locked }
            interrupted.rootView.finished()
            lock.phaseChanged(.background)
            for _ in 0..<20 { await Task.yield() }
            precondition(!focused && interrupted.rootView.state.recordTarget == nil)
            UIAccessibility.isVoiceOverRunning = false
        }
        for size in [CGSize(width: 375,height: 667), CGSize(width: 402,height: 874), CGSize(width: 874,height: 402)] {
            let rect = CGRect(origin: .zero,size: size)
            for target in [CGRect(x: 20,y: size.height-98,width: size.width-40,height: 52),
                           CGRect(x: 40,y: size.height-140,width: size.width-90,height: 92)] {
                for step in 0...120 {
                    let progress = Double(step)/120
                    let path = UnlockMotion.buttonFlow(progress: progress,landing: target,in: rect)
                    precondition(path.contains(CGPoint(x: target.midX,y: target.midY)), "Always cover the real button until takeover")
                    if progress >= 0.86 { precondition(path.boundingRect == target, "Exact final landing frame") }
                }
                let offscreen = UnlockMotion.buttonFlow(progress: 1,landing: nil,in: rect)
                precondition(!offscreen.boundingRect.intersects(rect), "Absent target must clear below the screen")
            }
        }
        print("PASS: real target discovery, nested coordinate conversion, changing layout, hidden/transparent/offscreen/sheet/navigation rejection, completion focus and interrupted-focus cancellation; exact capsule bounds and absent-target drain")
        precondition(UnlockMotion.duration == 0.64 && UnlockMotion.fade == 0.2)
        for elapsed in [-1.0, 0, 0.05, 0.1, 0.15, 0.2, 1] {
            precondition(abs(UnlockMotion.opacity(elapsed: elapsed) - max(0, min(1, 1 - elapsed / 0.2))) < 1e-12)
        }
        print("PASS: production auth lifecycle, unlock-window sequencing, cancellation, 640ms drip and stationary 200ms Reduce Motion fade")
    }
}
