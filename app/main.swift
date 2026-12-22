// Claude Tasks: a glass window that shows every Claude Code session live and
// keeps the user's own task list. The interface is ui/index.html in a
// WKWebView; this file owns the window, reads the data files once a second,
// sends notifications, and carries out what the interface asks for
// (focus a terminal, send text, interrupt, start a task) through the
// VS Code bridge extension.

import AppKit
import Carbon.HIToolbox
import UserNotifications
import WebKit

func fmtDuration(_ sec: Double, uk: Bool) -> String {
    let s = sec.isFinite ? Int(min(max(sec, 0), 1e9).rounded()) : 0     // Int() traps on a wild value
    if s >= 3600 { return uk ? "\(s / 3600) год \(s % 3600 / 60) хв" : "\(s / 3600)h \(s % 3600 / 60)m" }
    if s >= 60 { return uk ? "\(s / 60) хв \(s % 60) с" : "\(s / 60)m \(s % 60)s" }
    return uk ? "\(s) с" : "\(s)s"
}

// ---------- window pieces ----------

/// The strip along the top of the window: dragging it moves the window.
final class DragStrip: NSView {
    override var mouseDownCanMoveWindow: Bool { true }
    override func mouseDown(with event: NSEvent) {
        if event.clickCount == 2 { window?.zoom(nil); return }
        window?.performDrag(with: event)
    }
}

final class GlassWindow: NSWindow {
    override var canBecomeKey: Bool { true }
}

/// The page reports where its header is (in page pixels); a press there that
/// is not on a button moves the window, like a title bar.
final class DragWebView: WKWebView {
    var dragRect: NSRect = .zero
    var holes: [NSRect] = []

    override func mouseDown(with event: NSEvent) {
        let p = convert(event.locationInWindow, from: nil)
        let z = pageZoom
        let q = NSPoint(x: p.x / z, y: (isFlipped ? p.y : bounds.height - p.y) / z)
        if dragRect.contains(q) && !holes.contains(where: { $0.contains(q) }) {
            if event.clickCount == 2 { window?.zoom(nil); return }
            window?.performDrag(with: event)
            return
        }
        super.mouseDown(with: event)
    }
}

