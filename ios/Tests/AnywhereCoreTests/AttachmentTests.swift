import Foundation
import Testing
import UniformTypeIdentifiers
@testable import AnywhereCore

// These journeys catch lost multipart scope/auth, altered file bytes, and dropped draft references.
@Test func attachmentUploadUsesAuthenticatedMultipartAndPreservesOriginalBytes() async throws {
    let attachment = nativeAttachment(name: "计划.png", mimeType: "image/png", extraction: "unsupported")
    let bytes = Data([137, 80, 78, 71, 13, 10, 26, 10, 0, 255])
    let transport = AttachmentTransport([.json(try JSONEncoder().encode(attachment), 201)])
    let result = try await attachmentAPI(transport).uploadAttachment(AttachmentInput(projectId: "project-1", threadId: "thread-1", name: "计划.png", mimeType: "image/png"), bytes: bytes)
    #expect(result.id == "attachment-1")
    #expect(result.extraction == "unsupported")
    let request = try #require(await transport.requests.first)
    #expect(request.httpMethod == "POST")
    #expect(request.url?.path == "/api/attachments")
    #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer native-scope")
    let contentType = try #require(request.value(forHTTPHeaderField: "Content-Type"))
    #expect(contentType.hasPrefix("multipart/form-data; boundary="))
    let boundary = String(contentType.dropFirst("multipart/form-data; boundary=".count))
    let body = try #require(request.httpBody)
    #expect(body.range(of: Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"projectId\"\r\n\r\nproject-1\r\n".utf8)) != nil)
    #expect(body.range(of: Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"threadId\"\r\n\r\nthread-1\r\n".utf8)) != nil)
    let fileHeader = Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"计划.png\"\r\nContent-Type: image/png\r\n\r\n".utf8)
    let range = try #require(body.range(of: fileHeader))
    #expect(body.subdata(in: range.upperBound..<(range.upperBound + bytes.count)) == bytes)
    #expect(body.suffix(Data("\r\n--\(boundary)--\r\n".utf8).count) == Data("\r\n--\(boundary)--\r\n".utf8))
}

@Test func attachmentMetadataAndOriginalBytesUseScopedAuthenticatedPaths() async throws {
    let attachment = nativeAttachment()
    let bytes = Data([0, 128, 255])
    let transport = AttachmentTransport([.json(try JSONEncoder().encode(attachment), 200), .json(bytes, 200)])
    let api = attachmentAPI(transport)
    #expect(try await api.attachment(id: "id /?#").id == attachment.id)
    #expect(try await api.attachmentFile(id: "id /?#") == bytes)
    let requests = await transport.requests
    #expect(requests[0].url?.absoluteString == "https://core.example/api/attachments/id%20%2F%3F%23")
    #expect(requests[1].url?.absoluteString == "https://core.example/api/attachments/id%20%2F%3F%23/file")
    #expect(requests.allSatisfy { $0.value(forHTTPHeaderField: "Authorization") == "Bearer native-scope" })
}

