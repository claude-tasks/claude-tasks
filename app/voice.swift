// Push-to-talk for the footer's microphone button. While the user holds the
// button the microphone goes to Apple's on-device dictation (DictationTranscriber,
// macOS 26+, Ukrainian supported); the words go back to the page as they are
// recognised, and the final text when the button is released. Nothing leaves
// the Mac. The page decides where the text goes.
//
// For tests, `--voice-file <audio>` feeds that file in real time instead of the
// microphone, through the same conversion path.
//
// The iPhone app (ios/) compiles this same file: there the press comes from a card's
// microphone in the app, and the phone's audio session is switched to recording for
// the press only, so music pauses and comes back after.

import Foundation
import AVFAudio
import Speech

@available(macOS 26.0, iOS 26.0, *)
final class Voice {
    /// Messages for the page: phase preparing | download | listening | level | done | error.
    var emit: ([String: Any]) -> Void = { _ in }
    var localeId = "uk-UA"

    private let mic = MicTap()
    private var analyzer: SpeechAnalyzer?
    private var input: AsyncStream<AnalyzerInput>.Continuation?
    private var results: Task<Void, Never>?
    private var fileFeed: Task<Void, Never>?
    private var startup: Task<Void, Error>?   // the model loading and the analyzer starting
    private var finalText = ""
    private var volatileText = ""
    private var run = 0                 // each press is a run; late results of an old one are dropped
    private var stopRequested = false
    private var live = false            // audio is flowing into the analyzer
    private var preparing = false
    private var levelTick = 0

    var testFile: String? {
        let a = ProcessInfo.processInfo.arguments
        guard let i = a.firstIndex(of: "--voice-file"), i + 1 < a.count else { return nil }
        return a[i + 1]
    }

    private var current: String {
        (finalText + volatileText).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // ----- start -----

    func start() {
        if live || preparing { return }
        run += 1
        let my = run
        stopRequested = false
        preparing = true
        finalText = ""
        volatileText = ""
        emit(["phase": "preparing", "test": testFile != nil])
        silenceJarvis()
        Task { @MainActor in
            do {
                try await self.begin(my)
            } catch {
                self.run += 1             // a release still on its way must not report this run
                self.preparing = false
                self.teardown()
                self.emit(["phase": "error", "error": self.describe(error)])
            }
        }
    }

    enum Failure: Error { case mic, unsupported, noFormat, noInput }

    @MainActor
    private func begin(_ my: Int) async throws {
        let file = testFile
        if file == nil, !(await micAllowed()) { throw Failure.mic }
        let tr = DictationTranscriber(locale: Locale(identifier: localeId), contentHints: [.shortForm],
                                      transcriptionOptions: [.punctuation],
                                      reportingOptions: [.volatileResults, .frequentFinalization],
                                      attributeOptions: [])
        switch await AssetInventory.status(forModules: [tr]) {
        case .installed: break
        case .unsupported: throw Failure.unsupported
        default:
            // Apple's own Ukrainian model, downloaded once by the system
            emit(["phase": "download"])
            if let req = try await AssetInventory.assetInstallationRequest(supporting: [tr]) {
                try await req.downloadAndInstall()
            }
        }
        if stopRequested || my != run { preparing = false; emit(["phase": "done", "text": ""]); return }

        guard let fmt = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [tr]) else { throw Failure.noFormat }
        if stopRequested || my != run { preparing = false; emit(["phase": "done", "text": ""]); return }

        // The microphone starts first and its audio waits in the stream while the model
        // loads (about a second on the first press after launch), so no word is lost.
        // From here to `live = true` there is no await, so a release cannot slip in between.
        let (stream, cont) = AsyncStream<AnalyzerInput>.makeStream()
        input = cont
        if let file = file {
            let f = try AVAudioFile(forReading: URL(fileURLWithPath: file))
            guard let conv = AVAudioConverter(from: f.processingFormat, to: fmt) else { throw Failure.noFormat }
            fileFeed = Task.detached { [weak self] in
                let chunk: AVAudioFrameCount = 4096
                while !Task.isCancelled {
                    guard let buf = AVAudioPCMBuffer(pcmFormat: f.processingFormat, frameCapacity: chunk),
                          (try? f.read(into: buf, frameCount: chunk)) != nil, buf.frameLength > 0 else { break }
                    self?.feed(buf, conv, fmt, cont)
                    try? await Task.sleep(nanoseconds: UInt64(Double(buf.frameLength) / f.processingFormat.sampleRate * 1e9))
                }
            }
        } else {
            #if os(iOS)
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.record, mode: .default, options: [])
            try session.setActive(true)
            #endif
            let inFmt = mic.prepare()
            guard inFmt.sampleRate > 0, inFmt.channelCount > 0 else { throw Failure.noInput }
            guard let conv = AVAudioConverter(from: inFmt, to: fmt) else { throw Failure.noFormat }
            // AirPods connecting, another input chosen or a call: the system stops the engine.
            // End the press with what was heard; the next press starts on a fresh engine.
            mic.lost = { [weak self] in
                guard let self = self, my == self.run, self.live else { return }
                self.finish(my)
            }
            try mic.start(inFmt) { [weak self] buf, _ in self?.feed(buf, conv, fmt, cont) }
        }
        preparing = false
        live = true
        emit(["phase": "listening", "text": ""])

