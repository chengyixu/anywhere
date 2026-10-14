import SwiftUI
import AnywhereCore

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
                ContentUnavailableView("No conversations", systemImage: "bubble.left.and.bubble.right", description: Text(session.principal?.admin == true ? "Start a thread to discuss ideas or send work to a registered runtime." : "Ask your administrator to create a thread in this project."))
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
    private var targets: [Resource] { ResourceSelection.runtimeTargets(registry.resources, projectID: project.id, mode: mode) }
    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 24) {
                Label(project.name, systemImage: "square.stack.3d.up")
                    .font(.caption).foregroundStyle(.secondary)
                if conversation.runs.isEmpty && !conversation.isRefreshing {
                    ContentUnavailableView("Start a conversation", systemImage: "bubble.left.and.bubble.right", description: Text("Discuss with hosted Pi, or explicitly choose a native runtime for work."))
                }
                ForEach(conversation.runs, id: \.id) { run in
                    RunView(run: run) { cancelRun = run }
                }
                if let error = conversation.error { ErrorNotice(text: error) }
                if conversation.hasUnconfirmedSubmission {
                    Label("Submission unconfirmed. Refresh to recover it; automatic resending is disabled.", systemImage: "arrow.clockwise.circle")
                        .font(.callout).foregroundStyle(.secondary)
                }
            }
            .padding()
        }
        .refreshable { await conversation.refresh() }
        .safeAreaInset(edge: .bottom, spacing: 0) { composer }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button { Task { await conversation.refresh() } } label: { Label("Refresh runs", systemImage: "arrow.clockwise") }
            }
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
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
                        Text(attachment.extraction == "text" ? "Text extracted for this message" : "Original file retained. Content extraction is unsupported; its contents will not be analyzed.")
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
            if mode != "discuss" {
                Picker("Native runtime", selection: $target) {
                    Text("Choose a runtime").tag("")
                    ForEach(targets, id: \.id) { Text($0.name).tag($0.id) }
                }
                Text(mode == "attach" ? "Send through the selected native session; its ownership remains with that runtime." : "Explicitly execute work on the selected registered runtime.")
                    .font(.caption).foregroundStyle(.secondary)
                if targets.isEmpty { Text("No enabled runtime advertises this capability.").font(.caption).foregroundStyle(.secondary) }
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
                .disabled(conversation.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || conversation.hasUnconfirmedSubmission || conversation.isSubmitting || conversation.isUploading || showFileImporter || speech.isRecording || (mode != "discuss" && !targets.contains(where: { $0.id == target })) || !thread.enabled || !project.enabled)
                .accessibilityIdentifier("sendMessage")
            }
        }
        .padding(.horizontal).padding(.vertical, 10).background(.bar)
    }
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
                    Label(run.mode == "discuss" ? "Hosted Pi" : "Native runtime", systemImage: "sparkle")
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
