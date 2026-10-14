import Foundation

public struct ChatDraft: Codable, Equatable, Sendable {
    public let projectId: String
    public let threadId: String
    public var text: String
    public private(set) var requestId: String
    public init(projectId: String, threadId: String, text: String = "") {
        self.projectId = projectId
        self.threadId = threadId
        self.text = text
        self.requestId = UUID().uuidString
    }
    public mutating func markAccepted() {
        text = ""
        requestId = UUID().uuidString
    }
}
