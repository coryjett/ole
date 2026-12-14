import SwiftUI
import YogurtKit

enum SearchFilter: String, CaseIterable, Identifiable {
    case with, company, folder, date, scope = "in", sort
    var id: Self { self }
    var label: String {
        switch self {
        case .with: S.withFilter
        case .company: S.company
        case .folder: S.folder
        case .date: S.date
        case .scope: S.inFilter
        case .sort: S.sort
        }
    }
    var kind: SearchEntity.Kind? {
        switch self { case .with: .person; case .company: .company; case .folder: .folder; default: nil }
    }

    func active(_ query: MeetingSearch) -> Bool {
        switch self {
        case .with, .company, .folder: query.tokens.contains { $0.kind == kind }
        case .date: query.period != .any
        case .scope: query.scope != .all
        case .sort: query.sort != .best
        }
    }

    func chip(_ query: MeetingSearch) -> String {
        switch self {
        case .date where active(query): query.period.label
        case .scope where active(query): query.scope.fieldLabel
        case .sort where active(query): query.sort.label
        default: label
        }
    }
}

struct SearchFilterSheet: View {
    let filter: SearchFilter
    let catalog: SearchCatalog
    let apply: (MeetingSearch) -> Void
    @State private var draft: MeetingSearch
    @State private var find = ""
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize

    init(filter: SearchFilter, catalog: SearchCatalog, query: MeetingSearch, apply: @escaping (MeetingSearch) -> Void) {
        self.filter = filter
        self.catalog = catalog
        self.apply = apply
        _draft = State(initialValue: query)
    }

    var body: some View {
        NavigationStack {
            Group {
                if let kind = filter.kind {
                    let choices = catalog.choices(kind, matching: find)
                    List {
                        if find.isEmpty {
                            choice(allLabel(kind), selected: !draft.tokens.contains { $0.kind == kind }) {
                                $0.tokens.removeAll { $0.kind == kind }
                            }
                        }
                        ForEach(choices) { entity in
                            let count = S.meetingCount(entity.count)
                            let showKey = kind == .company || (kind == .person && entity.key.contains("@") && entity.key != entity.name)
                            let detail = showKey ? S.sourceAt(entity.key, count) : count
                            choice(entity.name, detail: detail, selected: draft.tokens.contains { $0.id == entity.id }) {
                                $0.toggle(entity)
                            }
                        }
                        if choices.isEmpty && !find.isEmpty { Text(S.noResults(find)).foregroundStyle(Theme.muted) }
                    }
                    .searchable(text: $find, placement: .navigationBarDrawer(displayMode: .always), prompt: kind.searchPrompt)
                } else {
                    List {
                        switch filter {
                        case .date:
                            ForEach(MeetingSearch.Period.allCases, id: \.self) { period in
                                choice(period.label, selected: draft.period == period) { $0.period = period }
                            }
                        case .scope:
                            ForEach(MeetingSearch.Scope.allCases, id: \.self) { scope in
                                choice(scope.label, selected: draft.scope == scope) { $0.scope = scope }
                            }
                        case .sort:
                            ForEach(MeetingSearch.Sort.allCases, id: \.self) { sort in
                                choice(sort.label, selected: draft.sort == sort) { $0.sort = sort }
                            }
                        default: EmptyView()
                        }
                    }
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(Theme.bg)
            .navigationTitle(filter.label)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if filter.kind != nil {
                    ToolbarItem(placement: .cancellationAction) { Button(S.cancel) { dismiss() } }
                    ToolbarItem(placement: .confirmationAction) { Button(S.apply) { apply(draft); dismiss() } }
                }
            }
        }
        .tint(Theme.accent)
        .presentationDetents(filter.kind == nil ? [.medium, .large] : [.large])
        .presentationDragIndicator(.visible)
    }

    private func allLabel(_ kind: SearchEntity.Kind) -> String {
        switch kind { case .person: S.anyone; case .company: S.anyCompany; case .folder: S.anyFolder }
    }

    private func choice(_ title: String, detail: String? = nil, selected: Bool, change: @escaping (inout MeetingSearch) -> Void) -> some View {
        let mark = filter.kind == nil ? "circle" : "square"
        return Button {
            var next = draft
            change(&next)
            if filter.kind == nil {
                apply(next)
                dismiss()
            } else { draft = next }
        } label: {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(title).font(.body).foregroundStyle(Theme.ink)
                    if let detail { Text(detail).font(.footnote).foregroundStyle(Theme.muted) }
                }
                .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
                .multilineTextAlignment(.leading)
                Spacer(minLength: 8)
                Image(systemName: selected ? "checkmark.\(mark).fill" : mark)
                    .foregroundStyle(selected ? Theme.accent : Theme.muted).fixedSize().accessibilityHidden(true)
            }
            .frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