// ---------- the app ----------

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler,
    WKNavigationDelegate, UNUserNotificationCenterDelegate
{
    var window: GlassWindow!
    var web: DragWebView!
    let designWidth: CGFloat = 600
    var timer: Timer?
    var lastPayload = ""
    var prevStatus: [String: String]? = nil
    var pageReady = false
    var hotKeyRef: EventHotKeyRef?
    var corner: Corner?             // the glass button in the bottom right corner (corner.swift)
    var voiceBox: AnyObject?        // push-to-talk (voice.swift), macOS 26 and later
    let remote = Remote()           // the iPhone page over the home Wi-Fi (remote.swift)

    var settings: [String: Any] {
        (readJSON(base("settings.json")) as? [String: Any]) ?? [:]
    }
    var uk: Bool { uiIsUkrainian(settings["lang"] as? String) }
    /// config.json as last applied (contract C3): the user's folders and which features run.
    var config = Config.load()

    func applicationDidFinishLaunching(_ note: Notification) {
        for d in ["sessions", "statusline", "progress", "plans", "vscode/commands", "vscode/windows"] {
            try? fm.createDirectory(at: base(d), withIntermediateDirectories: true)
        }
        buildMenu()
        buildWindow()
        applyConfig(config, first: true)
        remote.handle = { [weak self] body in self?.handleMessage(body, fromPhone: true) }
        remote.onChange = { [weak self] in self?.sendRemoteInfo() }    // the port was taken
        remote.setEnabled(settings["remote"] as? Bool ?? false)
        // test mode: no notification permission, no hot key, no LaunchAgent (core.swift)
        if !TEST_MODE {
            let nc = UNUserNotificationCenter.current()
            nc.delegate = self
            nc.requestAuthorization(options: [.alert, .sound]) { _, _ in }
            registerHotKey()
            syncLoginItem()
        }
        timer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(timer!, forMode: .common)
        refreshSetup()
        setupTimer = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in self?.refreshSetup() }
    }

    // ----- setup: hooks, status line, bridges (contract C4) -----

    /// The last `ct-setup status --json`, plus needed: true while the hooks are not installed.
    var setupState: [String: Any]?
    var setupStatusQueued = false
    var setupTimer: Timer?
    /// One ct-setup at a time, never on the main thread.
    let setupQ = DispatchQueue(label: "claude-tasks.setup")

    /// Runs bin/ct-setup from the code folder (the parent of bin/, here the data folder).
    /// On setupQ. Its JSON, or {ok: false, items: [], error} when it is missing, fails or hangs.
    func runSetup(_ args: [String], timeout: Double) -> [String: Any] {
        let script = base("bin/ct-setup").path
        guard fm.fileExists(atPath: script) else { return ["ok": false, "items": [], "error": "missing"] }
        let (code, out) = runCmd("/usr/bin/python3", ["-I", script] + args, timeout: timeout, stderr: false)
        let text = out.trimmingCharacters(in: .whitespacesAndNewlines)
        if let d = text.data(using: .utf8), let obj = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] {
            return obj
        }
        return ["ok": false, "items": [], "error": code == -1 ? "timeout" : "failed", "detail": String(text.suffix(300))]
    }

    /// At launch, every minute and after each setup action.
    func refreshSetup() {
        if setupStatusQueued { return }
        setupStatusQueued = true
        setupQ.async {
            let r = self.runSetup(["status", "--json"], timeout: 20)
            DispatchQueue.main.async {
                self.setupStatusQueued = false
                var st = r
                let hooks = (r["items"] as? [[String: Any]] ?? []).first { $0["id"] as? String == "hooks" }
                // a script that is missing or broken cannot install anything: no setup card then
                st["needed"] = r["error"] == nil && (hooks?["ok"] as? Bool) != true
                self.setupState = st
            }
        }
    }

    func applicationShouldHandleReopen(_ app: NSApplication, hasVisibleWindows: Bool) -> Bool {
        showWindow()
        return true
    }

    // ----- window -----

    func buildWindow() {
        let rect = startFrame()
        window = GlassWindow(contentRect: rect,
                             styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                             backing: .buffered, defer: false)
        window.title = "Claude Tasks"
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.appearance = NSAppearance(named: .darkAqua)
        window.isOpaque = false
        window.backgroundColor = .clear
        window.hasShadow = true
        window.minSize = NSSize(width: (designWidth * zoom).rounded(), height: 380)
        window.delegate = self
        window.collectionBehavior = [.managed, .fullScreenNone]
        // no frame autosave: every start opens at startFrame(), the size the user chose on
        // 2026-12-20 (a saved, stretched size had made everything bigger at the next start)

        let glass = NSVisualEffectView(frame: NSRect(origin: .zero, size: rect.size))
        glass.material = .hudWindow
        glass.blendingMode = .behindWindow
        glass.state = .active
        glass.autoresizingMask = [.width, .height]
        glass.wantsLayer = true
        glass.layer?.cornerRadius = 23
        glass.layer?.masksToBounds = true

        let cfg = WKWebViewConfiguration()
        cfg.userContentController.add(self, name: "ct")
        cfg.preferences.setValue(true, forKey: "allowFileAccessFromFileURLs")
        cfg.preferences.setValue(true, forKey: "developerExtrasEnabled")
        web = DragWebView(frame: glass.bounds, configuration: cfg)
        web.setValue(false, forKey: "drawsBackground")
        web.underPageBackgroundColor = .clear
        web.autoresizingMask = [.width, .height]
        web.navigationDelegate = self
        glass.addSubview(web)

        let strip = DragStrip(frame: NSRect(x: 76, y: glass.bounds.height - 30,
                                            width: glass.bounds.width - 76, height: 30))
        strip.autoresizingMask = [.width, .minYMargin]
        glass.addSubview(strip)

        window.contentView = glass
        fitZoom()
        applyOnTop()
        loadUI()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func loadUI() {
        let demo = ProcessInfo.processInfo.arguments.contains("--demo")
        var url = base("ui/index.html")
        if demo, var comps = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            comps.query = "demo=1"
            url = comps.url ?? url
        }
        web.loadFileURL(url, allowingReadAccessTo: BASE)
    }

    /// Where the window opens, at every start: always as wide as the page's layout (600 px
    /// at the chosen scale) and the full height of the screen's visible part; on the screen
    /// and at the place it was last moved to (window.json), at the right edge the first time.
    /// A window left against an edge of the screen opens against that edge.
    func startFrame() -> NSRect {
        let place = readJSON(base("window.json")) as? [String: Any] ?? [:]
        let n = { (k: String) in (place[k] as? NSNumber)?.doubleValue }
        var screen = NSScreen.main
        if let l = n("left"), let r = n("right"), let cy = n("cy") {
            let mid = NSPoint(x: (l + r) / 2, y: cy)
            screen = NSScreen.screens.first { $0.frame.contains(mid) } ?? screen
        }
        let v = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 870)
        let w = min((designWidth * zoom).rounded(), v.width)
        var x = v.maxX - w
        switch place["edge"] as? String {
        case "left": x = v.minX
        case "right", nil: break
        default: if let l = n("left") { x = max(v.minX, min(CGFloat(l), v.maxX - w)) }
        }
        return NSRect(x: x, y: v.minY, width: w, height: v.height)
    }

    /// Remembers where the window was moved, half a second after it stops (window.json).
    var placeTimer: Timer?
    func windowDidMove(_ notification: Notification) {
        placeTimer?.invalidate()
        placeTimer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: false) { [weak self] _ in self?.savePlace() }
    }
    func savePlace() {
        guard let w = window, w.isVisible, let v = w.screen?.visibleFrame else { return }
        let f = w.frame
        let near: CGFloat = 12       // macOS tiling leaves a small gap
        let edge = abs(f.maxX - v.maxX) <= near ? "right" : abs(f.minX - v.minX) <= near ? "left" : "none"
        writeJSON(["left": f.minX, "right": f.maxX, "cy": f.midY, "edge": edge], base("window.json"))
    }

    /// Off unless Settings turns it on: a window above every other one is handy and in the way.
    func applyOnTop() {
        let onTop = settings["onTop"] as? Bool ?? false
        window.level = onTop ? .floating : .normal
    }

    func showWindow() {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    func toggleWindow() {
        if window.isVisible && NSApp.isActive { window.orderOut(nil) } else { showWindow() }
    }

    /// The page's scale, from Settings ("scale", 0.7 unless chosen). It no longer follows the
    /// window's width: a wider window shows more, not bigger text.
    var zoom: CGFloat {
        let v = (settings["scale"] as? NSNumber)?.doubleValue ?? 0.7
        return CGFloat(max(0.6, min(1.2, v.isFinite ? v : 0.7)))
    }

    /// The page is laid out at least 600 px wide, like the mockup, at a fixed scale; the
    /// window is never narrower than that.
    func fitZoom() {
        guard web != nil, window != nil else { return }
        let z = zoom
        if abs(web.pageZoom - z) > 0.001 { web.pageZoom = z }
        let minW = (designWidth * z).rounded()
        if abs(window.minSize.width - minW) > 0.5 { window.minSize = NSSize(width: minW, height: 380) }
        if window.frame.width < minW - 0.5 {
            // a bigger scale widens the window to its new minimum, keeping its right edge
            var f = window.frame
            f.origin.x -= minW - f.width
            f.size.width = minW
            window.setFrame(f, display: true, animate: false)
        }
    }

    func windowDidResize(_ notification: Notification) {
        fitZoom()
        windowDidMove(notification)     // a pull on the left edge moves it too
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        window.orderOut(nil)        // closing hides; Cmd+Q quits
        return false
    }

    func buildMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem()
        main.addItem(appItem)
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Hide Claude Tasks", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit Claude Tasks", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        let editItem = NSMenuItem()
        main.addItem(editItem)
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit
        let winItem = NSMenuItem()
        main.addItem(winItem)
        let win = NSMenu(title: "Window")
        win.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        win.addItem(withTitle: "Reload", action: #selector(reloadUI), keyEquivalent: "r")
        winItem.submenu = win
        NSApp.mainMenu = main
    }

    @objc func reloadUI() { pageReady = false; lastPayload = ""; loadUI() }

    // ----- global hot key ⌃⌥⌘T -----

    func registerHotKey() {
        if TEST_MODE { return }
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetApplicationEventTarget(), { _, _, _ -> OSStatus in
            DispatchQueue.main.async { (NSApp.delegate as? AppDelegate)?.toggleWindow() }
            return noErr
        }, 1, &spec, nil, nil)
        let id = EventHotKeyID(signature: OSType(0x43544B53), id: 1)   // 'CTKS'
        RegisterEventHotKey(UInt32(kVK_ANSI_T), UInt32(cmdKey | optionKey | controlKey), id,
                            GetApplicationEventTarget(), 0, &hotKeyRef)
    }

    // ----- start at login -----

    func syncLoginItem() {
        if TEST_MODE { return }
        let plist = HOME.appendingPathComponent("Library/LaunchAgents/local.claude-tasks.plist")
        let want = settings["launchAtLogin"] as? Bool ?? true
        if want {
            let appPath = Bundle.main.bundlePath
            let obj: [String: Any] = [
                "Label": "local.claude-tasks",
                "ProgramArguments": ["/usr/bin/open", "-a", appPath],
                "RunAtLoad": true,
            ]
            if (readJSONPlist(plist)?["ProgramArguments"] as? [String]) != obj["ProgramArguments"] as? [String] {
                try? fm.createDirectory(at: plist.deletingLastPathComponent(), withIntermediateDirectories: true)
                (obj as NSDictionary).write(to: plist, atomically: true)
            }
        } else {
            try? fm.removeItem(at: plist)
        }
    }

    func readJSONPlist(_ url: URL) -> [String: Any]? {
        NSDictionary(contentsOf: url) as? [String: Any]
    }

    // ----- data -----

    func payload() -> [String: Any] {
        var statuslines: [String: [String: Any]] = [:]
        var newest: (Date, [String: Any])? = nil
        for (sid, obj, mtime) in jsonFiles(base("statusline")) {
            guard let d = obj as? [String: Any] else { continue }
            var keep: [String: Any] = [:]
            for k in ["session_name", "cost", "context_window", "workspace", "model", "cwd"] {
                if let v = d[k] { keep[k] = v }
            }
            statuslines[sid] = keep
            if d["rate_limits"] != nil, newest == nil || mtime > newest!.0 { newest = (mtime, d) }
        }
        var progress: [String: Any] = [:]
        for (sid, obj, _) in jsonFiles(base("progress")) { progress[sid] = obj }
        var plans: [String: Any] = [:]
        for (sid, obj, _) in jsonFiles(base("plans")) { plans[sid] = obj }

        var sessions: [[String: Any]] = []
        var stillAnswered: [String: Double] = [:]
        for (_, obj, _) in jsonFiles(base("sessions")) {
            guard var s = obj as? [String: Any], let sid = s["session_id"] as? String else { continue }
            let pid = (s["pid"] as? NSNumber)?.intValue ?? 0
            s["alive"] = pid > 0 ? pidAlive(pid) : NSNull()
            // the last reply can be long: the page asks for it ("reply") when its toggle opens
            s.removeValue(forKey: "reply")
            if let sl = statuslines[sid] { s["sl"] = sl }
            if let p = progress[sid] { s["progress"] = p }
            if let p = plans[sid] { s["plan"] = p }
            // C8 (c): the prompt on the card was answered (or interrupted) already, from the
            // window or the phone. The very status_at value, so the page can compare with ===.
            if let a = answered[sid], let cur = s["status_at"] as? NSNumber, abs(a - cur.doubleValue) <= 0.001 {
                s["answered_at"] = cur
                stillAnswered[sid] = a
            }
            sessions.append(s)
        }
        // a session that has moved on to another prompt (or is gone) forgets its answer
        answered = stillAnswered
        var windows: [Any] = []
        for (_, obj, _) in jsonFiles(base("vscode/windows")) {
            if let w = obj as? [String: Any], let pid = (w["hostPid"] as? NSNumber)?.intValue, pidAlive(pid) {
                windows.append(w)
            }
        }
        return [
            "sessions": sessions,
            // chats in the archive that still have a session file: the board leaves them out
            "archived": Archive.board(sessions),
            "tasks": readJSON(base("tasks.json")) ?? ["tasks": [], "sessions": [:]],
            "settings": settings,
            "projects": readJSON(base("projects.json")) ?? [:],
            "config": config.json,
            "dataDir": BASE.path,
            // "Read answers aloud" needs the jarvis-say tool; without it the switch is hidden
            "voiceOut": FileManager.default.isExecutableFile(atPath: FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent(".jarvis/bin/jarvis-say").path),
            "setup": setupState ?? NSNull(),
            "limits": newest?.1["rate_limits"] ?? NSNull(),
            // the bridge's windows in every editor it runs in (VS Code, Cursor, Windsurf)
            "vscode": ["windows": windows, "running": editorRunning],
        ]
    }

    /// Features follow config.json: read every tick, so saveConfig and a hand edit both apply.
    func applyConfig(_ new: Config, first: Bool = false) {
        if !first && new == config { return }
        config = new
        let ms = mailScript
        mailQ.async { self.mailScriptPath = ms }
        if new.wrapup {
            if corner == nil {
                corner = Corner(toggle: { [weak self] in self?.toggleWindow() },
                                uk: { [weak self] in self?.uk ?? true },
                                windowVisible: { [weak self] in self?.window.isVisible ?? false })
                corner?.onState = { [weak self] in self?.pushWrapup() }
                corner?.setVisible(settings["corner"] as? Bool ?? false)
            }
        } else if let c = corner {
            // no wrapup: no corner button and no runner; a run already going finishes hidden
            c.setVisible(false)
            if !c.running { corner = nil }
        }
    }

    func tick() {
        applyConfig(Config.load())
        if !config.wrapup, let c = corner, !c.running { corner = nil }
        var p = payload()
        if autoArchiveDue(), Archive.auto(sessions: p["sessions"] as? [[String: Any]] ?? [], tasks: p["tasks"] as? [String: Any] ?? [:],
                                           showClosed: settings["showClosed"] as? Bool ?? false,
                                           now: Date().timeIntervalSince1970) > 0 {
            p = payload()     // the board leaves them out at once
        }
        notifyChanges(p["sessions"] as? [[String: Any]] ?? [], p["tasks"] as? [String: Any] ?? [:])
        cleanCommands()
        runTestScript()
        snapshotIfAsked()
        corner?.setWaiting(waitingCount(p["sessions"] as? [[String: Any]] ?? [], p["tasks"] as? [String: Any] ?? [:],
                                        archived: p["archived"] as? [String: Double] ?? [:]))
        corner?.testTick()
        guard let d = try? JSONSerialization.data(withJSONObject: p, options: [.sortedKeys]),
              let json = String(data: d, encoding: .utf8) else { return }
        remote.setState(json)
        guard pageReady, json != lastPayload else { return }
        lastPayload = json
        web.evaluateJavaScript("window.ct && window.ct.update(\(json))", completionHandler: nil)
    }

    /// Closed chats to the archive (Archive.auto): once a minute, every 2 s in test mode;
    /// on unless Settings turns it off (off in test mode unless the settings turn it on).
    var lastAutoArchive = Date.distantPast
    func autoArchiveDue() -> Bool {
        guard settings["autoArchive"] as? Bool ?? !TEST_MODE else { return false }
        if Date().timeIntervalSince(lastAutoArchive) < (TEST_MODE ? 2 : 60) { return false }
        lastAutoArchive = Date()
        return true
    }

    /// Sessions waiting for the user, for the corner button's badge: the same test as
    /// liveState() in ui/app.js, so a paused or long-silent session is not counted.
    func waitingCount(_ sessions: [[String: Any]], _ tasks: [String: Any], archived: [String: Double] = [:]) -> Int {
        let metas = tasks["sessions"] as? [String: Any] ?? [:]
        let now = Date().timeIntervalSince1970
        return sessions.filter { s in
            guard effectiveStatus(s) == "needs_input" else { return false }
            if s["alive"] is NSNull, now - ((s["updated"] as? NSNumber)?.doubleValue ?? 0) > 6 * 3600 { return false }
            let sid = s["session_id"] as? String ?? ""
            if archived[sid] != nil { return false }     // the user put it away
            if let m = metas[sid] as? [String: Any], let paused = (m["pausedAt"] as? NSNumber)?.doubleValue,
               paused >= ((s["status_at"] as? NSNumber)?.doubleValue ?? 0) { return false }
            return true
        }.count
    }

    /// The wrapup state for the button in the window's footer.
    func pushWrapup() {
        guard let c = corner else { return }
        let st: [String: Any] = ["phase": c.phase, "text": c.status, "running": c.running]
        guard let d = try? JSONSerialization.data(withJSONObject: st),
              let json = String(data: d, encoding: .utf8) else { return }
        remote.push("wrapup", json)
        guard pageReady else { return }
        web.evaluateJavaScript("window.ct && window.ct.wrapup && window.ct.wrapup(\(json))", completionHandler: nil)
    }

    /// The iPhone section of Settings: on or off, the address, the QR code. Only the window gets it.
    func sendRemoteInfo() {
        guard pageReady, let d = try? JSONSerialization.data(withJSONObject: remote.info()),
              let json = String(data: d, encoding: .utf8) else { return }
        web.evaluateJavaScript("window.ct && window.ct.remote && window.ct.remote(\(json))", completionHandler: nil)
    }

    // ----- notifications -----

    func effectiveStatus(_ s: [String: Any]) -> String {
        let st = s["status"] as? String ?? "working"
        if st != "ended", (s["alive"] as? Bool) == false { return "ended" }
        return st
    }

    func titleFor(_ s: [String: Any], _ tasks: [String: Any]) -> String {
        let sid = s["session_id"] as? String ?? ""
        if let meta = (tasks["sessions"] as? [String: Any])?[sid] as? [String: Any],
           let t = meta["title"] as? String, !t.isEmpty { return t }
        if let t = (s["sl"] as? [String: Any])?["session_name"] as? String, !t.isEmpty { return t }
        if let t = s["title"] as? String, !t.isEmpty { return t }
        if let p = s["prompt"] as? String, !p.isEmpty { return String(p.prefix(60)) }
        return "Claude"
    }

    func reasonText(_ s: [String: Any]) -> String {
        guard let r = s["reason"] as? [String: Any] else { return s["reason"] as? String ?? "" }
        let v = r["v"] as? String ?? ""
        switch r["k"] as? String {
        case "permission": return (uk ? "Дозвіл: " : "Allow: ") + v
        default: return v
        }
    }

    func notifyChanges(_ sessions: [[String: Any]], _ tasks: [String: Any]) {
        var now: [String: String] = [:]
        for s in sessions {
            guard let sid = s["session_id"] as? String else { continue }
            now[sid] = effectiveStatus(s)
        }
        defer { prevStatus = now }
        guard let prev = prevStatus, settings["notifications"] as? Bool ?? true else { return }
        for s in sessions {
            guard let sid = s["session_id"] as? String, let st = now[sid], prev[sid] != st else { continue }
            let title = titleFor(s, tasks)
            switch st {
            case "needs_input":
                post(sid, (uk ? "Чекає на вас · " : "Needs your input · ") + title, reasonText(s), sound: true)
            case "error":
                post(sid, (uk ? "Помилка · " : "Error · ") + title, reasonText(s), sound: true)
            case "done":
                if let a = s["turn_start"] as? Double, let b = s["turn_end"] as? Double, b - a >= 60 {
                    post(sid, (uk ? "Готово · " : "Done · ") + title,
                         (uk ? "Тривало " : "Took ") + fmtDuration(b - a, uk: uk), sound: false)
                }
            default: break
            }
        }
    }

    func post(_ sid: String, _ title: String, _ body: String, sound: Bool) {
        if TEST_MODE { testRecord("notify", ["sid": sid, "title": title, "body": body]); return }
        let c = UNMutableNotificationContent()
        c.title = title
        c.body = body
        c.userInfo = ["sid": sid]
        if sound { c.sound = .default }
        UNUserNotificationCenter.current().add(
            UNNotificationRequest(identifier: "\(sid)-\(Date().timeIntervalSince1970)", content: c, trigger: nil))
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent n: UNNotification,
                                withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
        done([.banner, .sound, .list])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive r: UNNotificationResponse,
                                withCompletionHandler done: @escaping () -> Void) {
        if let sid = r.notification.request.content.userInfo["sid"] as? String {
            DispatchQueue.main.async { self.focus(sid: sid) }
        }
        done()
    }

    // ----- talking to the VS Code bridge -----

    func session(_ sid: String) -> [String: Any]? {
        guard validSid(sid) else { return nil }
        return readJSON(base("sessions/\(sid).json")) as? [String: Any]
    }

    func vscodeWindows() -> [[String: Any]] {
        jsonFiles(base("vscode/windows")).compactMap { $0.1 as? [String: Any] }.filter {
            pidAlive(($0["hostPid"] as? NSNumber)?.intValue ?? 0)
        }
    }

    func window(owning shellPid: Int) -> [String: Any]? {
        vscodeWindows().first { w in
            ((w["terminals"] as? [[String: Any]]) ?? []).contains { ($0["pid"] as? NSNumber)?.intValue == shellPid }
        }
    }

    func command(_ c: [String: Any]) {
        var c = c
        c["id"] = UUID().uuidString
        c["t"] = Date().timeIntervalSince1970
        writeJSON(c, base("vscode/commands/\(c["id"]!).json"))
    }

    func cleanCommands() {
        // The bridge deletes what it handles; anything older than 30 s found no owner. One
        // dated more than 30 s ahead (a clock set back, a hand-made file) would otherwise
        // wait for its time forever, and one without a time is dated by its file.
        let now = Date().timeIntervalSince1970
        for (name, obj, mtime) in jsonFiles(base("vscode/commands")) {
            let t = ((obj as? [String: Any])?["t"] as? NSNumber)?.doubleValue ?? mtime.timeIntervalSince1970
            if !(abs(now - t) <= 30) {
                try? fm.removeItem(at: base("vscode/commands/\(name).json"))
            }
        }
    }

    var editorRunning: Bool {
        EDITORS.contains { !NSRunningApplication.runningApplications(withBundleIdentifier: $0.id).isEmpty }
    }

    /// Bring an editor forward (VS Code, Cursor or Windsurf), on the window that holds the
    /// given folder when known. False when that editor is not installed.
    @discardableResult
    func activateEditor(_ host: String, folder: String?) -> Bool {
        let id = editorBundleId(host)
        let appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id)
        if TEST_MODE {
            testRecord("activate", ["app": id, "folder": folder ?? "", "installed": appURL != nil])
            return appURL != nil
        }
        guard let appURL = appURL else {
            ctLog("Claude Tasks: \(id) is not installed")
            return false
        }
        let cfg = NSWorkspace.OpenConfiguration()
        cfg.activates = true
        if let folder = folder, !folder.isEmpty {
            NSWorkspace.shared.open([URL(fileURLWithPath: folder)], withApplicationAt: appURL,
                                    configuration: cfg, completionHandler: nil)
        } else if let running = NSRunningApplication.runningApplications(withBundleIdentifier: id).first {
            running.activate(options: [.activateAllWindows])
        } else {
            NSWorkspace.shared.openApplication(at: appURL, configuration: cfg, completionHandler: nil)
        }
        return true
    }

    /// The editor of a bridge window entry (its `app`), or of a session's host.
    func activateEditor(window w: [String: Any]?, host: String?) {
        activateEditor(editorHost(app: w?["app"] as? String, host: host), folder: (w?["folders"] as? [String])?.first)
    }

    /// Bring forward the app that shows a process (a tmux client): the first ancestor that
    /// is a regular app, such as Terminal, iTerm or an editor.
    func activateApp(showing pid: pid_t) {
        var p = pid
        for _ in 0..<40 where p > 1 {
            if let app = NSRunningApplication(processIdentifier: p), app.activationPolicy == .regular {
                if TEST_MODE { testRecord("activate", ["app": app.bundleIdentifier ?? "", "pid": Int(p)]); return }
                app.activate(options: [.activateAllWindows])
                return
            }
            guard let up = parentPid(p), up != p else { return }
            p = up
        }
    }

    func focus(sid: String) {
        guard let s = session(sid) else { return }
        let host = s["host"] as? String ?? "vscode"
        if host == "terminal" { openApp("com.apple.Terminal"); return }
        if host == "iterm" { openApp("com.googlecode.iterm2"); return }
        // a chat in Claude's desktop app has no VS Code terminal: Review opens that app
        if host == "claude-app" { openApp("com.anthropic.claudefordesktop"); return }
        if let t = tmuxTarget(s) { focusTmux(t); return }
        // VS Code, Cursor, Windsurf (or "other"): the bridge window that holds the shell,
        // whichever editor wrote it
        let shell = (s["shell_pid"] as? NSNumber)?.intValue ?? 0
        let w = window(owning: shell)
        if w != nil || EDITORS.contains(where: { $0.host == host }) { activateEditor(window: w, host: host) }
        command(["action": "focus", "shellPid": shell])
    }

    // ----- tmux (contract C5) -----

    /// One tmux command at a time, in order, off the main thread.
    let tmuxQ = DispatchQueue(label: "claude-tasks.tmux")

    @discardableResult
    func tmux(_ t: (socket: String, pane: String), _ args: [String]) -> (Int32, String) {
        guard let exe = tmuxPath else {
            ctLog("Claude Tasks: tmux not found")
            return (-1, "")
        }
        return runCmd(exe, ["-S", t.socket] + args, timeout: 5)
    }

    /// Types keys into a tmux pane the way the bridge types into a VS Code terminal: strings
    /// with send-keys (Enter, Escape and arrows by name, text literally), numbers as pauses in ms.
    /// A tmux session's shell is not a bridge terminal: without a usable pane nothing is typed.
    /// False when there is no such pane.
    @discardableResult
    func typeTmux(_ s: [String: Any], _ keys: [Any]) -> Bool {
        guard let t = tmuxTarget(s) else {
            ctLog("Claude Tasks: no usable tmux pane for \(s["session_id"] as? String ?? "?")")
            return false
        }
        tmuxQ.async {
            for k in keys {
                if let s = k as? String {
                    let (code, out) = self.tmux(t, ["send-keys", "-t", t.pane] + tmuxKeyArgs(s))
                    if code != 0 { ctLog("Claude Tasks: tmux send-keys failed: \(out.prefix(200))"); return }
                } else if let n = (k as? NSNumber)?.doubleValue, n > 0 {
                    usleep(useconds_t(min(n, 5000) * 1000))
                }
            }
        }
        return true
    }

    /// Shows the pane in its tmux client and brings forward the app that shows that client.
    func focusTmux(_ t: (socket: String, pane: String)) {
        tmuxQ.async {
            self.tmux(t, ["switch-client", "-t", t.pane])
            self.tmux(t, ["select-window", "-t", t.pane])
            self.tmux(t, ["select-pane", "-t", t.pane])
            let (code, out) = self.tmux(t, ["list-clients", "-F", "#{client_pid}"])
            guard code == 0, let pid = out.split(separator: "\n").compactMap({ Int32($0) }).first else { return }
            DispatchQueue.main.async { self.activateApp(showing: pid) }
        }
    }

    func openApp(_ bundleId: String) {
        if TEST_MODE { testRecord("openApp", ["app": bundleId]); return }
        if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) {
            NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration())
        }
    }

    /// Where a task without a folder runs: the first project root in config.json. Claude Code
    /// never remembers trust for the home folder, so a session started there would stop at
    /// that question.
    var defaultCwd: String { config.defaultCwd }

    func start(task: [String: Any]) {
        let given = ((task["cwd"] as? String) ?? "") as NSString
        let cwd = given.length > 0 ? given.expandingTildeInPath : defaultCwd
        let prompt = task["prompt"] as? String ?? ""
        let name = task["title"] as? String ?? "Claude"
        let tid = task["id"] as? String ?? ""
        // a session id, or nothing: the value goes onto a command line
        let resume = (task["resume"] as? String).flatMap { validSid($0) ? $0 : nil } ?? ""
        // The terminal's environment is never taken from a message: the page only ever asked
        // for the spoken answers (Jarvis), which is the Mac's own setting.
        let env: [String: String] = (settings["voice"] as? Bool ?? false) ? ["JARVIS_VOICE": "1"] : [:]
        let windows = vscodeWindows()
        /// The window whose folder holds cwd most closely, else the one focused last.
        func pick() -> [String: Any]? {
            func depth(_ w: [String: Any]) -> Int {
                ((w["folders"] as? [String]) ?? []).filter { cwd == $0 || cwd.hasPrefix($0 + "/") }.map(\.count).max() ?? -1
            }
            if let w = windows.max(by: { depth($0) < depth($1) }), depth(w) >= 0 { return w }
            return windows.max { (($0["focusedAt"] as? Double) ?? 0) < (($1["focusedAt"] as? Double) ?? 0) }
        }
        if let w = pick() {
            activateEditor(window: w, host: nil)
            command(["action": "start", "target": w["windowId"] ?? "", "cwd": cwd, "name": name,
                     "prompt": prompt, "taskId": tid, "resume": resume, "env": env])
            return
        }
        // No editor is running (or none has a bridge yet): start the first one installed
        // (VS Code, Cursor, Windsurf), give the bridge a moment to register, then fall back
        // to Terminal.app.
        if !editorRunning, let ed = EDITORS.first(where: {
            NSWorkspace.shared.urlForApplication(withBundleIdentifier: $0.id) != nil }) {
            activateEditor(ed.host, folder: cwd)
            var tries = 0
            Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { t in
                tries += 1
                if let w = self.vscodeWindows().first {
                    t.invalidate()
                    self.command(["action": "start", "target": w["windowId"] ?? "", "cwd": cwd, "name": name,
                                  "prompt": prompt, "taskId": tid, "resume": resume, "env": env])
                } else if tries > 20 {
                    t.invalidate()
                    self.startInTerminal(cwd: cwd, prompt: prompt, taskId: tid, resume: resume)
                }
            }
        } else {
            startInTerminal(cwd: cwd, prompt: prompt, taskId: tid, resume: resume)
        }
    }

    /// Terminal.app runs the line through osascript, off the main thread: the first time,
    /// macOS asks whether Claude Tasks may control Terminal, and the window must not freeze
    /// while that question waits. The line is osascript's argument, never AppleScript text.
    func startInTerminal(cwd: String, prompt: String, taskId: String, resume: String) {
        let line = claudeLine(cwd: cwd, prompt: prompt, taskId: taskId, resume: resume)  // voice runs from VS Code only
        let args = terminalArgs(line)
        if TEST_MODE { testRecord("terminal", ["line": line, "osascript": args]); return }
        DispatchQueue.global(qos: .userInitiated).async {
            let (code, out) = self.runCmd("/usr/bin/osascript", args, timeout: 600)
            if code != 0 { ctLog("Claude Tasks: Terminal start failed (\(code)): \(out.prefix(300))") }
        }
    }

    // ----- messages from the interface -----

    func userContentController(_ uc: WKUserContentController, didReceive message: WKScriptMessage) {
        // only the board itself speaks for the window: not a frame inside it, not a page
        // that got into the web view some other way
        guard message.webView === web, message.frameInfo.isMainFrame,
              isOwnPage(message.frameInfo.request.url),
              let body = message.body as? [String: Any] else { return }
        handleMessage(body, fromPhone: false)
    }

    // ----- what the web view may show -----

    /// The board's folder, the only place the web view may load from.
    lazy var uiDir = base("ui").resolvingSymlinksInPath().path

    func isOwnPage(_ url: URL?) -> Bool {
        guard let u = url, u.isFileURL else { return false }
        return u.resolvingSymlinksInPath().path.hasPrefix(uiDir + "/")
    }

    /// A dropped picture or link, or anything else that would replace the board (and could
    /// then type into terminals through the bridge), is refused.
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let ok = isOwnPage(action.request.url)
        if !ok { ctLog("Claude Tasks: refused to load \(action.request.url?.absoluteString.prefix(200) ?? "")") }
        decisionHandler(ok ? .allow : .cancel)
    }

    /// The page's process ended (a crash, or memory pressure): load the board again.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        ctLog("Claude Tasks: the page's process ended, reloading")
        reloadUI()
    }

    /// What the window asks for, or the phone (remote.swift already let through only the
    /// actions it may use).
    func handleMessage(_ body: [String: Any], fromPhone: Bool) {
        guard let action = body["action"] as? String else { return }
        let sid = body["sid"] as? String ?? ""
        if fromPhone {
            // remote.swift lets only these through; checked again here, so a window-only
            // action (saveConfig, setup, file pickers) can never come from the network
            guard Remote.allowed.contains(action) else { return }
        }
        // features that are off in config.json do nothing: mail is never polled, no wrapup runs
        if !config.mail, ["mailStatus", "mailPickKey", "mailConnect"].contains(action) { return }
        if !config.wrapup, ["wrapup", "wrapupReport"].contains(action) { return }
        if fromPhone {
            switch action {
            case "ready":
                pushWrapup()
                return
            case "saveSettings":
                // the phone changes only its few settings; the Mac's own stay as they are
                guard let d = body["data"] as? [String: Any] else { return }
                var cur = settings
                for (k, v) in d { cur[k] = v }
                writeJSON(cur, base("settings.json"))
                return
            default: break
            }
        }
        switch action {
        case "ready":
            pageReady = true
            lastPayload = ""
            tick()
            pushWrapup()
        case "saveConfig":
            // window only (handleMessage refuses it from the phone above)
            if let why = Config.save(body["config"]) {
                ctLog("Claude Tasks: config not saved: \(why)")
                emitEvent(["type": "config", "ok": false, "error": why], toPhone: false)
            } else {
                applyConfig(Config.load())
                emitEvent(["type": "config", "ok": true], toPhone: false)
                tick()
            }
        case "setup":
            // window only: installs or removes the hooks in ~/.claude (handleMessage refuses it from the phone)
            guard let op = body["op"] as? String, op == "install" || op == "uninstall" else { return }
            var args = [op, "--json"]
            if op == "install", body["ctaskRule"] as? Bool == true { args.append("--ctask-rule") }
            setupQ.async {
                let r = self.runSetup(args, timeout: 60)
                DispatchQueue.main.async {
                    self.emitEvent(["type": "setup", "result": r], toPhone: false)
                    self.refreshSetup()
                }
            }
        case "wrapup":
            corner?.startWrapup()
        case "wrapupReport":
            corner?.showReport()
            corner?.acknowledge()
        case "saveTasks":
            if let d = body["data"] {
                writeJSON(d, base("tasks.json"))
                scheduleExport()
            }
        case "saveSettings":
            if let d = body["data"] as? [String: Any] {
                writeJSON(d, base("settings.json"))
                corner?.setVisible(d["corner"] as? Bool ?? false)
                let wasOn = remote.enabled
                remote.setEnabled(d["remote"] as? Bool ?? false)
                if remote.enabled != wasOn { sendRemoteInfo() }
                applyOnTop()
                fitZoom()
                syncLoginItem()
            }
        case "focus":
            focus(sid: sid)
        case "focusTask":
            guard let tid = body["taskId"] as? String, !tid.isEmpty else { return }
            let w = vscodeWindows().first { (($0["terminals"] as? [[String: Any]]) ?? []).contains { ($0["taskId"] as? String) == tid } }
            activateEditor(window: w, host: nil)
            command(["action": "focus", "taskId": tid])
        case "send":
            guard let s = session(sid), let keys = cleanKeys(body["keys"]) else { return }
            if answerIsStale(body, s, status: effectiveStatus(s), answered: answered[sid]) {
                emitStale(sid, body, toPhone: fromPhone); return
            }
            let typed: Bool
            if s["host"] as? String == "tmux" { typed = typeTmux(s, keys) } else {
                command(["action": "send", "shellPid": (s["shell_pid"] as? NSNumber)?.intValue ?? 0, "keys": keys])
                typed = true
            }
            // C8: an answer to the prompt (it carries `at`) answers it once
            if typed, hasAt(body) { markAnswered(sid, s) }
        case "interrupt", "kill":
            guard let s = session(sid) else { return }
            // only `at` guards these: Esc is never an answer typed into a menu by mistake
            if hasAt(body), answerIsStale(body, s, status: effectiveStatus(s), answered: answered[sid]) {
                emitStale(sid, body, toPhone: fromPhone); return
            }
            let typed: Bool
            if s["host"] as? String == "tmux" {
                // the same keys the bridge types for these
                typed = typeTmux(s, action == "interrupt" ? ["\u{1b}"] : ["\u{1b}", 700, "/exit", 300, "\r"])
            } else {
                command(["action": action, "shellPid": (s["shell_pid"] as? NSNumber)?.intValue ?? 0])
                typed = true
            }
            // C8: Esc closed the prompt the session waited on, so ▶ "continue" afterwards is
            // a message, not an answer to a menu that is no longer there
            if typed, hasAt(body) || effectiveStatus(s) == "needs_input" { markAnswered(sid, s) }
        case "dragRegion":
            func rect(_ a: Any?) -> NSRect? {
                guard let v = a as? [NSNumber], v.count == 4 else { return nil }
                return NSRect(x: v[0].doubleValue, y: v[1].doubleValue, width: v[2].doubleValue, height: v[3].doubleValue)
            }
            web.dragRect = rect(body["rect"]) ?? .zero
            web.holes = ((body["holes"] as? [Any]) ?? []).compactMap { rect($0) }
        case "start":
            if let t = body["task"] as? [String: Any] { start(task: t) }
        case "openFolder":
            if let p = body["path"] as? String, !p.isEmpty {
                if TEST_MODE { testRecord("openFolder", ["path": p]); return }
                NSWorkspace.shared.open(URL(fileURLWithPath: (p as NSString).expandingTildeInPath))
            }
        case "history":
            sendHistory()
        case "reply":
            sendReply(sid)
        case "archive":
            // a finished chat leaves the board; the archive keeps it (and a copy of its transcript)
            let card = body["card"] as? [String: Any] ?? [:]
            if Archive.add(sid: sid, card: card, session: session(sid), now: Date().timeIntervalSince1970) {
                lastPayload = ""
                tick()
            }
            if body["list"] as? Bool == true { sendArchive(toPhone: fromPhone) }
        case "unarchive", "archiveDelete":
            // back to the board (its session file is still there), or gone for good
            if Archive.remove(sid, forget: action == "archiveDelete") { lastPayload = ""; tick() }
            if body["list"] as? Bool == true { sendArchive(toPhone: fromPhone) }
        case "archiveResume":
            // `claude --resume` in the chat's folder, its transcript put back first if Claude
            // Code deleted it; the chat leaves the archive, and its card comes back when it runs
            guard validSid(sid), let e = Archive.load().first(where: { $0["sid"] as? String == sid }) else { return }
            Archive.restoreTranscript(e)
            Archive.remove(sid)
            lastPayload = ""
            start(task: ["id": "", "title": e["title"] as? String ?? "Claude", "cwd": e["cwd"] as? String ?? "", "resume": sid])
            tick()
            if body["list"] as? Bool == true { sendArchive(toPhone: fromPhone) }
        case "archiveList":
            sendArchive(toPhone: fromPhone)
        case "timeline":
            sendTimeline(body)
        case "mailStatus":
            mailStatus()
        case "mailPickKey":
            mailPickKey()
        case "pickFiles":
            pickFiles(key: body["key"] as? String ?? "", testPaths: body["testPaths"] as? [String])
        case "mailConnect":
            mailConnect()
        case "openURL":
            // only the Google Cloud pages of the mail setup
            if let u = body["url"] as? String, u.hasPrefix("https://console.cloud.google.com/"), let url = URL(string: u) {
                if TEST_MODE { testRecord("openURL", ["url": u]); return }
                NSWorkspace.shared.open(url)
            }
        case "voiceStart":
            voice()?.start()
        case "voiceStop":
            voice()?.stop()
        case "remoteInfo":
            sendRemoteInfo()
        case "remoteNewKey":
            remote.newKey()
            sendRemoteInfo()
        case "micSettings":
            if let u = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone") {
                if TEST_MODE { testRecord("micSettings"); return }
                NSWorkspace.shared.open(u)
            }
        case "log":
            // the text is data, never the format: "%@" from the phone once crashed the app
            ctLog("Claude Tasks UI: " + String(String(describing: body["text"] ?? "").prefix(2000)))
        default:
            break
        }
    }

    // ----- answers (contracts C1, C8, C9, C10; the rules are answerIsStale in core.swift) -----

    /// C8: per session, the status_at of the prompt that was answered, interrupted or paused
    /// from the window or the phone. Main thread; payload() drops it once the prompt changes.
    var answered: [String: Double] = [:]

    func hasAt(_ body: [String: Any]) -> Bool {
        if let raw = body["at"], !(raw is NSNull) { return true }
        return false
    }

    func markAnswered(_ sid: String, _ s: [String: Any]) {
        answered[sid] = (s["status_at"] as? NSNumber)?.doubleValue ?? 0
    }

    /// C1 and C9: the action was dropped; the page that sent it gets its `mid` back.
    func emitStale(_ sid: String, _ body: [String: Any], toPhone: Bool) {
        var m: [String: Any] = ["type": "stale", "sid": sid]
        if let mid = messageId(body) { m["mid"] = mid }
        emitEvent(m, toPhone: toPhone)
    }

    /// Keys for a terminal: strings to type and numbers (pauses in ms), as the page sends them.
    func cleanKeys(_ v: Any?) -> [Any]? {
        guard let a = v as? [Any], !a.isEmpty, a.count <= 200 else { return nil }
        for k in a {
            if let n = k as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite { continue }
            if let t = k as? String, t.utf16.count <= 100_000 { continue }
            return nil
        }
        return a
    }

    /// An event for the page (contracts C1 and C4): window.ct.event({type, ...}) in the
    /// window, or the same call on the phone when the action came from there.
    func emitEvent(_ m: [String: Any], toPhone: Bool) {
        guard let d = try? JSONSerialization.data(withJSONObject: m),
              let json = String(data: d, encoding: .utf8) else { return }
        if toPhone { remote.push("event", json); return }
        guard pageReady else { return }
        web.evaluateJavaScript("""
            (function (m) { var c = window.ct; if (!c) return;
              if (typeof c.event === 'function') c.event(m); else if (typeof c[m.type] === 'function') c[m.type](m); })(\(json))
            """, completionHandler: nil)
    }

    /// The vault keeps a copy of the task list; the hook writes it.
    var exportTimer: Timer?
    func scheduleExport() {
        exportTimer?.invalidate()
        exportTimer = Timer.scheduledTimer(withTimeInterval: 2, repeats: false) { _ in
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
            p.arguments = ["-I", base("hook.py").path, "--export"]
            p.environment = childEnvironment()
            p.standardOutput = FileHandle.nullDevice
            p.standardError = FileHandle.nullDevice
            try? p.run()
        }
    }

    /// Started with --test, the app runs test/in.js in the page and writes the
    /// result to test/out.txt. Used only to check the app from scripts.
    func runTestScript() {
        guard ProcessInfo.processInfo.arguments.contains("--test") else { return }
        let inp = base("test/in.js"), out = base("test/out.txt")
        guard let js = try? String(contentsOf: inp, encoding: .utf8) else { return }
        try? fm.removeItem(at: inp)
        web.callAsyncJavaScript(js, arguments: [:], in: nil, in: .page) { r in
            var text = ""
            switch r {
            case .success(let v): text = "OK " + String(describing: v)
            case .failure(let e): text = "ERR " + e.localizedDescription
            }
            try? text.write(to: out, atomically: true, encoding: .utf8)
        }
    }

    func sendHistory() {
        var lines: [Any] = []
        if let text = try? String(contentsOf: base("history.jsonl"), encoding: .utf8) {
            for l in text.split(separator: "\n").suffix(20000) {
                if let d = l.data(using: .utf8), let o = try? JSONSerialization.jsonObject(with: d) { lines.append(o) }
            }
        }
        guard let d = try? JSONSerialization.data(withJSONObject: lines),
              let json = String(data: d, encoding: .utf8) else { return }
        remote.push("history", json)
        web.evaluateJavaScript("window.ct && window.ct.history(\(json))", completionHandler: nil)
    }

    /// The archive view's list, to the page that asked: the window, or the phone.
    func sendArchive(toPhone: Bool) {
        guard let d = try? JSONSerialization.data(withJSONObject: Archive.list()),
              let json = String(data: d, encoding: .utf8) else { return }
        if toPhone { remote.push("archive", json); return }
        guard pageReady else { return }
        web.evaluateJavaScript("window.ct && window.ct.archive && window.ct.archive(\(json))", completionHandler: nil)
    }

    /// Claude's last reply in a session, for the card's "Reply" toggle (window and phone).
    func sendReply(_ sid: String) {
        guard !sid.isEmpty, let s = session(sid) else { return }
        let msg: [String: Any] = ["sid": sid, "at": s["reply_at"] ?? NSNull(), "text": s["reply"] as? String ?? ""]
        guard let d = try? JSONSerialization.data(withJSONObject: msg),
              let json = String(data: d, encoding: .utf8) else { return }
        remote.push("reply", json)
        web.evaluateJavaScript("window.ct && window.ct.reply && window.ct.reply(\(json))", completionHandler: nil)
    }

    /// The "Хід роботи" tab: a part of a session's transcript as timeline events. The page
    /// asks for the tail first, then every second for what was added (`from`), or for an
    /// older part (`before`). The answer goes back only to the page that asked.
    func sendTimeline(_ body: [String: Any]) {
        let sid = body["sid"] as? String ?? ""
        let req = body["req"] as? String ?? ""
        let phone = body["via"] as? String == "phone"
        let from = (body["from"] as? NSNumber)?.intValue
        let before = (body["before"] as? NSNumber)?.intValue
        // an archived chat whose session file is gone: its transcript, else the archive's copy
        let path = (session(sid)?["transcript"] as? String).map { ($0 as NSString).expandingTildeInPath }
            .flatMap { fm.fileExists(atPath: $0) ? $0 : nil } ?? Archive.transcript(sid)
        DispatchQueue.global(qos: .userInitiated).async {
            var out: [String: Any] = path.map { Timeline.read(path: $0, from: from, before: before, limit: 150) }
                ?? ["error": "missing", "events": [], "start": 0, "end": 0, "more": false]
            // a live check that found nothing new needs no answer
            if from != nil, out["reset"] == nil, out["error"] == nil, (out["events"] as? [Any])?.isEmpty ?? true { return }
            out["sid"] = sid
            out["req"] = req
            out["mode"] = from != nil ? "live" : before != nil ? "older" : "tail"
            guard let d = try? JSONSerialization.data(withJSONObject: out),
                  let json = String(data: d, encoding: .utf8) else { return }
            DispatchQueue.main.async {
                if phone { self.remote.push("timeline", json) }
                else { self.web.evaluateJavaScript("window.ct && window.ct.timeline && window.ct.timeline(\(json))", completionHandler: nil) }
            }
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {}

    // ----- push-to-talk -----

    func voice() -> Voice? {
        guard #available(macOS 26.0, *) else {
            sendVoice(["phase": "error", "error": "os"])
            return nil
        }
        if let v = voiceBox as? Voice { return v }
        let v = Voice()
        v.emit = { [weak self] m in self?.sendVoice(m) }
        voiceBox = v
        return v
    }

    func sendVoice(_ m: [String: Any]) {
        guard pageReady, let d = try? JSONSerialization.data(withJSONObject: m),
              let json = String(data: d, encoding: .utf8) else { return }
        web.evaluateJavaScript("window.ct && window.ct.voice && window.ct.voice(\(json))", completionHandler: nil)
    }

    /// With --test, a file test/snap makes the app save a picture of the page to
    /// test/snap.png, over the window's dark glass colour. For checking the look from scripts.
    func snapshotIfAsked() {
        guard ProcessInfo.processInfo.arguments.contains("--test") else { return }
        let trig = base("test/snap")
        guard fm.fileExists(atPath: trig.path) else { return }
        try? fm.removeItem(at: trig)
        web.takeSnapshot(with: nil) { img, _ in
            guard let img = img else { return }
            let size = img.size
            let out = NSImage(size: size)
            out.lockFocus()
            NSColor(calibratedRed: 0.11, green: 0.115, blue: 0.135, alpha: 1).setFill()
            NSRect(origin: .zero, size: size).fill()
            img.draw(in: NSRect(origin: .zero, size: size))
            out.unlockFocus()
            if let tiff = out.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
               let png = rep.representation(using: .png, properties: [:]) {
                try? png.write(to: base("test/snap.png"))
            }
        }
    }

    // ------------------------------------------------------------ mail (Claude Mail server)
    // The app only runs the server's own command line: which accounts are connected,
    // storing the Google key, connecting an account. It never reads mail itself.
    /// The Claude Mail server's mail_server.py, from config.json ("mailServer"). Main thread;
    /// mailScriptPath is its copy for mailQ.
    var mailScript: String { config.mailServer.map(expandPath) ?? "" }
    var mailScriptPath = ""
    /// The mail state below is touched only on mailQ (bug 22: status checks, the key and the
    /// connect ran on several threads at once and wrote it together). Status checks run one
    /// at a time on mailCheckQ; asking again while one runs queues a single follow-up.
    let mailQ = DispatchQueue(label: "claude-tasks.mail")
    let mailCheckQ = DispatchQueue(label: "claude-tasks.mail-check")
    var mailBusy = false
    var mailNote = ""
    var mailCache: [[String: Any]] = []
    var mailCacheAt = Date.distantPast
    var mailCheckQueued = false
    var mailForceNext = false

    func python() -> String {
        fm.fileExists(atPath: "/opt/homebrew/bin/python3") ? "/opt/homebrew/bin/python3" : "/usr/bin/python3"
    }

    /// Runs a command and returns (exit code, output), giving up after `timeout` seconds.
    /// Output goes through a temporary file, so a full pipe can never stall either side.
    func runCmd(_ exe: String, _ args: [String], timeout: Double = 30, stderr: Bool = true) -> (Int32, String) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: exe)
        p.arguments = args
        p.environment = childEnvironment()
        let out = fm.temporaryDirectory.appendingPathComponent("ct-\(UUID().uuidString).txt")
        fm.createFile(atPath: out.path, contents: nil)
        guard let h = try? FileHandle(forWritingTo: out) else { return (-1, "") }
        defer { try? fm.removeItem(at: out) }
        p.standardOutput = h
        p.standardError = stderr ? h : FileHandle.nullDevice
        p.standardInput = FileHandle.nullDevice
        let done = DispatchSemaphore(value: 0)
        p.terminationHandler = { _ in done.signal() }
        do { try p.run() } catch { try? h.close(); return (-1, error.localizedDescription) }
        var timedOut = false
        if done.wait(timeout: .now() + timeout) == .timedOut {
            timedOut = true
            p.terminate()
            _ = done.wait(timeout: .now() + 2)
        }
        try? h.close()
        let text = (try? String(contentsOf: out, encoding: .utf8)) ?? ""
        return (timedOut ? -1 : p.terminationStatus, text)
    }

    func mailClientSet() -> Bool {
        if TEST_MODE { return fm.fileExists(atPath: CHILD_HOME.appendingPathComponent(".config/claude-mail/test-client").path) }
        return runCmd("/usr/bin/security", ["find-generic-password", "-s", "claude-mail", "-a", "oauth-client"], timeout: 5).0 == 0
    }

    func mailStatus(force: Bool = false) {
        mailQ.async { [self] in
            mailForceNext = mailForceNext || force
            if mailCheckQueued { return }
            mailCheckQueued = true
            mailCheckQ.async { self.mailCheck() }
        }
    }

    /// On mailCheckQ: one status check, the slow parts outside mailQ.
    private func mailCheck() {
        let (script, force, cached, cachedAt): (String, Bool, [[String: Any]], Date) = mailQ.sync {
            let f = mailForceNext
            mailForceNext = false
            mailCheckQueued = false
            return (mailScriptPath, f, mailCache, mailCacheAt)
        }
        let client = mailClientSet()
        let list = (readJSON(CHILD_HOME.appendingPathComponent(".config/claude-mail/accounts.json")) as? [String]) ?? []
        var accounts: [[String: Any]] = list.map { ["address": $0, "ok": NSNull(), "note": ""] }
        // checking the tokens talks to Google: at most once a minute unless asked
        if !list.isEmpty {
            if force || Date().timeIntervalSince(cachedAt) > 60 || cached.count != list.count {
                let (_, out) = runCmd(python(), ["-I", script, "accounts"], timeout: 25)
                var byAddr: [String: [String: Any]] = [:]
                for line in out.split(separator: "\n") {
                    let parts = line.split(separator: ":", maxSplits: 1).map { $0.trimmingCharacters(in: .whitespaces) }
                    guard parts.count == 2 else { continue }
                    let ok = parts[1].hasPrefix("connected")
                    let note = ok ? (parts[1].components(separatedBy: ", ").last ?? "") : parts[1].replacingOccurrences(of: "PROBLEM: ", with: "")
                    byAddr[parts[0]] = ["address": parts[0], "ok": ok, "note": note]
                }
                accounts = list.map { byAddr[$0] ?? ["address": $0, "ok": NSNull(), "note": ""] }
                mailQ.sync { mailCache = accounts; mailCacheAt = Date() }
            } else {
                accounts = cached
            }
        }
        let (busy, note) = mailQ.sync { (mailBusy, mailNote) }
        let status: [String: Any] = [
            "script": !script.isEmpty && fm.fileExists(atPath: script),
            "client": client,
            "accounts": accounts,
            "busy": busy,
            "note": note,
        ]
        guard let d = try? JSONSerialization.data(withJSONObject: status),
              let json = String(data: d, encoding: .utf8) else { return }
        DispatchQueue.main.async {
            self.remote.push("mail", json)
            self.web.evaluateJavaScript("window.ct && window.ct.mail && window.ct.mail(\(json))", completionHandler: nil)
        }
    }

    /// The "+" on a card: the user picks files, photos or documents in an open panel. Copies
    /// go to uploads/ (Uploads), and their paths go back to that card, which puts them into
    /// the message. With --test a script may pass the paths instead of using the panel.
    func pickFiles(key: String, testPaths: [String]? = nil) {
        func deliver(_ urls: [URL]) {
            DispatchQueue.global().async { [self] in
                var files: [[String: Any]] = []
                for u in urls {
                    let size = (try? u.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
                    if let p = Uploads.copy(u) { files.append(["name": u.lastPathComponent, "path": p, "size": size]) }
                    else { files.append(["name": u.lastPathComponent, "error": true]) }
                }
                let m: [String: Any] = ["key": key, "files": files]
                guard let d = try? JSONSerialization.data(withJSONObject: m),
                      let json = String(data: d, encoding: .utf8) else { return }
                DispatchQueue.main.async {
                    self.web.evaluateJavaScript("window.ct && window.ct.files && window.ct.files(\(json))", completionHandler: nil)
                }
            }
        }
        if let t = testPaths, ProcessInfo.processInfo.arguments.contains("--test") {
            deliver(t.map { URL(fileURLWithPath: ($0 as NSString).expandingTildeInPath) })
            return
        }
        let panel = NSOpenPanel()
        panel.message = uk ? "Виберіть файли, фото або документи для Claude" : "Pick files, photos or documents for Claude"
        panel.prompt = uk ? "Додати" : "Add"
        panel.allowsMultipleSelection = true
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.level = .modalPanel        // above the window when it floats on top
        NSApp.activate(ignoringOtherApps: true)
        panel.begin { resp in
            guard resp == .OK, !panel.urls.isEmpty else { return }
            deliver(panel.urls)
        }
    }

    /// The user picks the downloaded Google key (client_secret_….json) in an open panel;
    /// the app copies it to a private temp file for the server, which stores it in the Keychain.
    /// Picking the file is what gives access to it, so macOS never asks for the whole folder.
    func mailPickKey() {
        let panel = NSOpenPanel()
        panel.message = uk ? "Виберіть файл ключа client_secret_….json, який завантажив Google Cloud" : "Pick the key file client_secret_….json that Google Cloud downloaded"
        panel.prompt = uk ? "Взяти ключ" : "Take the key"
        panel.allowedContentTypes = [.json]
        panel.allowsMultipleSelection = false
        panel.directoryURL = fm.homeDirectoryForCurrentUser.appendingPathComponent("Downloads")
        NSApp.activate(ignoringOtherApps: true)
        panel.begin { [self] resp in
            guard resp == .OK, let file = panel.url, let data = try? Data(contentsOf: file) else { return }
            let name = file.lastPathComponent
            let script = mailScript
            DispatchQueue.global().async { [self] in
                let tmp = fm.temporaryDirectory.appendingPathComponent("ct-key-\(UUID().uuidString).json")
                defer { try? fm.removeItem(at: tmp) }
                do {
                    try data.write(to: tmp, options: .atomic)
                    try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tmp.path)
                } catch { return }
                let (code, out) = runCmd(python(), ["-I", script, "set-client", tmp.path], timeout: 15)
                let note: String
                if code == 0 {
                    note = uk ? "Ключ збережено у Зв'язці ключів. Файл \(name) у Завантаженнях більше не потрібен, його можна видалити."
                              : "Key stored in the Keychain. \(name) in Downloads is no longer needed and can be deleted."
                } else {
                    let why = out.trimmingCharacters(in: .whitespacesAndNewlines)
                    note = (uk ? "Це не той файл або він пошкоджений: " : "Not the right file, or it is damaged: ") + String(why.suffix(140))
                }
                mailQ.sync { mailNote = note }
                mailStatus(force: true)
            }
        }
    }

    /// Opens Google's sign-in in the browser; the user picks the mailbox and presses Allow there.
    func mailConnect() {
        let started: Bool = mailQ.sync {
            if mailBusy { return false }
            mailBusy = true
            mailNote = ""
            return true
        }
        guard started else { return }
        mailStatus()
        let script = mailScript
        DispatchQueue.global().async { [self] in
            let (code, out) = runCmd(python(), ["-I", script, "connect"], timeout: 330)
            let last = out.split(separator: "\n").last.map(String.init) ?? ""
            let note: String
            if code == 0, last.hasPrefix("Connected ") {
                let addr = last.dropFirst(10).split(separator: " ").first.map(String.init) ?? ""
                note = (uk ? "Підключено " : "Connected ") + addr
            } else {
                note = (uk ? "Скриньку не підключено: " : "Not connected: ") + (last.isEmpty ? (uk ? "немає відповіді" : "no answer") : String(last.suffix(160)))
            }
            mailQ.sync { mailNote = note; mailBusy = false }
            mailStatus(force: true)
        }
    }
}

if let i = CommandLine.arguments.firstIndex(of: "--render-corner"), i + 1 < CommandLine.arguments.count {
    renderCornerPreview(to: CommandLine.arguments[i + 1])
    exit(0)
}
Timeline.cli(CommandLine.arguments)
let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
