import SwiftUI
import AnywhereCore

struct SearchView: View {
    @State private var search: ContextSearch
    @State private var query = ""
    @State private var mode = "hybrid"
    @State private var selected: ContextItem?
    init(api: AnywhereAPI) {
        _search = State(initialValue: ContextSearch(api: api))
    }
    var body: some View {
        NavigationStack {
            List {
                Section("Search memory") {
                    Picker("Method", selection: $mode) {
                        Text("Hybrid").tag("hybrid")
                        Text("Keyword").tag("lexical")
                        Text("Semantic").tag("semantic")
                    }
                    Button("Search context") { performSearch() }
                        .disabled(query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || search.isSearching)
                }
                if search.isSearching { ProgressView("Searching authorized context") }
                if let error = search.error { ErrorNotice(text: error) }
                if let result = search.result {
                    Section {
                        if let notice = result.notice { Label(notice, systemImage: "info.circle").font(.callout) }
                        LabeledContent("Semantic retrieval", value: result.semantic.replacingOccurrences(of: "_", with: " "))
                        if result.hits.isEmpty { ContentUnavailableView.search(text: query) }
                    }
                    ForEach(result.hits, id: \.item.id) { hit in
                        Button { selected = hit.item } label: {
                            VStack(alignment: .leading, spacing: 8) {
                                Text(hit.item.text).lineLimit(5).foregroundStyle(.primary)
                                Text("\(hit.item.role.capitalized) · \(hit.item.displayTime)").font(.caption).foregroundStyle(.secondary)
                                Text("Source \(hit.item.sourceId ?? "unknown") · Archive \(hit.item.archiveId)").font(.caption2).foregroundStyle(.secondary)
                                Text(hit.methods.joined(separator: " · ")).font(.caption2).foregroundStyle(.secondary)
                                if hit.item.cut { Label("Original content is truncated", systemImage: "scissors").font(.caption).foregroundStyle(.secondary) }
                            }.padding(.vertical, 4)
                        }
                    }
                } else if !search.isSearching {
                    ContentUnavailableView("Recall the original", systemImage: "text.magnifyingglass", description: Text("Search all of your memory. Open a result to inspect its original context and provenance."))
                }
            }
            .navigationTitle("Search")
            .searchable(text: $query, prompt: "Find a message, idea, or decision")
            .onSubmit(of: .search) { performSearch() }
            .onChange(of: mode) { _, _ in search.clear() }
            .sheet(isPresented: Binding(get: { selected != nil }, set: { if !$0 { selected = nil } })) {
                if let selected { OriginalContextView(item: selected, search: search) }
            }
        }
    }
    private func performSearch() {
        Task { await search.search(text: query, mode: mode) }
    }
}

struct OriginalContextView: View {
    let item: ContextItem
    @Bindable var search: ContextSearch
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        NavigationStack {
            List {
                Section("Selected evidence") { EvidenceView(item: item) }
                Section("Original and neighboring context") {
                    if search.isFetching { ProgressView("Fetching original context") }
                    if let error = search.error { ErrorNotice(text: error) }
                    if !search.isFetching && search.originals.isEmpty { Text("Original context is unavailable.").foregroundStyle(.secondary) }
                    ForEach(search.originals, id: \.id) { original in EvidenceView(item: original) }
                }
            }
            .navigationTitle("Original context")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .task(id: item.id) { await search.fetch(item) }
        }
    }
}

struct EvidenceView: View {
    let item: ContextItem
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(item.role.capitalized).font(.caption.bold()).foregroundStyle(.secondary)
            Text(item.text).textSelection(.enabled)
            if item.cut { Label("Truncated at source", systemImage: "scissors").font(.caption) }
            DisclosureGroup("Provenance") {
                LabeledContent("Thread", value: item.threadId)
                LabeledContent("Source", value: item.sourceId ?? "Unknown")
                LabeledContent("Native session", value: item.nativeSessionId)
                LabeledContent("Archive", value: item.archiveId)
                LabeledContent("Context ID", value: item.id)
                LabeledContent(item.timeLabel, value: item.occurredAt)
                if item.isOriginalTimeUnknown { Text("Original occurrence time is unknown.").foregroundStyle(.secondary) }
                LabeledContent("Sequence", value: String(item.sequence))
                if !item.metadata.isEmpty {
                    Text((try? ConfigurationEditor.format(item.metadata)) ?? "Metadata unavailable")
                        .font(.caption.monospaced()).textSelection(.enabled)
                }
            }
            .font(.caption).textSelection(.enabled)
        }.padding(.vertical, 4)
    }
}
