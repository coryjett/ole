import SwiftUI
import YogurtKit

struct SearchResultsView: View {
    let query: MeetingSearch
    let hasMeetings: Bool
    let open: (String) -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var rows: [SearchResult] = []
    @State private var total: Int?
    @State private var failed = false

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if let total {
                    if total > 0 || query.scope != .all {
                        let count = S.meetingCount(total)
                        Text(query.scope == .all ? count : S.sourceAt(count, query.scope.label))
                            .font(.footnote).foregroundStyle(Theme.muted)
                            .padding(.top, 14).padding(.bottom, 4)
                            .accessibilityAddTraits(.isHeader)
                    }
                    if total == 0 {
                        let emptyHint = hasMeetings ? S.noFilteredMeetings : S.emptyTitle
                        Text(query.words.isEmpty ? emptyHint : S.noResults(query.words))
                            .font(.subheadline).foregroundStyle(Theme.muted)
                            .multilineTextAlignment(.center).padding(.top, 24).frame(maxWidth: .infinity)
                    }
                    ForEach(rows) { match in
                        Button { open(match.id) } label: { row(match) }
                            .buttonStyle(RowButtonStyle())
                            .padding(.horizontal, -8)
                    }
                }
                if failed { Text(S.storeFailed).foregroundStyle(Theme.muted) }
                else if total == nil || rows.count < (total ?? 0) {
                    ProgressView().frame(maxWidth: .infinity).task(id: rows.count) {
                        do {
                            let page = try await model.reader.results(query, offset: rows.count)
                            guard !Task.isCancelled else { return }
                            rows.append(contentsOf: page.rows)
                            total = page.total
                        } catch {
                            if !Task.isCancelled { failed = true }
                        }
                    }
                }
            }.padding(.horizontal, 20)
        }
        .scrollDismissesKeyboard(.immediately)
    }

    private func row(_ match: SearchResult) -> some View {
        let meeting = match.meeting
        let arrangement = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
                                                      : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
        return VStack(alignment: .leading, spacing: 4) {
            arrangement {
                Text(meeting.title.isEmpty ? S.personalNotes : meeting.title)
                    .font(.body.weight(.medium)).foregroundStyle(Theme.ink)
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                    .accessibilityValue(match.hit?.field == .title ? S.foundInTitle : "")
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(Format.day(meeting.startedAt))
                    .font(.footnote).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
                    .layoutPriority(1)
            }
            if let hit = match.hit, hit.field != .title {
                Text(hit.foundInLabel).font(.caption.weight(.medium)).foregroundStyle(Theme.muted)
                hit.highlightedText.font(.subheadline).foregroundStyle(Theme.written).lineLimit(1)
            } else if !meeting.attendees.isEmpty {
                Text(Format.people(meeting.attendees)).font(.subheadline).foregroundStyle(Theme.written).lineLimit(1)
            }
        }
        .padding(.vertical, 11).padding(.horizontal, 8)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

private extension SearchHit {
    var highlightedText: Text {
        var s = AttributedString(snippet)
        for r in highlights {
            guard let lower = AttributedString.Index(r.lowerBound, within: s),
                  let upper = AttributedString.Index(r.upperBound, within: s) else { continue }
            s[lower..<upper].font = .subheadline.weight(.semibold)
            s[lower..<upper].foregroundColor = Theme.ink
        }
        return Text(s)
    }

    var foundInLabel: String {
        switch field {
        case .title: S.foundInTitle
        case .attendees: S.attendees
        case .mine: S.foundInMine
        case .summary: S.foundInSummary
        case .transcript: S.foundInTranscript
        }
    }
}
