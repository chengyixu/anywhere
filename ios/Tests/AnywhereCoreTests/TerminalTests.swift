import Foundation
import Testing
@testable import AnywhereCore

@MainActor @Test func terminalDefaultsToObservationAndPreservesANSIBytes() async throws {
    let ansi = Data("\u{1b}[2J\u{1b}[H\u{1b}[31m你好\u{1b}[0m".utf8)
    let transport = TerminalTransport(pages: [terminalPage(frames: [terminalFrame(1, bytes: ansi)])])
    let terminal = try terminalModel(transport)
    await terminal.open(targetID: "target")
    #expect(terminal.session?.mode == "observe")
    #expect(!terminal.canInput)
    #expect(await transport.opens.first?.mode == "observe")
    await terminal.readPage()
    let frame = try #require(terminal.frames.first)
    #expect(Data(base64Encoded: frame.bytes) == ansi)
    await terminal.send(text: "ignored")
    #expect(await transport.inputs.isEmpty)
    await terminal.release()
    await terminal.release()
    #expect(await transport.closes == ["terminal"])
}

@MainActor @Test func rendererConsumptionKeepsOnlyUnrenderedFrames() async throws {
    let transport = TerminalTransport(pages: [terminalPage(frames: [terminalFrame(1)]), terminalPage(frames: [terminalFrame(2, full: false)])])
    let terminal = try terminalModel(transport)
    await terminal.open(targetID: "target"); await terminal.readPage()
    terminal.consumedFrames(through: 1)
    #expect(terminal.frames.isEmpty)
    await terminal.readPage()
    #expect(terminal.frames.map(\.seq) == [2])
    await terminal.release()
}

@MainActor @Test func terminalFrameGapEndsUnknownAndReleasesExactlyOnce() async throws {
    let transport = TerminalTransport(pages: [terminalPage(frames: [terminalFrame(1)]), terminalPage(frames: [terminalFrame(3, full: false)])])
    let terminal = try terminalModel(transport)
    await terminal.open(targetID: "target", mode: "control")
    await terminal.readPage()
    #expect(terminal.canInput)
    await terminal.readPage()
    #expect(terminal.session?.state == "unknown")
    #expect(!terminal.canInput)
    #expect(terminal.error?.contains("frame") == true)
    await terminal.release()
    #expect(await transport.closes == ["terminal"])
    #expect(await transport.cursors == [0, 1])
}

@MainActor @Test func terminalRejectsMissingSnapshotMalformedBytesAndForeignPages() async throws {
    var foreign = terminalPage(frames: [terminalFrame(1)])
    foreign.session.targetId = "another-target"
    var invalid = terminalFrame(1); invalid.bytes = "invalid!"
    for page in [terminalPage(frames: [terminalFrame(1, full: false)]), terminalPage(frames: [invalid]), foreign] {
        let transport = TerminalTransport(pages: [page])
        let terminal = try terminalModel(transport)
        await terminal.open(targetID: "target")
        await terminal.readPage()
        #expect(terminal.session?.state == "unknown")
        #expect(terminal.frames.isEmpty)
        #expect(await transport.closes == ["terminal"])
    }
}

@MainActor @Test func uncertainTerminalInputNeverRetriesAndEndsControl() async throws {
    let transport = TerminalTransport(pages: [terminalPage(mode: "control", frames: [terminalFrame(1)])], failInput: true)
    let terminal = try terminalModel(transport)
    await terminal.open(targetID: "target", mode: "control")
    await terminal.readPage()
    await terminal.send(text: "\u{1b}[A\r")
    await terminal.send(text: "must not replay")
    #expect(terminal.session?.state == "unknown")
    #expect(!terminal.canInput)
    let inputs = await transport.inputs
    #expect(inputs.count == 1)
    #expect(inputs.first?.objectValue?["text"] == .string("\u{1b}[A\r"))
    #expect(inputs.first?.objectValue?["commandId"]?.stringValue?.isEmpty == false)
    #expect(await transport.closes == ["terminal"])
}

@MainActor @Test func dismissedTerminalClosesLateOpenResponseWithoutReacquiringControl() async throws {
    let transport = TerminalTransport(holdOpen: true)
    let terminal = try terminalModel(transport)
    let opening = Task { await terminal.open(targetID: "target", mode: "control") }
    await transport.waitForOpen()
    await terminal.release()
    await terminal.release()
    #expect(!terminal.canOpen)
    await terminal.open(targetID: "target", mode: "control")
    #expect(await transport.opens.count == 1)
    await transport.finishOpen()
    await opening.value
    #expect(!terminal.canInput)
    #expect(terminal.session == nil)
    #expect(await transport.closes == ["terminal"])
}

