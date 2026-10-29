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

@Test @MainActor func attachRequiresExplicitTargetAndNeverSendsBlankDraft() async throws {
    let transport = ScriptedTransport([])
    let conversation = try ThreadConversation(api: api(transport), projectID: "p", threadID: "t", persistence: MemorySecureStore(), storageKey: "thread")
    await conversation.submit(mode: "work", targetID: nil)
    conversation.text = "execute"
    await conversation.submit(mode: "attach", targetID: nil)
    #expect(await transport.requests.isEmpty)
    #expect(conversation.error != nil)
}

@Test(arguments: [nil, "native-runtime"] as [String?]) @MainActor func workPostsWithOptionalNativeTargetAndRetainsUnknownOutcome(targetID: String?) async throws {
    let transport = ScriptedTransport([.failure])
    let conversation = try ThreadConversation(api: api(transport), projectID: "p", threadID: "t", persistence: MemorySecureStore(), storageKey: "thread")
    conversation.text = "Execute using core memory"
    await conversation.submit(mode: "work", targetID: targetID)
    let request = try #require(await transport.requests.first)
    #expect(request.httpMethod == "POST")
    #expect(request.url?.path == "/api/runs")
    let body = try #require(request.httpBody)
    let input = try JSONDecoder().decode(RunInput.self, from: body)
    #expect(input.mode == "work")
    #expect(input.targetId == targetID)
    #expect(input.input == "Execute using core memory")
    #expect(input.projectId == "p")
    #expect(input.threadId == "t")
    if targetID == nil {
        let fields = try #require(JSONSerialization.jsonObject(with: body) as? [String: Any])
        #expect(fields["targetId"] == nil)
    }
    #expect(conversation.hasUnconfirmedSubmission)
    await conversation.submit(mode: "work", targetID: targetID)
    #expect(await transport.requests.count == 1)
}

@Test @MainActor func discussRejectsNativeExecutionTargetBeforeSubmitting() async throws {
    let transport = ScriptedTransport([])
    let conversation = try ThreadConversation(api: api(transport), projectID: "p", threadID: "t", persistence: MemorySecureStore(), storageKey: "thread")
    conversation.text = "Answer using core memory"
    await conversation.submit(mode: "discuss", targetID: "native-runtime")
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
    var project = source
    project.id = "p"; project.kind = "project"
    #expect(ResourceSelection.runtimeTargets([project, source, workspace, unscoped], projectID: "p", mode: "attach").map(\.id) == ["workspace-1"])
    source.enabled = false
    #expect(ResourceSelection.runtimeTargets([project, source, workspace], projectID: "p", mode: "attach").isEmpty)
}

@Test(arguments: ["work", "attach"]) func workspaceRuntimeChoicesRespectExplicitCapabilitiesAndLegacyInheritance(mode: String) throws {
    var source = try ContractFixtures.load().decode(Resource.self, key: "Resource")
    source.id = "source"; source.kind = "source"; source.parentId = nil
    source.capabilities = ["runtime.prompt", "terminal.attach"]
    source.config = [:]
    var workspace = source
    workspace.id = "workspace"; workspace.kind = "workspace"; workspace.parentId = "p"
    workspace.config = ["sourceId": .string(source.id), "nativeTargetId": .string("w1:p1")]
    workspace.capabilities = ["context.search"]
    var project = source
    project.id = "p"; project.kind = "project"
    #expect(ResourceSelection.runtimeTargets([project, source, workspace], projectID: "p", mode: mode).isEmpty)
    workspace.capabilities = []
    #expect(ResourceSelection.runtimeTargets([project, source, workspace], projectID: "p", mode: mode).map(\.id) == ["workspace"])
    workspace.capabilities = [mode == "attach" ? "terminal.attach" : "runtime.prompt"]
    #expect(ResourceSelection.runtimeTargets([project, source, workspace], projectID: "p", mode: mode).map(\.id) == ["workspace"])
    source.capabilities = []
    #expect(ResourceSelection.runtimeTargets([project, source, workspace], projectID: "p", mode: mode).isEmpty)
}

