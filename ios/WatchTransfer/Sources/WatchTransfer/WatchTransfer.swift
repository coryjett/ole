import Foundation
import CryptoKit

public enum TransferError: Error { case invalidMetadata, mismatch, conflictingRecording }

public struct WatchRecording: Codable, Sendable, Equatable, Identifiable {
    public let id: UUID
    public let startedAt: Date
    public let endedAt: Date
    public let duration: TimeInterval
    public let bytes: Int64
    public let sha256: String
    public var filename: String { id.uuidString.lowercased() + ".m4a" }

    public init(id: UUID, startedAt: Date, endedAt: Date, duration: TimeInterval, bytes: Int64, sha256: String) throws {
        self.id = id; self.startedAt = startedAt; self.endedAt = endedAt
        self.duration = duration; self.bytes = bytes; self.sha256 = sha256
        try validate()
    }
    public func validate() throws {
        guard startedAt.timeIntervalSince1970.isFinite, endedAt.timeIntervalSince1970.isFinite,
              endedAt >= startedAt, duration.isFinite, duration > 0, bytes > 0, bytes <= 512 * 1024 * 1024,
              sha256.count == 64, sha256.allSatisfy({ "0123456789abcdef".contains($0) }) else { throw TransferError.invalidMetadata }
    }
    public static func fingerprint(_ url: URL) throws -> (bytes: Int64, sha256: String) {
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        var hash = SHA256(), bytes: Int64 = 0
        while let data = try file.read(upToCount: 128 * 1024), !data.isEmpty {
            bytes += Int64(data.count)
            guard bytes <= 512 * 1024 * 1024 else { throw TransferError.invalidMetadata }
            hash.update(data: data)
        }
        return (bytes, hash.finalize().map { String(format: "%02x", $0) }.joined())
    }
    public func verify(_ url: URL) throws {
        try validate()
        let actual = try Self.fingerprint(url)
        guard actual.bytes == bytes, actual.sha256 == sha256 else { throw TransferError.mismatch }
    }
}

public struct WatchReceipt: Codable, Sendable, Equatable, Identifiable {
    public let recording: WatchRecording
    public let receivedAt: Date
    public var id: UUID { recording.id }
    public init(recording: WatchRecording, receivedAt: Date = .now) { self.recording = recording; self.receivedAt = receivedAt }
}

/// One serialized owner per process. Transport completion never removes a file.
public final class WatchOutbox {
    public struct Entry: Codable, Sendable, Identifiable {
        public let recording: WatchRecording
        public var retryAt: Date?
        public var receipt: WatchReceipt?
        public var id: UUID { recording.id }
    }
    private struct State: Codable { var entries: [Entry] = []; var recent: [WatchReceipt] = [] }
    public let folder: URL
    private let manifest: URL
    private var state: State
    public var pending: [Entry] { state.entries.filter { $0.receipt == nil } }
    public func contains(_ id: UUID) -> Bool {
        state.entries.contains { $0.id == id } || state.recent.contains { $0.id == id }
    }
    public func audio(_ recording: WatchRecording) -> URL { folder.appending(path: recording.filename) }

    public init(folder: URL) throws {
        self.folder = folder; manifest = folder.appending(path: "outbox.json")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        state = FileManager.default.fileExists(atPath: manifest.path) ? try JSONDecoder().decode(State.self, from: Data(contentsOf: manifest)) : State()
        // A corrupt manifest is never replaced with an empty queue.
        for entry in state.entries { try entry.recording.validate() }
        try clean()
    }
    private func save(_ next: State) throws {
        try JSONEncoder().encode(next).write(to: manifest, options: .atomic)
        state = next
    }
    public func enqueue(_ recording: WatchRecording) throws {
        try recording.verify(audio(recording))
        if let entry = state.entries.first(where: { $0.id == recording.id }) {
            guard entry.recording == recording else { throw TransferError.conflictingRecording }
            return
        }
        var next = state
        next.entries.append(Entry(recording: recording))
        try save(next)
    }
    public func due(at now: Date = .now, transferring: Set<UUID> = []) -> [Entry] {
        pending.filter { !transferring.contains($0.id) && ($0.retryAt ?? .distantPast) <= now }
    }
    public func attempted(_ id: UUID, at now: Date = .now) throws {
        var next = state
        if let index = next.entries.firstIndex(where: { $0.id == id }) { next.entries[index].retryAt = now.addingTimeInterval(60) }
        try save(next)
    }
    public func retry(_ id: UUID, at now: Date = .now) throws {
        var next = state
        if let index = next.entries.firstIndex(where: { $0.id == id }) { next.entries[index].retryAt = now.addingTimeInterval(15) }
        try save(next)
    }
    public func acknowledge(_ receipt: WatchReceipt, now: Date = .now) throws {
        guard receipt.receivedAt.timeIntervalSince1970.isFinite else { throw TransferError.invalidMetadata }
        guard let index = state.entries.firstIndex(where: { $0.id == receipt.id }) else { return }
        guard state.entries[index].recording == receipt.recording else { throw TransferError.mismatch }
        var next = state
        next.entries[index].receipt = receipt
        try save(next) // Receipt is durable before any audio deletion.
        try clean(now: now)
    }
    public func recent(at now: Date = .now) -> [WatchReceipt] {
        Array(state.recent.filter { now.timeIntervalSince($0.receivedAt) < 86_400 }.sorted { $0.receivedAt > $1.receivedAt }.prefix(5))
    }
    public func clean(now: Date = .now) throws {
        var next = state
        for entry in state.entries {
            guard let receipt = entry.receipt else { continue }
            let file = audio(entry.recording)
            if FileManager.default.fileExists(atPath: file.path) { try FileManager.default.removeItem(at: file) }
            next.entries.removeAll { $0.id == entry.id }
            next.recent.removeAll { $0.id == entry.id }
            next.recent.append(receipt)
        }
        next.recent = Array(next.recent.filter { now.timeIntervalSince($0.receivedAt) < 86_400 }.sorted { $0.receivedAt > $1.receivedAt }.prefix(5))
        try save(next)
    }
}

/// Durable deduplication survives later deletion of the meeting or its audio on the phone.
public actor WatchInbox {
    private let receipts: URL
    public init(receipts: URL) throws {
        self.receipts = receipts
        try FileManager.default.createDirectory(at: receipts, withIntermediateDirectories: true)
    }
    public func receive(_ recording: WatchRecording, file: URL, destination: URL,
                        commit: @MainActor @Sendable (URL) throws -> Void) async throws -> WatchReceipt {
        try recording.verify(file)
        let journal = receipts.appending(path: recording.id.uuidString.lowercased() + ".json")
        if FileManager.default.fileExists(atPath: journal.path) {
            let receipt = try JSONDecoder().decode(WatchReceipt.self, from: Data(contentsOf: journal))
            guard receipt.recording == recording else { throw TransferError.conflictingRecording }
            return receipt
        }
        try FileManager.default.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
        if FileManager.default.fileExists(atPath: destination.path) { try recording.verify(destination) }
        else {
            let temporary = destination.deletingLastPathComponent().appending(path: UUID().uuidString + ".incoming")
            defer { try? FileManager.default.removeItem(at: temporary) }
            try FileManager.default.copyItem(at: file, to: temporary)
            try FileManager.default.moveItem(at: temporary, to: destination)
        }
        // The phone's commit must itself be idempotent by UUID for a crash before writing the receipt.
        try await commit(destination)
        let receipt = WatchReceipt(recording: recording)
        try JSONEncoder().encode(receipt).write(to: journal, options: .atomic)
        return receipt
    }
}
