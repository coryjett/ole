import Foundation
import Testing
@testable import YogurtKit

@Test func watchImportCommitsOneRecordingAndRemembersItAfterDeletion() throws {
    let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let database = folder.appending(path: "test.sqlite")
    let store = try Store(url: database)
    let id = UUID().uuidString.lowercased()
    let rec = LocalRecording(id: id, title: "Watch recording", startedAt: Date(timeIntervalSince1970: 10),
        endedAt: Date(timeIntervalSince1970: 20), attendees: [], audioURL: folder.appending(path: "audio.m4a"),
        myNotes: "", transcript: [], summary: nil)
    try store.importWatchRecording(rec, fingerprint: "20:verified-hash")
    try store.importWatchRecording(rec, fingerprint: "20:verified-hash")
    #expect(store.localRecordings().count == 1)
    #expect(store.localRecordings().first?.source == .watch)
    #expect(try store.localRecording(id)?.source == .watch)
    #expect(try store.db.query("SELECT json_extract(data, '$.source') FROM local_recordings WHERE id = ?", [.text(id)]).first?.first?.string == "watch")
    #expect(store.awaitsFirstUpload(id))
    // Simulate a crash after the store transaction but before the external receipt journal.
    let reopened = try Store(url: database)
    try reopened.importWatchRecording(rec, fingerprint: "20:verified-hash")
    #expect(reopened.localRecordings().count == 1)
    // A recording from before source was stored is identified by its receipt.
    try reopened.db.run("UPDATE local_recordings SET data = json_remove(data, '$.source') WHERE id = ?", [.text(id)])
    #expect(reopened.localRecordings().first?.source == .watch)
    #expect(try reopened.localRecording(id)?.source == .watch)
    try reopened.markUploaded(id)
    #expect(try reopened.localRecording(id)?.source == .watch)
    try reopened.db.run("DELETE FROM local_recordings WHERE id = ?", [.text(id)])
    try reopened.db.run("DELETE FROM meetings WHERE id = ?", [.text(id)])
    try reopened.importWatchRecording(rec, fingerprint: "20:verified-hash")
    #expect(reopened.localRecordings().isEmpty)
    #expect(reopened.meeting(id) == nil)
    #expect(throws: DatabaseError.self) { try reopened.importWatchRecording(rec, fingerprint: "changed") }
}
