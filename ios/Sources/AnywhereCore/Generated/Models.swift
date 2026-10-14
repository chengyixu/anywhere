// Generated from contracts/schemas.json. Do not edit.
import Foundation

public struct ApiError: Codable, Sendable, Equatable {
    public var error: ApiErrorError

    public init(error: ApiErrorError) {
        self.error = error
    }
}

public struct ApiErrorError: Codable, Sendable, Equatable {
    public var code: String
    public var message: String

    public init(code: String, message: String) {
        self.code = code
        self.message = message
    }
}

public struct ArchiveExchange: Codable, Sendable, Equatable {
    public var archiveId: String
    public var agent: String
    public var sessionId: String
    public var occurredAt: String
    public var input: [ArchivePart]
    public var output: [ArchivePart]
    public var cut: Bool
    public var metadata: [String: JSONValue]

    public init(archiveId: String, agent: String, sessionId: String, occurredAt: String, input: [ArchivePart], output: [ArchivePart], cut: Bool, metadata: [String: JSONValue]) {
        self.archiveId = archiveId
        self.agent = agent
        self.sessionId = sessionId
        self.occurredAt = occurredAt
        self.input = input
        self.output = output
        self.cut = cut
        self.metadata = metadata
    }
}

public struct ArchivePart: Codable, Sendable, Equatable {
    public var role: String
    public var text: String
    public var kind: String?
    public var name: String?
    public var cut: Double?

    public init(role: String, text: String, kind: String? = nil, name: String? = nil, cut: Double? = nil) {
        self.role = role
        self.text = text
        self.kind = kind
        self.name = name
        self.cut = cut
    }
}

public struct ArchiveSyncResult: Codable, Sendable, Equatable {
    public var imported: Int
    public var bindings: Int
    public var errors: [String]

    public init(imported: Int, bindings: Int, errors: [String]) {
        self.imported = imported
        self.bindings = bindings
        self.errors = errors
    }
}

public struct Attachment: Codable, Sendable, Equatable {
    public var projectId: String
    public var threadId: String
    public var name: String
    public var mimeType: String
    public var id: String
    public var ownerId: String
    public var size: Int
    public var sha256: String
    public var createdAt: String
    public var text: String?
    public var extraction: String

    public init(projectId: String, threadId: String, name: String, mimeType: String, id: String, ownerId: String, size: Int, sha256: String, createdAt: String, text: String? = nil, extraction: String) {
        self.projectId = projectId
        self.threadId = threadId
        self.name = name
        self.mimeType = mimeType
        self.id = id
        self.ownerId = ownerId
        self.size = size
        self.sha256 = sha256
        self.createdAt = createdAt
        self.text = text
        self.extraction = extraction
    }
}

public struct AttachmentInput: Codable, Sendable, Equatable {
    public var projectId: String
    public var threadId: String
    public var name: String
    public var mimeType: String

    public init(projectId: String, threadId: String, name: String, mimeType: String) {
        self.projectId = projectId
        self.threadId = threadId
        self.name = name
        self.mimeType = mimeType
    }
}

public struct ContextItem: Codable, Sendable, Equatable {
    public var id: String
    public var ownerId: String
    public var projectId: String
    public var threadId: String
    public var sourceId: String
    public var nativeSessionId: String
    public var archiveId: String
    public var role: String
    public var text: String
    public var occurredAt: String
    public var sequence: Int
    public var cut: Bool
    public var metadata: [String: JSONValue]

    public init(id: String, ownerId: String, projectId: String, threadId: String, sourceId: String, nativeSessionId: String, archiveId: String, role: String, text: String, occurredAt: String, sequence: Int, cut: Bool, metadata: [String: JSONValue]) {
        self.id = id
        self.ownerId = ownerId
        self.projectId = projectId
        self.threadId = threadId
        self.sourceId = sourceId
        self.nativeSessionId = nativeSessionId
        self.archiveId = archiveId
        self.role = role
        self.text = text
        self.occurredAt = occurredAt
        self.sequence = sequence
        self.cut = cut
        self.metadata = metadata
    }
}

