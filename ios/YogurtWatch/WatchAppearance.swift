import SwiftUI

enum WatchAppearance {
    // The iPhone Theme's brand purple, with white on the recording control.
    static let accent = Color(red: 111 / 255, green: 0, blue: 1)
    static let signal = Color(red: 220 / 255, green: 194 / 255, blue: 1)
    // A darker yellow keeps waiting distinct from the lighter green in grayscale.
    static let waiting = Color(red: 173 / 255, green: 145 / 255, blue: 0 / 255)
    // The iPhone dark-theme live status colour.
    static let synced = Color(red: 174 / 255, green: 212 / 255, blue: 181 / 255)
    // The iPhone dark-theme recording status colour.
    static let recording = Color(red: 240 / 255, green: 152 / 255, blue: 165 / 255)
}

struct WatchMark: View {
    var color = WatchAppearance.accent

    var body: some View {
        Image("WatchMark")
            .resizable()
            .renderingMode(.template)
            .scaledToFit()
            .foregroundStyle(color)
            .accessibilityHidden(true)
    }
}

