import SwiftUI
import WatchKit
import WatchConnectivity
import WatchTransfer

@main struct YogurtWatchApp: App {
    @WKApplicationDelegateAdaptor(WatchBackground.self) private var background
    @State private var model: WatchModel? = try? WatchModel()
    @State private var failure = false
    var body: some Scene {
        WindowGroup {
            Group {
                if let model { WatchHome(model: model) }
                else if failure {
                    VStack { Text("Couldn't open your recordings.").multilineTextAlignment(.center); Button("Try again") { open() } }.padding()
                } else { ProgressView().task { open() } }
            }
        }
    }
    private func open() {
        do { model = try WatchModel(); failure = false }
        catch { failure = true }
    }
}

@MainActor @Observable final class WatchModel {
    let recorder: WatchRecorder
    let link: WatchLink
    init() throws {
        let folder = URL.applicationSupportDirectory.appending(path: "Recordings", directoryHint: .isDirectory)
        let outbox = try WatchOutbox(folder: folder)
        recorder = WatchRecorder(outbox: outbox)
        link = WatchLink(outbox: outbox)
        recorder.changed = { [weak link] in link?.refresh() }
    }
}

struct WatchHome: View {
    let model: WatchModel
    @Environment(\.scenePhase) private var phase
    @Environment(\.isLuminanceReduced) private var dimmed
    @State private var outbox = false
    private var recorder: WatchRecorder { model.recorder }
    var body: some View {
        NavigationStack {
            WatchRecorderContent(recorder: recorder, action: recorder.action)
                .background { WatchRecorderBackground(recording: recorder.screen.isSession, dimmed: dimmed).ignoresSafeArea() }
                .toolbar {
                    if !recorder.screen.isSession {
                        ToolbarItem(placement: .topBarTrailing) {
                            Button { outbox = true } label: { Image(systemName: "tray") }.accessibilityLabel("Recordings to send")
                        }
                    }
                }
                .sheet(isPresented: $outbox) { WatchOutboxView(link: model.link) }
                .alert("Recording", isPresented: Binding(get: { recorder.notice != nil }, set: { if !$0 { recorder.notice = nil } })) {
                    if recorder.needsRecovery { Button("Retry saving") { recorder.recover() } }
                    Button("OK", role: .cancel) { recorder.notice = nil }
                } message: { Text(recorder.notice ?? "") }
        }
        .onChange(of: phase) { _, value in
            if value == .active { model.link.refresh() }
        }
    }
}

struct WatchOutboxView: View {
    let link: WatchLink
    var body: some View {
        let _ = link.revision
        let pending = link.outbox.pending, recent = link.outbox.recent()
        NavigationStack {
            List {
                if pending.isEmpty && recent.isEmpty { Text("Everything has been sent to iPhone.").foregroundStyle(.secondary) }
                ForEach(pending) { entry in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(entry.recording.startedAt, format: .dateTime.hour().minute())
                        Text("Waiting for iPhone").font(.caption).foregroundStyle(.secondary)
                    }
                }
                ForEach(recent) { receipt in
                    Text("Sent to iPhone · \(receipt.receivedAt.formatted(date: .omitted, time: .shortened))")
                        .font(.caption).foregroundStyle(.secondary)
                }
                if let notice = link.notice { Text(notice).font(.caption) }
                if !pending.isEmpty { Button("Try again") { link.refresh() } }
            }
            .navigationTitle("Recordings")
        }
    }
}


/// Background WatchConnectivity delivery must finish before releasing the system's task.
@MainActor final class WatchBackground: NSObject, WKApplicationDelegate {
    func handle(_ backgroundTasks: Set<WKRefreshBackgroundTask>) {
        for task in backgroundTasks {
            guard let connectivity = task as? WKWatchConnectivityRefreshBackgroundTask else {
                task.setTaskCompletedWithSnapshot(false)
                continue
            }
            Task { @MainActor in
                for _ in 0..<25 {
                    try? await Task.sleep(for: .seconds(1))
                    if WCSession.default.activationState == .activated && !WCSession.default.hasContentPending { break }
                }
                connectivity.setTaskCompletedWithSnapshot(false)
            }
        }
    }
}
