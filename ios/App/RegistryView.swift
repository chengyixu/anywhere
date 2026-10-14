import SwiftUI
import AnywhereCore

struct RegistryView: View {
    @Bindable var registry: ResourceRegistry
    let isAdmin: Bool
    @State private var create = false
    @State private var editing: Resource?
    @State private var removing: Resource?
    @State private var syncNotice: String?
    @State private var syncing = false
    private let kinds = ["project", "thread", "device", "source", "workspace", "social", "deployment"]
    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text("Registration records configuration and capabilities. It does not establish that a source is connected or that archive capture is current.")
                        .font(.footnote).foregroundStyle(.secondary)
                    NavigationLink("Native session bindings") { NativeBindingsView(registry: registry, canBind: isAdmin) }
                    if isAdmin { NavigationLink("Social conversation bindings") { SocialBindingsView(registry: registry) } }
                }
                if let error = registry.error { ErrorNotice(text: error) }
                ForEach(kinds, id: \.self) { kind in
                    Section(kind.capitalized) {
                        let values = registry.resources.filter { $0.kind == kind }
                        if values.isEmpty { Text("None registered").foregroundStyle(.secondary) }
                        ForEach(values, id: \.id) { resource in
                            Button { editing = resource } label: { ResourceRow(resource: resource).foregroundStyle(.primary) }
                                .swipeActions {
                                    if isAdmin { Button("Remove", role: .destructive) { removing = resource } }
                                }
                        }
                    }
                }
                if isAdmin {
                    Section("Central archive") {
                        Button("Sync existing Magpie archive") {
                            syncing = true
                            Task {
                                do {
                                    let result = try await registry.api.syncArchive()
                                    syncNotice = "Imported \(result.imported) items from \(result.bindings) bindings. \(result.errors.count) errors."
                                    if !result.errors.isEmpty { syncNotice! += " Inspect the core’s archive diagnostics." }
                                } catch { syncNotice = error.localizedDescription }
                                syncing = false
                            }
                        }.disabled(syncing)
                        if syncing { ProgressView("Syncing archive") }
                        if let syncNotice { Text(syncNotice).font(.footnote) }
                    }
                }
            }
            .navigationTitle("Registry")
            .refreshable { await registry.reload() }
            .toolbar {
                if isAdmin { ToolbarItem(placement: .primaryAction) { Button { create = true } label: { Label("Register resource", systemImage: "plus") } } }
            }
            .sheet(isPresented: $create) { ResourceEditor(registry: registry, kind: "device") }
            .sheet(isPresented: Binding(get: { editing != nil }, set: { if !$0 { editing = nil } })) {
                if let editing { ResourceEditor(registry: registry, kind: editing.kind, existing: editing, readOnly: !isAdmin) }
            }
            .confirmationDialog("Remove this resource?", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), titleVisibility: .visible) {
                Button("Remove resource", role: .destructive) {
                    if let removing { Task { await registry.remove(removing) } }
                    removing = nil
                }
            } message: { Text("Historical evidence is retained by the core’s retention policy. This does not shut down a native agent.") }
        }
    }
}