@Test func invalidAttachmentInputsNeverCrossTheNetwork() async throws {
    let transport = AttachmentTransport([])
    let api = attachmentAPI(transport)
    for name in ["", "../note.txt", "folder\\note.txt", "note\r\nInjected: header.txt", "encoded%22quote.txt", "encoded%0anewline.txt", "encoded%0Dnewline.txt", ".", ".."] {
        do {
            _ = try await api.uploadAttachment(AttachmentInput(projectId: "p", threadId: "t", name: name, mimeType: "text/plain"), bytes: Data("note".utf8))
            Issue.record("An unsafe filename was accepted")
        } catch let error as AttachmentFileError { #expect(error == .invalidName) }
    }
    for bytes in [Data(), Data(repeating: 0, count: 10 * 1024 * 1024 + 1)] {
        do {
            _ = try await api.uploadAttachment(AttachmentInput(projectId: "p", threadId: "t", name: "note.txt", mimeType: "text/plain"), bytes: bytes)
            Issue.record("Invalid file size was accepted")
        } catch let error as AttachmentFileError { #expect(error == .invalidSize) }
    }
    do {
        _ = try await api.uploadAttachment(AttachmentInput(projectId: "p", threadId: "t", name: "script.html", mimeType: "text/html"), bytes: Data("<html>".utf8))
        Issue.record("Unsupported media type was accepted")
    } catch let error as AttachmentFileError { #expect(error == .unsupportedType) }
    #expect(await transport.requests.isEmpty)
}

@Test @MainActor func uploadedReferencesSurviveRestartAndReachRunInput() async throws {
    let attachment = nativeAttachment(text: "Evidence from the uploaded file")
    let transport = AttachmentTransport([.json(try JSONEncoder().encode(attachment), 201)])
    let store = AttachmentDraftStore()
    let first = try attachmentConversation(transport, store: store)
    first.text = "Use this evidence"
    await first.uploadAttachment(name: "note.txt", mimeType: "text/plain", bytes: Data("Evidence from the uploaded file".utf8))
    #expect(first.attachments.map(\.id) == ["attachment-1"])
    #expect(first.attachments.first?.text == nil) // Retain metadata references, not extracted text in Keychain.
    let submitting = AttachmentTransport([.acceptRun])
    let restored = try attachmentConversation(submitting, store: store)
    #expect(restored.text == "Use this evidence")
    #expect(restored.attachments.first?.name == "note.txt")
    await restored.submit(mode: "discuss", targetID: nil)
    let request = try #require(await submitting.requests.first)
    let input = try JSONDecoder().decode(RunInput.self, from: try #require(request.httpBody))
    #expect(input.attachmentIds == ["attachment-1"])
    #expect(input.input == "Use this evidence")
    #expect(restored.runs.first?.attachmentIds == ["attachment-1"])
    #expect(restored.attachments.isEmpty)
    #expect(restored.text.isEmpty)
    let afterAcceptance = try attachmentConversation(AttachmentTransport([]), store: store)
    #expect(afterAcceptance.attachments.isEmpty)
}

@Test @MainActor func uncertainAttachmentSubmissionRetainsReferencesUntilDurableRecovery() async throws {
    let attachment = nativeAttachment(mimeType: "application/pdf", extraction: "unsupported")
    let transport = AttachmentTransport([.json(try JSONEncoder().encode(attachment), 201), .failure])
    let store = AttachmentDraftStore()
    let first = try attachmentConversation(transport, store: store)
    first.text = "Keep the original file"
    await first.uploadAttachment(name: "note.txt", mimeType: "application/pdf", bytes: Data("%PDF-1.7".utf8))
    await first.submit(mode: "discuss", targetID: nil)
    let request = try #require(await transport.requests.last)
    let input = try JSONDecoder().decode(RunInput.self, from: try #require(request.httpBody))
    var accepted = try ContractFixtures.load().decode(Run.self, key: "Run")
    accepted.requestId = input.requestId
    accepted.attachmentIds = input.attachmentIds
    let recoveryTransport = AttachmentTransport([.json(try JSONEncoder().encode([accepted]), 200)])
    let recovered = try attachmentConversation(recoveryTransport, store: store)
    #expect(recovered.hasUnconfirmedSubmission)
    #expect(recovered.attachments.first?.extraction == "unsupported")
    recovered.removeAttachment(id: attachment.id)
    await recovered.uploadAttachment(name: "second.txt", mimeType: "text/plain", bytes: Data("second".utf8))
    await recovered.submit(mode: "discuss", targetID: nil)
    #expect(await recoveryTransport.requests.isEmpty)
    #expect(recovered.attachments.map(\.id) == ["attachment-1"])
    await recovered.refresh()
    #expect(!recovered.hasUnconfirmedSubmission)
    #expect(recovered.attachments.isEmpty)
    #expect(await recoveryTransport.requests.count == 1)
    #expect(await recoveryTransport.requests.first?.httpMethod == "GET")
}

@Test @MainActor func removalPersistsAndRejectedSubmissionKeepsAttachmentsEditable() async throws {
    let attachment = nativeAttachment()
    let transport = AttachmentTransport([.json(try JSONEncoder().encode(attachment), 201), .json(Data(#"{"error":{"code":"FORBIDDEN","message":"denied"}}"#.utf8), 403)])
    let store = AttachmentDraftStore()
    let conversation = try attachmentConversation(transport, store: store)
    conversation.text = "Use this note"
    await conversation.uploadAttachment(name: "note.txt", mimeType: "text/plain", bytes: Data("note".utf8))
    await conversation.submit(mode: "discuss", targetID: nil)
    #expect(!conversation.hasUnconfirmedSubmission)
    #expect(conversation.attachments.count == 1)
    #expect(conversation.error?.contains("grant") == true)
    conversation.removeAttachment(id: attachment.id)
    #expect(conversation.attachments.isEmpty)
    #expect(try attachmentConversation(AttachmentTransport([]), store: store).attachments.isEmpty)
}

@Test @MainActor func foreignAttachmentResponseCannotEnterTheDraft() async throws {
    var attachment = nativeAttachment()
    attachment.threadId = "another-thread"
    let transport = AttachmentTransport([.json(try JSONEncoder().encode(attachment), 201)])
    let conversation = try attachmentConversation(transport, store: AttachmentDraftStore())
    await conversation.uploadAttachment(name: "note.txt", mimeType: "text/plain", bytes: Data("note".utf8))
    #expect(conversation.attachments.isEmpty)
    #expect(conversation.error?.contains("invalid response") == true)
    #expect(!conversation.isUploading)
}

@Test @MainActor func attachmentLimitAndBlankMessageNeverSubmitInvalidRuns() async throws {
    let replies = try (1...8).map { index in
        var attachment = nativeAttachment()
        attachment.id = "attachment-\(index)"
        return AttachmentTransport.Reply.json(try JSONEncoder().encode(attachment), 201)
    }
    let transport = AttachmentTransport(replies)
    let conversation = try attachmentConversation(transport, store: AttachmentDraftStore())
    for _ in 1...9 { await conversation.uploadAttachment(name: "note.txt", mimeType: "text/plain", bytes: Data("note".utf8)) }
    #expect(conversation.attachments.count == 8)
    #expect(await transport.requests.count == 8)
    await conversation.submit(mode: "discuss", targetID: nil)
    #expect(await transport.requests.count == 8)
    #expect(conversation.error?.contains("message") == true)
}

@Test func importingAFileReadsOriginalBytesAndNormalizesPlatformMediaAliases() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let textURL = folder.appendingPathComponent("计划.md")
    let bytes = Data("# Evidence\n原始内容".utf8)
    try bytes.write(to: textURL)
    let file = try AttachmentFile.read(at: textURL)
    #expect(file.name == "计划.md")
    #expect(file.mimeType == "text/markdown")
    #expect(file.bytes == bytes)
    #expect(try AttachmentFile.mimeType(for: "voice.wav") == "audio/wav")
    #expect(try AttachmentFile.mimeType(for: "voice.m4a") == "audio/mp4")
    #expect(try AttachmentFile.mimeType(for: "voice.ogg") == "audio/ogg")
    #expect(throws: AttachmentFileError.self) { try AttachmentFile.mimeType(for: "script.html") }
    let oversized = folder.appendingPathComponent("oversized.txt")
    try Data(repeating: 0, count: 10 * 1024 * 1024 + 1).write(to: oversized)
    #expect(throws: AttachmentFileError.self) { try AttachmentFile.read(at: oversized) }
}

@Test @MainActor func oldTextOnlyDraftsRemainRecoverable() throws {
    let store = AttachmentDraftStore()
    try store.write(Data(#"{"draft":{"projectId":"project-1","threadId":"thread-1","text":"Existing note","requestId":"old-request"},"unconfirmed":false}"#.utf8), key: "thread")
    let restored = try attachmentConversation(AttachmentTransport([]), store: store)
    #expect(restored.text == "Existing note")
    #expect(restored.attachments.isEmpty)
}

@Test @MainActor func importingTheSelectedFileUsesTheRealUploadAndPersistsItsReference() async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let url = folder.appendingPathComponent("selected.txt")
    try Data("Selected file contents".utf8).write(to: url)
    let transport = AttachmentTransport([.json(try JSONEncoder().encode(nativeAttachment(name: "selected.txt")), 201)])
    let store = AttachmentDraftStore()
    let conversation = try attachmentConversation(transport, store: store)
    await conversation.importAttachment(at: url)
    #expect(conversation.attachments.first?.name == "selected.txt")
    let body = try #require(await transport.requests.first?.httpBody)
    #expect(body.range(of: Data("\r\n\r\nSelected file contents\r\n".utf8)) != nil)
    #expect(try attachmentConversation(AttachmentTransport([]), store: store).attachments.map(\.id) == ["attachment-1"])
}

@Test @MainActor func failedUploadLeavesTheDraftAndExplicitRetryAvailable() async throws {
    let transport = AttachmentTransport([.json(Data(#"{"error":{"code":"ATTACHMENTS_UNCONFIGURED","message":"unconfigured"}}"#.utf8), 503)])
    let store = AttachmentDraftStore()
    let conversation = try attachmentConversation(transport, store: store)
    conversation.text = "Keep this message"
    await conversation.uploadAttachment(name: "note.txt", mimeType: "text/plain", bytes: Data("note".utf8))
    #expect(conversation.attachments.isEmpty)
    #expect(conversation.text == "Keep this message")
    #expect(conversation.canAddAttachment)
    #expect(conversation.error?.contains("storage") == true)
    #expect(await transport.requests.count == 1)
}

@Test @MainActor func persistedAttachmentsCannotRecoverIntoAnotherThreadScope() throws {
    let store = AttachmentDraftStore()
    try store.write(Data(#"{"draft":{"projectId":"project-1","threadId":"thread-1","text":"Existing note","requestId":"old-request"},"unconfirmed":false,"attachments":[{"projectId":"project-1","threadId":"another-thread","name":"note.txt","mimeType":"text/plain","id":"a","ownerId":"owner-1","size":10,"sha256":"hash","createdAt":"2026-10-14T00:00:00.000Z","extraction":"text"}]}"#.utf8), key: "thread")
    #expect(throws: ConnectionError.self) { try attachmentConversation(AttachmentTransport([]), store: store) }
}

@Test @MainActor func uploadingLocksSubmissionAndRemovalUntilTheReferenceIsDurable() async throws {
    let transport = PausedAttachmentTransport()
    let conversation = try attachmentConversation(transport, store: AttachmentDraftStore())
    conversation.text = "Keep this evidence"
    let upload = Task { await conversation.uploadAttachment(name: "note.txt", mimeType: "text/plain", bytes: Data("note".utf8)) }
    await transport.waitUntilStarted()
    #expect(conversation.isUploading)
    #expect(!conversation.canAddAttachment)
    await conversation.submit(mode: "discuss", targetID: nil)
    await conversation.uploadAttachment(name: "second.txt", mimeType: "text/plain", bytes: Data("second".utf8))
    conversation.removeAttachment(id: "attachment-1")
    #expect(await transport.requests.count == 1)
    await transport.finish(try JSONEncoder().encode(nativeAttachment()))
    await upload.value
    #expect(!conversation.isUploading)
    #expect(conversation.attachments.map(\.id) == ["attachment-1"])
}

private actor PausedAttachmentTransport: HTTPTransport {
    private var started: CheckedContinuation<Void, Never>?
    private var completion: CheckedContinuation<Data, Never>?
    private(set) var requests: [URLRequest] = []
    func waitUntilStarted() async {
        if !requests.isEmpty { return }
        await withCheckedContinuation { started = $0 }
    }
    func finish(_ bytes: Data) { completion?.resume(returning: bytes) }
    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        let bytes = await withCheckedContinuation { continuation in
            completion = continuation
            started?.resume()
            started = nil
        }
        return (bytes, HTTPURLResponse(url: request.url!, statusCode: 201, httpVersion: nil, headerFields: nil)!)
    }
}

@Test func nativeChooserIncludesEveryAcceptedFileFormat() {
    for ext in ["txt", "md", "json", "pdf", "png", "jpg", "mp3", "m4a", "wav", "ogg"] {
        guard let type = UTType(filenameExtension: ext) else {
            Issue.record("Missing platform type for \(ext)")
            continue
        }
        #expect(AttachmentFile.allowedContentTypes.contains { type.conforms(to: $0) }, "The chooser excludes \(ext)")
    }
}

@Test @MainActor func fileReadingLocksTheComposerBeforeNetworkUploadStarts() async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let url = folder.appendingPathComponent("note.txt")
    try Data("note".utf8).write(to: url)
    let transport = PausedAttachmentTransport()
    let conversation = try attachmentConversation(transport, store: AttachmentDraftStore())
    let importTask = Task { await conversation.importAttachment(at: url) }
    await Task.yield()
    // The importer suspends for file access; the composer must already be locked.
    #expect(conversation.isUploading)
    await transport.waitUntilStarted()
    await transport.finish(try JSONEncoder().encode(nativeAttachment()))
    await importTask.value
    #expect(!conversation.isUploading)
}

@Test @MainActor func aDraftWriteFailureNeverAdvertisesAnUnrecoverableAttachment() async throws {
    let store = AttachmentDraftStore()
    let transport = AttachmentTransport([.json(try JSONEncoder().encode(nativeAttachment()), 201)])
    let conversation = try attachmentConversation(transport, store: store)
    conversation.text = "Keep this message"
    store.failWrites = true
    await conversation.uploadAttachment(name: "note.txt", mimeType: "text/plain", bytes: Data("note".utf8))
    #expect(conversation.attachments.isEmpty)
    #expect(conversation.error != nil)
    #expect(!conversation.isUploading)
    #expect(try attachmentConversation(AttachmentTransport([]), store: store).attachments.isEmpty)
    #expect(try attachmentConversation(AttachmentTransport([]), store: store).text == "Keep this message")
}

#if os(macOS)
@Test func multipartUploadsParseWithTheActualServerRuntimeIncludingQuotedFilenames() async throws {
    let name = "计划\".txt"
    let bytes = Data("Original file contents\n原文".utf8)
    let transport = AttachmentTransport([.json(try JSONEncoder().encode(nativeAttachment(name: name)), 201)])
    _ = try await attachmentAPI(transport).uploadAttachment(AttachmentInput(projectId: "project-1", threadId: "thread-1", name: name, mimeType: "text/plain"), bytes: bytes)
    let request = try #require(await transport.requests.first)
    let wire: [String: String] = ["contentType": try #require(request.value(forHTTPHeaderField: "Content-Type")), "body": try #require(request.httpBody).base64EncodedString()]
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    process.arguments = ["node", "--input-type=module", "-e", """
    import {readFileSync} from 'node:fs';
    const wire=JSON.parse(readFileSync(0,'utf8'));
    const form=await new Response(Buffer.from(wire.body,'base64'),{headers:{'content-type':wire.contentType}}).formData();
    const file=form.get('file');
    process.stdout.write(JSON.stringify({projectId:form.get('projectId'),threadId:form.get('threadId'),name:file.name,mimeType:file.type,bytes:Buffer.from(await file.arrayBuffer()).toString('base64')}));
    """]
    let input = Pipe(), output = Pipe(), errors = Pipe()
    process.standardInput = input; process.standardOutput = output; process.standardError = errors
    try process.run()
    try input.fileHandleForWriting.write(contentsOf: JSONEncoder().encode(wire))
    try input.fileHandleForWriting.close()
    let data = output.fileHandleForReading.readDataToEndOfFile()
    let errorData = errors.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    #expect(process.terminationStatus == 0, "Multipart parser failed: \(String(decoding: errorData, as: UTF8.self))")
    guard process.terminationStatus == 0 else { return }
    let parsed = try JSONDecoder().decode([String: String].self, from: data)
    #expect(parsed["projectId"] == "project-1")
    #expect(parsed["threadId"] == "thread-1")
    #expect(parsed["name"] == name)
    #expect(parsed["mimeType"] == "text/plain")
    #expect(parsed["bytes"] == bytes.base64EncodedString())
}
#endif

@Test @MainActor func historyCardsLoadScopedMetadataAndDownloadTheAuthenticatedOriginal() async throws {
    let bytes = Data("original".utf8)
    var metadata = nativeAttachment()
    metadata.size = bytes.count
    metadata.extractionInfo = AttachmentExtractionInfo(method: "ocr", truncated: true, notice: "Only the first page was extracted.")
    let transport = AttachmentTransport([.json(try JSONEncoder().encode(metadata), 200), .json(try JSONEncoder().encode(metadata), 200), .json(bytes, 200)])
    let history = AttachmentHistory(api: attachmentAPI(transport), projectID: metadata.projectId, threadID: metadata.threadId)
    await history.load(id: metadata.id)
    #expect(history.metadata[metadata.id]?.name == metadata.name)
    #expect(history.metadata[metadata.id]?.extractionLabel.contains("OCR") == true)
    #expect(history.metadata[metadata.id]?.extractionLabel.contains("truncated") == true)
    #expect(history.metadata[metadata.id]?.extractionLabel.contains("first page") == true)
    let file = try #require(await history.download(id: metadata.id))
    #expect(file.bytes == bytes)
    #expect(file.name == metadata.name)
    #expect(await transport.requests.map { $0.url!.path } == ["/api/attachments/attachment-1", "/api/attachments/attachment-1", "/api/attachments/attachment-1/file"])
    #expect(await transport.requests.allSatisfy { $0.value(forHTTPHeaderField: "Authorization") == "Bearer native-scope" })
}

@Test @MainActor func historyRejectsForeignMetadataUnsafeNamesAndMismatchedFileSizes() async throws {
    var foreign = nativeAttachment()
    foreign.threadId = "another-thread"
    let transport = AttachmentTransport([.json(try JSONEncoder().encode(foreign), 200)])
    let history = AttachmentHistory(api: attachmentAPI(transport), projectID: "project-1", threadID: "thread-1")
    let foreignDownload = await history.download(id: foreign.id)
    #expect(foreignDownload == nil)
    #expect(history.metadata.isEmpty)
    #expect(await transport.requests.count == 1)
    var invalid = nativeAttachment(name: "../unsafe.txt")
    invalid.size = 1
    let invalidTransport = AttachmentTransport([.json(try JSONEncoder().encode(invalid), 200), .json(Data([1]), 200)])
    let invalidHistory = AttachmentHistory(api: attachmentAPI(invalidTransport), projectID: "project-1", threadID: "thread-1")
    #expect(await invalidHistory.download(id: invalid.id) == nil)
    let mismatch = AttachmentTransport([.json(try JSONEncoder().encode(nativeAttachment()), 200), .json(Data([1]), 200)])
    let mismatchHistory = AttachmentHistory(api: attachmentAPI(mismatch), projectID: "project-1", threadID: "thread-1")
    #expect(await mismatchHistory.download(id: "attachment-1") == nil)
    #expect(mismatchHistory.errors["attachment-1"] != nil)
}

private func nativeAttachment(name: String = "note.txt", mimeType: String = "text/plain", text: String? = nil, extraction: String = "text") -> AnywhereCore.Attachment {
    AnywhereCore.Attachment(projectId: "project-1", threadId: "thread-1", name: name, mimeType: mimeType, id: "attachment-1", ownerId: "owner-1", size: 10, sha256: String(repeating: "a", count: 64), createdAt: "2026-10-14T00:00:00.000Z", text: text, extraction: extraction)
}

private func attachmentAPI(_ transport: any HTTPTransport) -> AnywhereAPI {
    AnywhereAPI(connection: try! CoreConnection(origin: "https://core.example", token: "native-scope"), transport: transport)
}

@MainActor private func attachmentConversation(_ transport: any HTTPTransport, store: AttachmentDraftStore) throws -> ThreadConversation {
    try ThreadConversation(api: attachmentAPI(transport), projectID: "project-1", threadID: "thread-1", persistence: store, storageKey: "thread")
}

@MainActor private final class AttachmentDraftStore: SecureStore {
    private var values: [String: Data] = [:]
    var failWrites = false
    func read(key: String) throws -> Data? { values[key] }
    func write(_ data: Data, key: String) throws {
        if failWrites { throw SecureStoreError(status: -34018) }
        values[key] = data
    }
    func remove(key: String) throws { values.removeValue(forKey: key) }
}

private actor AttachmentTransport: HTTPTransport {
    enum Reply: Sendable { case json(Data, Int), failure, acceptRun }
    private var replies: [Reply]
    private(set) var requests: [URLRequest] = []
    init(_ replies: [Reply]) { self.replies = replies }
    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.append(request)
        guard !replies.isEmpty else { throw URLError(.badServerResponse) }
        let reply = replies.removeFirst()
        let data: Data
        let status: Int
        switch reply {
        case .failure: throw URLError(.networkConnectionLost)
        case .json(let body, let code): data = body; status = code
        case .acceptRun:
            let input = try JSONDecoder().decode(RunInput.self, from: request.httpBody!)
            let run = Run(id: "run-1", ownerId: "owner-1", projectId: input.projectId, threadId: input.threadId, requestId: input.requestId, input: input.input, output: "", mode: input.mode, targetId: input.targetId, attachmentIds: input.attachmentIds, state: "queued", createdAt: "2026-10-14T00:00:00.000Z", updatedAt: "2026-10-14T00:00:00.000Z")
            data = try JSONEncoder().encode(run); status = 202
        }
        return (data, HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
    }
}
