import ActivityKit
import os
import UIKit

private let activityLog = Logger(subsystem: "so.yogurt.ios", category: "recording-activity")

@MainActor
enum RecordingActivity {
    static let shared = RecordingActivityLifecycle(start: { id, state in
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { throw RecordingIntentError.activitiesOff }
        let activity = try Activity.request(attributes: RecordingAttributes(recordingID: id),
                                           content: content(state), pushType: nil)
        activityLog.notice("start")
        return activity.id
    }, update: { id, state in
        guard let activity = Activity<RecordingAttributes>.activities.first(where: { @Sendable in $0.id == id }) else { return }
        let began = Date.now
        await activity.update(content(state))
        // Counts and timing only: transcript words never enter device logs.
        activityLog.info("publish sample=\(state.updatedAt.timeIntervalSince1970, privacy: .public) elapsed=\(state.elapsed, privacy: .public) chars=\(state.transcript.count, privacy: .public) latency_ms=\(Date.now.timeIntervalSince(began) * 1000, privacy: .public)")
    }, end: { id in
        for activity in Activity<RecordingAttributes>.activities {
            guard id == nil || activity.id == id else { continue }
            await activity.end(nil, dismissalPolicy: .immediate)
        }
        activityLog.notice("end")
    })

    static func content(_ state: RecordingActivityState) -> ActivityContent<RecordingActivityState> {
        ActivityContent(state: state, staleDate: state.expiresAt)
    }

    static func recover() async {
        guard RecordingController.active == nil else { return }
        activityLog.notice("recover orphaned activity; no active recording")
        await shared.end()
    }
}
