import Foundation
import Observation

@MainActor @Observable public final class AppSession {
    public private(set) var api: AnywhereAPI?
    public private(set) var connectionID = UUID()
    public private(set) var principal: Principal?
    public private(set) var origin = ""
    public private(set) var error: String?
    public private(set) var isConnecting = false
    public let persistence: any SecureStore
    private let transport: any HTTPTransport
    private struct SavedConnection: Codable { let origin: String; let token: String }
    public init(persistence: any SecureStore, transport: any HTTPTransport = URLSessionTransport()) {
        self.persistence = persistence
        self.transport = transport
    }
    public func restore() async {
        do {
            guard let data = try persistence.read(key: "connection") else { return }
            let saved = try JSONDecoder().decode(SavedConnection.self, from: data)
            await connect(origin: saved.origin, token: saved.token)
        } catch { self.error = error.localizedDescription }
    }
    public func connect(origin: String, token: String) async {
        guard !isConnecting else { return }
        isConnecting = true
        error = nil
        defer { isConnecting = false }
        do {
            let connection = try CoreConnection(origin: origin, token: token)
            let candidate = AnywhereAPI(connection: connection, transport: transport)
            let principal = try await candidate.me()
            try persistence.write(JSONEncoder().encode(SavedConnection(origin: connection.origin.absoluteString, token: token)), key: "connection")
            self.api = candidate
            self.principal = principal
            self.origin = connection.origin.absoluteString
            connectionID = UUID()
        } catch { self.error = error.localizedDescription }
    }
    public func disconnect() throws {
        try persistence.remove(key: "connection")
        api = nil
        principal = nil
        origin = ""
        error = nil
    }
    /// Account and origin are part of the key, so a new core cannot inherit another core's drafts.
    public func draftKey(projectID: String, threadID: String) -> String {
        let scope = [origin, principal?.ownerId ?? "", principal?.subjectId ?? "", projectID, threadID]
        return "draft:" + Data((try? JSONEncoder().encode(scope)) ?? Data()).base64EncodedString()
    }
}
