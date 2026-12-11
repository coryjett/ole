@preconcurrency import WatchConnectivity
@preconcurrency import AVFoundation
import Foundation
import os
import WatchTransfer
import YogurtKit

/// Owns the phone side even while the app is opened by a background file delivery.
@MainActor final class WatchReceiver: NSObject, WCSessionDelegate {
    private weak var model: AppModel?
    nonisolated private let staging: URL
    private let inbox: WatchInbox
    private var processing = false
    private var processAgain = false
    private let log = Logger(subsystem: "so.yogurt.ios", category: "watch-transfer")

    init(model: AppModel) throws {
        self.model = model
        staging = model.library.folder.appending(path: "Watch inbox", directoryHint: .isDirectory)
        inbox = try WatchInbox(receipts: model.library.folder.appending(path: "Watch receipts", directoryHint: .isDirectory))
        try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: true,
                                               attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        super.init()
        guard WCSession.isSupported() else { return }
        WCSession.default.delegate = self
        WCSession.default.activate()
        process()
    }

    nonisolated func session(_ session: WCSession, didReceive file: WCSessionFile) {
        // The system deletes its temporary URL as soon as this delegate returns.
        guard let data = file.metadata?["recording"] as? Data,
              let recording = try? JSONDecoder().decode(WatchRecording.self, from: data),
              (try? recording.validate()) != nil else { return }
        let name = UUID().uuidString.lowercased()
        let audio = staging.appending(path: name + ".m4a"), journal = staging.appending(path: name + ".json")
        do {
            try FileManager.default.moveItem(at: file.fileURL, to: audio)
            try FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: audio.path)
            try data.write(to: journal, options: .atomic)
        } catch {
            // No receipt: the watch still owns its original and will retry.
            return
        }
        Task { @MainActor [weak self] in self?.process() }
    }

    func process() {
        if processing { processAgain = true; return }
        guard let model else { return }
        processing = true
        Task {
            defer {
                processing = false
                if processAgain { processAgain = false; process() }
            }
            let files = (try? FileManager.default.contentsOfDirectory(at: staging, includingPropertiesForKeys: nil)) ?? []
            for journal in files where journal.pathExtension == "json" {
                do {
                    let recording = try JSONDecoder().decode(WatchRecording.self, from: Data(contentsOf: journal))
                    let audio = journal.deletingPathExtension().appendingPathExtension("m4a")
                    let destination = try RecordingsFolder.make(in: model.library.folder).appending(path: recording.filename)
                    let fingerprint = "\(recording.bytes):\(recording.sha256)"
                    let receipt = try await inbox.receive(recording, file: audio, destination: destination) { [weak model] url in
                        guard let model else { throw TransferError.invalidMetadata }
                        // Size/hash alone must not acknowledge an unreadable interrupted recording.
                        let readable = try AVAudioFile(forReading: url)
                        guard readable.length > 0 else { throw TransferError.invalidMetadata }
                        let rec = LocalRecording(id: recording.id.uuidString.lowercased(),
                            title: S.meetingAt(Format.time(recording.startedAt)), startedAt: recording.startedAt,
                            endedAt: recording.endedAt, attendees: [], audioURL: url, myNotes: "", transcript: [], summary: nil)
                        try model.library.store.importWatchRecording(rec, fingerprint: fingerprint)
                    }
                    guard WCSession.default.activationState == .activated else { continue }
                    let payload = try JSONEncoder().encode(receipt)
                    WCSession.default.transferUserInfo(["receipt": payload])
                    if WCSession.default.isReachable {
                        WCSession.default.sendMessage(["receipt": payload], replyHandler: nil, errorHandler: nil)
                    }
                    try FileManager.default.removeItem(at: journal)
                    try? FileManager.default.removeItem(at: audio)
                    model.edited()
                    // This is the existing audio conversion/upload path, with no protocol changes.
                    Task { await model.sync.syncNow() }
                } catch { log.error("Watch recording remains queued: \(String(describing: error), privacy: .public)") }
            }
        }
    }
    nonisolated func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: (any Error)?) {
        Task { @MainActor [weak self] in self?.process() }
    }
    nonisolated func sessionDidBecomeInactive(_ session: WCSession) {}
    nonisolated func sessionDidDeactivate(_ session: WCSession) { session.activate() }
    nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
        Task { @MainActor [weak self] in self?.process() }
    }
}
