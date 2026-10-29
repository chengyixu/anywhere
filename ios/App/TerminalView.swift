import SwiftUI
import UIKit
@preconcurrency import SwiftTerm
import AnywhereCore

struct TerminalScreen: View {
    let registry: ResourceRegistry
    let project: Resource
    let thread: Resource
    @Environment(\.scenePhase) private var scenePhase
    @State private var terminal: TerminalSessionControl
    @State private var target = ""
    @State private var confirmControl = false
    @State private var cols = 100
    @State private var rows = 30

    init(registry: ResourceRegistry, project: Resource, thread: Resource) {
        self.registry = registry; self.project = project; self.thread = thread
        _terminal = State(initialValue: TerminalSessionControl(api: registry.api, projectID: project.id, threadID: thread.id))
    }
    private var targets: [Resource] {
        registry.resources.filter { resource in
            guard ["source", "workspace"].contains(resource.kind),
                  ResourceSelection.isEffectivelyEnabled(resource, in: registry.resources),
                  resource.kind == "workspace" ? resource.parentId == project.id : resource.config["projectId"]?.stringValue == project.id,
                  resource.config["nativeTargetId"]?.stringValue?.isEmpty == false else { return false }
            let sourceID = resource.kind == "source" ? resource.id : resource.config["sourceId"]?.stringValue
            return registry.resources.contains { source in
                source.id == sourceID && source.kind == "source" &&
                ResourceSelection.isEffectivelyEnabled(source, in: registry.resources) && source.capabilities.contains("terminal.observe")
            }
        }
    }
    private var canControlTarget: Bool {
        guard let selected = targets.first(where: { $0.id == target }) else { return false }
        let sourceID = selected.kind == "source" ? selected.id : selected.config["sourceId"]?.stringValue
        return registry.resources.contains { $0.id == sourceID && $0.capabilities.contains("terminal.control") }
    }
    var body: some View {
        VStack(spacing: 12) {
            Picker("Native target", selection: $target) {
                Text("Choose a target").tag("")
                ForEach(targets, id: \.id) { Text($0.name).tag($0.id) }
            }.disabled(!terminal.canOpen)
            HStack {
                Button("Observe") { Task { await terminal.open(targetID: target, cols: cols, rows: rows) } }
                    .disabled(!terminal.canOpen || !targets.contains(where: { $0.id == target }) || scenePhase != .active)
                Button("Take control…") { confirmControl = true }
                    .disabled(!terminal.canOpen || !canControlTarget || scenePhase != .active)
                Spacer()
                Button("Release", role: .destructive) { Task { await terminal.release() } }
                    .disabled(!terminal.isConnected && !terminal.isOpening)
            }
            Text(terminal.canInput ? "Control active. Keyboard input goes to the selected native terminal." : "Read-only observation is the default. Release observation before explicitly taking keyboard control.")
                .font(.footnote).foregroundStyle(.secondary)
            if let session = terminal.session {
                LabeledContent(session.mode == "control" ? "Control" : "Observation", value: session.state.capitalized)
            }
            if terminal.isOpening { ProgressView("Opening terminal") }
            if let error = terminal.error { ErrorNotice(text: error) }
            if targets.isEmpty {
                ContentUnavailableView("No terminal targets", systemImage: "terminal", description: Text("Register an enabled source with terminal observation capability and a native target in this project."))
            } else {
                NativeTerminalView(terminal: terminal, dimensions: { width, height in cols = width; rows = height })
                    .privacySensitive()
                    .accessibilityLabel("Native ANSI terminal")
            }
        }
        .padding()
        .navigationTitle("Terminal")
        .navigationBarTitleDisplayMode(.inline)
        .confirmationDialog("Take keyboard control?", isPresented: $confirmControl, titleVisibility: .visible) {
            Button("Take control") { Task { await terminal.open(targetID: target, mode: "control", cols: cols, rows: rows) } }
        } message: {
            Text("This acquires keyboard and geometry ownership of the selected native terminal. Input with an uncertain outcome will end control and will never be replayed.")
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                await terminal.readPage()
                do { try await Task.sleep(for: .milliseconds(terminal.hasMore ? 10 : 350)) }
                catch { return }
            }
        }
        .onChange(of: scenePhase) { _, phase in if phase != .active { Task { await terminal.release() } } }
        .onDisappear { Task { await terminal.release() } }
    }
}

