import Foundation

public struct ChatDraft: Codable, Equatable, Sendable {
    public let threadId: String
    public var text: String
    public private(set) var requestId: String
    public init(threadId: String, text: String = "") {
        self.threadId = threadId
        self.text = text
        self.requestId = UUID().uuidString
    }
    public mutating func markAccepted() {
        text = ""
        requestId = UUID().uuidString
    }
}