struct ResourceEditor: View {
    @Bindable var registry: ResourceRegistry
    let existing: Resource?
    let readOnly: Bool
    @Environment(\.dismiss) private var dismiss
    @State private var kind: String
    @State private var name: String
    @State private var parent: String
    @State private var enabled: Bool
    @State private var config: String
    @State private var capabilities: String
    @State private var error: String?
    private let fixedParent: Bool
    init(registry: ResourceRegistry, kind: String, parentID: String? = nil, existing: Resource? = nil, readOnly: Bool = false) {
        self.registry = registry
        self.existing = existing
        self.readOnly = readOnly
        fixedParent = parentID != nil
        _kind = State(initialValue: kind)
        _name = State(initialValue: existing?.name ?? "")
        _parent = State(initialValue: existing?.parentId ?? parentID ?? "")
        _enabled = State(initialValue: existing?.enabled ?? true)
        _config = State(initialValue: (try? ConfigurationEditor.format(existing?.config ?? [:])) ?? "{}")
        _capabilities = State(initialValue: existing?.capabilities.joined(separator: "\n") ?? "")
    }
    var body: some View {
        NavigationStack {
            Form {
                Section("Resource") {
                    Picker("Kind", selection: $kind) {
                        ForEach(["project", "thread", "device", "source", "workspace", "social", "deployment"], id: \.self) { Text($0.capitalized).tag($0) }
                    }.disabled(existing != nil || fixedParent)
                    TextField("Name", text: $name)
                    Toggle("Enabled", isOn: $enabled)
                    Picker("Parent", selection: $parent) {
                        if kind != "thread" && existing?.parentId == nil { Text("None").tag("") }
                        else { Text("Choose a project").tag("") }
                        ForEach(registry.resources.filter { $0.id != existing?.id && (kind != "thread" || $0.kind == "project") }, id: \.id) {
                            Text("\($0.name) (\($0.kind))").tag($0.id)
                        }
                    }.disabled(fixedParent)
                    if let existing {
                        LabeledContent("ID", value: existing.id).textSelection(.enabled)
                        LabeledContent("Revision", value: String(existing.revision))
                    }
                }.disabled(readOnly)
                Section {
                    TextEditor(text: $config).font(.body.monospaced()).frame(minHeight: 180)
                        .autocorrectionDisabled().textInputAutocapitalization(.never)
                        .accessibilityLabel("Resource JSON configuration").disabled(readOnly)
                } header: { Text("Configuration JSON") } footer: {
                    Text(kind == "social" ? "Use platform telegram or wechat and credentialRef pointing to a protected server credential. Never enter the credential itself. Sender/chat routing is configured in Social conversation bindings." : "Integration-specific configuration uses the core’s Resource contract. Store protected secrets on the server and reference them with credentialRef.")
                }
                Section("Capabilities, one per line") {
                    TextEditor(text: $capabilities).frame(minHeight: 90).font(.body.monospaced())
                        .autocorrectionDisabled().textInputAutocapitalization(.never)
                        .accessibilityLabel("Capabilities").disabled(readOnly)
                }
                if let error { ErrorNotice(text: error) }
                if let error = registry.error { ErrorNotice(text: error) }
            }
            .navigationTitle(readOnly ? "Resource details" : existing == nil ? "Register resource" : "Edit resource")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(readOnly ? "Done" : "Cancel") { dismiss() } }
                if !readOnly {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Save") { Task { await save() } }
                            .disabled(registry.isSaving || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || (kind == "thread" && parent.isEmpty))
                    }
                }
            }
        }
    }
    private func save() async {
        do {
            let configuration = try ConfigurationEditor.parse(config)
            let capabilities = capabilities.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            let input = ResourceInput(kind: kind, name: name.trimmingCharacters(in: .whitespacesAndNewlines), parentId: parent.isEmpty ? nil : parent, enabled: enabled, config: configuration, capabilities: capabilities)
            if await registry.save(existing: existing, input: input) { dismiss() }
        } catch { self.error = error.localizedDescription }
    }
}

