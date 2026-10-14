import SwiftUI
import AnywhereCore

@main struct AnywhereApp: App {
    @State private var session = AppSession(persistence: KeychainStore())
    var body: some Scene {
        WindowGroup {
            Group {
                if let api = session.api {
                    ConnectedView(session: session, api: api)
                        .id(session.connectionID)
                } else { ConnectionView(session: session) }
            }
            .tint(.indigo)
            .task { await session.restore() }
        }
    }
}

struct ConnectedView: View {
    let session: AppSession
    @State private var registry: ResourceRegistry
    init(session: AppSession, api: AnywhereAPI) {
        self.session = session
        _registry = State(initialValue: ResourceRegistry(api: api))
    }
    var body: some View {
        TabView {
            ProjectsView(session: session, registry: registry)
                .tabItem { Label("Projects", systemImage: "square.stack.3d.up") }
            SearchView(api: registry.api, registry: registry)
                .tabItem { Label("Search", systemImage: "magnifyingglass") }
            RegistryView(registry: registry, isAdmin: session.principal?.admin == true)
                .tabItem { Label("Registry", systemImage: "server.rack") }
            SettingsView(session: session, api: registry.api)
                .tabItem { Label("Settings", systemImage: "gearshape") }
        }
        .task { await registry.reload() }
    }
}

struct ConnectionView: View {
    @Bindable var session: AppSession
    @State private var origin = ""
    @State private var token = ""
    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Label("Anywhere", systemImage: "point.3.connected.trianglepath.dotted")
                        .font(.largeTitle.bold()).padding(.vertical, 12)
                    Text("Your projects and conversations, across devices.")
                        .foregroundStyle(.secondary)
                }
                Section("Core connection") {
                    TextField("HTTPS core origin", text: $origin)
                        .textContentType(.URL).keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                        .accessibilityIdentifier("coreOrigin")
                    SecureField("Anywhere access token", text: $token)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        .accessibilityIdentifier("accessToken")
                    Text("Use a scoped Anywhere token. It is verified with the core and stored in this device’s Keychain.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                if let error = session.error { ErrorNotice(text: error) }
                Section {
                    Button {
                        Task {
                            await session.connect(origin: origin, token: token)
                            if session.api != nil { token = "" }
                        }
                    } label: {
                        HStack { Text("Connect"); Spacer(); if session.isConnecting { ProgressView() } }
                    }
                    .disabled(origin.isEmpty || token.isEmpty || session.isConnecting)
                    .accessibilityIdentifier("connect")
                }
            }
            .navigationTitle("Welcome")
        }
    }
}

struct ErrorNotice: View {
    let text: String
    var body: some View {
        Label(text, systemImage: "exclamationmark.triangle")
            .font(.callout).foregroundStyle(.red)
            .accessibilityElement(children: .combine)
    }
}

struct ResourceRow: View {
    let resource: Resource
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(resource.name).font(.headline)
            Text(resource.enabled ? resource.kind.capitalized : "\(resource.kind.capitalized) · Disabled")
                .font(.caption).foregroundStyle(.secondary)
        }
        .padding(.vertical, 3)
    }
}

struct SettingsView: View {
    let session: AppSession
    let api: AnywhereAPI
    @State private var health: Health?
    @State private var error: String?
    @State private var showDisconnect = false
    @State private var showChange = false
    var body: some View {
        NavigationStack {
            Form {
                Section("Core connection") {
                    LabeledContent("Origin", value: session.origin)
                    LabeledContent("Subject", value: session.principal?.subjectId ?? "")
                    LabeledContent("Access", value: session.principal?.admin == true ? "Administrator" : "Scoped projects")
                    Text("Credentials and unsent drafts use the device Keychain. Model and provider settings remain managed by Magpie.")
                        .font(.footnote).foregroundStyle(.secondary)
                    Button("Change connection") { showChange = true }
                    Button("Disconnect", role: .destructive) { showDisconnect = true }
                }
                Section("Live core health") {
                    if let health {
                        LabeledContent("Core", value: health.status)
                        LabeledContent("Database", value: health.database)
                        LabeledContent("Hosted agent", value: health.agent)
                        LabeledContent("Archive reader", value: health.archive)
                        LabeledContent("Embeddings", value: health.embeddings)
                        LabeledContent("Version", value: health.version)
                    } else { Text("Health has not been verified.").foregroundStyle(.secondary) }
                    Button("Check health") { Task { await checkHealth() } }
                    Text("Configuration health does not prove source capture, archive freshness, or runtime availability.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                if let error { ErrorNotice(text: error) }
            }
            .navigationTitle("Settings")
            .task { await checkHealth() }
            .sheet(isPresented: $showChange) {
                NavigationStack {
                    ConnectionView(session: session)
                        .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { showChange = false } } }
                }
            }
            .confirmationDialog("Disconnect this device?", isPresented: $showDisconnect, titleVisibility: .visible) {
                Button("Disconnect", role: .destructive) {
                    do { try session.disconnect() } catch { self.error = error.localizedDescription }
                }
            } message: { Text("The saved access token will be removed. Existing cloud runs keep their durable state.") }
        }
    }
    private func checkHealth() async {
        do { health = try await api.health(); error = nil }
        catch { health = nil; self.error = error.localizedDescription }
    }
}