@Test func workspaceRuntimeChoicesRejectForeignSourceScopeAndDisabledSourceAncestors() throws {
    var project = try ContractFixtures.load().decode(Resource.self, key: "Resource")
    project.id = "p"; project.kind = "project"; project.parentId = nil
    var device = project
    device.id = "device"; device.kind = "device"
    var source = project
    source.id = "source"; source.kind = "source"; source.parentId = device.id; source.capabilities = ["runtime.prompt"]
    source.config = ["projectId": .string("other-project")]
    var workspace = project
    workspace.id = "workspace"; workspace.kind = "workspace"; workspace.parentId = "p"; workspace.capabilities = []
    workspace.config = ["sourceId": .string(source.id), "nativeTargetId": .string("w1:p1")]
    #expect(ResourceSelection.runtimeTargets([project, device, source, workspace], projectID: "p", mode: "work").isEmpty)
    source.config = [:]
    device.enabled = false
    #expect(ResourceSelection.runtimeTargets([project, device, source, workspace], projectID: "p", mode: "work").isEmpty)
    device.enabled = true
    #expect(ResourceSelection.runtimeTargets([project, device, source, workspace], projectID: "p", mode: "work").map(\.id) == ["workspace"])
    source.ownerId = "other-owner"
    #expect(ResourceSelection.runtimeTargets([project, device, source, workspace], projectID: "p", mode: "work").isEmpty)
}

@Test func runtimeChoicesRejectBlankNativeTargetsAndSourcesParentedToAnotherProject() throws {
    var project = try ContractFixtures.load().decode(Resource.self, key: "Resource")
    project.id = "p"; project.kind = "project"; project.parentId = nil
    var otherProject = project
    otherProject.id = "other-project"
    var source = project
    source.id = "source"; source.kind = "source"; source.parentId = otherProject.id; source.capabilities = ["runtime.prompt"]
    source.config = ["projectId": .string("p"), "nativeTargetId": .string("w1:p1")]
    #expect(ResourceSelection.runtimeTargets([project, otherProject, source], projectID: "p", mode: "work").isEmpty)
    source.parentId = nil
    source.config["nativeTargetId"] = .string(" \n ")
    #expect(ResourceSelection.runtimeTargets([project, source], projectID: "p", mode: "work").isEmpty)
}

@Test @MainActor func socialWorkBindingWithoutNativeTargetsUsesCloudPi() async throws {
    var project = try ContractFixtures.load().decode(Resource.self, key: "Resource")
    project.id = "p"; project.kind = "project"; project.parentId = nil
    let resources = try JSONEncoder().encode([project])
    let transport = ScriptedTransport([.json(resources), .json(try JSONEncoder().encode(project)), .json(resources)])
    let registry = ResourceRegistry(api: api(transport))
    await registry.reload()
    let input = SocialBindingInput(connectionId: "connection", senderId: "sender", chatId: "chat", projectId: "p", threadId: "thread", execution: SocialExecution(mode: "work"))
    #expect(await registry.bindSocial(input))
    let request = try #require(await transport.requests.first(where: { $0.httpMethod == "POST" }))
    let body = try #require(request.httpBody)
    let submitted = try JSONDecoder().decode(SocialBindingInput.self, from: body)
    #expect(submitted.execution?.mode == "work")
    #expect(submitted.execution?.targetId == nil)
    let fields = try #require(JSONSerialization.jsonObject(with: body) as? [String: Any])
    let execution = try #require(fields["execution"] as? [String: String])
    #expect(execution == ["mode": "work"])
}

