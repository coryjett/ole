@preconcurrency import WatchConnectivity
import SwiftUI
import WatchTransfer

@MainActor @Observable
final class WatchLink: NSObject, WCSessionDelegate {
    private(set) var revision = 0
    var notice: String?
    @ObservationIgnored let outbox: WatchOutbox
    @ObservationIgnored private var retry: Task<Void, Never>?
    init(outbox: WatchOutbox) {
        self.outbox = outbox
        super.init()
        guard WCSession.isSupported() else { notice = "This watch can't connect to iPhone."; return }
        WCSession.default.delegate = self
        WCSession.default.activate()
    }
    func refresh() {
        revision += 1
        retry?.cancel()
        do {
            try outbox.clean()
            guard WCSession.default.activationState == .activated else { return }
            let outstanding = Set(WCSession.default.outstandingFileTransfers.compactMap {
                ($0.file.metadata?["recording"] as? Data).flatMap { try? JSONDecoder().decode(WatchRecording.self, from: $0) }?.id
            })
            for entry in outbox.due(transferring: outstanding) {
                let data = try JSONEncoder().encode(entry.recording)
                try outbox.attempted(entry.id)
                WCSession.default.transferFile(outbox.audio(entry.recording), metadata: ["recording": data])
            }
            if !outbox.pending.isEmpty {
                retry = Task { [weak self] in
                    try? await Task.sleep(for: .seconds(20))
                    guard !Task.isCancelled else { return }
                    self?.refresh()
                }
            }
        } catch { notice = "Couldn't send the recording. Your audio is still on this watch." }
    }
    private func receipt(_ data: Data) {
        do {
            let receipt = try JSONDecoder().decode(WatchReceipt.self, from: data)
            try outbox.acknowledge(receipt)
            notice = nil; refresh()
        } catch { notice = "The iPhone receipt didn't match. Your audio is still on this watch." }
    }
    nonisolated func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: (any Error)?) {
        Task { @MainActor [weak self] in self?.refresh() }
    }
    nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
        Task { @MainActor [weak self] in self?.refresh() }
    }
    nonisolated func session(_ session: WCSession, didFinish fileTransfer: WCSessionFileTransfer, error: (any Error)?) {
        let data = fileTransfer.file.metadata?["recording"] as? Data
        let failed = error != nil
        Task { @MainActor [weak self] in
            guard let self else { return }
            if failed, let data, let entry = try? JSONDecoder().decode(WatchRecording.self, from: data) {
                do { try self.outbox.retry(entry.id) }
                catch { self.notice = "Your recording is waiting on this watch." }
            }
            // Success only means transport completion; wait for the iPhone's verified receipt.
            self.refresh()
        }
    }
    nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        guard let data = userInfo["receipt"] as? Data else { return }
        Task { @MainActor [weak self] in self?.receipt(data) }
    }
    nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        guard let data = message["receipt"] as? Data else { return }
        Task { @MainActor [weak self] in self?.receipt(data) }
    }
}
