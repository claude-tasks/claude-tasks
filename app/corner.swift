// The glass button in the bottom right corner of the screen.
//
// It replaces the separate Wrapup app, merged into Claude Tasks on 2026-12-19.
// A click shows or hides the Claude Tasks window; a red badge counts the
// sessions waiting for the user; the right-click menu runs the wrapup skill in
// every session with new work (bin/wrapup_all.py, state and report in
// ~/.claude/wrapup-button/). The look is option 03 of the user's style sheet:
// green glass with a play mark, olive with a turning yellow spinner while the
// wrapup runs, red with a cross when a session failed. The button can be
// dragged anywhere and remembers the place; "Move back to the corner" resets it.

import AppKit

enum CornerPhase: String { case idle, running, failed }

final class CornerView: NSView {
    var phase: CornerPhase = .idle { didSet { needsDisplay = true; updateSpinner() } }
    var badge = 0 { didSet { if oldValue != badge { needsDisplay = true } } }
    var onClick: (() -> Void)?
    var onMoved: (() -> Void)?
    var makeMenu: (() -> NSMenu)?
    var hover = false { didSet { needsDisplay = true } }

    // The yellow state shows a spinner of eight rays; the bright ray walks clockwise.
    private var spinStep = 0
    private var spinTimer: Timer?

    private func updateSpinner() {
        if phase == .running {
            guard spinTimer == nil else { return }
            let t = Timer(timeInterval: 0.09, repeats: true) { [weak self] _ in
                guard let self else { return }
                self.spinStep = (self.spinStep + 1) % 8
                self.needsDisplay = true
            }
            RunLoop.main.add(t, forMode: .common)   // keeps spinning while the menu is open
            spinTimer = t
        } else {
            spinTimer?.invalidate()
            spinTimer = nil
        }
    }

    // Dragging: a press that moves more than a few points is a drag, not a click.
    private var downMouse: NSPoint?
    private var downOrigin: NSPoint?
    private var dragging = false

