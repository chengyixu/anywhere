import Foundation
import Observation

/// Ephemeral terminal ownership. ANSI interpretation belongs to the native renderer.
@MainActor @Observable public final class TerminalSessionControl {
    public private(set) var session: TerminalSession?
    public private(set) var frames: [TerminalFrame] = []
    public private(set) var error: String?
    public private(set) var isOpening = false
    public private(set) var isReleasing = false
    public private(set) var hasMore = false
    public let projectID: String
    public let threadID: String
    private let api: AnywhereAPI
    private var generation = 0
    private var cursor = 0
    private var reading = false
    private var closedIDs = Set<String>()
    private var inputTask: Task<Void, Never>?
    private var queuedInputs = 0
    private var queuedBytes = 0

    public init(api: AnywhereAPI, projectID: String, threadID: String) {
        self.api = api; self.projectID = projectID; self.threadID = threadID
    }
    public var isConnected: Bool { session.map { ["opening", "active"].contains($0.state) } == true }
    public var canOpen: Bool { !isOpening && !isReleasing && !isConnected }
    public var canInput: Bool { !isReleasing && session?.mode == "control" && session?.state == "active" }

    public func open(targetID: String, mode: String = "observe", cols: Int = 100, rows: Int = 30) async {
        guard canOpen, ["observe", "control"].contains(mode), !targetID.isEmpty,
              (1...500).contains(cols), (1...200).contains(rows) else { return }
        generation += 1
        let current = generation
        isOpening = true; error = nil; session = nil; frames = []; cursor = 0; hasMore = false
        defer { isOpening = false }
        do {
            let opened = try await api.openTerminal(TerminalOpenInput(requestId: UUID().uuidString, projectId: projectID, threadId: threadID, targetId: targetID, mode: mode, cols: cols, rows: rows))
            guard current == generation, !Task.isCancelled else {
                _ = await closeOnce(id: opened.id)
                return
            }
            session = opened
            guard opened.projectId == projectID, opened.threadId == threadID, opened.targetId == targetID,
                  opened.mode == mode, !opened.id.isEmpty, !opened.sourceId.isEmpty,
                  ["opening", "active"].contains(opened.state) else {
                await endUnknown("The terminal open response was invalid. Reopen explicitly after checking the native session.")
                return
            }
        } catch {
            if current == generation { self.error = "Terminal opening was not confirmed. Check the native session before opening again. \(error.localizedDescription)" }
        }
    }

    public func readPage() async {
        guard isConnected || (hasMore && session?.state == "closed"), !reading, let existing = session else { return }
        let current = generation
        reading = true
        defer { if current == generation { reading = false } }
        do {
            let page = try await api.terminalPage(id: existing.id, after: cursor)
            guard current == generation else { return }
            guard !Task.isCancelled else { await release(); return }
            guard matches(page.session, existing), ["opening", "active", "closed", "unknown"].contains(page.session.state),
                  page.session.cursor >= cursor else {
                await endUnknown("The terminal frame response changed identity or cursor. Reopen explicitly."); return
            }
            if page.session.state == "unknown" {
                await endUnknown("The terminal outcome is unknown. Check the native session before reopening."); return
            }
            var next = cursor
            var retained = frames
            for frame in page.frames {
                guard frame.seq == next + 1, next > 0 || frame.full, frame.encoding == "ansi",
                      (1...500).contains(frame.width), (1...200).contains(frame.height),
                      let bytes = Data(base64Encoded: frame.bytes), bytes.base64EncodedString() == frame.bytes,
                      bytes.count <= 256 * 1024 else {
                    await endUnknown("A terminal frame is missing or invalid. Reopen explicitly."); return
                }
                if frame.full { retained.removeAll(keepingCapacity: true) }
                retained.append(frame); next = frame.seq
            }
            guard next <= page.session.cursor, page.hasMore ? next > cursor : next == page.session.cursor,
                  retained.count <= 256, retained.reduce(0, { $0 + $1.bytes.utf8.count }) <= 4 * 1024 * 1024 else {
                await endUnknown("The terminal frame stream fell behind its bounded buffer. Reopen explicitly."); return
            }
            frames = retained; cursor = next; session = page.session; hasMore = page.hasMore
            if page.session.state == "closed" { _ = await closeOnce(id: existing.id) }
        } catch {
            if current == generation { await endUnknown("Terminal reading stopped. The native outcome is unknown. \(error.localizedDescription)") }
        }
    }

