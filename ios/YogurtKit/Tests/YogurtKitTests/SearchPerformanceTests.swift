import Foundation
import Testing
@testable import YogurtKit

@Suite struct SearchPerformanceTests {
    @Test(.enabled(if: ProcessInfo.processInfo.environment["MEASURE_MEETING_SEARCH"] == "1"))
    func fiveThousandMeetings() async throws {
        let url = tempStoreURL()
        defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
        let store = try Store(url: url)
        let now = Date()
        let names = ["Aster", "Cedar", "Lark", "Wren", "Reed", "Elm", "Sage", "Fern", "Birch", "Vale"]
        let spoken = String(repeating: "We reviewed the delivery schedule and discussed the next steps for our autumn collection. ", count: 16)
        var folders = Array(repeating: [String](), count: 25)
        for start in stride(from: 0, to: 5_000, by: 100) {
            var records: [[String: Any]] = []
            func add(_ entity: String, _ id: String, _ record: [String: Any]) {
                records.append(["entity": entity, "id": id, "record": record])
            }
            for i in start..<(start + 100) {
                let id = "meeting-\(i)"
                let attendees = [0, 17, 104, 251].map { offset in
                    let p = (i + offset) % 1_000
                    return ["name": "\(names[p % names.count]) Finch \(p / names.count)",
                            "email": "guest\(p)@orchard-\(p % 50).example.test"]
                }
                let title = i.isMultiple(of: 20) ? "Pricing renewal \(i)" : "Product planning \(i)"
                add("meeting", id, ["id": id, "title": title, "attendees": attendees,
                                     "startedAt": now.addingTimeInterval(Double(-i * 3600)).timeIntervalSince1970 * 1000])
                add("notes", id, ["meetingId": id, "mine": i.isMultiple(of: 4) ? "Update pricing & delivery." : "Confirm delivery.",
                                   "summary": "### Autumn collection\n- Confirm the **delivery** schedule."])
                add("segments", id, ["meetingId": id, "segments": [["startMs": 0, "endMs": 90_000, "text": spoken]]])
                folders[i % folders.count].append(id)
            }
            if start == 4_900 {
                for (i, ids) in folders.enumerated() {
                    add("folder", "f\(i)", ["id": "f\(i)", "name": "Collection \(i)", "createdAt": 0])
                    add("folderMembers", "f\(i)", ["folderId": "f\(i)", "meetingIds": ids])
                }
            }
            try store.apply(JSONDecoder().decode([Change].self, from: JSONSerialization.data(withJSONObject: records)), cursor: start + 100)
        }

        // A separate connection on an actor, as on the phone. Each key waits for its actual rows.
        actor Reader {
            let store: Store
            init(_ url: URL) throws { store = try Store(url: url) }
            func catalog() throws -> SearchCatalog { try store.searchCatalog() }
            func titles(_ q: MeetingSearch) throws -> [Meeting] { try store.searchTitles(q) }
            func page(_ q: MeetingSearch) throws -> SearchPage { try store.searchResults(q, limit: 50) }
        }
        let reader = try Reader(url)
        let clock = ContinuousClock()
        let start = clock.now
        let catalog = try await reader.catalog()
        print("First catalog: \(start.duration(to: clock.now))")
        #expect(catalog.choices(.person).count == 1_000)
        #expect(catalog.choices(.company).count == 50)
        #expect(catalog.choices(.folder).count == 25)
        let person = try #require(catalog.choices(.person).first)
        var samples: [String: [Double]] = [:]
        func record(_ label: String, _ start: ContinuousClock.Instant) {
            let duration = start.duration(to: clock.now).components
            samples[label, default: []].append(Double(duration.seconds) * 1_000 + Double(duration.attoseconds) / 1e15)
        }
        for _ in 0..<25 {
            for word in ["Aster", "orchard", "Collection", "pricing", "不存在"] {
                for end in word.indices {
                    let prefix = String(word[...end])
                    let query = MeetingSearch(text: prefix)
                    let start = clock.now
                    for kind in SearchEntity.Kind.allCases { _ = catalog.choices(kind, matching: prefix, limit: 6) }
                    _ = try await reader.titles(query)
                    record("Keystroke to entity and title rows", start)
                }
            }
            let sheet = clock.now
            _ = catalog.choices(.person, matching: "Finch 99")
            record("Person sheet, 1,000 labels", sheet)
            for text in ["delivery", "pricing", "Aster", "不存在"] {
                let start = clock.now
                let page = try await reader.page(MeetingSearch(text: text))
                record("Submit " + text, start)
                if text == "delivery" { #expect(page.total == 5_000 && page.rows.count == 50) }
            }
            var filtered = MeetingSearch(text: "delivery")
            filtered.toggle(person)
            filtered.period = .week
            let start = clock.now
            let page = try await reader.page(filtered)
            record("Submit person + week + text", start)
            #expect(page.total > 0 && page.rows.count == page.total)
        }
        for (label, values) in samples.sorted(by: { $0.key < $1.key }) {
            let sorted = values.sorted()
            func percentile(_ p: Double) -> Double { sorted[Int(ceil(p * Double(sorted.count))) - 1] }
            print("\(label) (n=\(values.count)): p50 \(percentile(0.5).formatted()) ms, p95 \(percentile(0.95).formatted()) ms")
        }
    }
}
