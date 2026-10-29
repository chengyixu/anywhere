import Foundation
import Observation

public extension ContextItem {
    var isOriginalTimeUnknown: Bool { metadata["occurrenceTime"]?.stringValue == "unknown" }
    var timeLabel: String { isOriginalTimeUnknown ? "Imported / observed" : "Occurred" }
    var displayTime: String { isOriginalTimeUnknown ? "\(occurredAt) · imported / observed; original time unknown" : occurredAt }
}

@MainActor @Observable public final class ContextSearch {
    public private(set) var result: SearchResult?
    public private(set) var originals: [ContextItem] = []
    public private(set) var error: String?
    public private(set) var isSearching = false
    public private(set) var isFetching = false
    private let api: AnywhereAPI
    private var queryGeneration = UUID()
    private var fetchGeneration = UUID()
    public init(api: AnywhereAPI) { self.api = api }
    public func clear() {
        queryGeneration = UUID()
        result = nil
        isSearching = false
        error = nil
    }
    public func search(text: String, projectID: String?, mode: String) async {
        let generation = UUID()
        queryGeneration = generation
        result = nil
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { isSearching = false; return }
        isSearching = true
        error = nil
        do {
            let value = try await api.search(SearchQuery(query: text, projectId: projectID, limit: 12, mode: mode))
            guard generation == queryGeneration else { return }
            result = value
        } catch { if generation == queryGeneration { self.error = error.localizedDescription } }
        if generation == queryGeneration { isSearching = false }
    }
    public func fetch(_ item: ContextItem) async {
        let generation = UUID()
        fetchGeneration = generation
        originals = []
        isFetching = true
        error = nil
        do {
            let values = try await api.context(id: item.id)
            guard generation == fetchGeneration else { return }
            originals = values
        } catch { if generation == fetchGeneration { self.error = error.localizedDescription } }
        if generation == fetchGeneration { isFetching = false }
    }
}