    /// Called only after the native renderer consumed these ordered frames.
    public func consumedFrames(through sequence: Int) {
        frames.removeAll { $0.seq <= sequence }
    }

    public func send(text: String) async {
        guard !text.isEmpty, canInput else { return }
        guard text.utf16.count <= 8192 else { await endUnknown("Terminal input exceeded the bounded queue. Nothing will be replayed."); return }
        await enqueue(.object(["commandId": .string(UUID().uuidString), "text": .string(text)]), bytes: text.utf8.count)
    }
    public func resize(cols: Int, rows: Int) async {
        guard canInput, (1...500).contains(cols), (1...200).contains(rows),
              session?.cols != cols || session?.rows != rows else { return }
        await enqueue(.object(["commandId": .string(UUID().uuidString), "cols": .integer(cols), "rows": .integer(rows)]), bytes: 0)
    }
    private func enqueue(_ input: TerminalInput, bytes: Int) async {
        guard canInput, let existing = session else { return }
        guard queuedInputs < 64, queuedBytes + bytes <= 64 * 1024 else {
            await endUnknown("Terminal input exceeded the bounded queue. Nothing will be replayed."); return
        }
        let current = generation
        let previous = inputTask
        queuedInputs += 1; queuedBytes += bytes
        let task = Task { [self] in
            await previous?.value
            guard current == generation, canInput else { return }
            defer { if current == generation { queuedInputs -= 1; queuedBytes -= bytes } }
            do {
                let updated = try await api.terminalInput(id: existing.id, input: input)
                guard current == generation else { return }
                guard matches(updated, existing), updated.state == "active" else {
                    await endUnknown("Terminal control ended or returned an invalid response. Nothing will be replayed."); return
                }
                // Reads own the frame cursor and state; an older input response cannot overwrite them.
            } catch {
                if current == generation { await endUnknown("Terminal input was not confirmed. Nothing will be replayed. Check the native session before reopening.") }
            }
        }
        inputTask = task
        await task.value
    }

    public func release() async {
        guard !isReleasing else { return }
        generation += 1
        let current = generation
        reading = false; hasMore = false
        queuedInputs = 0; queuedBytes = 0; inputTask = nil
        guard let existing = session else { return }
        if existing.state != "unknown" { session?.state = "closed" }
        isReleasing = true
        let success = await closeOnce(id: existing.id)
        guard current == generation else { return }
        isReleasing = false
        if !success {
            session?.state = "unknown"
            error = "Terminal release was not confirmed. Check the native session; release will not be retried automatically."
        }
    }
    private func endUnknown(_ message: String) async {
        generation += 1; reading = false; hasMore = false; queuedInputs = 0; queuedBytes = 0; inputTask = nil
        error = message; session?.state = "unknown"
        let current = generation
        isReleasing = true
        if let id = session?.id { _ = await closeOnce(id: id) }
        if current == generation { isReleasing = false }
    }
    private func closeOnce(id: String) async -> Bool {
        guard closedIDs.insert(id).inserted else { return true }
        let api = api
        // Cleanup must run even when the view's polling/open task was cancelled.
        return await Task {
            do { let closed = try await api.closeTerminal(id: id); return closed.id == id && ["closed", "unknown"].contains(closed.state) }
            catch { return false }
        }.value
    }
    private func matches(_ value: TerminalSession, _ expected: TerminalSession) -> Bool {
        value.id == expected.id && value.projectId == projectID && value.threadId == threadID &&
        value.targetId == expected.targetId && value.sourceId == expected.sourceId && value.mode == expected.mode
    }
}