public struct ContextPage: Codable, Sendable, Equatable {
    public var items: [ContextItem]
    public var cursor: Int
    public var hasMore: Bool

    public init(items: [ContextItem], cursor: Int, hasMore: Bool) {
        self.items = items
        self.cursor = cursor
        self.hasMore = hasMore
    }
}

public struct CursorAck: Codable, Sendable, Equatable {
    public var projectId: String
    public var consumer: String
    public var through: Int

    public init(projectId: String, consumer: String, through: Int) {
        self.projectId = projectId
        self.consumer = consumer
        self.through = through
    }
}

public struct CursorResult: Codable, Sendable, Equatable {
    public var cursor: Int

    public init(cursor: Int) {
        self.cursor = cursor
    }
}

public struct Health: Codable, Sendable, Equatable {
    public var status: String
    public var version: String
    public var database: String
    public var agent: String
    public var archive: String
    public var embeddings: String

    public init(status: String, version: String, database: String, agent: String, archive: String, embeddings: String) {
        self.status = status
        self.version = version
        self.database = database
        self.agent = agent
        self.archive = archive
        self.embeddings = embeddings
    }
}

public struct Ok: Codable, Sendable, Equatable {
    public var ok: Bool

    public init(ok: Bool) {
        self.ok = ok
    }
}

public struct Principal: Codable, Sendable, Equatable {
    public var ownerId: String
    public var subjectId: String
    public var admin: Bool
    public var projectIds: [String]
    public var grantId: String?

    public init(ownerId: String, subjectId: String, admin: Bool, projectIds: [String], grantId: String? = nil) {
        self.ownerId = ownerId
        self.subjectId = subjectId
        self.admin = admin
        self.projectIds = projectIds
        self.grantId = grantId
    }
}

public struct Resource: Codable, Sendable, Equatable {
    public var kind: String
    public var name: String
    public var parentId: String?
    public var enabled: Bool
    public var config: [String: JSONValue]
    public var capabilities: [String]
    public var id: String
    public var ownerId: String
    public var revision: Int
    public var createdAt: String
    public var updatedAt: String

    public init(kind: String, name: String, parentId: String? = nil, enabled: Bool, config: [String: JSONValue], capabilities: [String], id: String, ownerId: String, revision: Int, createdAt: String, updatedAt: String) {
        self.kind = kind
        self.name = name
        self.parentId = parentId
        self.enabled = enabled
        self.config = config
        self.capabilities = capabilities
        self.id = id
        self.ownerId = ownerId
        self.revision = revision
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }
}

public struct ResourceInput: Codable, Sendable, Equatable {
    public var kind: String
    public var name: String
    public var parentId: String?
    public var enabled: Bool
    public var config: [String: JSONValue]
    public var capabilities: [String]

    public init(kind: String, name: String, parentId: String? = nil, enabled: Bool, config: [String: JSONValue], capabilities: [String]) {
        self.kind = kind
        self.name = name
        self.parentId = parentId
        self.enabled = enabled
        self.config = config
        self.capabilities = capabilities
    }
}

public struct ResourcePatch: Codable, Sendable, Equatable {
    public var name: String?
    public var parentId: String?
    public var enabled: Bool?
    public var config: [String: JSONValue]?
    public var capabilities: [String]?

    public init(name: String? = nil, parentId: String? = nil, enabled: Bool? = nil, config: [String: JSONValue]? = nil, capabilities: [String]? = nil) {
        self.name = name
        self.parentId = parentId
        self.enabled = enabled
        self.config = config
        self.capabilities = capabilities
    }
}

public struct ResourceUpdate: Codable, Sendable, Equatable {
    public var patch: ResourcePatch
    public var revision: Int

    public init(patch: ResourcePatch, revision: Int) {
        self.patch = patch
        self.revision = revision
    }
}

