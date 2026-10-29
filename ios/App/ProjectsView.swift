import SwiftUI
import AnywhereCore
import UniformTypeIdentifiers

struct ProjectsView: View {
    let session: AppSession
    @Bindable var registry: ResourceRegistry
    @State private var createProject = false
    var body: some View {
        NavigationStack {
            List {
                if let error = registry.error { ErrorNotice(text: error) }
                if registry.projects.isEmpty && !registry.isLoading {
                    ContentUnavailableView("No projects", systemImage: "square.stack.3d.up", description: Text("Create a project or ask your administrator for a project grant."))
                }
                ForEach(registry.projects, id: \.id) { project in
                    NavigationLink {
                        ThreadsView(session: session, registry: registry, project: project)
                    } label: { ResourceRow(resource: project) }
                }
            }
            .overlay { if registry.isLoading && registry.resources.isEmpty { ProgressView("Loading projects") } }
            .navigationTitle("Projects")
            .refreshable { await registry.reload() }
            .toolbar {
                if session.principal?.admin == true {
                    ToolbarItem(placement: .primaryAction) {
                        Button { createProject = true } label: { Label("New project", systemImage: "plus") }
                    }
                }
            }
            .sheet(isPresented: $createProject) { ResourceEditor(registry: registry, kind: "project") }
        }
    }
}

struct ThreadsView: View {
    let session: AppSession
    @Bindable var registry: ResourceRegistry
    let project: Resource
    @State private var createThread = false
    var body: some View {
        List {
            if let error = registry.error { ErrorNotice(text: error) }
            ForEach(registry.threads(projectID: project.id), id: \.id) { thread in
                NavigationLink {
                    ConversationScreen(session: session, registry: registry, project: project, thread: thread)
                } label: { ResourceRow(resource: thread) }
            }
            if registry.threads(projectID: project.id).isEmpty {
                ContentUnavailableView("No conversations", systemImage: "bubble.left.and.bubble.right", description: Text(session.principal?.admin == true ? "Start a thread to discuss ideas or execute work with shared core memory." : "Ask your administrator to create a thread in this project."))
            }
        }
        .navigationTitle(project.name)
        .refreshable { await registry.reload() }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button { createThread = true } label: { Label("New thread", systemImage: "square.and.pencil") }
                    .disabled(!project.enabled || session.principal?.admin != true)
            }
        }
        .sheet(isPresented: $createThread) { ResourceEditor(registry: registry, kind: "thread", parentID: project.id) }
    }
}

struct ConversationScreen: View {
    let session: AppSession
    let registry: ResourceRegistry
    let project: Resource
    let thread: Resource
    @State private var conversation: ThreadConversation?
    @State private var error: String?
    var body: some View {
        Group {
            if let conversation {
                ConversationView(conversation: conversation, registry: registry, project: project, thread: thread)
            } else if let error { ContentUnavailableView("Draft unavailable", systemImage: "lock", description: Text(error)) }
            else { ProgressView() }
        }
        .navigationTitle(thread.name)
        .navigationBarTitleDisplayMode(.inline)
        .task {
            guard conversation == nil else { return }
            do {
                conversation = try ThreadConversation(api: registry.api, projectID: project.id, threadID: thread.id, persistence: session.persistence, storageKey: session.draftKey(projectID: project.id, threadID: thread.id))
            } catch { self.error = error.localizedDescription }
        }
    }
}

