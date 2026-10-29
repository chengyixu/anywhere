import Foundation

public protocol HTTPTransport: Sendable {
    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse)
}

/// Prevent cross-origin redirects from forwarding a scoped device credential.
private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

public final class URLSessionTransport: HTTPTransport, Sendable {
    private let session: URLSession
    public convenience init() { self.init(configuration: .ephemeral) }
    init(configuration config: URLSessionConfiguration) {
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        session = URLSession(configuration: config, delegate: NoRedirectDelegate(), delegateQueue: nil)
    }
    public func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw APIClientError(status: 0, code: "INVALID_RESPONSE") }
        return (data, http)
    }
}

public struct APIClientError: Error, LocalizedError, Sendable {
    public let status: Int
    public let code: String
    public init(status: Int, code: String) { self.status = status; self.code = code }
    public var errorDescription: String? {
        switch code {
        case "ATTACHMENTS_UNCONFIGURED": return "Attachment storage is not configured on this core."
        case "ATTACHMENT_SIZE": return "Choose a nonempty attachment within the core's size limit."
        case "ATTACHMENT_TEXT_LIMIT": return "The attachment exceeds the core's text extraction limit."
        case "INVALID_ATTACHMENT": return "The attachment contents do not match a supported file format."
        default: break
        }
        return switch status {
        case 401: "Authentication expired or the token is invalid. Reconnect in Settings."
        case 403: "This token does not grant access to this action."
        case 404: "The requested record is unavailable."
        case 409: "The record changed. Refresh before saving again."
        case 503: "The requested service is unavailable."
        default: code == "INVALID_RESPONSE" ? "The core returned an invalid response." : "The request could not be completed (HTTP \(status))."
        }
    }
}

public struct AnywhereAPI: Sendable {
    public let connection: CoreConnection
    private let transport: any HTTPTransport
    public init(connection: CoreConnection, transport: any HTTPTransport = URLSessionTransport()) {
        self.connection = connection
        self.transport = transport
    }

    private func response(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await transport.data(for: request)
        guard (200..<300).contains(response.statusCode) else {
            let envelope = try? JSONDecoder().decode(ApiError.self, from: data)
            throw APIClientError(status: response.statusCode, code: envelope?.error.code ?? "HTTP_ERROR")
        }
        return (data, response)
    }
    private func request<T: Decodable & Sendable>(_ type: T.Type, path: [String], method: String = "GET", query: [URLQueryItem] = [], body: Data? = nil, contentType: String? = nil) async throws -> T {
        var request = try connection.authorizedRequest(path: path, method: method, query: query, body: body)
        if let contentType { request.setValue(contentType, forHTTPHeaderField: "Content-Type") }
        let (data, response) = try await response(for: request)
        do { return try JSONDecoder().decode(type, from: data) }
        catch { throw APIClientError(status: response.statusCode, code: "INVALID_RESPONSE") }
    }
    private func encode<T: Encodable>(_ input: T) throws -> Data { try JSONEncoder().encode(input) }

