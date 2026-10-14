import Foundation
import Testing
@testable import AnywhereCore

// A missing refresh, automatic resubmission, or scope drift breaks these journeys.
@Test @MainActor func conversationResumesDurableRunsAndRetainsPartialFailureOutput() async throws {
    let fixture = try ContractFixtures.load().decode(Run.self, key: "Run")
    var running = fixture
    running.state = "running"
    running.output = "partial"
    var failed = running
    failed.state = "failed"
    failed.error = "Runtime stopped"
    let transport = ScriptedTransport([
        .json(try JSONEncoder().encode([running])), .json(try JSONEncoder().encode([failed]))
    ])
    let conversation = try ThreadConversation(api: api(transport), projectID: fixture.projectId, threadID: fixture.threadId, persistence: MemorySecureStore(), storageKey: "thread")
    await conversation.refresh()
    #expect(conversation.isPollingNeeded)
    #expect(conversation.runs.first?.output == "partial")
    await conversation.refresh()
    #expect(!conversation.isPollingNeeded)
    #expect(conversation.runs.first?.error == "Runtime stopped")
    #expect(conversation.runs.first?.output == "partial")
}

@Test @MainActor func knownActiveRunStillPollsWhenDurableListOmitsIt() async throws {
    var running = try ContractFixtures.load().decode(Run.self, key: "Run")
    running.state = "running"
    var completed = running
    completed.state = "completed"; completed.output = "Newest completed output"
    let transport = ScriptedTransport([.json(try JSONEncoder().encode([running])), .json(try JSONEncoder().encode([Run]())), .json(try JSONEncoder().encode(completed))])
    let conversation = try ThreadConversation(api: api(transport), projectID: running.projectId, threadID: running.threadId, persistence: MemorySecureStore(), storageKey: "thread")
    await conversation.refresh()
    await conversation.refresh()
    #expect(conversation.runs.first?.output == "Newest completed output")
    #expect(conversation.runs.first?.state == "completed")
    #expect(await transport.requests.last?.url?.path == "/api/runs/\(running.id)")
}

