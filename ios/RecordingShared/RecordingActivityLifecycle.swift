import Foundation

/// Serializes lifecycle operations so a delayed update cannot overtake Stop.
@MainActor
final class RecordingActivityLifecycle {
    private let startActivity: (String, RecordingActivityState) throws -> String
    private let updateActivity: (String, RecordingActivityState) async -> Void
    private let endActivity: (String?) async -> Void
    private var queue: Task<Void, Error>?
    private(set) var recordingID: String?
    private var activityID: String?

    init(start: @escaping (String, RecordingActivityState) throws -> String,
         update: @escaping (String, RecordingActivityState) async -> Void,
         end: @escaping (String?) async -> Void) {
        startActivity = start; updateActivity = update; endActivity = end
    }

    func begin(_ id: String, state: RecordingActivityState) async throws {
        try await enqueue {
            guard self.recordingID != id else { return }
            await self.endActivity(nil)
            self.recordingID = nil
            self.activityID = nil
            let activity = try self.startActivity(id, state)
            self.activityID = activity
            self.recordingID = id
        }
    }

    func refresh(_ id: String, state: RecordingActivityState) async {
        guard recordingID == id else { return }
        try? await enqueue {
            guard self.recordingID == id, let activity = self.activityID else { return }
            await self.updateActivity(activity, state)
        }
    }

    /// nil also clears orphaned activities after a process death; a stale button can't end a newer recording.
    func end(_ id: String? = nil) async {
        try? await enqueue {
            guard id == nil || self.recordingID == id else { return }
            await self.endActivity(self.activityID)
            self.activityID = nil
            self.recordingID = nil
        }
    }

    private func enqueue(_ operation: @escaping @MainActor () async throws -> Void) async throws {
        let previous = queue
        let next = Task {
            _ = try? await previous?.value
            try await operation()
        }
        queue = next
        try await next.value
    }
}