    public func health() async throws -> Health { try await request(Health.self, path: ["health"]) }
    public func me() async throws -> Principal { try await request(Principal.self, path: ["me"]) }
    public func resources(kind: String? = nil) async throws -> [Resource] {
        try await request([Resource].self, path: ["resources"], query: kind.map { [URLQueryItem(name: "kind", value: $0)] } ?? [])
    }
    public func createResource(_ input: ResourceInput) async throws -> Resource {
        try await request(Resource.self, path: ["resources"], method: "POST", body: encode(input))
    }
    public func updateResource(id: String, patch: ResourcePatch, revision: Int) async throws -> Resource {
        try await request(Resource.self, path: ["resources", id], method: "PATCH", body: encode(ResourceUpdate(patch: patch, revision: revision)))
    }
    public func deleteResource(id: String) async throws {
        _ = try await request(Ok.self, path: ["resources", id], method: "DELETE")
    }
    public func bindings() async throws -> [SessionBinding] { try await request([SessionBinding].self, path: ["bindings"]) }
    public func createBinding(_ input: SessionBindingInput) async throws -> SessionBinding {
        try await request(SessionBinding.self, path: ["bindings"], method: "POST", body: encode(input))
    }
    public func bindSocial(_ input: SocialBindingInput) async throws -> Resource {
        try await request(Resource.self, path: ["socials", "bindings"], method: "POST", body: encode(input))
    }
    public func socialStatus(id: String) async throws -> SocialStatus {
        try await request(SocialStatus.self, path: ["socials", id, "status"])
    }
    public func reconnectSocial(id: String) async throws -> SocialStatus {
        try await request(SocialStatus.self, path: ["socials", id, "reconnect"], method: "POST")
    }
    public func beginWeChat(id: String) async throws -> WeChatLogin {
        try await request(WeChatLogin.self, path: ["socials", id, "wechat", "login"], method: "POST")
    }
    public func pollWeChat(id: String, input: WeChatPoll) async throws -> WeChatLogin {
        try await request(WeChatLogin.self, path: ["socials", id, "wechat", "poll"], method: "POST", body: encode(input))
    }
    public func saveTelegramCredential(id: String, input: TelegramCredentialInput) async throws -> Resource {
        try await request(Resource.self, path: ["socials", id, "telegram", "credential"], method: "POST", body: encode(input))
    }
    public func cancelWeChat(id: String, loginId: String) async throws {
        _ = try await request(Ok.self, path: ["socials", id, "wechat", "cancel"], method: "POST", body: encode(WeChatPoll(loginId: loginId)))
    }
    public func openTerminal(_ input: TerminalOpenInput) async throws -> TerminalSession {
        try await request(TerminalSession.self, path: ["terminals"], method: "POST", body: encode(input))
    }
    public func terminalPage(id: String, after: Int = 0) async throws -> TerminalPage {
        try await request(TerminalPage.self, path: ["terminals", id], query: [URLQueryItem(name: "after", value: String(after))])
    }
    public func terminalInput(id: String, input: TerminalInput) async throws -> TerminalSession {
        try await request(TerminalSession.self, path: ["terminals", id, "input"], method: "POST", body: encode(input))
    }
    public func closeTerminal(id: String) async throws -> TerminalSession {
        try await request(TerminalSession.self, path: ["terminals", id, "close"], method: "POST")
    }
    public func issueToken(_ input: TokenInput) async throws -> TokenResponse {
        try await request(TokenResponse.self, path: ["tokens"], method: "POST", body: encode(input))
    }
    public func revokeToken(id: String) async throws {
        _ = try await request(Ok.self, path: ["tokens", id], method: "DELETE")
    }
    public func search(_ input: SearchQuery) async throws -> SearchResult {
        try await request(SearchResult.self, path: ["context", "search"], method: "POST", body: encode(input))
    }
    public func context(id: String, neighbors: Int = 2) async throws -> [ContextItem] {
        try await request([ContextItem].self, path: ["context", id], query: [URLQueryItem(name: "neighbors", value: String(neighbors))])
    }
    public func catchup(projectID: String, consumer: String, limit: Int = 30) async throws -> ContextPage {
        try await request(ContextPage.self, path: ["context", "catchup"], query: [URLQueryItem(name: "projectId", value: projectID), URLQueryItem(name: "consumer", value: consumer), URLQueryItem(name: "limit", value: String(limit))])
    }
    public func uploadAttachment(_ input: AttachmentInput, bytes: Data) async throws -> Attachment {
        try AttachmentFile.validate(name: input.name, mimeType: input.mimeType, bytes: bytes)
        let boundary = "Anywhere-" + UUID().uuidString
        var body = Data()
        for (name, value) in [("projectId", input.projectId), ("threadId", input.threadId)] {
            body.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"\r\n\r\n\(value)\r\n".utf8))
        }
        let filename = input.name.replacingOccurrences(of: "\"", with: "%22")
        body.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"\(filename)\"\r\nContent-Type: \(input.mimeType)\r\n\r\n".utf8))
        body.append(bytes)
        body.append(Data("\r\n--\(boundary)--\r\n".utf8))
        return try await request(Attachment.self, path: ["attachments"], method: "POST", body: body, contentType: "multipart/form-data; boundary=\(boundary)")
    }
    public func attachment(id: String) async throws -> Attachment { try await request(Attachment.self, path: ["attachments", id]) }
    public func attachmentFile(id: String) async throws -> Data {
        var request = try connection.authorizedRequest(path: ["attachments", id, "file"], method: "GET")
        request.setValue("application/octet-stream", forHTTPHeaderField: "Accept")
        return try await response(for: request).0
    }
    public func runs(threadID: String? = nil) async throws -> [Run] {
        try await request([Run].self, path: ["runs"], query: threadID.map { [URLQueryItem(name: "threadId", value: $0)] } ?? [])
    }
    public func run(id: String) async throws -> Run { try await request(Run.self, path: ["runs", id]) }
    public func submit(_ input: RunInput) async throws -> Run {
        try await request(Run.self, path: ["runs"], method: "POST", body: encode(input))
    }
    public func cancel(id: String) async throws -> Run { try await request(Run.self, path: ["runs", id, "cancel"], method: "POST") }
    public func syncArchive() async throws -> ArchiveSyncResult {
        try await request(ArchiveSyncResult.self, path: ["archive", "sync"], method: "POST")
    }
}
