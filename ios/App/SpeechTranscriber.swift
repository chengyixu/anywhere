import Foundation
import Observation
@preconcurrency import Speech
@preconcurrency import AVFoundation
import AnywhereCore

@MainActor @Observable final class SpeechTranscriber {
    private(set) var isRecording = false
    private(set) var error: String?
    private var engine: AVAudioEngine?
    private var recognition: SFSpeechRecognitionTask?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var generation = UUID()

    func start(prefix: String, onText: @escaping @MainActor (String) -> Void) async {
        stop()
        error = nil
        let current = UUID()
        generation = current
        let speechAllowed = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0 == .authorized) }
        }
        guard generation == current else { return }
        guard speechAllowed else { error = "Speech access is unavailable. Allow Speech Recognition in iOS Settings, or type your message."; return }
        let micAllowed = await withCheckedContinuation { continuation in
            AVAudioApplication.requestRecordPermission { continuation.resume(returning: $0) }
        }
        guard generation == current else { return }
        guard micAllowed else { error = "Microphone access is unavailable. Allow Microphone in iOS Settings, or type your message."; return }
        guard let recognizer = SFSpeechRecognizer(locale: .current), recognizer.isAvailable else {
            error = "Speech recognition is unavailable for the current language. You can type your message."
            return
        }
        do {
            let audioSession = AVAudioSession.sharedInstance()
            try audioSession.setCategory(.record, mode: .measurement, options: .duckOthers)
            try audioSession.setActive(true, options: .notifyOthersOnDeactivation)
            let engine = AVAudioEngine()
            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            let input = engine.inputNode
            let format = input.outputFormat(forBus: 0)
            guard format.sampleRate > 0, format.channelCount > 0 else {
                try? audioSession.setActive(false, options: .notifyOthersOnDeactivation)
                error = "No microphone input is available. You can type your message."
                return
            }
            input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in request.append(buffer) }
            self.engine = engine
            self.request = request
            let prefixText = prefix
            recognition = recognizer.recognitionTask(with: request) { [weak self] result, failure in
                let text = result?.bestTranscription.formattedString
                let finished = result?.isFinal == true
                let failed = failure != nil
                Task { @MainActor [weak self] in
                    guard let self, self.generation == current else { return }
                    if let text {
                        var draft = SpeechDraft(prefix: prefixText)
                        onText(draft.apply(text))
                    }
                    if finished || failed {
                        self.stop()
                        if failed && !finished { self.error = "Dictation stopped. Your recognized text is preserved and can be edited." }
                    }
                }
            }
            engine.prepare()
            try engine.start()
            isRecording = true
        } catch {
            stop()
            self.error = "The microphone could not start. You can type your message."
        }
    }
    func stop() {
        generation = UUID()
        if let engine {
            engine.stop()
            engine.inputNode.removeTap(onBus: 0)
        }
        request?.endAudio()
        recognition?.cancel()
        engine = nil
        recognition = nil
        request = nil
        isRecording = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
