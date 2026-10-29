import Foundation

public enum JSONValue: Codable, Equatable, Sendable {
    case null, bool(Bool), integer(Int), number(Double), string(String)
    case array([JSONValue]), object([String: JSONValue])

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() { self = .null }
        else if let value = try? container.decode(Bool.self) { self = .bool(value) }
        else if let value = try? container.decode(Int.self) { self = .integer(value) }
        else if let value = try? container.decode(Double.self) { self = .number(value) }
        else if let value = try? container.decode(String.self) { self = .string(value) }
        else if let value = try? container.decode([JSONValue].self) { self = .array(value) }
        else { self = .object(try container.decode([String: JSONValue].self)) }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .null: try container.encodeNil()
        case .bool(let v): try container.encode(v)
        case .integer(let v): try container.encode(v)
        case .number(let v): try container.encode(v)
        case .string(let v): try container.encode(v)
        case .array(let v): try container.encode(v)
        case .object(let v): try container.encode(v)
        }
    }
    public var objectValue: [String: JSONValue]? { if case .object(let v) = self { v } else { nil } }
    public var stringValue: String? { if case .string(let v) = self { v } else { nil } }
}

public enum ConfigError: Error, LocalizedError {
    case requiresObject, secretValue
    public var errorDescription: String? {
        switch self {
        case .requiresObject: "Configuration must be a JSON object."
        case .secretValue: "Use a credentialRef for protected credentials; never place secret values in configuration."
        }
    }
}

public enum ConfigurationEditor {
    public static func parse(_ text: String) throws -> [String: JSONValue] {
        let value = try JSONDecoder().decode(JSONValue.self, from: Data(text.utf8))
        guard let object = value.objectValue else { throw ConfigError.requiresObject }
        try rejectSecrets(value)
        return object
    }
    private static func rejectSecrets(_ value: JSONValue) throws {
        switch value {
        case .object(let fields):
            for (key, child) in fields {
                let normalized = key.lowercased().filter { $0.isLetter || $0.isNumber }
                if ["apikey", "token", "password", "secret", "accesstoken", "refreshtoken", "privatekey", "bottoken", "authorization", "credential", "credentials", "botcredential", "botcredentials", "tokenvalue", "clientsecret"].contains(normalized) { throw ConfigError.secretValue }
                try rejectSecrets(child)
            }
        case .array(let items): for child in items { try rejectSecrets(child) }
        case .string(let text):
            if text.range(of: #"\d{6,}:[A-Za-z0-9_-]{6,}"#, options: .regularExpression) != nil || text.lowercased().hasPrefix("bearer ") { throw ConfigError.secretValue }
        default: break
        }
    }
    public static func format(_ value: [String: JSONValue]) throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return String(decoding: try encoder.encode(value), as: UTF8.self)
    }
}