@Test @MainActor func socialWorkBindingValidatesExplicitTargetAndDiscussHasNoTarget() async throws {
    var project = try ContractFixtures.load().decode(Resource.self, key: "Resource")
    project.id = "p"; project.kind = "project"; project.parentId = nil
    var target = project
    target.id = "runtime"; target.kind = "source"; target.capabilities = ["runtime.prompt"]
    target.config = ["projectId": .string("p"), "nativeTargetId": .string("w1:p1")]
    let resources = try JSONEncoder().encode([project, target])
    let transport = ScriptedTransport([.json(resources), .json(try JSONEncoder().encode(project)), .json(resources)])
    let registry = ResourceRegistry(api: api(transport))
    await registry.reload()
    var input = SocialBindingInput(connectionId: "connection", senderId: "sender", chatId: "chat", projectId: "p", threadId: "thread", execution: SocialExecution(mode: "work", targetId: ""))
    #expect(!(await registry.bindSocial(input)))
    #expect(await transport.requests.count == 1)
    input.execution = SocialExecution(mode: "work", targetId: "other-project-target")
    #expect(!(await registry.bindSocial(input)))
    #expect(await transport.requests.count == 1)
    input.execution = SocialExecution(mode: "discuss", targetId: target.id)
    #expect(!(await registry.bindSocial(input)))
    #expect(await transport.requests.count == 1)
    input.execution = SocialExecution(mode: "work", targetId: target.id)
    #expect(await registry.bindSocial(input))
    let request = try #require(await transport.requests.first(where: { $0.httpMethod == "POST" }))
    let submitted = try JSONDecoder().decode(SocialBindingInput.self, from: #require(request.httpBody))
    #expect(submitted.execution?.mode == "work")
    #expect(submitted.execution?.targetId == "runtime")
}

@Test @MainActor func socialBindingResourceEditsPreserveJSONAndRevisionWhileNormalizingLegacyDiscussion() async throws {
    var binding = try ContractFixtures.load().decode(Resource.self, key: "Resource")
    binding.kind = "social"; binding.parentId = "p"
    binding.config = ["connectionId": .string("connection"), "senderId": .string("sender"), "chatId": .string("chat"), "threadId": .string("thread"), "extra": .object(["keep": .bool(true)])]
    let transport = ScriptedTransport([.json(try JSONEncoder().encode(binding)), .json(Data("[]".utf8))])
    let registry = ResourceRegistry(api: api(transport))
    let input = ResourceInput(kind: binding.kind, name: binding.name, parentId: binding.parentId, enabled: true, config: binding.config, capabilities: binding.capabilities)
    #expect(await registry.save(existing: binding, input: input))
    let request = try #require(await transport.requests.first)
    let update = try JSONDecoder().decode(ResourceUpdate.self, from: #require(request.httpBody))
    #expect(update.revision == binding.revision)
    #expect(update.patch.config?["execution"] == .object(["mode": .string("discuss")]))
    #expect(update.patch.config?["extra"] == .object(["keep": .bool(true)]))
    #expect(update.patch.config?["connectionId"] == .string("connection"))
    #expect(update.patch.parentId == "p")
}

@Test @MainActor func socialBindingResourceEditsKeepRevisionAndConfigWhenChoosingCloudWork() async throws {
    var binding = try ContractFixtures.load().decode(Resource.self, key: "Resource")
    binding.kind = "social"; binding.parentId = "p"
    binding.config = ["connectionId": .string("connection"), "threadId": .string("thread"), "extra": .object(["keep": .bool(true)]), "execution": .object(["mode": .string("work"), "targetId": .string("old-native")])]
    let transport = ScriptedTransport([.json(try JSONEncoder().encode(binding)), .json(Data("[]".utf8))])
    let registry = ResourceRegistry(api: api(transport))
    let configuration = try SocialExecutionConfiguration.setting(SocialExecution(mode: "work"), in: binding.config)
    let input = ResourceInput(kind: binding.kind, name: binding.name, parentId: binding.parentId, enabled: true, config: configuration, capabilities: binding.capabilities)
    #expect(await registry.save(existing: binding, input: input))
    let request = try #require(await transport.requests.first)
    let update = try JSONDecoder().decode(ResourceUpdate.self, from: #require(request.httpBody))
    #expect(update.revision == binding.revision)
    #expect(update.patch.config?["execution"] == .object(["mode": .string("work")]))
    #expect(update.patch.config?["extra"] == .object(["keep": .bool(true)]))
    #expect(update.patch.config?["connectionId"] == .string("connection"))
}

@Test @MainActor func socialBindingResourceEditsRejectUnavailableWorkAndMalformedExecutionWithoutSaving() async throws {
    var binding = try ContractFixtures.load().decode(Resource.self, key: "Resource")
    binding.kind = "social"; binding.parentId = "p"
    binding.config = ["connectionId": .string("connection"), "execution": .object(["mode": .string("work"), "targetId": .string("unavailable")])]
    let transport = ScriptedTransport([.json(try JSONEncoder().encode(binding)), .json(Data("[]".utf8))])
    let registry = ResourceRegistry(api: api(transport))
    var input = ResourceInput(kind: binding.kind, name: binding.name, parentId: binding.parentId, enabled: true, config: binding.config, capabilities: binding.capabilities)
    #expect(!(await registry.save(existing: binding, input: input)))
    #expect(await transport.requests.isEmpty)
    for invalid: JSONValue in [.object(["mode": .string("attach")]), .object(["mode": .string("discuss"), "targetId": .string("runtime")]), .object(["mode": .string("discuss"), "targetId": .null]), .object(["mode": .string("discuss"), "unexpected": .bool(true)]), .string("work")] {
        input.config["execution"] = invalid
        #expect(!(await registry.save(existing: binding, input: input)))
    }
    #expect(await transport.requests.isEmpty)
    #expect(registry.error != nil)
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

@Test func runtimeAndBindingChoicesRejectDisabledAncestorsAndRespectSourceIdentity() throws {
    var project = try ContractFixtures.load().decode(Resource.self, key: "Resource")
    project.id = "p"; project.enabled = true
    var device = project
    device.id = "device"; device.kind = "device"; device.enabled = false
    var source = project
    source.id = "source"; source.kind = "source"; source.parentId = device.id
    source.capabilities = ["runtime.prompt"]
    source.config = ["projectId": .string("p"), "nativeTargetId": .string("native")]
    let principal = Principal(ownerId: source.ownerId, subjectId: source.id, admin: false, projectIds: ["p"])
    #expect(ResourceSelection.runtimeTargets([project, device, source], projectID: "p", mode: "work").isEmpty)
    #expect(ResourceSelection.bindingSources([project, device, source], principal: principal).isEmpty)
    device.enabled = true
    #expect(ResourceSelection.bindingSources([project, device, source], principal: principal).map(\.id) == [source.id])
    #expect(ResourceSelection.bindingSources([project, device, source], principal: Principal(ownerId: source.ownerId, subjectId: "phone", admin: false, projectIds: ["p"])).isEmpty)
    project.enabled = false
    #expect(ResourceSelection.runtimeTargets([project, device, source], projectID: "p", mode: "work").isEmpty)
    source.parentId = "missing"
    #expect(!ResourceSelection.isEffectivelyEnabled(source, in: [source]))
    // A source grant can see its own record while the device ancestor remains private.
    #expect(ResourceSelection.bindingSources([source], principal: principal).map(\.id) == [source.id])
    source.parentId = source.id
    #expect(!ResourceSelection.isEffectivelyEnabled(source, in: [source]))
}

@Test @MainActor func pairingConfirmationRefreshesBeforeEnablingAndUsesTheFreshRevision() async throws {
    var connection = try ContractFixtures.load().decode(Resource.self, key: "Resource")
    connection.kind = "social"; connection.enabled = false
    connection.config = ["platform": .string("wechat"), "credentialRef": .string("WECHAT_ACCOUNT")]
    var paired = connection
    paired.revision += 1
    paired.config["accountId"] = .string("bot-id")
    var enabled = paired
    enabled.enabled = true; enabled.revision += 1
    let transport = ScriptedTransport([
        .json(try JSONEncoder().encode(WeChatLogin(loginId: "private", status: "wait", qrcodeUrl: "https://pair.example/private"))),
        .json(try JSONEncoder().encode(WeChatLogin(loginId: "private", status: "confirmed", credentialRef: "WECHAT_ACCOUNT", scannerId: "scanner"))),
        .json(try JSONEncoder().encode([paired])),
        .json(try JSONEncoder().encode(enabled)), .json(try JSONEncoder().encode([enabled]))
    ])
    let registry = ResourceRegistry(api: api(transport))
    let control = SocialConnectionControl(registry: registry, resource: connection, principal: Principal(ownerId: connection.ownerId, subjectId: "admin", admin: true, projectIds: []))
    #expect(!control.canEnable)
    await control.begin()
    #expect(control.login?.qrcodeUrl != nil)
    await control.poll(verifyCode: "012345")
    #expect(control.login?.qrcodeUrl == nil)
    #expect(control.login?.scannerId == "scanner")
    #expect(control.canEnable)
    await control.enable()
    let requests = await transport.requests
    #expect(requests.map(\.httpMethod) == ["POST", "POST", "GET", "PATCH", "GET"])
    let update = try JSONDecoder().decode(ResourceUpdate.self, from: #require(requests[3].httpBody))
    #expect(update.revision == paired.revision)
    #expect(update.patch.enabled == true)
    #expect(update.patch.config == nil)
    control.clearTransient()
    #expect(control.login == nil)
    #expect(!control.canEnable)
}

@Test @MainActor func pairingRefreshFailureCannotEnableAndScopedUsersCannotControlConnections() async throws {
    var connection = try ContractFixtures.load().decode(Resource.self, key: "Resource")
    connection.kind = "social"; connection.enabled = false
    connection.config = ["platform": .string("wechat")]
    let transport = ScriptedTransport([.json(try JSONEncoder().encode(WeChatLogin(loginId: "private", status: "confirmed"))), .failure])
    let registry = ResourceRegistry(api: api(transport))
    let principal = Principal(ownerId: connection.ownerId, subjectId: "admin", admin: true, projectIds: [])
    let control = SocialConnectionControl(registry: registry, resource: connection, principal: principal)
    await control.begin()
    #expect(!control.canEnable)
    #expect(control.error != nil)
    await control.enable()
    #expect(await transport.requests.count == 2)
    let scoped = SocialConnectionControl(registry: registry, resource: connection, principal: Principal(ownerId: connection.ownerId, subjectId: "phone", admin: false, projectIds: []))
    await scoped.begin(); await scoped.checkStatus(); await scoped.reconnect()
    #expect(await transport.requests.count == 2)
    let foreign = SocialConnectionControl(registry: registry, resource: connection, principal: Principal(ownerId: "other-owner", subjectId: "admin", admin: true, projectIds: []))
    await foreign.begin()
    #expect(await transport.requests.count == 2)
}

@Test @MainActor func pairingRetainsThePrivateQRCodeWhileWaitingAndDiscardsLateRepliesAfterDismissal() async throws {
    var connection = try ContractFixtures.load().decode(Resource.self, key: "Resource")
    connection.kind = "social"; connection.config = ["platform": .string("wechat")]
    let transport = ScriptedTransport([
        .json(try JSONEncoder().encode(WeChatLogin(loginId: "private", status: "wait", qrcodeUrl: "https://pair.example/private"))),
        .json(try JSONEncoder().encode(WeChatLogin(loginId: "private", status: "wait")))
    ])
    let registry = ResourceRegistry(api: api(transport))
    let principal = Principal(ownerId: connection.ownerId, subjectId: "admin", admin: true, projectIds: [])
    let control = SocialConnectionControl(registry: registry, resource: connection, principal: principal)
    await control.begin(); await control.poll()
    #expect(control.login?.qrcodeUrl == "https://pair.example/private")
    let paused = PausedOperationalTransport()
    let pendingRegistry = ResourceRegistry(api: AnywhereAPI(connection: try CoreConnection(origin: "https://core.example", token: "scope-123"), transport: paused))
    let pending = SocialConnectionControl(registry: pendingRegistry, resource: connection, principal: principal)
    let task = Task { await pending.begin() }
    await paused.waitUntilStarted()
    pending.clearTransient()
    await paused.finish(try JSONEncoder().encode(WeChatLogin(loginId: "late", status: "wait", qrcodeUrl: "https://pair.example/late")))
    await task.value
    #expect(pending.login == nil)
    #expect(!pending.isBusy)
    let tokens = AccessTokenControl(api: AnywhereAPI(connection: try CoreConnection(origin: "https://core.example", token: "scope-123"), transport: paused), principal: principal)
    let issue = Task { await tokens.issue(TokenInput(subjectId: "device", projectIds: [], label: "Device")) }
    await paused.waitUntilStarted()
    tokens.clearTransient()
    await paused.finish(try JSONEncoder().encode(TokenResponse(id: "grant", token: "late-token")))
    await issue.value
    #expect(tokens.issued == nil)
}

private actor PausedOperationalTransport: HTTPTransport {
    private var started: CheckedContinuation<Void, Never>?
    private var completion: CheckedContinuation<Data, Never>?
    func waitUntilStarted() async {
        if completion != nil { return }
        await withCheckedContinuation { started = $0 }
    }
    func finish(_ bytes: Data) { let current = completion; completion = nil; current?.resume(returning: bytes) }
    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let data = await withCheckedContinuation { continuation in
            completion = continuation
            started?.resume(); started = nil
        }
        return (data, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }
}

@Test @MainActor func accessTokensAreTransientAndRequireAdministratorAccess() async throws {
    let issued = TokenResponse(id: "grant", token: "shown-once")
    let transport = ScriptedTransport([.json(try JSONEncoder().encode(issued)), .json(Data(#"{"ok":true}"#.utf8))])
    let control = AccessTokenControl(api: api(transport), principal: Principal(ownerId: "owner", subjectId: "admin", admin: true, projectIds: []))
    await control.issue(TokenInput(subjectId: "source", projectIds: ["p"], label: "Connector"))
    #expect(control.issued == issued)
    await control.revoke(id: issued.id)
    #expect(control.issued == nil)
    control.clearTransient()
    let scoped = AccessTokenControl(api: api(transport), principal: Principal(ownerId: "owner", subjectId: "phone", admin: false, projectIds: []))
    await scoped.issue(TokenInput(subjectId: "source", projectIds: [], label: "Denied"))
    await scoped.revoke(id: "grant")
    #expect(await transport.requests.count == 2)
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
