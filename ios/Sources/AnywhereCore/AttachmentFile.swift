import Foundation
import UniformTypeIdentifiers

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

    static func validate(name: String, mimeType: String, bytes: Data) throws {
        guard !name.isEmpty, name.count <= 240, name != ".", name != "..",
              !name.contains("/"), !name.contains("\\"),
              name.rangeOfCharacter(from: .controlCharacters) == nil,
              !["%22", "%0a", "%0d"].contains(where: { name.lowercased().contains($0) }) else { throw AttachmentFileError.invalidName }
        guard AttachmentInput.allowedMIMETypes.contains(mimeType) else { throw AttachmentFileError.unsupportedType }
        guard !bytes.isEmpty, bytes.count <= maxBytes else { throw AttachmentFileError.invalidSize }
    }
}