struct ConversationView: View {
    @Bindable var conversation: ThreadConversation
    let registry: ResourceRegistry
    let project: Resource
    let thread: Resource
    @Environment(\.scenePhase) private var scenePhase
    @State private var mode = "discuss"
    @State private var target = ""
    @State private var speech = SpeechTranscriber()
    @State private var showFileImporter = false
    @State private var fileImportError: String?
    @State private var cancelRun: Run?
    @State private var attachmentHistory: AttachmentHistory?
    @State private var downloadedFile: AttachmentDocument?
    @State private var downloadedName = ""
    @State private var downloadedType = UTType.data
    @State private var showExport = false
    @State private var showTerminal = false
    private var targets: [Resource] { ResourceSelection.runtimeTargets(registry.resources, projectID: project.id, mode: mode) }
    private var targetUnavailable: Bool { (mode == "attach" || (mode == "work" && !target.isEmpty)) && !targets.contains(where: { $0.id == target }) }
    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 24) {
                Label(project.name, systemImage: "square.stack.3d.up")
                    .font(.caption).foregroundStyle(.secondary)
                if conversation.runs.isEmpty && !conversation.isRefreshing {
                    ContentUnavailableView("Start a conversation", systemImage: "bubble.left.and.bubble.right", description: Text("Discuss answers with memory fetched from the core. Work executes with the same memory on hosted Pi by default."))
                }
                ForEach(conversation.runs, id: \.id) { run in
                    RunView(run: run) { cancelRun = run }
                    if let attachmentHistory {
                        ForEach(run.attachmentIds ?? [], id: \.self) { id in
                            AttachmentHistoryCard(id: id, history: attachmentHistory) { file in
                                downloadedFile = AttachmentDocument(bytes: file.bytes)
                                downloadedName = file.name
                                downloadedType = UTType(mimeType: file.mimeType) ?? .data
                                showExport = true
                            }
                        }
                    }
                }
                if let error = conversation.error { ErrorNotice(text: error) }
                if conversation.hasUnconfirmedSubmission {
                    Label("Submission unconfirmed. Refresh to recover it; automatic resending is disabled.", systemImage: "arrow.clockwise.circle")
                        .font(.callout).foregroundStyle(.secondary)
                }
            }
            .padding()
        }
        .sheet(isPresented: $showTerminal) { NavigationStack { TerminalScreen(registry: registry, project: project, thread: thread) } }
        .refreshable { await conversation.refresh() }
        .safeAreaInset(edge: .bottom, spacing: 0) { composer }
        .toolbar {
            ToolbarItem(placement: .secondaryAction) {
                Button { showTerminal = true } label: { Label("Open terminal", systemImage: "terminal") }
            }
            ToolbarItem(placement: .primaryAction) {
                Button { Task { await conversation.refresh() } } label: { Label("Refresh runs", systemImage: "arrow.clockwise") }
            }
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            if attachmentHistory == nil { attachmentHistory = AttachmentHistory(api: registry.api, projectID: project.id, threadID: thread.id) }
            await conversation.refresh()
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(conversation.isPollingNeeded ? 2 : 10)) }
                catch { return }
                guard !Task.isCancelled else { return }
                await conversation.refresh()
            }
        }
        .onChange(of: mode) { _, _ in target = "" }
        .onChange(of: scenePhase) { _, value in if value != .active { speech.stop() } }
        .onDisappear { speech.stop() }
        .fileImporter(isPresented: $showFileImporter, allowedContentTypes: AttachmentFile.allowedContentTypes) { result in
            switch result {
            case .success(let url):
                fileImportError = nil
                Task { await conversation.importAttachment(at: url) }
            case .failure(let error): fileImportError = error.localizedDescription
            }
        }
        .fileExporter(isPresented: $showExport, document: downloadedFile, contentType: downloadedType, defaultFilename: downloadedName) { result in
            if case .failure(let error) = result { fileImportError = error.localizedDescription }
            downloadedFile = nil
        }
        .confirmationDialog("Cancel this run?", isPresented: Binding(get: { cancelRun != nil }, set: { if !$0 { cancelRun = nil } }), titleVisibility: .visible) {
            Button("Cancel run", role: .destructive) {
                if let run = cancelRun { Task { await conversation.cancel(run) } }
                cancelRun = nil
            }
        }
    }
    private var composer: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let error = speech.error { ErrorNotice(text: error) }
            if let error = fileImportError { ErrorNotice(text: error) }
            if conversation.isUploading { ProgressView("Uploading attachment") }
            ForEach(conversation.attachments, id: \.id) { attachment in
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: "doc")
                    VStack(alignment: .leading, spacing: 3) {
                        Text(attachment.name).font(.callout).lineLimit(2)
                        Text(attachment.extractionLabel)
                            .font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 0)
                    Button { conversation.removeAttachment(id: attachment.id) } label: { Image(systemName: "xmark.circle") }
                        .frame(minWidth: 44, minHeight: 44)
                        .accessibilityLabel("Remove \(attachment.name)")
                        .disabled(conversation.isUploading || conversation.isSubmitting || conversation.hasUnconfirmedSubmission)
                }
                .accessibilityElement(children: .contain)
            }
            Picker("Execution mode", selection: $mode) {
                Text("Discuss").tag("discuss")
                Text("Work").tag("work")
                Text("Attach runtime").tag("attach")
            }
            .pickerStyle(.menu)
            .disabled(conversation.hasUnconfirmedSubmission || conversation.isSubmitting)
            Text(mode == "discuss" ? "Answer using memory fetched from the core." : mode == "work" ? "Execute using memory fetched from the core." : "Send a prompt through the selected native session. Use Open terminal for live viewing and keyboard control.")
                .font(.caption).foregroundStyle(.secondary)
            if mode != "discuss" {
                Picker("Runtime target", selection: $target) {
                    Text(mode == "work" ? "Hosted Pi (cloud default)" : "Choose a native runtime").tag("")
                    if targetUnavailable && !target.isEmpty { Text("Selected native target unavailable").tag(target).disabled(true) }
                    ForEach(targets, id: \.id) { Text($0.name).tag($0.id) }
                }
                .disabled(conversation.hasUnconfirmedSubmission || conversation.isSubmitting)
                if mode == "work" { Text("Work runs on hosted Pi by default. A native runtime is optional and requires its connector online.").font(.caption).foregroundStyle(.secondary) }
                if mode == "attach" && targets.isEmpty { Text("No enabled native runtime advertises terminal.attach.").font(.caption).foregroundStyle(.secondary) }
            }
            TextField("Message", text: $conversation.text, axis: .vertical)
                .lineLimit(2...7).padding(10).background(.background, in: RoundedRectangle(cornerRadius: 12))
                .disabled(conversation.hasUnconfirmedSubmission || conversation.isSubmitting || speech.isRecording)
                .accessibilityIdentifier("messageDraft")
            HStack {
                Button { showFileImporter = true } label: { Label("Attachment", systemImage: "paperclip") }
                    .labelStyle(.iconOnly).frame(minWidth: 44, minHeight: 44)
                    .disabled(!conversation.canAddAttachment || speech.isRecording || !thread.enabled || !project.enabled)
                    .accessibilityHint("Choose a file up to 10 MiB to include with your message")
                    .accessibilityIdentifier("addAttachment")
                Button {
                    if speech.isRecording { speech.stop() }
                    else { Task { await speech.start(prefix: conversation.text) { conversation.text = $0 } } }
                } label: {
                    Label(speech.isRecording ? "Stop dictation" : "Dictate message", systemImage: speech.isRecording ? "stop.circle.fill" : "mic")
                }
                .labelStyle(.iconOnly).frame(minWidth: 44, minHeight: 44)
                .disabled(conversation.hasUnconfirmedSubmission || conversation.isSubmitting)
                Text(speech.isRecording ? "Listening… stop to edit" : "Voice becomes editable text")
                    .font(.caption).foregroundStyle(.secondary)
                Spacer(minLength: 0)
                Button {
                    speech.stop()
                    Task { await conversation.submit(mode: mode, targetID: target.isEmpty ? nil : target) }
                } label: { Label("Send", systemImage: "arrow.up") }
                .buttonStyle(.borderedProminent)
                .disabled(conversation.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || conversation.hasUnconfirmedSubmission || conversation.isSubmitting || conversation.isUploading || showFileImporter || speech.isRecording || targetUnavailable || !thread.enabled || !project.enabled)
                .accessibilityIdentifier("sendMessage")
            }
        }
        .padding(.horizontal).padding(.vertical, 10).background(.bar)
    }
}