    override func updateTrackingAreas() {
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways], owner: self))
    }
    override func mouseEntered(with e: NSEvent) { hover = true }
    override func mouseExited(with e: NSEvent) { hover = false }
    override func acceptsFirstMouse(for e: NSEvent?) -> Bool { true }
    override func menu(for event: NSEvent) -> NSMenu? { makeMenu?() }
    override func mouseDown(with e: NSEvent) {
        downMouse = NSEvent.mouseLocation
        downOrigin = window?.frame.origin
        dragging = false
    }
    override func mouseDragged(with e: NSEvent) {
        guard let m0 = downMouse, let o = downOrigin, let w = window else { return }
        let m = NSEvent.mouseLocation
        let dx = m.x - m0.x, dy = m.y - m0.y
        if !dragging && hypot(dx, dy) < 4 { return }
        dragging = true
        w.setFrameOrigin(NSPoint(x: o.x + dx, y: o.y + dy))
    }
    override func mouseUp(with e: NSEvent) {
        defer { downMouse = nil; downOrigin = nil; dragging = false }
        if dragging { onMoved?(); return }
        if bounds.contains(convert(e.locationInWindow, from: nil)) { onClick?() }
    }

    /// Every size is a fraction of the view, so the large preview matches the 52 point button.
    override func draw(_ dirty: NSRect) {
        let r = bounds.insetBy(dx: bounds.width * 0.08, dy: bounds.height * 0.08)
        let w = r.width
        func rgb(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat) -> NSColor { NSColor(srgbRed: r, green: g, blue: b, alpha: 1) }
        var top: NSColor, bottom: NSColor, glow: NSColor, glowStrength: CGFloat, glyph: NSColor
        switch phase {
        case .idle:
            top = rgb(0.09, 0.44, 0.22); bottom = rgb(0.15, 0.62, 0.29)
            glow = rgb(0.30, 0.90, 0.42); glowStrength = 0.55
            glyph = rgb(0.40, 0.90, 0.52)
        case .running:
            top = rgb(0.38, 0.36, 0.28); bottom = rgb(0.50, 0.44, 0.28)
            glow = rgb(0.98, 0.76, 0.22); glowStrength = 0.42
            glyph = rgb(0.98, 0.85, 0.33)
        case .failed:
            top = rgb(0.86, 0.27, 0.31); bottom = rgb(0.72, 0.16, 0.21)
            glow = rgb(1.00, 0.47, 0.50); glowStrength = 0.35
            glyph = rgb(0.98, 0.80, 0.84)
        }
        if hover {
            top = top.blended(withFraction: 0.12, of: .white)!
            bottom = bottom.blended(withFraction: 0.12, of: .white)!
        }
        let circle = NSBezierPath(ovalIn: r)

        // Soft drop shadow under the glass.
        NSGraphicsContext.saveGraphicsState()
        let shadow = NSShadow()
        shadow.shadowColor = NSColor.black.withAlphaComponent(0.5)
        shadow.shadowBlurRadius = w * 0.06
        shadow.shadowOffset = NSSize(width: 0, height: -w * 0.02)
        shadow.set()
        bottom.setFill()
        circle.fill()
        NSGraphicsContext.restoreGraphicsState()

        // Body, darker at the top, then light coming up from the bottom edge.
        NSGradient(starting: top, ending: bottom)!.draw(in: circle, angle: -90)
        NSGradient(starting: glow.withAlphaComponent(glowStrength), ending: glow.withAlphaComponent(0))!
            .draw(in: circle, relativeCenterPosition: NSPoint(x: 0, y: -1.0))

        // Thin rim: light at the top, fading, then tinted by the glow at the bottom.
        let ring = NSBezierPath(ovalIn: r)
        ring.append(NSBezierPath(ovalIn: r.insetBy(dx: max(1, w * 0.025), dy: max(1, w * 0.025))))
        ring.windingRule = .evenOdd
        NSGradient(colors: [NSColor.white.withAlphaComponent(0.40), NSColor.white.withAlphaComponent(0.06),
                            glow.withAlphaComponent(0.55)],
                   atLocations: [0, 0.5, 1], colorSpace: .sRGB)!.draw(in: ring, angle: -90)

        let c = NSPoint(x: r.midX, y: r.midY)
        switch phase {
        case .running:
            for i in 0..<8 {
                let a = CGFloat(i) * .pi / 4
                let ray = NSBezierPath()
                ray.lineWidth = max(1.5, w * 0.042)
                ray.lineCapStyle = .round
                ray.move(to: NSPoint(x: c.x + cos(a) * w * 0.13, y: c.y + sin(a) * w * 0.13))
                ray.line(to: NSPoint(x: c.x + cos(a) * w * 0.235, y: c.y + sin(a) * w * 0.235))
                let behind = (i + spinStep) % 8          // 0 is the head, 7 the faintest tail
                glyph.withAlphaComponent(1 - 0.55 * CGFloat(behind) / 7).setStroke()
                ray.stroke()
            }
        case .failed:
            let d = w * 0.12
            let cross = NSBezierPath()
            cross.lineWidth = max(1.5, w * 0.045)
            cross.lineCapStyle = .round
            cross.move(to: NSPoint(x: c.x - d, y: c.y - d)); cross.line(to: NSPoint(x: c.x + d, y: c.y + d))
            cross.move(to: NSPoint(x: c.x - d, y: c.y + d)); cross.line(to: NSPoint(x: c.x + d, y: c.y - d))
            glyph.setStroke()
            cross.stroke()
        case .idle:
            let h = w * 0.30, cx = c.x + w * 0.03           // nudged right so the triangle looks centred
            let play = NSBezierPath()
            play.move(to: NSPoint(x: cx - h * 0.40, y: c.y + h / 2))
            play.line(to: NSPoint(x: cx + h * 0.48, y: c.y))
            play.line(to: NSPoint(x: cx - h * 0.40, y: c.y - h / 2))
            play.close()
            play.lineJoinStyle = .round
            play.lineWidth = w * 0.035
            glyph.setStroke()
            play.stroke()
            NSGradient(starting: glyph.blended(withFraction: 0.25, of: .white)!, ending: glyph)!.draw(in: play, angle: -90)
        }

        // Red badge in the top right: how many sessions wait for the user.
        if badge > 0 {
            let text = badge > 9 ? "9+" : "\(badge)"
            let d = bounds.width * 0.38
            let pill = NSRect(x: bounds.maxX - d - bounds.width * 0.01, y: bounds.maxY - d - bounds.height * 0.01,
                              width: d, height: d)
            let dot = NSBezierPath(ovalIn: pill)
            NSColor(srgbRed: 1.0, green: 0.23, blue: 0.19, alpha: 1).setFill()
            dot.fill()
            NSColor.black.withAlphaComponent(0.35).setStroke()
            dot.lineWidth = max(1, d * 0.06)
            dot.stroke()
            let font = NSFont.systemFont(ofSize: d * (text.count > 1 ? 0.5 : 0.62), weight: .bold)
            let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: NSColor.white]
            let size = (text as NSString).size(withAttributes: attrs)
            (text as NSString).draw(at: NSPoint(x: pill.midX - size.width / 2, y: pill.midY - size.height / 2),
                                    withAttributes: attrs)
        }
    }
}

