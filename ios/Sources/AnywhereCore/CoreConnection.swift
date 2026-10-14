import Foundation

public enum ConnectionError: Error, LocalizedError {
    case invalidOrigin, insecureOrigin, invalidToken, invalidPath
    public var errorDescription: String? {
        switch self {
        case .invalidOrigin: "Enter the core HTTPS origin without a path, credentials, query or fragment."
        case .insecureOrigin: "Remote cores require HTTPS. HTTP is supported only for local development."
        case .invalidToken: "Enter an Anywhere access token."
        case .invalidPath: "Invalid API request path."
        }
    }
}

public struct CoreConnection: Sendable {
    public let origin: URL
    private let token: String

    public init(origin: String, token: String) throws {
        guard var parts = URLComponents(string: origin.trimmingCharacters(in: .whitespacesAndNewlines)),
              let host = parts.host, !host.isEmpty, ["https", "http"].contains(parts.scheme),
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.path.isEmpty || parts.path == "/" else { throw ConnectionError.invalidOrigin }
        if parts.scheme != "https" && !["localhost", "127.0.0.1", "::1", "[::1]"].contains(host) { throw ConnectionError.insecureOrigin }
        parts.path = ""
        guard let url = parts.url else { throw ConnectionError.invalidOrigin }
        let clean = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, clean.rangeOfCharacter(from: .controlCharacters) == nil else { throw ConnectionError.invalidToken }
        self.origin = url
        self.token = clean
    }

    public func authorizedRequest(path: [String], method: String, query: [URLQueryItem] = [], body: Data? = nil) throws -> URLRequest {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_~"))
        var parts = URLComponents(url: origin, resolvingAgainstBaseURL: false)!
        guard path.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else { throw ConnectionError.invalidPath }
        parts.percentEncodedPath = "/api/" + path.map { $0.addingPercentEncoding(withAllowedCharacters: allowed)! }.joined(separator: "/")
        if !query.isEmpty { parts.queryItems = query }
        guard let url = parts.url else { throw ConnectionError.invalidPath }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.httpBody = body
        request.timeoutInterval = 30
        request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if body != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        return request
    }
}
