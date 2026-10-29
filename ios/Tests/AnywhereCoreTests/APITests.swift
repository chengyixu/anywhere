import Foundation
import Testing
@testable import AnywhereCore

@Test func sharedFixturesDecodeEveryNativeAPIModel() throws {
    let fixtures = try ContractFixtures.load()
    #expect(try fixtures.decode(Resource.self, key: "Resource").id == "device-1")
    #expect(try fixtures.decode(Resource.self, key: "Resource").parentId == nil)
    #expect(try fixtures.decode(Run.self, key: "Run").state == "completed")
    #expect(try fixtures.decode(ContextItem.self, key: "ContextItem").archiveId == "archive-1")
    #expect(try fixtures.decode(ContextItem.self, key: "ContextItem").metadata["platformId"] == .string("18446744073709551615"))
    #expect(try fixtures.decode(SearchResult.self, key: "SearchResult").hits.first?.item.text == "那个手机上说的风控想法")
    #expect(try fixtures.decode(ContextPage.self, key: "ContextPage").cursor == 1)
    #expect(try fixtures.decode(Health.self, key: "Health").agent == "unconfigured")
    #expect(try fixtures.decode(SessionBinding.self, key: "SessionBinding").gatewaySessionId == "opaque-gateway-session-1")
    #expect(try fixtures.decode(Principal.self, key: "Principal").admin == false)
    let update = try JSONDecoder().decode(ResourceUpdate.self, from: Data(#"{"patch":{"enabled":false},"revision":1}"#.utf8))
    #expect(update.patch.enabled == false)
    #expect(update.revision == 1)
}

@Test func authenticatedRequestsUseDirectJSONAndEncodeQueryValues() async throws {
    let transport = CapturingTransport(response: Data("[]".utf8), status: 200)
    let client = AnywhereAPI(connection: try CoreConnection(origin: "https://core.example", token: "scope-123"), transport: transport)
    let values = try await client.runs(threadID: "thread /?#中文")
    #expect(values.isEmpty)
    let request = try #require(await transport.request)
    #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer scope-123")
    #expect(request.httpMethod == "GET")
    let url = try #require(request.url)
    let components = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false))
    #expect(components.path == "/api/runs")
    #expect(components.queryItems == [URLQueryItem(name: "threadId", value: "thread /?#中文")])
}

@Test func catchupIsOwnerWideAndNamesOnlyTheConsumerAndLimit() async throws {
    let transport = CapturingTransport(response: try ContractFixtures.load().raw("ContextPage"), status: 200)
    let client = AnywhereAPI(connection: try CoreConnection(origin: "https://core.example", token: "scope-123"), transport: transport)
    let page = try await client.catchup(consumer: "pi", limit: 5)
    #expect(page.cursor == 1)
    let url = try #require(await transport.request?.url)
    let components = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false))
    #expect(components.path == "/api/context/catchup")
    #expect(components.queryItems == [URLQueryItem(name: "consumer", value: "pi"), URLQueryItem(name: "limit", value: "5")])
}