final class Corner: NSObject {
    let size: CGFloat = 52
    let panel: NSPanel
    let view: CornerView
    let toggle: () -> Void
    let uk: () -> Bool
    let windowVisible: () -> Bool
    var task: Process?
    var status = ""
    var reportWindow: NSWindow?
    var scriptPath = BASE.appendingPathComponent("bin/wrapup_all.py").path
    let reportPath = CHILD_HOME.appendingPathComponent(".claude/wrapup-button/last-report.md").path
    let originKey = "cornerOrigin"
    /// Called whenever the wrapup state changes, so the app window can show it too.
    var onState: (() -> Void)?

    init(toggle: @escaping () -> Void, uk: @escaping () -> Bool, windowVisible: @escaping () -> Bool) {
        self.toggle = toggle
        self.uk = uk
        self.windowVisible = windowVisible
        panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: size, height: size),
                        styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        view = CornerView(frame: NSRect(x: 0, y: 0, width: size, height: size))
        super.init()
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.level = .statusBar
        panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        panel.isMovableByWindowBackground = false
        panel.hidesOnDeactivate = false
        view.onClick = { [weak self] in self?.clicked() }
        view.onMoved = { [weak self] in self?.moved() }
        view.makeMenu = { [weak self] in self?.menu() ?? NSMenu() }
        panel.contentView = view
        place()
        refreshTip()
        NotificationCenter.default.addObserver(self, selector: #selector(place),
            name: NSApplication.didChangeScreenParametersNotification, object: nil)
    }

    func t(_ ua: String, _ en: String) -> String { uk() ? ua : en }

    /// The button on the desktop is optional: the wrapup also lives in the window's footer.
    func setVisible(_ on: Bool) {
        if on { if !panel.isVisible { place(); panel.orderFrontRegardless() } }
        else if panel.isVisible { panel.orderOut(nil) }
    }

    var running: Bool { task != nil }
    var phase: String { view.phase.rawValue }

    /// The footer opened the report of a failed run: back to the normal state.
    func acknowledge() {
        if view.phase == .failed { set(.idle, "") }
    }

    // ----- place -----

    /// The bottom right corner of the main screen. The Dock sits in the middle of the
    /// bottom edge, so the corner itself stays free; a Dock on the right is respected.
    func cornerOrigin() -> NSPoint {
        guard let s = NSScreen.main else { return .zero }
        return NSPoint(x: s.visibleFrame.maxX - size - 6, y: s.frame.minY + 6)
    }

    /// Where the user left the button, or the corner when there is no saved place
    /// or that place is no longer on any screen.
    @objc func place() {
        if let s = UserDefaults.standard.string(forKey: originKey) {
            let r = NSRect(origin: NSPointFromString(s), size: panel.frame.size)
            if NSScreen.screens.contains(where: { $0.frame.contains(r) }) { panel.setFrameOrigin(r.origin); return }
        }
        panel.setFrameOrigin(cornerOrigin())
    }

    /// After a drag: keep the whole button on the screen it was dropped on, then save the place.
    func moved() {
        var r = panel.frame
        let center = NSPoint(x: r.midX, y: r.midY)
        if let f = (NSScreen.screens.first { $0.frame.contains(center) } ?? NSScreen.main)?.frame {
            r.origin.x = min(max(r.origin.x, f.minX), f.maxX - r.width)
            r.origin.y = min(max(r.origin.y, f.minY), f.maxY - r.height)
            panel.setFrameOrigin(r.origin)
        }
        UserDefaults.standard.set(NSStringFromPoint(r.origin), forKey: originKey)
    }

    @objc func resetPlace() {
        UserDefaults.standard.removeObject(forKey: originKey)
        place()
    }

    // ----- click, badge, menu -----

    func clicked() {
        if view.phase == .failed {
            showReport()
            set(.idle, "")
            return
        }
        toggle()
    }

    func setWaiting(_ n: Int) {
        guard view.badge != n else { return }
        view.badge = n
        refreshTip()
    }

    func refreshTip() {
        var tip = view.phase == .idle
            ? t("Claude Tasks. Клік: показати або сховати. Правий клік: wrapup і меню.",
                "Claude Tasks. Click: show or hide. Right-click: wrapup and menu.")
            : status
        if view.badge > 0 { tip += "\n" + t("Чекають на вас: \(view.badge)", "Waiting for you: \(view.badge)") }
        view.toolTip = tip
    }

    func menu() -> NSMenu {
        let m = NSMenu()
        m.autoenablesItems = false
        m.addItem(withTitle: t("Показати або сховати Claude Tasks", "Show or hide Claude Tasks"),
                  action: #selector(toggleFromMenu), keyEquivalent: "").target = self
        m.addItem(.separator())
        let run = m.addItem(withTitle: task == nil ? t("Записати всі сесії (wrapup)", "Wrap up all sessions")
                                                   : t("Wrapup уже триває", "Wrapup is running"),
                            action: #selector(startWrapup), keyEquivalent: "")
        run.target = self
        run.isEnabled = task == nil
        m.addItem(withTitle: t("Останній звіт wrapup", "Last wrapup report"),
                  action: #selector(showReport), keyEquivalent: "").target = self
        m.addItem(withTitle: t("Повернути в кут", "Move back to the corner"),
                  action: #selector(resetPlace), keyEquivalent: "").target = self
        m.addItem(.separator())
        m.addItem(withTitle: t("Вийти з Claude Tasks", "Quit Claude Tasks"),
                  action: #selector(NSApplication.terminate(_:)), keyEquivalent: "")
        return m
    }

    @objc func toggleFromMenu() { toggle() }

    // ----- wrapup -----

    func set(_ phase: CornerPhase, _ text: String) {
        view.phase = phase
        status = text
        refreshTip()
        onState?()
    }

    @objc func startWrapup() {
        guard task == nil else { return }
        guard fm.fileExists(atPath: scriptPath) else {
            set(.failed, t("Скрипт wrapup не знайдено", "The wrapup script is missing")); return
        }
        let python = ["/opt/homebrew/bin/python3", "/usr/bin/python3"].first { fm.isExecutableFile(atPath: $0) }!
        let p = Process()
        p.executableURL = URL(fileURLWithPath: python)
        p.arguments = ["-I", scriptPath]
        p.environment = childEnvironment()
        p.standardInput = FileHandle.nullDevice
        let pipe = Pipe()
        p.standardOutput = pipe
        p.standardError = FileHandle.nullDevice
        // The run is over when the script has exited AND its output has ended: the exit can
        // be reported before the last lines ("DONE …") are read, and the button then showed
        // a failure for a run that worked. Lines, the end of output and the exit all reach
        // the main thread in that order; the state below lives there.
        var buffer = Data()             // the reading thread's own
        var exitCode: Int32?
        var outputDone = false
        var over = false
        func finishIfOver() {
            guard !over, let code = exitCode, outputDone else { return }
            over = true
            pipe.fileHandleForReading.readabilityHandler = nil
            p.terminationHandler = nil
            task = nil
            onState?()
            if view.phase == .running {
                set(.failed, t("Wrapup зупинився (код \(code))", "Wrapup stopped (exit \(code))"))
            }
        }
        pipe.fileHandleForReading.readabilityHandler = { [weak self] h in
            let data = h.availableData
            if data.isEmpty {
                h.readabilityHandler = nil
                let rest = buffer.isEmpty ? nil : String(data: buffer, encoding: .utf8)
                buffer.removeAll()
                DispatchQueue.main.async {
                    if let r = rest { self?.handle(r) }
                    outputDone = true
                    finishIfOver()
                }
                return
            }
            buffer.append(data)
            while let nl = buffer.firstIndex(of: 10) {
                let line = String(data: buffer[buffer.startIndex..<nl], encoding: .utf8) ?? ""
                buffer.removeSubrange(buffer.startIndex...nl)
                DispatchQueue.main.async { self?.handle(line) }
            }
        }
        p.terminationHandler = { proc in
            let code = proc.terminationStatus
            DispatchQueue.main.async {
                exitCode = code
                finishIfOver()
                // a child that keeps the output open must not keep the button turning
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) { outputDone = true; finishIfOver() }
            }
        }
        set(.running, t("Шукаю сесії з новою роботою", "Looking for sessions with new work"))
        do { try p.run(); task = p } catch {
            pipe.fileHandleForReading.readabilityHandler = nil
            p.terminationHandler = nil
            set(.failed, t("Не вдалося запустити wrapup: ", "Could not start wrapup: ") + error.localizedDescription)
        }
    }

    func handle(_ line: String) {
        let parts = line.split(separator: " ", maxSplits: 3).map(String.init)
        guard let head = parts.first else { return }
        switch head {
        case "FOUND":
            let n = parts.count > 1 ? parts[1] : "0"
            set(.running, n == "0" ? t("Нічого нового", "Nothing new") : t("Знайдено сесій: \(n)", "Found \(n) session(s)"))
        case "START":
            if parts.count >= 4 { set(.running, t("Записую \(parts[1]) з \(parts[2]): \(parts[3])",
                                                  "Wrapping up \(parts[1]) of \(parts[2]): \(parts[3])")) }
        case "DONE":
            let ok = parts.count > 1 ? Int(parts[1]) ?? 0 : 0
            let bad = parts.count > 2 ? Int(parts[2]) ?? 0 : 0
            if bad > 0 {
                set(.failed, t("Помилок: \(bad), записано: \(ok). Клік відкриє звіт.",
                               "\(bad) failed, \(ok) done. Click for the report."))
                showReport()
            } else if ok == 0 {
                set(.idle, t("Нічого нового для запису", "Nothing new to wrap up"))
                flash()
            } else {
                set(.idle, t("Записано сесій: \(ok)", "\(ok) session(s) wrapped up"))
                showReport()
            }
        default: break
        }
    }

    func flash() {
        NSAnimationContext.runAnimationGroup({ c in c.duration = 0.25; panel.animator().alphaValue = 0.3 },
                                             completionHandler: { self.panel.animator().alphaValue = 1 })
    }

    @objc func showReport() {
        let text = (try? String(contentsOfFile: reportPath, encoding: .utf8)) ?? t("Звіту ще немає.", "No report yet.")
        if reportWindow == nil {
            let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 520, height: 420),
                             styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
            w.isReleasedWhenClosed = false
            let scroll = NSTextView.scrollableTextView()
            scroll.frame = w.contentView!.bounds
            scroll.autoresizingMask = [.width, .height]
            let tv = scroll.documentView as! NSTextView
            tv.isEditable = false
            tv.font = .systemFont(ofSize: 13)
            tv.textContainerInset = NSSize(width: 12, height: 12)
            w.contentView!.addSubview(scroll)
            reportWindow = w
        }
        reportWindow!.title = t("Звіт wrapup", "Wrapup report")
        if let scroll = reportWindow!.contentView!.subviews.first as? NSScrollView,
           let tv = scroll.documentView as? NSTextView { tv.string = text }
        if let f = NSScreen.main?.visibleFrame {
            reportWindow!.setFrameOrigin(NSPoint(x: f.maxX - 540, y: f.minY + 72))
        }
        reportWindow!.orderFrontRegardless()
    }

    // ----- tests -----

    /// Started with --test, the app reads test/corner.cmd once a second, carries out
    /// each line (click, drag DX DY, reset, wrapup SCRIPT, badge N) and writes the
    /// button's state to test/corner.out. Used only to check the app from scripts.
    func testTick() {
        guard ProcessInfo.processInfo.arguments.contains("--test") else { return }
        let inp = BASE.appendingPathComponent("test/corner.cmd")
        guard let cmds = try? String(contentsOf: inp, encoding: .utf8) else { return }
        try? fm.removeItem(at: inp)
        for line in cmds.split(separator: "\n") {
            let a = line.split(separator: " ", maxSplits: 1).map(String.init)
            switch a.first {
            case "click": view.onClick?()
            case "drag":
                let d = (a.count > 1 ? a[1] : "").split(separator: " ").compactMap { Double($0) }
                if d.count == 2 {
                    panel.setFrameOrigin(NSPoint(x: panel.frame.origin.x + d[0], y: panel.frame.origin.y + d[1]))
                    moved()
                }
            case "reset": resetPlace()
            case "wrapup":
                if a.count > 1 { scriptPath = a[1] }
                startWrapup()
            case "badge": if a.count > 1, let n = Int(a[1]) { setWaiting(n) }
            default: break
            }
        }
        writeTestState()
    }

    func writeTestState() {
        let f = panel.frame, c = cornerOrigin()
        let obj: [String: Any] = [
            "frame": [f.origin.x, f.origin.y, f.width, f.height],
            "corner": [c.x, c.y],
            "screen": NSScreen.main.map { [$0.frame.width, $0.frame.height] } ?? [],
            "phase": view.phase.rawValue,
            "badge": view.badge,
            "tip": view.toolTip ?? "",
            "windowVisible": windowVisible(),
            "running": task != nil,
            "menu": menu().items.map { $0.isSeparatorItem ? "-" : $0.title + ($0.isEnabled ? "" : " (off)") },
            "visible": panel.isVisible,
            "level": panel.level.rawValue,
        ]
        writeJSON(obj, BASE.appendingPathComponent("test/corner.out"))
    }
}

/// `Claude Tasks --render-corner out.png`: draws the button's states large and at
/// real size (idle, idle with a badge, running, failed), then the app exits.
func renderCornerPreview(to path: String) {
    final class Backdrop: NSView {
        override func draw(_ r: NSRect) {
            NSColor(srgbRed: 0.09, green: 0.09, blue: 0.10, alpha: 1).setFill()
            bounds.fill()
        }
    }
    let big: CGFloat = 120, small: CGFloat = 52, pad: CGFloat = 24
    let states: [(CornerPhase, Int)] = [(.idle, 0), (.idle, 2), (.running, 0), (.failed, 0)]
    let width = pad + CGFloat(states.count) * (big + pad), height = pad + big + pad + small + pad
    let root = Backdrop(frame: NSRect(x: 0, y: 0, width: width, height: height))
    for (k, st) in states.enumerated() {
        let x = pad + CGFloat(k) * (big + pad)
        let b = CornerView(frame: NSRect(x: x, y: pad + small + pad, width: big, height: big))
        let s = CornerView(frame: NSRect(x: x + (big - small) / 2, y: pad, width: small, height: small))
        for v in [b, s] { v.phase = st.0; v.badge = st.1; root.addSubview(v) }
    }
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(width * 2), pixelsHigh: Int(height * 2),
                               bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                               colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    rep.size = root.bounds.size
    root.cacheDisplay(in: root.bounds, to: rep)
    try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: path))
}
