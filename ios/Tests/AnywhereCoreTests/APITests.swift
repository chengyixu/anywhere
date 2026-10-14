import Foundation
import Testing
@testable import AnywhereCore

@Test func sharedFixturesDecodeEveryNativeAPIModel() throws {
    let fixtures = try ContractFixtures.load()
    #expect(try fixtures.decode(Resource.self, key: "Resource").id == "project-1")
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
    let input = RunInput(projectId: "p", threadId: "t", input: "editable voice", requestId: "stable-1", mode: "discuss")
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
    let result = try await client.search(SearchQuery(query: "idea", projectId: "p", limit: 12, mode: "hybrid"))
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
    _ = try await client.bindSocial(SocialBindingInput(connectionId: "telegram-1", senderId: "18446744073709551615", chatId: "-100123", topicId: "42", projectId: "p", threadId: "t"))
    let request = try #require(await transport.request)
    let data = try #require(request.httpBody)
    let input = try JSONDecoder().decode(SocialBindingInput.self, from: data)
    #expect(request.url?.path == "/api/socials/bindings")
    #expect(input.senderId == "18446744073709551615")
    #expect(input.topicId == "42")
    #expect(input.projectId == "p")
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