        let a = SpeechAnalyzer(modules: [tr])
        analyzer = a
        results = Task { @MainActor [weak self] in
            do {
                for try await r in tr.results {
                    guard let self = self, my == self.run else { break }
                    let s = String(r.text.characters)
                    if r.isFinal { self.finalText += s; self.volatileText = "" } else { self.volatileText = s }
                    self.emit(["phase": "listening", "text": self.current])
                }
            } catch {
                NSLog("%@", "Claude Tasks voice: results ended: \(error)")
            }
        }
        let boot = Task { @MainActor in
            try await a.prepareToAnalyze(in: fmt)
            try await a.start(inputSequence: stream)
        }
        startup = boot
        try await boot.value
    }

    /// Audio thread: level for the page's meter, then convert and hand to the analyzer.
    private func feed(_ buf: AVAudioPCMBuffer, _ conv: AVAudioConverter, _ fmt: AVAudioFormat,
                      _ cont: AsyncStream<AnalyzerInput>.Continuation) {
        if let ch = buf.floatChannelData, buf.frameLength > 0 {
            let n = Int(buf.frameLength)
            var sum: Float = 0
            for i in 0..<n { sum += ch[0][i] * ch[0][i] }
            let rms = sqrt(sum / Float(n))
            let level = max(0, min(1, (20 * log10(max(rms, 1e-6)) + 55) / 45))   // -55 dB .. -10 dB
            levelTick += 1
            if levelTick % 2 == 0 {
                DispatchQueue.main.async { [weak self] in
                    guard let self = self, self.live else { return }
                    self.emit(["phase": "level", "level": Double(level)])
                }
            }
        }
        let cap = AVAudioFrameCount(Double(buf.frameLength) * fmt.sampleRate / buf.format.sampleRate + 64)
        guard let out = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: cap) else { return }
        var given = false
        var err: NSError?
        conv.convert(to: out, error: &err) { _, status in
            if given { status.pointee = .noDataNow; return nil }
            given = true
            status.pointee = .haveData
            return buf
        }
        if err == nil, out.frameLength > 0 { cont.yield(AnalyzerInput(buffer: out)) }
    }

    // ----- stop -----

    /// The button was released (or the page gave up): finish and report the text.
    func stop() {
        if stopRequested { return }
        stopRequested = true
        guard live else { return }        // still preparing: begin() sees the flag and ends the run
        // the last word usually ends as the finger lifts: keep listening a moment longer
        let my = run
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
            guard let self = self, my == self.run, self.live else { return }
            self.finish(my)
        }
    }

    private func finish(_ my: Int) {
        live = false
        mic.stop()
        fileFeed?.cancel()
        input?.finish()
        Task { @MainActor in
            _ = try? await self.startup?.value
            guard my == self.run else { return }
            if let a = self.analyzer { try? await a.finalizeAndFinishThroughEndOfInput() }
            await self.results?.value
            guard my == self.run else { return }
            let text = self.current
            self.teardown()
            self.emit(["phase": "done", "text": text])
        }
    }

    private func teardown() {
        mic.stop()
        fileFeed?.cancel()
        fileFeed = nil
        input?.finish()
        input = nil
        analyzer = nil
        results = nil
        startup = nil
        live = false
        #if os(iOS)
        // the music that the recording paused may play again
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        #endif
    }

    // ----- helpers -----

    private func micAllowed() async -> Bool {
        switch AVAudioApplication.shared.recordPermission {
        case .granted: return true
        case .denied: return false
        default:
            return await withCheckedContinuation { c in
                AVAudioApplication.requestRecordPermission { ok in c.resume(returning: ok) }
            }
        }
    }

    private func describe(_ e: Error) -> String {
        switch e {
        case Failure.mic: return "mic"
        case Failure.unsupported: return "unsupported"
        case Failure.noInput: return "noinput"
        default: return "other: \(e.localizedDescription)"
        }
    }

    /// A spoken answer (Jarvis) would be heard by the microphone: stop it first.
    private func silenceJarvis() {
        #if os(macOS)
        let say = fm.homeDirectoryForCurrentUser.appendingPathComponent(".jarvis/bin/jarvis-say").path
        guard fm.isExecutableFile(atPath: say) else { return }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: say)
        p.arguments = ["--stop"]
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        try? p.run()
        #endif
    }
}