/// SwiftTerm renders the original ANSI byte stream, including split UTF-8 and escape sequences.
private struct NativeTerminalView: UIViewRepresentable {
    let terminal: TerminalSessionControl
    let dimensions: (Int, Int) -> Void
    func makeCoordinator() -> Coordinator { Coordinator(terminal: terminal, dimensions: dimensions) }
    func makeUIView(context: Context) -> KeyboardTerminalView {
        let view = KeyboardTerminalView(frame: .zero)
        view.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
        view.terminalDelegate = context.coordinator
        view.allowMouseReporting = false
        view.accessibilityIdentifier = "native-terminal"
        return view
    }
    func updateUIView(_ view: KeyboardTerminalView, context: Context) {
        let coordinator = context.coordinator
        view.inputEnabled = terminal.canInput
        if !terminal.canInput { view.resignFirstResponder() }
        if coordinator.sessionID != terminal.session?.id {
            view.getTerminal().resetToInitialState()
            coordinator.sessionID = terminal.session?.id
            coordinator.sequence = 0
        }
        coordinator.feeding = true
        defer { coordinator.feeding = false }
        for frame in terminal.frames where frame.seq > coordinator.sequence {
            guard let bytes = Data(base64Encoded: frame.bytes) else { continue }
            if frame.full { view.getTerminal().resetToInitialState() }
            view.resize(cols: frame.width, rows: frame.height)
            view.feed(byteArray: Array(bytes)[...])
            coordinator.sequence = frame.seq
        }
        let rendered = coordinator.sequence
        if terminal.frames.contains(where: { $0.seq <= rendered }) { Task { @MainActor in terminal.consumedFrames(through: rendered) } }
    }
    static func dismantleUIView(_ view: KeyboardTerminalView, coordinator: Coordinator) {
        view.inputEnabled = false
        view.resignFirstResponder()
        view.terminalDelegate = nil
    }
    @MainActor final class Coordinator: NSObject, @preconcurrency TerminalViewDelegate {
        let terminal: TerminalSessionControl
        let dimensions: (Int, Int) -> Void
        var sessionID: String?
        var sequence = 0
        var feeding = false
        init(terminal: TerminalSessionControl, dimensions: @escaping (Int, Int) -> Void) { self.terminal = terminal; self.dimensions = dimensions }
        func send(source: SwiftTerm.TerminalView, data: ArraySlice<UInt8>) {
            // ANSI device replies are not keyboard input and must not acquire/control the writer.
            guard !feeding, terminal.canInput, let text = String(bytes: data, encoding: .utf8) else { return }
            Task { await terminal.send(text: text) }
        }
        func sizeChanged(source: SwiftTerm.TerminalView, newCols: Int, newRows: Int) {
            guard !feeding else { return }
            let cols = min(500, max(1, newCols)), rows = min(200, max(1, newRows))
            Task { @MainActor in
                dimensions(cols, rows)
                if terminal.canInput { await terminal.resize(cols: cols, rows: rows) }
            }
        }
        func setTerminalTitle(source: SwiftTerm.TerminalView, title: String) {}
        func hostCurrentDirectoryUpdate(source: SwiftTerm.TerminalView, directory: String?) {}
        func scrolled(source: SwiftTerm.TerminalView, position: Double) {}
        func requestOpenLink(source: SwiftTerm.TerminalView, link: String, params: [String: String]) {}
        func rangeChanged(source: SwiftTerm.TerminalView, startY: Int, endY: Int) {}
        func bell(source: SwiftTerm.TerminalView) {}
        func clipboardCopy(source: SwiftTerm.TerminalView, content: Data) {}
    }
}

private final class KeyboardTerminalView: SwiftTerm.TerminalView {
    var inputEnabled = false
    override var canBecomeFirstResponder: Bool { inputEnabled && super.canBecomeFirstResponder }
    // SwiftTerm's keyboard sender reaches TerminalViewDelegate directly. Parser device
    // replies use this separate TerminalDelegate hook and must never become remote input.
    override func send(source: SwiftTerm.Terminal, data: ArraySlice<UInt8>) {}
}
