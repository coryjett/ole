import Foundation
import Testing
@testable import WatchTransfer

private func fixture() throws -> (URL, WatchOutbox, WatchRecording) {
    let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    let queue = try WatchOutbox(folder: folder)
    let id = UUID(), data = Data("synthetic audio".utf8)
    let file = folder.appending(path: id.uuidString.lowercased() + ".m4a")
    try data.write(to: file)
    let hash = try WatchRecording.fingerprint(file)
    let recording = try WatchRecording(id: id, startedAt: Date(timeIntervalSince1970: 100), endedAt: Date(timeIntervalSince1970: 110), duration: 10, bytes: hash.bytes, sha256: hash.sha256)
    try queue.enqueue(recording)
    return (folder, queue, recording)
}
@Test func onlyMatchingReceiptDeletesAudio() throws {
    let (folder, queue, recording) = try fixture(); defer { try? FileManager.default.removeItem(at: folder) }
    try queue.attempted(recording.id)
    #expect(FileManager.default.fileExists(atPath: queue.audio(recording).path))
    let mismatch = try WatchRecording(id: recording.id, startedAt: recording.startedAt, endedAt: recording.endedAt, duration: 10, bytes: recording.bytes + 1, sha256: recording.sha256)
    #expect(throws: TransferError.self) { try queue.acknowledge(WatchReceipt(recording: mismatch)) }
    #expect(FileManager.default.fileExists(atPath: queue.audio(recording).path))
    let restored = try WatchOutbox(folder: folder)
    #expect(restored.pending.count == 1)
    #expect(restored.contains(recording.id))
    try restored.acknowledge(WatchReceipt(recording: recording))
    #expect(!FileManager.default.fileExists(atPath: queue.audio(recording).path))
    #expect(try WatchOutbox(folder: folder).pending.isEmpty)
    #expect(try WatchOutbox(folder: folder).contains(recording.id))
}
@Test func interruptedAndUnacknowledgedTransfersRetry() throws {
    let (folder, queue, recording) = try fixture(); defer { try? FileManager.default.removeItem(at: folder) }
    let now = Date()
    try queue.attempted(recording.id, at: now)
    #expect(queue.due(at: now).isEmpty)
    let restarted = try WatchOutbox(folder: folder)
    #expect(restarted.due(at: now.addingTimeInterval(61)).count == 1)
    #expect(restarted.due(at: now.addingTimeInterval(61), transferring: [recording.id]).isEmpty)
    try restarted.retry(recording.id, at: now)
    #expect(restarted.due(at: now.addingTimeInterval(16)).count == 1)
    #expect(FileManager.default.fileExists(atPath: queue.audio(recording).path))
}
@Test @MainActor func duplicateIsNotImportedAgainEvenAfterPhoneDeletion() async throws {
    let (folder, queue, recording) = try fixture(); defer { try? FileManager.default.removeItem(at: folder) }
    let receipts = folder.appending(path: "receipts"), destination = folder.appending(path: "phone/audio.m4a")
    var imports = 0
    let inbox = try WatchInbox(receipts: receipts)
    let receipt = try await inbox.receive(recording, file: queue.audio(recording), destination: destination) { _ in imports += 1 }
    try FileManager.default.removeItem(at: destination)
    let retry = try await WatchInbox(receipts: receipts).receive(recording, file: queue.audio(recording), destination: destination) { _ in imports += 1 }
    #expect(imports == 1); #expect(receipt == retry)
    #expect(!FileManager.default.fileExists(atPath: destination.path))
}
@Test @MainActor func invalidBytesAndFailedCommitNeverProduceReceipt() async throws {
    let (folder, queue, recording) = try fixture(); defer { try? FileManager.default.removeItem(at: folder) }
    let inbox = try WatchInbox(receipts: folder.appending(path: "receipts"))
    let corrupt = folder.appending(path: "corrupt"); try Data("wrong".utf8).write(to: corrupt)
    await #expect(throws: TransferError.self) { try await inbox.receive(recording, file: corrupt, destination: folder.appending(path: "phone/audio")) { _ in Issue.record("must not import") } }
    await #expect(throws: TransferError.self) { try await inbox.receive(recording, file: queue.audio(recording), destination: folder.appending(path: "phone/audio")) { _ in throw TransferError.mismatch } }
    #expect(try FileManager.default.contentsOfDirectory(atPath: folder.appending(path: "receipts").path).isEmpty)
    #expect(FileManager.default.fileExists(atPath: queue.audio(recording).path))
}
@Test func recentIsTextOnlyLimitedAndExpires() throws {
    let (folder, queue, recording) = try fixture(); defer { try? FileManager.default.removeItem(at: folder) }
    let now = Date()
    try queue.acknowledge(WatchReceipt(recording: recording, receivedAt: now), now: now)
    for i in 1...6 {
        let id = UUID(), file = folder.appending(path: id.uuidString.lowercased() + ".m4a")
        try Data("other audio".utf8).write(to: file)
        let hash = try WatchRecording.fingerprint(file)
        let rec = try WatchRecording(id: id, startedAt: now, endedAt: now.addingTimeInterval(1), duration: 1, bytes: hash.bytes, sha256: hash.sha256)
        try queue.enqueue(rec); try queue.acknowledge(WatchReceipt(recording: rec, receivedAt: now.addingTimeInterval(Double(i))), now: now)
    }
    #expect(queue.recent(at: now).count == 5)
    try queue.clean(now: now.addingTimeInterval(86_407))
    #expect(try WatchOutbox(folder: folder).recent().isEmpty)
    #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).filter { $0.hasSuffix("m4a") }.isEmpty)
}