/// The microphone side of a press: an audio engine with a tap on its input (bug 14). The
/// tap used to be removed only while the engine ran; when the system had stopped the engine
/// (AirPods connecting mid-press, a call, engine.start() failing) the tap stayed, and the
/// next press crashed installing a second one. Now each press gets a fresh engine, stop()
/// always removes the tap, and a configuration change or an interruption calls `lost`.
@available(macOS 26.0, iOS 26.0, *)
final class MicTap {
    private(set) var engine: AVAudioEngine?
    private var tapped = false
    private var observers: [NSObjectProtocol] = []
    /// Called on the main thread when the system changed or interrupted the audio mid-press.
    var lost: () -> Void = {}
    /// The node that gets the tap: the input normally; tests use the mixer, which needs no microphone.
    var node: (AVAudioEngine) -> AVAudioNode = { $0.inputNode }

    /// A fresh engine for a press; returns the format its input delivers.
    func prepare() -> AVAudioFormat {
        stop()
        let e = AVAudioEngine()
        engine = e
        return node(e).outputFormat(forBus: 0)
    }

    func start(_ format: AVAudioFormat, _ block: @escaping AVAudioNodeTapBlock) throws {
        guard let e = engine else { return }
        node(e).installTap(onBus: 0, bufferSize: 2048, format: format, block: block)
        tapped = true
        let nc = NotificationCenter.default
        observers.append(nc.addObserver(forName: .AVAudioEngineConfigurationChange, object: e, queue: .main) {
            [weak self] _ in self?.lost()
        })
        #if os(iOS)
        observers.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) {
            [weak self] n in
            let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            if raw == AVAudioSession.InterruptionType.began.rawValue { self?.lost() }
        })
        #endif
        e.prepare()
        try e.start()
    }

    /// Ends the press: the tap goes whether or not the engine still runs.
    func stop() {
        if let e = engine {
            if tapped { node(e).removeTap(onBus: 0) }
            e.stop()
        }
        tapped = false
        observers.forEach { NotificationCenter.default.removeObserver($0) }
        observers = []
        engine = nil
    }
}