@Test @MainActor func acceptedActiveRunSurvivesProcessRestartAndBoundedHistory() async throws {
    var running = try ContractFixtures.load().decode(Run.self, key: "Run")
    running.state = "running"
    let store = MemorySecureStore()
    // Restore a persisted request identity using the actual outbound wire body.
    let pendingTransport = ScriptedTransport([.failure])
    let first = try ThreadConversation(api: api(pendingTransport), projectID: running.projectId, threadID: running.threadId, persistence: store, storageKey: "thread")
    first.text = "A long task"
    await first.submit(mode: "discuss", targetID: nil)
    let request = try #require(await pendingTransport.requests.first)
    running.requestId = try JSONDecoder().decode(RunInput.self, from: try #require(request.httpBody)).requestId
    let accepting = ScriptedTransport([.json(try JSONEncoder().encode([running]))])
    let second = try ThreadConversation(api: api(accepting), projectID: running.projectId, threadID: running.threadId, persistence: store, storageKey: "thread")
    await second.refresh()
    var completed = running
    completed.state = "completed"; completed.output = "Recovered after restart"
    let recovery = ScriptedTransport([.json(try JSONEncoder().encode([Run]())), .json(try JSONEncoder().encode(completed))])
    let restored = try ThreadConversation(api: api(recovery), projectID: running.projectId, threadID: running.threadId, persistence: store, storageKey: "thread")
    await restored.refresh()
    #expect(restored.runs.first?.output == "Recovered after restart")
}

@Test @MainActor func uncertainSubmissionSurvivesRestartAndReconcilesWithoutPostingAgain() async throws {
    let fixture = try ContractFixtures.load().decode(Run.self, key: "Run")
    let persistence = MemorySecureStore()
    let transport = ScriptedTransport([.failure, .json(try JSONEncoder().encode([Run]()))])
    let conversation = try ThreadConversation(api: api(transport), projectID: fixture.projectId, threadID: fixture.threadId, persistence: persistence, storageKey: "thread")
    conversation.text = "Keep this idea"
    await conversation.submit(mode: "discuss", targetID: nil)
    #expect(conversation.hasUnconfirmedSubmission)
    #expect(conversation.text == "Keep this idea")
    let request = try #require(await transport.requests.first)
    let submitted = try JSONDecoder().decode(RunInput.self, from: try #require(request.httpBody))
    let restored = try ThreadConversation(api: api(transport), projectID: fixture.projectId, threadID: fixture.threadId, persistence: persistence, storageKey: "thread")
    #expect(restored.hasUnconfirmedSubmission)
    await restored.submit(mode: "discuss", targetID: nil)
    await restored.refresh()
    #expect(await transport.requests.count == 2)
    #expect(await transport.requests.last?.httpMethod == "GET")
    var accepted = fixture
    accepted.requestId = submitted.requestId
    accepted.input = submitted.input
    let recoveredTransport = ScriptedTransport([.json(try JSONEncoder().encode([accepted]))])
    let recovered = try ThreadConversation(api: api(recoveredTransport), projectID: fixture.projectId, threadID: fixture.threadId, persistence: persistence, storageKey: "thread")
    await recovered.refresh()
    #expect(!recovered.hasUnconfirmedSubmission)
    #expect(recovered.text.isEmpty)
    #expect(recovered.runs.first?.input == "Keep this idea")
}

@Test @MainActor func runtimeDispatchRequiresExplicitTargetAndNeverSendsBlankDraft() async throws {
    let transport = ScriptedTransport([])
    let conversation = try ThreadConversation(api: api(transport), projectID: "p", threadID: "t", persistence: MemorySecureStore(), storageKey: "thread")
    await conversation.submit(mode: "discuss", targetID: nil)
    conversation.text = "execute"
    await conversation.submit(mode: "work", targetID: nil)
    #expect(await transport.requests.isEmpty)
    #expect(conversation.error != nil)
}

@Test @MainActor func searchKeepsProjectScopeAndFetchesOriginalNeighbors() async throws {
    let fixture = try ContractFixtures.load()
    let transport = ScriptedTransport([.json(try fixture.raw("SearchResult")), .json(try JSONEncoder().encode([fixture.decode(ContextItem.self, key: "ContextItem")]))])
    let search = ContextSearch(api: api(transport))
    await search.search(text: "risk", projectID: "project-1", mode: "hybrid")
    let firstRequest = try #require(await transport.requests.first)
    let query = try JSONDecoder().decode(SearchQuery.self, from: try #require(firstRequest.httpBody))
    #expect(query.projectId == "project-1")
    let hit = try #require(search.result?.hits.first)
    await search.fetch(hit.item)
    #expect(search.originals.first?.archiveId == "archive-1")
    #expect(search.originals.first?.nativeSessionId == hit.item.nativeSessionId)
    #expect(await transport.requests.last?.url?.query == "neighbors=2")
}

@Test @MainActor func connectionIsSavedOnlyAfterAuthenticationAndRestoresWithoutPlaintextDefaults() async throws {
    let store = MemorySecureStore()
    let transport = ScriptedTransport([.status(401), .json(try ContractFixtures.load().raw("Principal"))])
    let session = AppSession(persistence: store, transport: transport)
    await session.connect(origin: "https://core.example", token: "scope-123")
    #expect(session.api == nil)
    #expect(try store.read(key: "connection") == nil)
    await session.connect(origin: "https://core.example", token: "scope-123")
    #expect(session.principal?.subjectId != nil)
    let saved = try #require(try store.read(key: "connection"))
    #expect(!saved.isEmpty)
    let restored = AppSession(persistence: store, transport: ScriptedTransport([.json(try ContractFixtures.load().raw("Principal"))]))
    await restored.restore()
    #expect(restored.principal?.ownerId == session.principal?.ownerId)
    try restored.disconnect()
    #expect(try store.read(key: "connection") == nil)
    #expect(restored.api == nil)
}

@Test @MainActor func reconnectReplacesCachedClientEvenForSameOriginAndSubject() async throws {
    let fixtures = try ContractFixtures.load()
    let transport = ScriptedTransport([.json(try fixtures.raw("Principal")), .json(try fixtures.raw("Principal")), .json(Data("[]".utf8))])
    let session = AppSession(persistence: MemorySecureStore(), transport: transport)
    await session.connect(origin: "https://core.example", token: "old-scoped-token")
    let firstConnection = session.connectionID
    await session.connect(origin: "https://core.example", token: "new-scoped-token")
    #expect(firstConnection != session.connectionID)
    _ = try await session.api?.resources()
    #expect(await transport.requests.last?.value(forHTTPHeaderField: "Authorization") == "Bearer new-scoped-token")
}

@Test func voiceTranscriptKeepsTypedPrefixAndReplacesPartialRecognition() {
    var transcript = SpeechDraft(prefix: "Remember this")
    #expect(transcript.apply("first partial") == "Remember this\nfirst partial")
    #expect(transcript.apply("final sentence") == "Remember this\nfinal sentence")
}

@Test func runtimeChoicesExcludeDisabledWrongCapabilityAndOtherProjects() throws {
    var source = try ContractFixtures.load().decode(Resource.self, key: "Resource")
    source.kind = "source"
    source.capabilities = ["runtime.prompt"]
    source.config = ["projectId": .string("p"), "nativeTargetId": .string("w1:p1")]
    var other = source
    other.id = "other"; other.config["projectId"] = .string("other-project")
    var disabled = source
    disabled.id = "disabled"; disabled.enabled = false
    #expect(ResourceSelection.runtimeTargets([source, other, disabled], projectID: "p", mode: "work").map(\.id) == [source.id])
    #expect(ResourceSelection.runtimeTargets([source], projectID: "p", mode: "attach").isEmpty)
}

@Test func runtimeChoicesIncludeScopedWorkspacesWithSourceCapabilities() throws {
    var source = try ContractFixtures.load().decode(Resource.self, key: "Resource")
    source.id = "source-1"; source.kind = "source"; source.capabilities = ["runtime.prompt", "terminal.attach"]
    source.config = [:]
    var workspace = source
    workspace.id = "workspace-1"; workspace.kind = "workspace"; workspace.parentId = "p"
    workspace.config = ["sourceId": .string("source-1"), "nativeTargetId": .string("w1:p1")]
    var unscoped = source
    unscoped.id = "unscoped"; unscoped.config = ["nativeTargetId": .string("w1:p2")]
    #expect(ResourceSelection.runtimeTargets([source, workspace, unscoped], projectID: "p", mode: "attach").map(\.id) == ["workspace-1"])
}

@Test @MainActor func registryEditsKeepRevisionAndReloadAuthoritativeResources() async throws {
    let fixture = try ContractFixtures.load()
    let resource = try fixture.decode(Resource.self, key: "Resource")
    var updated = resource
    updated.name = "Renamed project"; updated.revision += 1
    let transport = ScriptedTransport([.json(try fixture.raw("Resource")), .json(try JSONEncoder().encode([updated]))])
    let registry = ResourceRegistry(api: api(transport))
    #expect(await registry.save(existing: resource, input: ResourceInput(kind: resource.kind, name: "Renamed project", enabled: true, config: [:], capabilities: [])))
    #expect(registry.resources.first?.name == "Renamed project")
    let request = try #require(await transport.requests.first)
    let body = try #require(request.httpBody)
    let update = try JSONDecoder().decode(ResourceUpdate.self, from: body)
    #expect(update.revision == resource.revision)
    #expect(update.patch.name == "Renamed project")
}

private func api(_ transport: ScriptedTransport) -> AnywhereAPI {
    AnywhereAPI(connection: try! CoreConnection(origin: "https://core.example", token: "scope-123"), transport: transport)
}

@MainActor private final class MemorySecureStore: SecureStore {
    private var values: [String: Data] = [:]
    func read(key: String) throws -> Data? { values[key] }
    func write(_ data: Data, key: String) throws { values[key] = data }
    func remove(key: String) throws { values.removeValue(forKey: key) }
}

private actor ScriptedTransport: HTTPTransport {
    enum Reply: Sendable { case json(Data), status(Int), failure }
    private var replies: [Reply]
    private(set) var requests: [URLRequest] = []
    init(_ replies: [Reply]) { self.replies = replies }
    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        guard !replies.isEmpty else { throw URLError(.badServerResponse) }
        let reply = replies.removeFirst()
        let status: Int
        let data: Data
        switch reply {
        case .failure: throw URLError(.networkConnectionLost)
        case .json(let body): status = 200; data = body
        case .status(let code): status = code; data = Data()
        }
        return (data, HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
    }
}