@Test func codedFailuresDoNotExposeCredentialBearingServerBodies() async throws {
    let transport = CapturingTransport(response: Data(#"{"error":{"code":"FORBIDDEN","message":"hidden scope-123"}}"#.utf8), status: 403)
    let client = AnywhereAPI(connection: try CoreConnection(origin: "https://core.example", token: "scope-123"), transport: transport)
    do { _ = try await client.resources(); Issue.record("Expected authorization failure") }
    catch let error as APIClientError {
        #expect(error.status == 403)
        #expect(error.code == "FORBIDDEN")
        #expect(!error.localizedDescription.contains("scope-123"))
    }
    #expect(await transport.count == 1)
}

@Test func runSubmissionUsesStableIDAndDoesNotAutomaticallyRepeat() async throws {
    let transport = CapturingTransport(response: Data(#"{"error":{"code":"UNAVAILABLE","message":"not available"}}"#.utf8), status: 503)
    let client = AnywhereAPI(connection: try CoreConnection(origin: "https://core.example", token: "scope-123"), transport: transport)
    let input = RunInput(threadId: "t", input: "editable voice", requestId: "stable-1", mode: "discuss")
    do { _ = try await client.submit(input); Issue.record("Expected unavailable") } catch {}
    let request = try #require(await transport.request)
    let wire = try JSONSerialization.jsonObject(with: try #require(request.httpBody)) as? [String: Any]
    #expect(wire?["requestId"] as? String == "stable-1")
    #expect(wire?["mode"] as? String == "discuss")
    #expect(wire?["targetId"] == nil)
    #expect(await transport.count == 1)
}

@Test func resourcePatchSendsRevisionAndPreservesDynamicConfiguration() async throws {
    let transport = CapturingTransport(response: try ContractFixtures.load().raw("Resource"), status: 200)
    let client = AnywhereAPI(connection: try CoreConnection(origin: "https://core.example", token: "scope-123"), transport: transport)
    _ = try await client.updateResource(id: "id /?#", patch: ResourcePatch(name: "Updated", config: ["nested": .array([.integer(0), .null])]), revision: 7)
    let request = try #require(await transport.request)
    #expect(request.httpMethod == "PATCH")
    #expect(request.url?.absoluteString == "https://core.example/api/resources/id%20%2F%3F%23")
    let wire = try JSONSerialization.jsonObject(with: try #require(request.httpBody)) as? [String: Any]
    #expect(wire?["revision"] as? Int == 7)
    #expect((wire?["patch"] as? [String: Any])?["name"] as? String == "Updated")
}

@Test func searchReportsSemanticUnavailabilityWithoutInventingResults() async throws {
    let transport = CapturingTransport(response: Data(#"{"hits":[],"semantic":"unavailable","notice":"Semantic model is not configured"}"#.utf8), status: 200)
    let client = AnywhereAPI(connection: try CoreConnection(origin: "https://core.example", token: "scope-123"), transport: transport)
    let result = try await client.search(SearchQuery(query: "idea", limit: 12, mode: "hybrid"))
    #expect(result.semantic == "unavailable")
    #expect(result.hits.isEmpty)
    #expect(result.notice == "Semantic model is not configured")
}

@Test func invalidJSONIsAnExplicitContractFailure() async throws {
    let transport = CapturingTransport(response: Data(#"{"data":[]}"#.utf8), status: 200)
    let client = AnywhereAPI(connection: try CoreConnection(origin: "https://core.example", token: "scope-123"), transport: transport)
    do { _ = try await client.resources(); Issue.record("Expected direct-JSON contract error") }
    catch let error as APIClientError { #expect(error.code == "INVALID_RESPONSE") }
}

@Test func socialAndSessionBindingsUseCanonicalInputs() async throws {
    let fixtures = try ContractFixtures.load()
    let transport = CapturingTransport(response: try fixtures.raw("Resource"), status: 201)
    let client = AnywhereAPI(connection: try CoreConnection(origin: "https://core.example", token: "scope-123"), transport: transport)
    _ = try await client.bindSocial(SocialBindingInput(connectionId: "telegram-1", senderId: "18446744073709551615", chatId: "-100123", topicId: "42", threadId: "t"))
    let request = try #require(await transport.request)
    let data = try #require(request.httpBody)
    let input = try JSONDecoder().decode(SocialBindingInput.self, from: data)
    #expect(request.url?.path == "/api/socials/bindings")
    #expect(input.senderId == "18446744073709551615")
    #expect(input.topicId == "42")
}

@Suite(.serialized) struct OperationalWireTests {
    @Test func socialControlsUseAuthenticatedEncodedPathsAndTypedPollBodies() async throws {
        let fixture = SocialStatus(connectionId: "id /?#", platform: "wechat", state: "disabled", capabilities: [])
        let waiting = WeChatLogin(loginId: "private-login", status: "wait", qrcodeUrl: "https://pair.example/private")
        let confirmed = WeChatLogin(loginId: "private-login", status: "confirmed", scannerId: "scanner-1")
        let wire = NativeURLProtocol.wire
        wire.reset([try JSONEncoder().encode(fixture), try JSONEncoder().encode(fixture), try JSONEncoder().encode(waiting), try JSONEncoder().encode(confirmed)])
        let client = try client()
        #expect(try await client.socialStatus(id: "id /?#") == fixture)
        #expect(try await client.reconnectSocial(id: "id /?#") == fixture)
        #expect(try await client.beginWeChat(id: "id /?#") == waiting)
        #expect(try await client.pollWeChat(id: "id /?#", input: WeChatPoll(loginId: waiting.loginId, verifyCode: "012345")) == confirmed)
        let requests = wire.requests
        #expect(requests.map(\.httpMethod) == ["GET", "POST", "POST", "POST"])
        #expect(requests.map { $0.url!.absoluteString } == [
            "https://core.example/api/socials/id%20%2F%3F%23/status",
            "https://core.example/api/socials/id%20%2F%3F%23/reconnect",
            "https://core.example/api/socials/id%20%2F%3F%23/wechat/login",
            "https://core.example/api/socials/id%20%2F%3F%23/wechat/poll"
        ])
        #expect(requests.allSatisfy { $0.value(forHTTPHeaderField: "Authorization") == "Bearer wire-scope" })
        let body = try #require(requests.last?.httpBody)
        #expect(try JSONDecoder().decode(WeChatPoll.self, from: body) == WeChatPoll(loginId: "private-login", verifyCode: "012345"))
        #expect(requests.allSatisfy { $0.url?.query == nil })
    }

    @Test func scopedTokenCreationAndRevocationUseCanonicalWireContracts() async throws {
        let issued = TokenResponse(id: "grant /?#", token: "shown-once")
        let wire = NativeURLProtocol.wire
        wire.reset([try JSONEncoder().encode(issued), Data(#"{"ok":true}"#.utf8)])
        let client = try client()
        let input = TokenInput(subjectId: "source-1", label: "Connector")
        #expect(try await client.issueToken(input) == issued)
        try await client.revokeToken(id: issued.id)
        let requests = wire.requests
        #expect(requests.map(\.httpMethod) == ["POST", "DELETE"])
        #expect(requests.first?.url?.path == "/api/tokens")
        #expect(requests.last?.url?.absoluteString == "https://core.example/api/tokens/grant%20%2F%3F%23")
        #expect(try JSONDecoder().decode(TokenInput.self, from: #require(requests.first?.httpBody)) == input)
        #expect(requests.allSatisfy { $0.value(forHTTPHeaderField: "Authorization") == "Bearer wire-scope" })
    }

    @Test func terminalsUseGeneratedContractsAuthenticatedPathsAndSingleInputSubmission() async throws {
        let session = TerminalSession(id: "terminal /?#", threadId: "t", targetId: "target", sourceId: "source", mode: "observe", state: "opening", cols: 100, rows: 30, cursor: 0)
        let page = TerminalPage(session: session, frames: [], hasMore: false)
        let wire = NativeURLProtocol.wire
        wire.reset(try [JSONEncoder().encode(session), JSONEncoder().encode(page), JSONEncoder().encode(session), JSONEncoder().encode(session)])
        let client = try client()
        let input = TerminalOpenInput(requestId: "open-1", threadId: "t", targetId: "target", mode: "observe", cols: 100, rows: 30)
        #expect(try await client.openTerminal(input) == session)
        #expect(try await client.terminalPage(id: session.id, after: 7) == page)
        let command: TerminalInput = .object(["commandId": .string("command-1"), "text": .string("\u{1b}[A\r")])
        #expect(try await client.terminalInput(id: session.id, input: command) == session)
        #expect(try await client.closeTerminal(id: session.id) == session)
        let requests = wire.requests
        #expect(requests.map(\.httpMethod) == ["POST", "GET", "POST", "POST"])
        #expect(requests.map { $0.url!.absoluteString } == [
            "https://core.example/api/terminals",
            "https://core.example/api/terminals/terminal%20%2F%3F%23?after=7",
            "https://core.example/api/terminals/terminal%20%2F%3F%23/input",
            "https://core.example/api/terminals/terminal%20%2F%3F%23/close"
        ])
        #expect(try JSONDecoder().decode(TerminalOpenInput.self, from: #require(requests[0].httpBody)) == input)
        #expect(try JSONDecoder().decode(TerminalInput.self, from: #require(requests[2].httpBody)) == command)
        #expect(requests.allSatisfy { $0.value(forHTTPHeaderField: "Authorization") == "Bearer wire-scope" })
    }

    @Test func telegramCredentialAndWeChatCancellationUseProtectedTypedBodies() async throws {
        let wire = NativeURLProtocol.wire
        wire.reset([try ContractFixtures.load().raw("Resource"), Data(#"{"ok":true}"#.utf8)])
        let client = try client()
        _ = try await client.saveTelegramCredential(id: "social /?#", input: TelegramCredentialInput(token: "test-only-token"))
        try await client.cancelWeChat(id: "social /?#", loginId: "private-login")
        let requests = wire.requests
        #expect(requests.map(\.httpMethod) == ["POST", "POST"])
        #expect(requests.map { $0.url!.absoluteString } == ["https://core.example/api/socials/social%20%2F%3F%23/telegram/credential", "https://core.example/api/socials/social%20%2F%3F%23/wechat/cancel"])
        #expect(try JSONDecoder().decode(TelegramCredentialInput.self, from: #require(requests[0].httpBody)).token == "test-only-token")
        #expect(try JSONDecoder().decode(WeChatPoll.self, from: #require(requests[1].httpBody)) == WeChatPoll(loginId: "private-login"))
        #expect(requests.allSatisfy { $0.url?.query == nil && $0.value(forHTTPHeaderField: "Authorization") == "Bearer wire-scope" })
    }

    private func client() throws -> AnywhereAPI {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [NativeURLProtocol.self]
        return AnywhereAPI(connection: try CoreConnection(origin: "https://core.example", token: "wire-scope"), transport: URLSessionTransport(configuration: configuration))
    }
}

private final class NativeURLProtocol: URLProtocol, @unchecked Sendable {
    static let wire = NativeWire()
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "core.example" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        var captured = request
        if captured.httpBody == nil, let stream = captured.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var bytes = Data()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let count = stream.read(&buffer, maxLength: buffer.count)
                guard count > 0 else { break }
                bytes.append(buffer, count: count)
            }
            captured.httpBody = bytes
        }
        let data = Self.wire.reply(to: captured)
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json", "Cache-Control": "no-store"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

private final class NativeWire: @unchecked Sendable {
    private let lock = NSLock()
    private var replies: [Data] = []
    private var captured: [URLRequest] = []
    var requests: [URLRequest] { lock.withLock { captured } }
    func reset(_ replies: [Data]) { lock.withLock { self.replies = replies; captured = [] } }
    func reply(to request: URLRequest) -> Data {
        lock.withLock {
            captured.append(request)
            return replies.isEmpty ? Data() : replies.removeFirst()
        }
    }
}

private actor CapturingTransport: HTTPTransport {
    let response: Data
    let status: Int
    var request: URLRequest?
    var count = 0
    init(response: Data, status: Int) { self.response = response; self.status = status }
    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        self.request = request
        count += 1
        return (response, HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
    }
}

struct ContractFixtures {
    let values: [String: Any]
    static func load() throws -> Self {
        let url = Bundle.module.url(forResource: "fixtures", withExtension: "json", subdirectory: "Fixtures")!
        return Self(values: try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any])
    }
    func raw(_ key: String) throws -> Data { try JSONSerialization.data(withJSONObject: values[key]!) }
    func decode<T: Decodable>(_ type: T.Type, key: String) throws -> T { try JSONDecoder().decode(type, from: raw(key)) }
}
