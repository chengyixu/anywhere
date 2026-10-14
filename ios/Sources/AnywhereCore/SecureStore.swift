import Foundation
import Security

@MainActor public protocol SecureStore {
    func read(key: String) throws -> Data?
    func write(_ data: Data, key: String) throws
    func remove(key: String) throws
}

public struct SecureStoreError: Error, LocalizedError {
    public let status: OSStatus
    public var errorDescription: String? {
        if status == errSecMissingEntitlement { return "Keychain access requires an app signature with valid entitlements. This unsigned build cannot save credentials." }
        return "Secure storage is unavailable (\(status)). Unlock this device and try again."
    }
}

/// Tokens and unsent text never enter UserDefaults, logs, or the application bundle.
@MainActor public final class KeychainStore: SecureStore {
    private let service: String
    public init(service: String = "research.nexora.anywhere") { self.service = service }
    private func query(_ key: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: key]
    }
    public func read(key: String) throws -> Data? {
        var query = query(key)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = item as? Data else { throw SecureStoreError(status: status) }
        return data
    }
    public func write(_ data: Data, key: String) throws {
        let query = query(key)
        let values: [String: Any] = [kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
        var status = SecItemUpdate(query as CFDictionary, values as CFDictionary)
        if status == errSecItemNotFound { status = SecItemAdd(query.merging(values) { _, new in new } as CFDictionary, nil) }
        guard status == errSecSuccess else { throw SecureStoreError(status: status) }
    }
    public func remove(key: String) throws {
        let status = SecItemDelete(query(key) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw SecureStoreError(status: status) }
    }
}
