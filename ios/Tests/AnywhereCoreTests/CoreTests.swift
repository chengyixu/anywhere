import Foundation
import Testing
@testable import AnywhereCore

@Test func connectionRejectsNonOriginAndInsecureRemoteURLs() throws {
    for origin in ["http://core.example.com", "https://user:password@core.example.com", "https://core.example.com/api", "https://core.example.com?token=secret", "file:///tmp/core", "https://core.example.com#fragment"] {
        #expect(throws: ConnectionError.self) { try CoreConnection(origin: origin, token: "device-token") }
    }
    let connection = try CoreConnection(origin: "https://core.example.com/", token: " device-token ")
    #expect(connection.origin.absoluteString == "https://core.example.com")
    #expect(try connection.authorizedRequest(path: ["runs", "a/b ?"], method: "GET").url?.absoluteString == "https://core.example.com/api/runs/a%2Fb%20%3F")
    #expect(throws: ConnectionError.self) { try CoreConnection(origin: "https://core.example.com", token: " ") }
    #expect(throws: ConnectionError.self) { try CoreConnection(origin: "https://core.example.com", token: "x\ny") }
}

@Test func loopbackDevelopmentIsExplicitlyAllowed() throws {
    let connection = try CoreConnection(origin: "http://127.0.0.1:3000", token: "local-token")
    #expect(connection.origin.port == 3000)
}

@Test func dynamicJSONPreservesNestedNullBooleanAndNumericConfiguration() throws {
    let data = Data(#"{"label":"Mac","enabled":true,"count":0,"threshold":0.5,"nested":{"items":[null,"想法",false]}}"#.utf8)
    let decoded = try JSONDecoder().decode(JSONValue.self, from: data)
    #expect(decoded.objectValue?["count"] == .integer(0))
    #expect(decoded.objectValue?["enabled"] == .bool(true))
    #expect(decoded.objectValue?["nested"]?.objectValue?["items"] == .array([.null, .string("想法"), .bool(false)]))
    let encoded = try JSONEncoder().encode(decoded)
    #expect(try JSONDecoder().decode(JSONValue.self, from: encoded) == decoded)
    #expect(throws: ConfigError.self) { try ConfigurationEditor.parse("[1,2]") }
    #expect(try ConfigurationEditor.parse("{\"count\":0}")["count"] == .integer(0))
    #expect(throws: ConfigError.self) { try ConfigurationEditor.parse("{\"apiKey\":\"secret\"}") }
    #expect(try ConfigurationEditor.parse("{\"credentialRef\":\"BOT_TOKEN_ENV\"}")["credentialRef"] == .string("BOT_TOKEN_ENV"))
}

@Test func importedEvidenceDoesNotPresentAnUnknownOriginalTimeAsOccurrenceTime() throws {
    var item = try ContractFixtures.load().decode(ContextItem.self, key: "ContextItem")
    #expect(item.timeLabel == "Occurred")
    item.metadata["occurrenceTime"] = .string("unknown")
    #expect(item.timeLabel == "Imported / observed")
    #expect(item.displayTime.contains("original time unknown"))
    #expect(item.displayTime.contains(item.occurredAt))
}

@Test func nestedBotCredentialsCannotBeSavedAsResourceConfiguration() {
    for field in ["bot_token", "botCredential", "botCredentials", "tokenValue", "clientSecret", "credential", "credentials", "password"] {
        #expect(throws: ConfigError.self) { try ConfigurationEditor.parse("{\"nested\":[{\"\(field)\":\"secret\"}]}") }
    }
    #expect(throws: ConfigError.self) { try ConfigurationEditor.parse("{\"credentialRef\":\"123456789:AbCdEf\"}") }
    #expect(throws: ConfigError.self) { try ConfigurationEditor.parse("{\"url\":\"https://api.telegram.org/bot123456789:AbCdEf/sendMessage\"}") }
}

@Test func unsignedKeychainFailureExplainsEntitlementRequirement() {
    #expect(SecureStoreError(status: -34018).localizedDescription.contains("signature"))
    #expect(!SecureStoreError(status: -34018).localizedDescription.contains("Unlock"))
}

@Test func draftRetainsRequestIdentityUntilAccepted() throws {
    var draft = ChatDraft(projectId: "project", threadId: "thread", text: "idea")
    let id = draft.requestId
    draft.text = "edited idea"
    #expect(draft.requestId == id)
    let decoded = try JSONDecoder().decode(ChatDraft.self, from: JSONEncoder().encode(draft))
    #expect(decoded.requestId == id)
    draft.markAccepted()
    #expect(draft.text == "")
    #expect(draft.requestId != id)
}
