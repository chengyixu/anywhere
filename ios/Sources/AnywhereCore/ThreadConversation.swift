import Foundation
import Observation

@MainActor @Observable public final class ThreadConversation {
    public private(set) var runs: [Run] = []
    public private(set) var error: String?
    public private(set) var isSubmitting = false
    public private(set) var isRefreshing = false
    public private(set) var isUploading = false
    public private(set) var attachments: [Attachment] = []
    public private(set) var hasUnconfirmedSubmission: Bool
    private var draft: ChatDraft
    private let api: AnywhereAPI
    private let persistence: any SecureStore
    private let storageKey: String
    private struct SavedDraft: Codable {
        let draft: ChatDraft
        let unconfirmed: Bool
        var activeRunIDs: [String]? = nil
        var attachments: [Attachment]? = nil
    }
    private var activeRunIDs: [String] = []
    public var text: String {
        get { draft.text }
        set {
            guard !hasUnconfirmedSubmission && !isSubmitting else { return }
            draft.text = newValue
            save()
        }
    }
    public var isPollingNeeded: Bool { hasUnconfirmedSubmission || runs.contains { ["queued", "running"].contains($0.state) } }
    public init(api: AnywhereAPI, projectID: String, threadID: String, persistence: any SecureStore, storageKey: String) throws {
        self.api = api
        self.persistence = persistence
        self.storageKey = storageKey
        if let data = try persistence.read(key: storageKey) {
            let saved = try JSONDecoder().decode(SavedDraft.self, from: data)
            guard saved.draft.projectId == projectID && saved.draft.threadId == threadID else { throw ConnectionError.invalidPath }
            draft = saved.draft
            hasUnconfirmedSubmission = saved.unconfirmed
            activeRunIDs = saved.activeRunIDs ?? []
            let savedAttachments = saved.attachments ?? []
            guard savedAttachments.count <= RunInput.attachmentLimit,
                  savedAttachments.allSatisfy({ $0.projectId == projectID && $0.threadId == threadID }) else { throw ConnectionError.invalidPath }
            attachments = savedAttachments
        } else {
            draft = ChatDraft(projectId: projectID, threadId: threadID)
            hasUnconfirmedSubmission = false
        }
    }
    private func save() {
        do { try persistence.write(JSONEncoder().encode(SavedDraft(draft: draft, unconfirmed: hasUnconfirmedSubmission, activeRunIDs: activeRunIDs, attachments: attachments)), key: storageKey) }
        catch { self.error = error.localizedDescription }
    }
    public var canAddAttachment: Bool { !hasUnconfirmedSubmission && !isSubmitting && !isUploading && attachments.count < RunInput.attachmentLimit }
    public func uploadAttachment(name: String, mimeType: String, bytes: Data) async {
        guard canAddAttachment else {
            if attachments.count >= RunInput.attachmentLimit { error = "A message can include up to \(RunInput.attachmentLimit) attachments." }
            return
        }
        isUploading = true
        error = nil
        defer { isUploading = false }
        await uploadAndPersist(name: name, mimeType: mimeType, bytes: bytes)
    }
    private func uploadAndPersist(name: String, mimeType: String, bytes: Data) async {
        do {
            var attachment = try await api.uploadAttachment(AttachmentInput(projectId: draft.projectId, threadId: draft.threadId, name: name, mimeType: mimeType), bytes: bytes)
            guard attachment.projectId == draft.projectId && attachment.threadId == draft.threadId,
                  attachment.name == name && attachment.mimeType == mimeType,
                  ["text", "unsupported"].contains(attachment.extraction) else { throw APIClientError(status: 201, code: "INVALID_RESPONSE") }
            // The server owns extracted evidence. Keychain needs only references and display metadata.
            attachment.text = nil
            let updated = attachments + [attachment]
            try persistence.write(JSONEncoder().encode(SavedDraft(draft: draft, unconfirmed: hasUnconfirmedSubmission, activeRunIDs: activeRunIDs, attachments: updated)), key: storageKey)
            attachments = updated
        } catch { self.error = error.localizedDescription }
    }
    public func importAttachment(at url: URL) async {
        guard canAddAttachment else { return }
        isUploading = true
        error = nil
        defer { isUploading = false }
        do {
            let file = try await Task.detached { try AttachmentFile.read(at: url) }.value
            await uploadAndPersist(name: file.name, mimeType: file.mimeType, bytes: file.bytes)
        } catch { self.error = error.localizedDescription }
    }
    public func removeAttachment(id: String) {
        guard !hasUnconfirmedSubmission && !isSubmitting && !isUploading else { return }
        let updated = attachments.filter { $0.id != id }
        do {
            try persistence.write(JSONEncoder().encode(SavedDraft(draft: draft, unconfirmed: false, activeRunIDs: activeRunIDs, attachments: updated)), key: storageKey)
            attachments = updated
        } catch { self.error = error.localizedDescription }
    }
    public func refresh() async {
        guard !isRefreshing else { return }
        isRefreshing = true
        defer { isRefreshing = false }
        do {
            var values = try await api.runs(threadID: draft.threadId)
            // The list is bounded server-side; retain visibility of any accepted active run.
            for id in activeRunIDs where !values.contains(where: { $0.id == id }) {
                values.append(try await api.run(id: id))
            }
            guard values.allSatisfy({ $0.projectId == draft.projectId && $0.threadId == draft.threadId }) else { throw APIClientError(status: 200, code: "INVALID_RESPONSE") }
            runs = values.sorted { $0.createdAt < $1.createdAt }
            activeRunIDs = runs.filter { ["queued", "running"].contains($0.state) }.map(\.id)
            save()
            if hasUnconfirmedSubmission && runs.contains(where: { $0.requestId == draft.requestId }) {
                hasUnconfirmedSubmission = false
                draft.markAccepted()
                attachments = []
                save()
            }
            error = nil
        } catch is CancellationError {} catch { self.error = error.localizedDescription }
    }
    public func submit(mode: String, targetID: String?) async {
        guard !isSubmitting && !isUploading && !hasUnconfirmedSubmission else { return }
        guard !draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { error = "Write a message first."; return }
        guard ["discuss", "work", "attach"].contains(mode) else { error = "Choose Discuss, Work, or Attach."; return }
        guard mode != "discuss" || targetID == nil else { error = "Discuss has no execution target."; return }
        guard mode != "attach" || targetID != nil else { error = "Choose a registered native runtime target for Attach."; return }
        guard targetID == nil || !(targetID?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) else { error = "Choose Hosted Pi or a registered native runtime target."; return }
        guard draft.text.count <= 100_000 else { error = "This message exceeds the 100,000 character limit."; return }
        error = nil
        // Persist before crossing the network, including process death during the POST.
        hasUnconfirmedSubmission = true
        do { try persistence.write(JSONEncoder().encode(SavedDraft(draft: draft, unconfirmed: true, activeRunIDs: activeRunIDs, attachments: attachments)), key: storageKey) }
        catch { hasUnconfirmedSubmission = false; self.error = error.localizedDescription; return }
        isSubmitting = true
        defer { isSubmitting = false }
        do {
            let run = try await api.submit(RunInput(projectId: draft.projectId, threadId: draft.threadId, input: draft.text, requestId: draft.requestId, mode: mode, targetId: targetID, attachmentIds: attachments.isEmpty ? nil : attachments.map(\.id)))
            guard run.requestId == draft.requestId && run.threadId == draft.threadId && run.projectId == draft.projectId else { throw APIClientError(status: 200, code: "INVALID_RESPONSE") }
            runs.removeAll { $0.id == run.id }
            runs.append(run)
            activeRunIDs = runs.filter { ["queued", "running"].contains($0.state) }.map(\.id)
            hasUnconfirmedSubmission = false
            draft.markAccepted()
            attachments = []
            save()
        } catch {
            if let failure = error as? APIClientError, (400..<500).contains(failure.status) {
                hasUnconfirmedSubmission = false
                save()
            }
            self.error = hasUnconfirmedSubmission ? "The submission outcome is unconfirmed. Refresh to recover its durable state. This message will not be sent again automatically." : error.localizedDescription
        }
    }
    public func cancel(_ run: Run) async {
        do {
            let updated = try await api.cancel(id: run.id)
            if let index = runs.firstIndex(where: { $0.id == updated.id }) { runs[index] = updated }
            error = nil
        } catch { self.error = "Cancellation was not confirmed. Refresh to check the durable run state." }
    }
}

public struct SpeechDraft: Sendable {
    private let prefix: String
    public init(prefix: String) { self.prefix = prefix }
    public mutating func apply(_ partial: String) -> String { prefix.isEmpty ? partial : prefix + "\n" + partial }
}