@MainActor @Test func terminalCancellationClosesLateOpenAndNeverAutomaticallyReopens() async throws {
    let transport = TerminalTransport(holdOpen: true)
    let terminal = try terminalModel(transport)
    let opening = Task { await terminal.open(targetID: "target") }
    await transport.waitForOpen()
    opening.cancel()
    await transport.finishOpen()
    await opening.value
    #expect(terminal.session == nil)
    #expect(await transport.opens.count == 1)
    #expect(await transport.closes == ["terminal"])
}

@MainActor @Test func terminalReadsEveryPageAndUsesTheLastRenderedFrameCursor() async throws {
    let transport = TerminalTransport(pages: [
        terminalPage(frames: [terminalFrame(1)], hasMore: true),
        terminalPage(frames: [terminalFrame(2, full: false)])
    ])
    let terminal = try terminalModel(transport)
    await terminal.open(targetID: "target")
    await terminal.readPage()
    #expect(terminal.hasMore)
    await terminal.readPage()
    #expect(!terminal.hasMore)
    #expect(terminal.frames.map(\.seq) == [1, 2])
    #expect(await transport.cursors == [0, 1])
    await terminal.release()
}

@MainActor @Test func terminalFullSnapshotReplacesOldFramesWithoutDiscardingEscapeBytes() async throws {
    let bytes = Data([0x1b, 0x5b, 0x32, 0x4a, 0xe4, 0xbd])
    let transport = TerminalTransport(pages: [terminalPage(frames: [terminalFrame(1)]), terminalPage(frames: [terminalFrame(2, bytes: bytes)])])
    let terminal = try terminalModel(transport)
    await terminal.open(targetID: "target")
    await terminal.readPage()
    await terminal.readPage()
    #expect(terminal.frames.map(\.seq) == [2])
    #expect(terminal.frames.first?.bytes == bytes.base64EncodedString())
    await terminal.release()
}

@MainActor @Test func terminalResizeUsesTheGeneratedUnionAndReadFailureEndsControl() async throws {
    let transport = TerminalTransport(pages: [terminalPage(mode: "control", frames: [terminalFrame(1)])])
    let terminal = try terminalModel(transport)
    await terminal.open(targetID: "target", mode: "control")
    await terminal.readPage()
    await terminal.resize(cols: 120, rows: 40)
    let input = try #require(await transport.inputs.first?.objectValue)
    #expect(input["cols"] == .integer(120))
    #expect(input["rows"] == .integer(40))
    #expect(input["text"] == nil)
    await terminal.readPage()
    #expect(terminal.session?.state == "unknown")
    #expect(!terminal.canInput)
    #expect(await transport.closes == ["terminal"])
}

@MainActor @Test func terminalDoesNotReopenWhileReleaseIsStillPending() async throws {
    let transport = TerminalTransport(holdClose: true)
    let terminal = try terminalModel(transport)
    await terminal.open(targetID: "target", mode: "control")
    let release = Task { await terminal.release() }
    await transport.waitForClose()
    #expect(!terminal.canInput)
    #expect(!terminal.canOpen)
    await terminal.release()
    await terminal.open(targetID: "target", mode: "control")
    #expect(!terminal.canOpen)
    await transport.finishClose()
    await release.value
    #expect(terminal.canOpen)
    #expect(await transport.opens.count == 1)
    #expect(await transport.closes == ["terminal"])
}

@MainActor @Test func closedTerminalDrainsRemainingFramesAndCannotAcceptInput() async throws {
    var first = terminalPage(frames: [terminalFrame(1)], hasMore: true)
    first.session.state = "closed"; first.session.cursor = 2
    var last = terminalPage(frames: [terminalFrame(2, full: false)])
    last.session.state = "closed"
    let transport = TerminalTransport(pages: [first, last])
    let terminal = try terminalModel(transport)
    await terminal.open(targetID: "target", mode: "control")
    await terminal.readPage()
    #expect(!terminal.canInput)
    await terminal.readPage()
    #expect(terminal.frames.map(\.seq) == [1, 2])
    #expect(!terminal.hasMore)
    #expect(await transport.closes == ["terminal"])
}

@MainActor @Test func queuedTerminalInputIsDiscardedAfterTheFirstUnknownOutcome() async throws {
    let transport = TerminalTransport(pages: [terminalPage(mode: "control", frames: [terminalFrame(1)])], failInput: true, holdInput: true)
    let terminal = try terminalModel(transport)
    await terminal.open(targetID: "target", mode: "control")
    await terminal.readPage()
    let first = Task { await terminal.send(text: "first") }
    await transport.waitForInput()
    let second = Task { await terminal.send(text: "second") }
    await Task.yield()
    await transport.finishInput()
    await first.value
    await second.value
    #expect(await transport.inputs.count == 1)
    #expect(terminal.session?.state == "unknown")
    #expect(await transport.closes == ["terminal"])
}