public struct Run: Codable, Sendable, Equatable {
    public var id: String
    public var ownerId: String
    public var projectId: String
    public var threadId: String
    public var requestId: String
    public var input: String
    public var output: String
    public var mode: String
    public var targetId: String?
    public var attachmentIds: [String]?
    public var state: String
    public var error: String?
    public var createdAt: String
    public var updatedAt: String

    public init(id: String, ownerId: String, projectId: String, threadId: String, requestId: String, input: String, output: String, mode: String, targetId: String? = nil, attachmentIds: [String]? = nil, state: String, error: String? = nil, createdAt: String, updatedAt: String) {
        self.id = id
        self.ownerId = ownerId
        self.projectId = projectId
        self.threadId = threadId
        self.requestId = requestId
        self.input = input
        self.output = output
        self.mode = mode
        self.targetId = targetId
        self.attachmentIds = attachmentIds
        self.state = state
        self.error = error
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }
}

public struct RunInput: Codable, Sendable, Equatable {
    public var projectId: String
    public var threadId: String
    public var input: String
    public var requestId: String
    public var mode: String
    public var targetId: String?
    public var attachmentIds: [String]?

    public init(projectId: String, threadId: String, input: String, requestId: String, mode: String, targetId: String? = nil, attachmentIds: [String]? = nil) {
        self.projectId = projectId
        self.threadId = threadId
        self.input = input
        self.requestId = requestId
        self.mode = mode
        self.targetId = targetId
        self.attachmentIds = attachmentIds
    }
}

public struct RuntimeResult: Codable, Sendable, Equatable {
    public var state: String
    public var output: String
    public var error: String?

    public init(state: String, output: String, error: String? = nil) {
        self.state = state
        self.output = output
        self.error = error
    }
}

public struct RuntimeTask: Codable, Sendable, Equatable {
    public var id: String
    public var runId: String
    public var targetId: String
    public var input: String
    public var mode: String

    public init(id: String, runId: String, targetId: String, input: String, mode: String) {
        self.id = id
        self.runId = runId
        self.targetId = targetId
        self.input = input
        self.mode = mode
    }
}

public struct SearchHit: Codable, Sendable, Equatable {
    public var item: ContextItem
    public var score: Double
    public var methods: [String]

    public init(item: ContextItem, score: Double, methods: [String]) {
        self.item = item
        self.score = score
        self.methods = methods
    }
}

public struct SearchQuery: Codable, Sendable, Equatable {
    public var query: String
    public var projectId: String?
    public var limit: Int
    public var mode: String

    public init(query: String, projectId: String? = nil, limit: Int, mode: String) {
        self.query = query
        self.projectId = projectId
        self.limit = limit
        self.mode = mode
    }
}

public struct SearchResult: Codable, Sendable, Equatable {
    public var hits: [SearchHit]
    public var semantic: String
    public var notice: String?

    public init(hits: [SearchHit], semantic: String, notice: String? = nil) {
        self.hits = hits
        self.semantic = semantic
        self.notice = notice
    }
}

public struct SessionBinding: Codable, Sendable, Equatable {
    public var sourceId: String
    public var projectId: String
    public var threadId: String
    public var agent: String
    public var nativeSessionId: String
    public var id: String
    public var ownerId: String
    public var gatewaySessionId: String
    public var createdAt: String

    public init(sourceId: String, projectId: String, threadId: String, agent: String, nativeSessionId: String, id: String, ownerId: String, gatewaySessionId: String, createdAt: String) {
        self.sourceId = sourceId
        self.projectId = projectId
        self.threadId = threadId
        self.agent = agent
        self.nativeSessionId = nativeSessionId
        self.id = id
        self.ownerId = ownerId
        self.gatewaySessionId = gatewaySessionId
        self.createdAt = createdAt
    }
}

public struct SessionBindingInput: Codable, Sendable, Equatable {
    public var sourceId: String
    public var projectId: String
    public var threadId: String
    public var agent: String
    public var nativeSessionId: String

