import Foundation
import UniformTypeIdentifiers
import Observation

public enum AttachmentFileError: Error, Equatable, LocalizedError, Sendable {
    case invalidName, invalidSize, unsupportedType
    public var errorDescription: String? {
        switch self {
        case .invalidName: "Choose a file with a valid filename."
        case .invalidSize: "Choose a nonempty file up to 10 MiB."
        case .unsupportedType: "Choose a text, Markdown, JSON, PDF, PNG, JPEG, MP3, M4A, WAV or Ogg file."
        }
    }
}

public struct AttachmentFile: Sendable {
    public static let maxBytes = 10 * 1024 * 1024
    public static var allowedContentTypes: [UTType] {
        AttachmentInput.allowedMIMETypes.compactMap { UTType(mimeType: $0) }
    }
    public let name: String
    public let mimeType: String
    public let bytes: Data

    public static func mimeType(for name: String) throws -> String {
        // Apple uses MIME aliases for these extensions; normalize to the server contract.
        let ext = (name as NSString).pathExtension.lowercased()
        let aliases = ["md": "text/markdown", "markdown": "text/markdown", "wav": "audio/wav", "m4a": "audio/mp4", "ogg": "audio/ogg"]
        guard let mime = aliases[ext] ?? UTType(filenameExtension: ext)?.preferredMIMEType,
              AttachmentInput.allowedMIMETypes.contains(mime) else { throw AttachmentFileError.unsupportedType }
        return mime
    }

    public static func read(at url: URL) throws -> Self {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let mime = try mimeType(for: url.lastPathComponent)
        // Read at most one byte beyond the limit, even if a provider reports a stale size.
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var bytes = Data()
        while bytes.count <= maxBytes {
            guard let chunk = try handle.read(upToCount: min(64 * 1024, maxBytes + 1 - bytes.count)), !chunk.isEmpty else { break }
            bytes.append(chunk)
        }
        try validate(name: url.lastPathComponent, mimeType: mime, bytes: bytes)
        return Self(name: url.lastPathComponent, mimeType: mime, bytes: bytes)
    }

    public static func downloaded(_ bytes: Data, metadata: Attachment) throws -> Self {
        try validate(name: metadata.name, mimeType: metadata.mimeType, bytes: bytes)
        guard bytes.count == metadata.size else { throw APIClientError(status: 200, code: "INVALID_RESPONSE") }
        return Self(name: metadata.name, mimeType: metadata.mimeType, bytes: bytes)
    }

    static func validate(name: String, mimeType: String, bytes: Data) throws {
        guard !name.isEmpty, name.count <= 240, name != ".", name != "..",
              !name.contains("/"), !name.contains("\\"),
              name.rangeOfCharacter(from: .controlCharacters) == nil,
              !["%22", "%0a", "%0d"].contains(where: { name.lowercased().contains($0) }) else { throw AttachmentFileError.invalidName }
        guard AttachmentInput.allowedMIMETypes.contains(mimeType) else { throw AttachmentFileError.unsupportedType }
        guard !bytes.isEmpty, bytes.count <= maxBytes else { throw AttachmentFileError.invalidSize }
    }
}

public extension Attachment {
    var extractionLabel: String {
        guard extraction == "text" else { return "Original file retained. Content extraction is unavailable." }
        guard let info = extractionInfo else { return "Text extracted for this message." }
        let method = ["utf8": "UTF-8 text", "pdf": "PDF text", "ocr": "OCR", "speech": "Speech transcription"][info.method] ?? "Text extraction"
        let summary = "\(method)\(info.truncated ? " · truncated" : "")"
        return info.notice.map { "\(summary). \($0)" } ?? summary
    }
}

@MainActor @Observable public final class AttachmentHistory {
    public private(set) var metadata: [String: Attachment] = [:]
    public private(set) var errors: [String: String] = [:]
    public private(set) var loading = Set<String>()
    private let api: AnywhereAPI
    private let projectID: String
    private let threadID: String
    public init(api: AnywhereAPI, projectID: String, threadID: String) {
        self.api = api; self.projectID = projectID; self.threadID = threadID
    }
    public func load(id: String) async {
        guard metadata[id] == nil, !loading.contains(id) else { return }
        loading.insert(id); errors[id] = nil
        defer { loading.remove(id) }
        do { metadata[id] = try await scopedMetadata(id: id) }
        catch { errors[id] = error.localizedDescription }
    }
    public func download(id: String) async -> AttachmentFile? {
        guard !loading.contains(id) else { return nil }
        loading.insert(id); errors[id] = nil
        defer { loading.remove(id) }
        do {
            // Revalidate metadata and current access immediately before fetching the original.
            let attachment = try await scopedMetadata(id: id)
            metadata[id] = attachment
            return try AttachmentFile.downloaded(try await api.attachmentFile(id: id), metadata: attachment)
        } catch { errors[id] = error.localizedDescription; return nil }
    }
    private func scopedMetadata(id: String) async throws -> Attachment {
        var attachment = try await api.attachment(id: id)
        guard attachment.id == id, attachment.projectId == projectID, attachment.threadId == threadID else { throw APIClientError(status: 200, code: "INVALID_RESPONSE") }
        attachment.text = nil
        return attachment
    }
}