struct NativeBindingsView: View {
    @Bindable var registry: ResourceRegistry
    let canBind: Bool
    @State private var source = ""
    @State private var project = ""
    @State private var thread = ""
    @State private var agent = ""
    @State private var nativeSession = ""
    var body: some View {
        Form {
            Section("Bind a native session") {
                Picker("Source", selection: $source) {
                    Text("Choose source").tag("")
                    ForEach(registry.resources.filter { $0.kind == "source" && $0.enabled }, id: \.id) { Text($0.name).tag($0.id) }
                }
                DestinationPickers(registry: registry, project: $project, thread: $thread)
                TextField("Agent identifier", text: $agent).autocorrectionDisabled().textInputAutocapitalization(.never)
                TextField("Native session ID", text: $nativeSession).autocorrectionDisabled().textInputAutocapitalization(.never)
                Button("Create binding") {
                    Task {
                        if await registry.bindSession(SessionBindingInput(sourceId: source, projectId: project, threadId: thread, agent: agent, nativeSessionId: nativeSession)) {
                            nativeSession = ""
                        }
                    }
                }.disabled(source.isEmpty || project.isEmpty || thread.isEmpty || agent.isEmpty || nativeSession.isEmpty || registry.isSaving)
                Text("The core issues an opaque Magpie gateway session ID. This associates existing archive evidence without transferring native session ownership.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            .disabled(!canBind)
            if !canBind { Text("Session binding requires the administrator or the source’s own credential.").font(.footnote).foregroundStyle(.secondary) }
            if let error = registry.error { ErrorNotice(text: error) }
            Section("Registered bindings") {
                ForEach(registry.bindings, id: \.id) { binding in
                    VStack(alignment: .leading, spacing: 6) {
                        Text(binding.agent).font(.headline)
                        Text("Source: \(binding.sourceId)\nProject: \(binding.projectId)\nThread: \(binding.threadId)\nNative: \(binding.nativeSessionId)\nGateway: \(binding.gatewaySessionId)")
                            .font(.caption.monospaced()).textSelection(.enabled)
                    }
                }
                if registry.bindings.isEmpty { Text("No session bindings").foregroundStyle(.secondary) }
            }
        }
        .navigationTitle("Native sessions")
        .task { await registry.reloadBindings() }
        .refreshable { await registry.reloadBindings() }
    }
}

struct SocialBindingsView: View {
    @Bindable var registry: ResourceRegistry
    @State private var connection = ""
    @State private var sender = ""
    @State private var chat = ""
    @State private var topic = ""
    @State private var topicKind = ""
    @State private var project = ""
    @State private var thread = ""
    @State private var saved = false
    var body: some View {
        Form {
            Section("Authorized external conversation") {
                Picker("Connection", selection: $connection) {
                    Text("Choose connection").tag("")
                    ForEach(registry.resources.filter { $0.kind == "social" && $0.enabled && $0.config["platform"]?.stringValue != nil }, id: \.id) { Text($0.name).tag($0.id) }
                }
                TextField("Sender ID", text: $sender)
                TextField("Chat ID", text: $chat)
                TextField("Topic ID (optional)", text: $topic)
                TextField("Topic kind (optional)", text: $topicKind)
            }.autocorrectionDisabled().textInputAutocapitalization(.never)
            Section("Anywhere destination") { DestinationPickers(registry: registry, project: $project, thread: $thread) }
            if let error = registry.error { ErrorNotice(text: error) }
            if saved { Label("Binding saved by the core", systemImage: "checkmark.circle") }
            Button("Bind conversation") {
                saved = false
                Task {
                    saved = await registry.bindSocial(SocialBindingInput(connectionId: connection, senderId: sender, chatId: chat, topicId: topic.isEmpty ? nil : topic, topicKind: topicKind.isEmpty ? nil : topicKind, projectId: project, threadId: thread))
                }
            }.disabled(connection.isEmpty || sender.isEmpty || chat.isEmpty || project.isEmpty || thread.isEmpty || registry.isSaving)
            Text("Only the selected sender and conversation are bound. Registering this mapping does not verify transport pairing or send a platform message.")
                .font(.footnote).foregroundStyle(.secondary)
        }
        .navigationTitle("Social bindings")
    }
}

struct DestinationPickers: View {
    let registry: ResourceRegistry
    @Binding var project: String
    @Binding var thread: String
    var body: some View {
        Picker("Project", selection: $project) {
            Text("Choose project").tag("")
            ForEach(registry.projects.filter(\.enabled), id: \.id) { Text($0.name).tag($0.id) }
        }.onChange(of: project) { _, _ in thread = "" }
        Picker("Thread", selection: $thread) {
            Text("Choose thread").tag("")
            ForEach(registry.threads(projectID: project).filter(\.enabled), id: \.id) { Text($0.name).tag($0.id) }
        }
    }
}