@MainActor private func terminalModel(_ transport: TerminalTransport) throws -> TerminalSessionControl {
    TerminalSessionControl(api: AnywhereAPI(connection: try CoreConnection(origin: "https://core.example", token: "test-scope"), transport: transport), projectID: "p", threadID: "t")
}

private func terminalRecord(mode: String = "observe", state: String = "active", cursor: Int = 0) -> TerminalSession {
    TerminalSession(id: "terminal", projectId: "p", threadId: "t", targetId: "target", sourceId: "source", mode: mode, state: state, cols: 100, rows: 30, cursor: cursor)
}

private func terminalFrame(_ seq: Int, full: Bool = true, bytes: Data = Data("\u{1b}[Hhello".utf8)) -> TerminalFrame {
    TerminalFrame(seq: seq, encoding: "ansi", width: 100, height: 30, full: full, bytes: bytes.base64EncodedString())
}

private func terminalPage(mode: String = "observe", frames: [TerminalFrame], hasMore: Bool = false) -> TerminalPage {
    TerminalPage(session: terminalRecord(mode: mode, cursor: frames.last?.seq ?? 0), frames: frames, hasMore: hasMore)
}

private actor TerminalTransport: HTTPTransport {
    private var pages: [TerminalPage]
    private let failInput: Bool
    private let holdOpen: Bool
    private let holdClose: Bool
    private let holdInput: Bool
    private var pendingInput: CheckedContinuation<Void, Never>?
    private var inputWaiter: CheckedContinuation<Void, Never>?
    private var pendingClose: CheckedContinuation<Void, Never>?
    private var closeWaiter: CheckedContinuation<Void, Never>?
    private var pendingOpen: CheckedContinuation<Void, Never>?
    private var openWaiter: CheckedContinuation<Void, Never>?
    var opens: [TerminalOpenInput] = []
    var inputs: [TerminalInput] = []
    var cursors: [Int] = []
    var closes: [String] = []
    private var mode = "observe"
    init(pages: [TerminalPage] = [], failInput: Bool = false, holdOpen: Bool = false, holdClose: Bool = false, holdInput: Bool = false) {
        self.pages = pages; self.failInput = failInput; self.holdOpen = holdOpen; self.holdClose = holdClose; self.holdInput = holdInput
    }
    func waitForInput() async {
        if !inputs.isEmpty { return }
        await withCheckedContinuation { inputWaiter = $0 }
    }
    func finishInput() { pendingInput?.resume(); pendingInput = nil }
    func waitForClose() async {
        if !closes.isEmpty { return }
        await withCheckedContinuation { closeWaiter = $0 }
    }
    func finishClose() { pendingClose?.resume(); pendingClose = nil }
    func waitForOpen() async {
        if !opens.isEmpty { return }
        await withCheckedContinuation { openWaiter = $0 }
    }
    func finishOpen() { pendingOpen?.resume(); pendingOpen = nil }
    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let path = request.url!.path
        let data: Data
        if path == "/api/terminals" {
            let input = try JSONDecoder().decode(TerminalOpenInput.self, from: request.httpBody!)
            opens.append(input); mode = input.mode
            openWaiter?.resume(); openWaiter = nil
            if holdOpen { await withCheckedContinuation { pendingOpen = $0 } }
            data = try JSONEncoder().encode(terminalRecord(mode: mode, state: "opening"))
        } else if path.hasSuffix("/close") {
            closes.append("terminal")
            closeWaiter?.resume(); closeWaiter = nil
            if holdClose { await withCheckedContinuation { pendingClose = $0 } }
            data = try JSONEncoder().encode(terminalRecord(mode: mode, state: "closed"))
        } else if path.hasSuffix("/input") {
            inputs.append(try JSONDecoder().decode(TerminalInput.self, from: request.httpBody!))
            inputWaiter?.resume(); inputWaiter = nil
            if holdInput { await withCheckedContinuation { pendingInput = $0 } }
            if failInput { throw URLError(.networkConnectionLost) }
            data = try JSONEncoder().encode(terminalRecord(mode: mode))
        } else {
            let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems
            cursors.append(Int(query?.first(where: { $0.name == "after" })?.value ?? "-1")!)
            guard !pages.isEmpty else { throw URLError(.networkConnectionLost) }
            var page = pages.removeFirst()
            page.session.mode = mode
            data = try JSONEncoder().encode(page)
        }
        return (data, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }
}
