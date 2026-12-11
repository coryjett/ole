import Foundation

enum RecordingLink {
    static let scheme = "yogurt"

    static func url(_ recordingID: String) -> URL {
        URL(string: "\(scheme)://recording/\(recordingID)")!
    }

    static func recordingID(in url: URL) -> String? {
        guard url.scheme == scheme, url.host == "recording", url.user == nil,
              url.password == nil, url.port == nil, url.query == nil, url.fragment == nil,
              url.pathComponents.count == 2,
              let id = UUID(uuidString: url.lastPathComponent) else { return nil }
        return id.uuidString.lowercased()
    }
}
