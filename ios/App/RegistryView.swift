import SwiftUI
import CoreImage.CIFilterBuiltins
import AnywhereCore

struct RegistryView: View {
    @Bindable var registry: ResourceRegistry
    let principal: Principal?
    private var isAdmin: Bool { principal?.admin == true }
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
                    if let principal {
                        NavigationLink("Native session bindings") { NativeBindingsView(registry: registry, principal: principal) }
                        if isAdmin {
                            NavigationLink("Social conversation bindings") { SocialBindingsView(registry: registry) }
                            NavigationLink("Scoped access tokens") { AccessTokensView(api: registry.api, principal: principal, registry: registry) }
                        }
                    }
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
                            if let principal, principal.admin, principal.ownerId == resource.ownerId,
                               kind == "social", resource.config["connectionId"] == nil {
                                NavigationLink("Manage \(resource.name) connection") {
                                    SocialConnectionView(registry: registry, resource: resource, principal: principal)
                                }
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
    private var isSocialBinding: Bool { existing?.kind == "social" && existing?.config["connectionId"] != nil }
    private var socialExecution: SocialExecution? {
        guard let configuration = try? ConfigurationEditor.parse(config) else { return nil }
        return try? SocialExecutionConfiguration.execution(in: configuration)
    }
    private var workTargets: [Resource] { ResourceSelection.runtimeTargets(registry.resources, projectID: parent, mode: "work") }
    private var validExecution: Bool {
        guard isSocialBinding else { return true }
        guard let socialExecution else { return false }
        return (try? SocialExecutionConfiguration.validated(socialExecution, projectID: parent, resources: registry.resources)) != nil
    }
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
                    }.disabled(fixedParent || isSocialBinding)
                    if let existing {
                        LabeledContent("ID", value: existing.id).textSelection(.enabled)
                        LabeledContent("Revision", value: String(existing.revision))
                    }
                }.disabled(readOnly)
                if isSocialBinding {
                    Section("Conversation execution") {
                        SocialExecutionFields(execution: Binding(get: { socialExecution ?? SocialExecution(mode: "") }, set: updateSocialExecution), targets: workTargets)
                            .disabled(readOnly || socialExecution == nil)
                        if !validExecution { Text("Choose Discuss, Work with hosted Pi, or an available native target. Correct invalid execution in Configuration JSON.").font(.footnote).foregroundStyle(.secondary) }
                    }
                }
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
                            .disabled(registry.isSaving || !validExecution || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || (kind == "thread" && parent.isEmpty))
                    }
                }
            }
        }
    }
    private func updateSocialExecution(_ execution: SocialExecution) {
        do {
            let configuration = try ConfigurationEditor.parse(config)
            config = try ConfigurationEditor.format(SocialExecutionConfiguration.setting(execution, in: configuration))
            error = nil
        } catch { self.error = error.localizedDescription }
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
    let principal: Principal
    private var sources: [Resource] { ResourceSelection.bindingSources(registry.resources, principal: principal) }
    private var canBind: Bool { !sources.isEmpty }
    @State private var source = ""
    @State private var project = ""
    @State private var thread = ""
    @State private var agent = ""
    @State private var nativeSession = ""
    private var validDestination: Bool {
        registry.resources.contains { $0.id == thread && $0.kind == "thread" && $0.parentId == project && ResourceSelection.isEffectivelyEnabled($0, in: registry.resources) }
    }
    var body: some View {
        Form {
            Section("Bind a native session") {
                Picker("Source", selection: $source) {
                    Text("Choose source").tag("")
                    ForEach(sources, id: \.id) { Text($0.name).tag($0.id) }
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
                }.disabled(!sources.contains(where: { $0.id == source }) || !validDestination || agent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || nativeSession.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || registry.isSaving)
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
        .task {
            if sources.count == 1 { source = sources[0].id }
            await registry.reloadBindings()
        }
        .refreshable { await registry.reload(); await registry.reloadBindings() }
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
    @State private var execution = SocialExecution(mode: "discuss")
    @State private var saved = false
    private var workTargets: [Resource] { ResourceSelection.runtimeTargets(registry.resources, projectID: project, mode: "work") }
    private var validExecution: Bool { (try? SocialExecutionConfiguration.validated(execution, projectID: project, resources: registry.resources)) != nil }
    private var connections: [Resource] {
        registry.resources.filter { $0.kind == "social" && $0.config["connectionId"] == nil && ["telegram", "wechat"].contains($0.config["platform"]?.stringValue ?? "") && ResourceSelection.isEffectivelyEnabled($0, in: registry.resources) }
    }
    private var validDestination: Bool {
        registry.resources.contains { $0.id == thread && $0.kind == "thread" && $0.parentId == project && ResourceSelection.isEffectivelyEnabled($0, in: registry.resources) }
    }
    var body: some View {
        Form {
            Section("Authorized external conversation") {
                Picker("Connection", selection: $connection) {
                    Text("Choose connection").tag("")
                    ForEach(connections, id: \.id) { Text($0.name).tag($0.id) }
                }
                TextField("Sender ID", text: $sender)
                TextField("Chat ID", text: $chat)
                TextField("Topic ID (optional)", text: $topic)
                TextField("Topic kind (optional)", text: $topicKind)
            }.autocorrectionDisabled().textInputAutocapitalization(.never)
            Section("Anywhere destination") { DestinationPickers(registry: registry, project: $project, thread: $thread) }
            Section("Conversation execution") { SocialExecutionFields(execution: $execution, targets: workTargets) }
            if let error = registry.error { ErrorNotice(text: error) }
            if saved { Label("Binding saved by the core", systemImage: "checkmark.circle") }
            Button("Bind conversation") {
                saved = false
                Task {
                    saved = await registry.bindSocial(SocialBindingInput(connectionId: connection, senderId: sender, chatId: chat, topicId: topic.isEmpty ? nil : topic, topicKind: topicKind.isEmpty ? nil : topicKind, projectId: project, threadId: thread, execution: execution))
                }
            }.disabled(!connections.contains(where: { $0.id == connection }) || sender.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || chat.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !validDestination || !validExecution || registry.isSaving)
            Text("Only the selected sender and conversation are bound. Registering this mapping does not verify transport pairing or send a platform message.")
                .font(.footnote).foregroundStyle(.secondary)
        }
        .navigationTitle("Social bindings")
        .onChange(of: project) { _, _ in
            execution.targetId = nil
            saved = false
        }
    }
}

private struct SocialExecutionFields: View {
    @Binding var execution: SocialExecution
    let targets: [Resource]
    private var selectedTarget: String { execution.targetId ?? "" }
    private var targetUnavailable: Bool { execution.targetId != nil && !targets.contains(where: { $0.id == execution.targetId }) }
    var body: some View {
        Picker("Execution mode", selection: Binding(get: { execution.mode }, set: { execution = SocialExecution(mode: $0) })) {
            if !["discuss", "work"].contains(execution.mode) { Text("Choose mode").tag(execution.mode) }
            Text("Discuss").tag("discuss")
            Text("Work").tag("work")
        }
        Text(execution.mode == "work" ? "Work executes using memory fetched from the core." : "Discuss answers using memory fetched from the core.")
            .font(.footnote).foregroundStyle(.secondary)
        if execution.mode == "work" {
            Picker("Runtime target", selection: Binding(get: { selectedTarget }, set: { execution.targetId = $0.isEmpty ? nil : $0 })) {
                Text("Hosted Pi (cloud default)").tag("")
                if targetUnavailable { Text("Selected native target unavailable").tag(selectedTarget).disabled(true) }
                ForEach(targets, id: \.id) { Text("\($0.name) (\($0.kind))").tag($0.id) }
            }
            Text("Hosted Pi runs in the cloud. Optionally choose a native agent while its connector is online.")
                .font(.footnote).foregroundStyle(.secondary)
            if targetUnavailable {
                Text("The saved target is unavailable. Choose hosted Pi or an available native runtime.").font(.footnote).foregroundStyle(.secondary)
            }
        }
    }
}

struct SocialConnectionView: View {
    private let principal: Principal
    @State private var control: SocialConnectionControl
    @Bindable var registry: ResourceRegistry
    @Environment(\.scenePhase) private var scenePhase
    @State private var verifyCode = ""
    @State private var telegramToken = ""
    @State private var credentialBusy = false
    @State private var credentialNotice: String?
    @State private var credentialError: String?
    @State private var credentialGeneration = 0
    @State private var pairingTask: Task<Void, Never>?
    @State private var pairingCleanup: Task<Void, Never>?
    @State private var transientVisible = true
    @State private var sender = ""
    @State private var chat = ""
    @State private var project = ""
    @State private var thread = ""
    @State private var bound = false
    init(registry: ResourceRegistry, resource: Resource, principal: Principal) {
        self.registry = registry
        self.principal = principal
        _control = State(initialValue: SocialConnectionControl(registry: registry, resource: resource, principal: principal))
    }
    private var validDestination: Bool {
        registry.resources.contains { $0.id == thread && $0.kind == "thread" && $0.parentId == project && ResourceSelection.isEffectivelyEnabled($0, in: registry.resources) }
    }
    var body: some View {
        Form {
            Section("Connection") {
                LabeledContent("Transport", value: control.status?.state ?? "Not checked")
                if let code = control.status?.code { LabeledContent("Status code", value: code) }
                if let account = control.status?.accountId { LabeledContent("Account", value: account) }
                Button("Check status") { Task { await control.checkStatus() } }
                Button("Reconnect") { Task { await control.reconnect() } }.disabled(!control.resource.enabled)
                Text("Account pairing and project access are separate. Approve a sender and conversation before messages can reach project context.")
                    .font(.footnote).foregroundStyle(.secondary)
            }.disabled(control.isBusy || !control.canManage)
            if control.resource.config["platform"]?.stringValue == "wechat" {
                Section("WeChat pairing") {
                    Button("Start WeChat login") {
                        verifyCode = ""; sender = ""; chat = ""; bound = false
                        runPairing { await control.begin() }
                    }.disabled(control.isBusy || !control.canManage)
                    if let login = control.login, transientVisible {
                        LabeledContent("Pairing", value: login.status)
                        if let value = login.qrcodeUrl {
                            PairingQRCode(value: value).privacySensitive()
                            Text("Scan with WeChat. This private pairing code expires and is cleared when you leave this screen or background the app.")
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                        if login.status == "need_verifycode" {
                            SecureField("Verification code", text: $verifyCode)
                                .keyboardType(.numberPad).textInputAutocapitalization(.never).autocorrectionDisabled()
                                .privacySensitive().disabled(control.isBusy)
                        }
                        if control.canPoll {
                            Button(login.status == "need_verifycode" ? "Submit code and check pairing" : "Check pairing") {
                                let code = verifyCode
                                verifyCode = ""
                                runPairing { await control.poll(verifyCode: code) }
                            }.disabled(control.isBusy)
                        }
                        if login.status == "confirmed" {
                            Label("Account saved securely on the core", systemImage: "checkmark.circle")
                            if !control.resource.enabled {
                                Button("Enable paired connection") { Task { await control.enable() } }.disabled(!control.canEnable)
                                Button("Refresh paired resource") { Task { await control.refreshAfterConfirmation() } }.disabled(control.isBusy)
                                Text("Enabling uses the refreshed resource revision after account confirmation.")
                                    .font(.footnote).foregroundStyle(.secondary)
                            }
                            if let scanner = login.scannerId {
                                LabeledContent("Scanned by", value: scanner).textSelection(.enabled)
                                Text("Use this scanner ID for a direct conversation. Confirm both identifiers before approving access.")
                                    .font(.footnote).foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            } else {
                Section("Telegram bot credential") {
                    SecureField("Bot token", text: $telegramToken)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().privacySensitive()
                        .disabled(!control.canManage || control.resource.enabled || credentialBusy)
                    Button("Save protected credential") { saveTelegramCredential() }
                        .disabled(!control.canManage || control.resource.enabled || credentialBusy || telegramToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    Text("Disable this connection before replacing its token. The core stores the credential securely; only its reference enters resource configuration.")
                        .font(.footnote).foregroundStyle(.secondary)
                    if credentialBusy { ProgressView("Saving credential") }
                    if let credentialNotice { Text(credentialNotice).font(.callout) }
                    if let credentialError { ErrorNotice(text: credentialError) }
                    if control.canManage {
                        Button(control.resource.enabled ? "Disable connection" : "Enable connection") {
                            Task { _ = await registry.setEnabled(control.resource, enabled: !control.resource.enabled) }
                        }.disabled(credentialBusy || registry.isSaving || control.isBusy)
                    }
                }
            }
            if transientVisible, control.login?.status == "confirmed", control.login?.scannerId != nil {
                Section("Approve a direct conversation") {
                    TextField("Sender ID", text: $sender)
                    TextField("Direct chat ID", text: $chat)
                    DestinationPickers(registry: registry, project: $project, thread: $thread)
                    Button("Bind direct conversation") {
                        Task {
                            bound = await registry.bindSocial(SocialBindingInput(connectionId: control.resource.id, senderId: sender.trimmingCharacters(in: .whitespacesAndNewlines), chatId: chat.trimmingCharacters(in: .whitespacesAndNewlines), projectId: project, threadId: thread))
                        }
                    }.disabled(!ResourceSelection.isEffectivelyEnabled(control.resource, in: registry.resources) || !validDestination || sender.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || chat.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || registry.isSaving || control.isBusy)
                    if bound { Label("Direct conversation approved", systemImage: "checkmark.circle") }
                    Text("This grants only the selected sender and chat access to the chosen thread. Group conversations may use a different chat ID.")
                        .font(.footnote).foregroundStyle(.secondary)
                }.autocorrectionDisabled().textInputAutocapitalization(.never).privacySensitive()
            }
            if control.isBusy { ProgressView("Contacting core") }
            if let error = control.error { ErrorNotice(text: error) }
            if let error = registry.error { ErrorNotice(text: error) }
        }
        .navigationTitle(control.resource.name)
        .navigationBarTitleDisplayMode(.inline)
        .onChange(of: control.login?.scannerId) { _, value in
            if let value { sender = value; chat = value }
        }
        .onAppear { transientVisible = true }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { clearTransient() } else { transientVisible = true }
        }
        .onDisappear { clearTransient() }
    }
    private func saveTelegramCredential() {
        guard control.canManage, !control.resource.enabled, !credentialBusy else { return }
        let input = TelegramCredentialInput(token: telegramToken.trimmingCharacters(in: .whitespacesAndNewlines))
        guard !input.token.isEmpty else { return }
        telegramToken = ""; credentialBusy = true; credentialError = nil; credentialNotice = nil
        let generation = credentialGeneration
        Task {
            defer { credentialBusy = false }
            do {
                let result = try await registry.api.saveTelegramCredential(id: control.resource.id, input: input)
                guard generation == credentialGeneration else { return }
                guard result.id == control.resource.id, result.ownerId == control.resource.ownerId,
                      result.kind == "social", !result.enabled else { throw APIClientError(status: 200, code: "INVALID_RESPONSE") }
                let refreshed = await registry.reload()
                guard generation == credentialGeneration else { return }
                if refreshed { credentialNotice = "Credential saved securely. Enable the connection when ready." }
                else { credentialError = registry.error ?? "Credential saved; refresh the resource before enabling it." }
            } catch { if generation == credentialGeneration { credentialError = error.localizedDescription } }
        }
    }
    private func runPairing(_ operation: @escaping @MainActor () async -> Void) {
        guard pairingTask == nil else { return }
        let previous = pairingCleanup
        pairingTask = Task {
            await previous?.value
            guard transientVisible, !Task.isCancelled else { pairingTask = nil; return }
            await operation()
            pairingTask = nil
        }
    }
    private func clearTransient() {
        transientVisible = false
        credentialGeneration += 1
        verifyCode = ""; sender = ""; chat = ""; telegramToken = ""; credentialNotice = nil; credentialError = nil
        let pending = pairingTask
        let previous = pairingCleanup
        let connectionID = control.resource.id
        let api = registry.api
        let control = control
        self.control = SocialConnectionControl(registry: registry, resource: control.resource, principal: principal)
        // Preserve the in-flight result long enough to cancel a login that completes
        // after navigation. New pairing waits for this cleanup and gets its own login.
        pairingCleanup = Task {
            await previous?.value
            await pending?.value
            let loginID = control.login?.loginId
            control.clearTransient()
            if let loginID {
                do { try await api.cancelWeChat(id: connectionID, loginId: loginID) }
                catch { if transientVisible { credentialError = "Pairing cancellation was not confirmed. Check connection status before pairing again." } }
            }
        }
    }
}

struct PairingQRCode: View {
    let value: String
    private var image: UIImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(value.utf8)
        guard let output = filter.outputImage,
              let image = CIContext().createCGImage(output.transformed(by: CGAffineTransform(scaleX: 8, y: 8)), from: output.extent.applying(CGAffineTransform(scaleX: 8, y: 8))) else { return nil }
        return UIImage(cgImage: image)
    }
    var body: some View {
        if let image {
            Image(uiImage: image).interpolation(.none).resizable().scaledToFit()
                .frame(maxWidth: 240, maxHeight: 240).padding(16).background(.white)
                .accessibilityLabel("Private WeChat pairing QR code")
        } else { ErrorNotice(text: "The pairing code could not be displayed. Start a new login.") }
    }
}

struct AccessTokensView: View {
    @State private var control: AccessTokenControl
    let registry: ResourceRegistry
    @Environment(\.scenePhase) private var scenePhase
    @State private var label = ""
    @State private var subject = ""
    @State private var projects = Set<String>()
    @State private var revokeID = ""
    @State private var confirmRevoke = false
    init(api: AnywhereAPI, principal: Principal, registry: ResourceRegistry) {
        self.registry = registry
        _control = State(initialValue: AccessTokenControl(api: api, principal: principal))
    }
    var body: some View {
        Form {
            Section("Issue a scoped token") {
                TextField("Label", text: $label)
                TextField("Subject ID", text: $subject)
                Text("Use the source resource ID for a runtime connector. Issued tokens grant only the projects you select and never administrator access.")
                    .font(.footnote).foregroundStyle(.secondary)
                ForEach(registry.projects.filter { ResourceSelection.isEffectivelyEnabled($0, in: registry.resources) }, id: \.id) { project in
                    Toggle(project.name, isOn: Binding(get: { projects.contains(project.id) }, set: { value in
                        if value { projects.insert(project.id) } else { projects.remove(project.id) }
                    }))
                }
                Button("Issue token") {
                    let allowed = registry.projects.filter { projects.contains($0.id) && ResourceSelection.isEffectivelyEnabled($0, in: registry.resources) }.map(\.id)
                    Task {
                        await control.issue(TokenInput(subjectId: subject.trimmingCharacters(in: .whitespacesAndNewlines), projectIds: allowed, label: label.trimmingCharacters(in: .whitespacesAndNewlines)))
                        if let issued = control.issued { revokeID = issued.id }
                    }
                }.disabled(label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || subject.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || control.isBusy || !control.canManage)
            }.autocorrectionDisabled().textInputAutocapitalization(.never)
            if let issued = control.issued {
                Section("Save this token now") {
                    Text(issued.token).font(.callout.monospaced()).textSelection(.enabled).privacySensitive()
                    LabeledContent("Token ID", value: issued.id).textSelection(.enabled)
                    Text("Save it in the client’s protected credential store. The token is cleared when dismissed, when you leave, or when the app enters the background.")
                        .font(.footnote).foregroundStyle(.secondary)
                    Button("Dismiss token") { control.dismissToken() }
                }
            }
            Section("Revoke a token") {
                TextField("Token ID", text: $revokeID).autocorrectionDisabled().textInputAutocapitalization(.never)
                Button("Revoke token", role: .destructive) { confirmRevoke = true }
                    .disabled(revokeID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || control.isBusy || !control.canManage)
            }
            if control.isBusy { ProgressView("Contacting core") }
            if let error = control.error { ErrorNotice(text: error) }
            if let notice = control.notice { Text(notice).font(.callout) }
        }
        .navigationTitle("Access tokens")
        .confirmationDialog("Revoke this token?", isPresented: $confirmRevoke, titleVisibility: .visible) {
            Button("Revoke token", role: .destructive) { Task { await control.revoke(id: revokeID) } }
        } message: { Text("Clients using this token will lose access immediately.") }
        .onChange(of: scenePhase) { _, phase in if phase != .active { control.clearTransient() } }
        .onDisappear { control.clearTransient() }
    }
}

struct DestinationPickers: View {
    let registry: ResourceRegistry
    @Binding var project: String
    @Binding var thread: String
    var body: some View {
        Picker("Project", selection: $project) {
            Text("Choose project").tag("")
            ForEach(registry.projects.filter { ResourceSelection.isEffectivelyEnabled($0, in: registry.resources) }, id: \.id) { Text($0.name).tag($0.id) }
        }.onChange(of: project) { _, _ in thread = "" }
        Picker("Thread", selection: $thread) {
            Text("Choose thread").tag("")
            ForEach(registry.threads(projectID: project).filter { ResourceSelection.isEffectivelyEnabled($0, in: registry.resources) }, id: \.id) { Text($0.name).tag($0.id) }
        }
    }
}