struct AttachmentHistoryCard: View {
    let id: String
    @Bindable var history: AttachmentHistory
    let export: (AttachmentFile) -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let file = history.metadata[id] {
                Label(file.name, systemImage: "doc").font(.callout.bold())
                Text("\(file.mimeType) · \(ByteCountFormatter.string(fromByteCount: Int64(file.size), countStyle: .file))")
                    .font(.caption).foregroundStyle(.secondary)
                Text(file.extractionLabel).font(.caption).foregroundStyle(.secondary)
                Button("Save original file") {
                    Task { if let file = await history.download(id: id) { export(file) } }
                }.disabled(history.loading.contains(id))
            } else {
                Label("Attachment", systemImage: "doc")
                Text(id).font(.caption.monospaced()).textSelection(.enabled)
                if !history.loading.contains(id) {
                    Button("Load file details") { Task { await history.load(id: id) } }
                }
            }
            if history.loading.contains(id) { ProgressView("Loading file") }
            if let error = history.errors[id] { ErrorNotice(text: error) }
        }
        .padding().frame(maxWidth: .infinity, alignment: .leading)
        .background(.quaternary, in: RoundedRectangle(cornerRadius: 12))
        .task { await history.load(id: id) }
        .accessibilityElement(children: .contain)
    }
}

struct AttachmentDocument: FileDocument {
    static let readableContentTypes = [UTType.data]
    let bytes: Data
    init(bytes: Data) { self.bytes = bytes }
    init(configuration: ReadConfiguration) throws { bytes = configuration.file.regularFileContents ?? Data() }
    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper { FileWrapper(regularFileWithContents: bytes) }
}

struct RunView: View {
    let run: Run
    let cancel: () -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 6) {
                Text("You").font(.caption.bold()).foregroundStyle(.secondary)
                Text(run.input).textSelection(.enabled)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding().background(Color.accentColor.opacity(0.08), in: RoundedRectangle(cornerRadius: 14))
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Label(run.targetId == nil ? "Hosted Pi" : "Native runtime", systemImage: "sparkle")
                        .font(.caption.bold())
                    Spacer()
                    Text(run.state.capitalized).font(.caption)
                }
                if !run.output.isEmpty { Text(run.output).textSelection(.enabled) }
                else if ["queued", "running"].contains(run.state) { ProgressView(run.state == "queued" ? "Waiting to start" : "Working") }
                if let error = run.error { ErrorNotice(text: error) }
                if run.state == "unknown" {
                    Text("The runtime outcome is unknown. Inspect the native session before starting more work.")
                        .font(.callout).foregroundStyle(.secondary)
                }
                Text(run.updatedAt).font(.caption2).foregroundStyle(.secondary)
                if ["queued", "running"].contains(run.state) { Button("Cancel run", role: .destructive, action: cancel).font(.callout) }
            }
            .padding(.horizontal, 4)
        }
    }
}
