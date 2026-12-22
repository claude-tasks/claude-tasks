// Bug 14, the microphone tap of app/voice.swift, without a microphone: MicTap puts its tap
// on the engine's mixer here. Compiled by tests/test_app.py:
//   swiftc -o tap app/core.swift app/voice.swift tests/voice_tap/main.swift && ./tap
// Before the fix the tap stayed on a node whose engine the system had stopped, and the next
// press crashed with "required condition is false: nullptr == Tap()".

import AVFAudio
import Foundation

func expect(_ name: String, _ ok: Bool, _ detail: @autoclosure () -> Any = "") {
    print((ok ? "PASS " : "FAIL ") + name + (ok ? "" : "  \(detail())"))
    fflush(stdout)
}

if #available(macOS 26.0, *) {
    let m = MicTap()
    m.node = { $0.mainMixerNode }
    var lost = 0
    m.lost = { lost += 1 }
    do {
        // a press
        let f1 = m.prepare()
        try m.start(f1) { _, _ in }
        let e1 = m.engine!
        // AirPods connect: the system stops the engine and posts a configuration change
        e1.stop()
        NotificationCenter.default.post(name: .AVAudioEngineConfigurationChange, object: e1)
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        expect("bug 14: a configuration change mid-press ends the press", lost == 1, lost)
        // the press ends with the engine already stopped: the tap must still go
        m.stop()
        e1.mainMixerNode.installTap(onBus: 0, bufferSize: 1024, format: f1) { _, _ in }   // traps if a tap remained
        e1.mainMixerNode.removeTap(onBus: 0)
        expect("bug 14: the tap is removed although the engine had stopped", true)
        // the next press works, on a fresh engine
        let f2 = m.prepare()
        try m.start(f2) { _, _ in }
        expect("bug 14: the next press gets a fresh engine", m.engine !== e1 && m.engine?.isRunning == true)
        m.stop()
        m.stop()
        expect("bug 14: ending twice is harmless", m.engine == nil)
        // after the press, a change of the old engine is no longer heard
        NotificationCenter.default.post(name: .AVAudioEngineConfigurationChange, object: e1)
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        expect("bug 14: an ended press no longer listens", lost == 1, lost)
    } catch {
        expect("bug 14: the engine starts", false, error)
    }
} else {
    expect("bug 14: macOS 26 or later", false)
}