    public init(sourceId: String, projectId: String, threadId: String, agent: String, nativeSessionId: String) {
        self.sourceId = sourceId
        self.projectId = projectId
        self.threadId = threadId
        self.agent = agent
        self.nativeSessionId = nativeSessionId
    }
}

public struct SocialBindingInput: Codable, Sendable, Equatable {
    public var connectionId: String
    public var senderId: String
    public var chatId: String
    public var topicId: String?
    public var topicKind: String?
    public var projectId: String
    public var threadId: String

    public init(connectionId: String, senderId: String, chatId: String, topicId: String? = nil, topicKind: String? = nil, projectId: String, threadId: String) {
        self.connectionId = connectionId
        self.senderId = senderId
        self.chatId = chatId
        self.topicId = topicId
        self.topicKind = topicKind
        self.projectId = projectId
        self.threadId = threadId
    }
}

public struct SocialInput: Codable, Sendable, Equatable {
    public var connectionId: String
    public var platform: String
    public var eventId: String
    public var messageId: String
    public var senderId: String
    public var chatId: String
    public var topicId: String?
    public var topicKind: String?
    public var text: String
    public var occurredAt: String
    public var replyState: [String: JSONValue]

    public init(connectionId: String, platform: String, eventId: String, messageId: String, senderId: String, chatId: String, topicId: String? = nil, topicKind: String? = nil, text: String, occurredAt: String, replyState: [String: JSONValue]) {
        self.connectionId = connectionId
        self.platform = platform
        self.eventId = eventId
        self.messageId = messageId
        self.senderId = senderId
        self.chatId = chatId
        self.topicId = topicId
        self.topicKind = topicKind
        self.text = text
        self.occurredAt = occurredAt
        self.replyState = replyState
    }
}

public struct SocialStatus: Codable, Sendable, Equatable {
    public var connectionId: String
    public var platform: String
    public var state: String
    public var capabilities: [String]
    public var accountId: String?
    public var lastEventAt: Double?
    public var code: String?

    public init(connectionId: String, platform: String, state: String, capabilities: [String], accountId: String? = nil, lastEventAt: Double? = nil, code: String? = nil) {
        self.connectionId = connectionId
        self.platform = platform
        self.state = state
        self.capabilities = capabilities
        self.accountId = accountId
        self.lastEventAt = lastEventAt
        self.code = code
    }
}

public struct TokenInput: Codable, Sendable, Equatable {
    public var subjectId: String
    public var projectIds: [String]
    public var label: String

    public init(subjectId: String, projectIds: [String], label: String) {
        self.subjectId = subjectId
        self.projectIds = projectIds
        self.label = label
    }
}

public struct TokenResponse: Codable, Sendable, Equatable {
    public var id: String
    public var token: String

    public init(id: String, token: String) {
        self.id = id
        self.token = token
    }
}

public struct WeChatLogin: Codable, Sendable, Equatable {
    public var loginId: String
    public var status: String
    public var qrcodeUrl: String?
    public var credentialRef: String?
    public var accountId: String?
    public var baseUrl: String?
    public var scannerId: String?

    public init(loginId: String, status: String, qrcodeUrl: String? = nil, credentialRef: String? = nil, accountId: String? = nil, baseUrl: String? = nil, scannerId: String? = nil) {
        self.loginId = loginId
        self.status = status
        self.qrcodeUrl = qrcodeUrl
        self.credentialRef = credentialRef
        self.accountId = accountId
        self.baseUrl = baseUrl
        self.scannerId = scannerId
    }
}

public struct WeChatPoll: Codable, Sendable, Equatable {
    public var loginId: String
    public var verifyCode: String?

    public init(loginId: String, verifyCode: String? = nil) {
        self.loginId = loginId
        self.verifyCode = verifyCode
    }
}

extension AttachmentInput {
    public static let allowedMIMETypes: [String] = ["text/plain", "text/markdown", "application/json", "application/pdf", "image/png", "image/jpeg", "audio/mpeg", "audio/mp4", "audio/wav", "audio/ogg"]
}

extension RunInput {
    public static let attachmentLimit: Int = 8
}
