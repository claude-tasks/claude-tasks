// Claude Tasks on the iPhone. A small web server inside the app serves the same
// interface (ui/) to Safari on the user's phone over the home Wi-Fi, so it can be
// added to the Home Screen and used like an app. The phone reads the same data the
// window shows and sends the same actions back.
//
// It is off until the user turns on "iPhone" in Settings. Every request needs the
// key from remote.json in the data folder (the QR code carries it): in the address the
// first time, then in a cookie for the page's files and in the X-CT-Key header for
// the API. Without the key the server answers 403 and nothing else, before reading any
// body; it keeps at most 16 connections (at most 4 silent ones per address) and 16 KB of
// a request's head. Plain HTTP on the home network, so the key could be read by someone
// on the same Wi-Fi; Tailscale with HTTPS is the next step for use away from home.
// Every answer carries the header X-CT-App: claude-tasks.
//
//   GET  /ping?n=NONCE       no key: who answers, and proof that it holds the key (ping())
//   GET  /?k=KEY             the page, with the Home Screen tags added
//   GET  /app.js …           the page's files (a fixed list, nothing else on disk)
//   GET  /manifest.json      the Home Screen manifest, start address with the key
//   GET  /api/poll?v=N&e=M   the board when it changed since version N, events after M
//   POST /api/msg            one action, from the list the phone may use
//   POST /api/upload?name=N  a file from the "+" on a card, up to 50 MB; answers its path on the Mac

import AppKit
import CoreImage
import CryptoKit
import Foundation
import Network
import SystemConfiguration

final class Remote {
    let port: UInt16 = REMOTE_PORT          // CLAUDE_TASKS_PORT in test mode (core.swift)
    private var listener: NWListener?
    private(set) var enabled = false
    private let queue = DispatchQueue(label: "claude-tasks.remote")

    /// Carries out an allowed action on the main thread (set by the app).
    var handle: ([String: Any]) -> Void = { _ in }

    // the board and the events, written on the main thread, read on `queue`
    private let lock = NSLock()
    private var stateJSON = "null"
    private var stateVer = 0
    private var events: [(seq: Int, fn: String, json: String)] = []
    private var seq = 0
    private(set) var lastSeen: Date?          // the phone's last poll, for the settings screen

    /// The phone may do what the window does with the board; what only makes sense on
    /// the Mac (bring VS Code forward, open Finder, file pickers, the Mac's microphone)
    /// is left out.
    static let allowed: Set<String> = ["ready", "saveTasks", "saveSettings", "send", "interrupt", "kill",
                                       "start", "history", "reply", "timeline", "mailStatus", "wrapup", "log",
                                       "archive", "unarchive", "archiveResume", "archiveDelete", "archiveList"]
    /// Settings the phone may change; the rest belong to the Mac.
    static let phoneSettings: Set<String> = ["lang", "showClosed", "footer", "autoArchive", "phoneAlerts", "phoneAwake", "phoneScale"]
    /// The phone's settings that have a type: a switch is true or false, the text size a number.
    static func validSetting(_ k: String, _ v: Any) -> Bool {
        switch k {
        case "autoArchive", "phoneAlerts", "phoneAwake": return v is Bool
        case "phoneScale": return (v as? NSNumber).map { (0.8...1.3).contains($0.doubleValue) } ?? false
        default: return true
        }
    }
    /// What a task started from the phone may carry.
    static let phoneTaskKeys: Set<String> = ["id", "title", "cwd", "prompt", "resume"]

    // ----- key -----

    private var keyFile: URL { base("remote.json") }

    private let keyLock = NSLock()
    private var cachedKey: String?

    /// The pairing key: read once, kept in memory, created the first time it is needed.
    var key: String {
        keyLock.lock()
        defer { keyLock.unlock() }
        if let k = cachedKey { return k }
        if let d = readJSON(keyFile) as? [String: Any], let k = d["key"] as? String, k.count >= 32 {
            cachedKey = k
            return k
        }
        return makeKey()
    }

    /// A new key: the old QR code and the phone's saved address stop working.
    @discardableResult
    func newKey() -> String {
        keyLock.lock()
        defer { keyLock.unlock() }
        return makeKey()
    }

    private func makeKey() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        let k = Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        writeJSON(["key": k], keyFile)
        chmod(keyFile.path, 0o600)
        cachedKey = k
        return k
    }

    // ----- on / off -----

    /// Why the server is off although the user turned it on: "busy" when another program
    /// holds the port, or the system's description of the failure. Read on the main thread.
    private(set) var failure: String?
    /// Called on the main thread when the server stopped by itself (the port was taken).
    var onChange: () -> Void = {}

    func setEnabled(_ on: Bool) {
        if on == enabled { return }
        enabled = on
        failure = nil
        if on { _ = key; start() } else { listener?.cancel(); listener = nil }
    }

    private func start() {
        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = true     // a restart need not wait for old connections
        guard let p = NWEndpoint.Port(rawValue: port), let l = try? NWListener(using: params, on: p) else {
            stopped(because: "busy")
            return
        }
        l.newConnectionHandler = { [weak self] c in self?.accept(c) }
        l.stateUpdateHandler = { [weak self, weak l] st in
            switch st {
            case .failed(let e):
                ctLog("Claude Tasks remote: cannot listen on \(self?.port ?? 0): \(e)")
                l?.cancel()
                DispatchQueue.main.async { if self?.listener === l { self?.stopped(because: Remote.why(e)) } }
            case .waiting(let e):
                // the port is taken: waiting would never end, so stop and say so
                if case .posix(let code) = e, code == .EADDRINUSE {
                    ctLog("Claude Tasks remote: port \(self?.port ?? 0) is taken")
                    l?.cancel()
                    DispatchQueue.main.async { if self?.listener === l { self?.stopped(because: "busy") } }
                }
            default: break
            }
        }
        listener = l
        l.start(queue: queue)
    }

    private static func why(_ e: NWError) -> String {
        if case .posix(let code) = e, code == .EADDRINUSE { return "busy" }
        return e.localizedDescription
    }

    /// On the main thread: the server could not run, the switch shows it as off.
    private func stopped(because why: String) {
        listener = nil
        enabled = false
        failure = why
        onChange()
    }

    // ----- what the phone reads -----

    func setState(_ json: String) {
        lock.lock()
        if json != stateJSON { stateJSON = json; stateVer += 1 }
        lock.unlock()
    }

    /// The same calls the window gets (window.ct.wrapup, .mail, .history), kept for the phone.
    func push(_ fn: String, _ json: String) {
        guard enabled else { return }
        lock.lock()
        seq += 1
        events.append((seq, fn, json))
        if events.count > 50 { events.removeFirst(events.count - 50) }
        lock.unlock()
    }

    // ----- for the settings screen on the Mac -----

    var hostName: String {
        (SCDynamicStoreCopyLocalHostName(nil) as String?).map { "\($0).local" } ?? "localhost"
    }

    /// The Mac's address on the local network (Wi-Fi or Ethernet), for when .local names fail.
    var lanAddress: String? {
        var ifap: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifap) == 0, let first = ifap else { return nil }
        defer { freeifaddrs(ifap) }
        var found: String?
        for p in sequence(first: first, next: { $0.pointee.ifa_next }) {
            let a = p.pointee
            guard let sa = a.ifa_addr, sa.pointee.sa_family == UInt8(AF_INET) else { continue }
            let name = String(cString: a.ifa_name)
            guard name.hasPrefix("en") else { continue }
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            if getnameinfo(sa, socklen_t(sa.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 {
                let ip = String(cString: host)
                if !ip.hasPrefix("169.254.") { found = ip; if name == "en0" { break } }
            }
        }
        return found
    }

    func info() -> [String: Any] {
        let k = key
        let url = "http://\(hostName):\(port)/?k=\(k)"
        var d: [String: Any] = ["enabled": enabled, "url": url, "host": hostName, "port": Int(port)]
        if let f = failure { d["error"] = f }
        let ip = lanAddress
        if let ip = ip { d["ipUrl"] = "http://\(ip):\(port)/?k=\(k)" }
        // The iPhone app keeps the numeric address too, for a network where the .local
        // name does not resolve; Safari ignores the extra parameter.
        if let q = qrDataURL(ip.map { url + "&ip=" + $0 } ?? url) { d["qr"] = q }
        addTailnet(&d, url: url, key: k, lan: ip)   // away from home, when Tailscale runs (below)
        if let t = lastSeen { d["seen"] = t.timeIntervalSince1970 }
        // the iPhone app's signature (ios/renew.sh renews it): until when it opens
        let until = base("ios/.build/expires-at")
        if let s = try? String(contentsOf: until, encoding: .utf8), let t = Double(s.trimmingCharacters(in: .whitespacesAndNewlines)) {
            d["appUntil"] = t
        }
        return d
    }

    private func qrDataURL(_ text: String) -> String? {
        guard let f = CIFilter(name: "CIQRCodeGenerator") else { return nil }
        f.setValue(Data(text.utf8), forKey: "inputMessage")
        f.setValue("M", forKey: "inputCorrectionLevel")
        guard let img = f.outputImage?.transformed(by: CGAffineTransform(scaleX: 8, y: 8)) else { return nil }
        let rep = NSCIImageRep(ciImage: img)
        let ns = NSImage(size: rep.size)
        ns.addRepresentation(rep)
        guard let tiff = ns.tiffRepresentation, let bmp = NSBitmapImageRep(data: tiff),
              let png = bmp.representation(using: .png, properties: [:]) else { return nil }
        return "data:image/png;base64," + png.base64EncodedString()
    }

    // ----- HTTP -----

    /// What one connection may take before its key is checked: anyone on the Wi-Fi can
    /// connect, so a few connections at a time, a short wait for the head and a small head.
    static let maxConnections = 16
    /// Connections from one address that have not sent their head for `idleAfter` seconds:
    /// beyond this many, the oldest of them is closed. A page that loads opens several at
    /// once (so does `tailscale serve`, all from 127.0.0.1), and they get that moment.
    static let perPeerIdle = 4
    static let idleAfter: TimeInterval = 1
    static let headLimit = 16 * 1024
    static let headDeadline: TimeInterval = 10
    /// After the head, a body that stops arriving for this long is dropped.
    static let bodyIdle: TimeInterval = 30
    /// The largest body of a request that is not an upload.
    static let bodyLimit = 2_000_000
    /// An answer goes out in pieces of this size; each piece the phone takes gives it
    /// another `headDeadline` for the next, so a slow link still gets a big answer whole.
    static let sendChunk = 64 * 1024

    private struct Request {
        var method = "", path = "", query: [String: String] = [:], headers: [String: String] = [:], body = Data()
    }

    /// One connection, used only on `queue`.
    private final class Conn {
        let c: NWConnection
        let peer: String            // the other side's address, without its port
        let n: Int                  // the order of arrival
        let opened = DispatchTime.now()
        var closed = false
        var buf = Data()
        var hasHead = false         // its request head arrived (keyed or not, it is being answered)
        var head: Request?          // set once the head is complete and allowed a body
        var need = 0                // bytes of body it announced
        var timer: DispatchWorkItem?
        init(_ c: NWConnection, peer: String, n: Int) { self.c = c; self.peer = peer; self.n = n }
        var waiting: TimeInterval { Double(DispatchTime.now().uptimeNanoseconds - opened.uptimeNanoseconds) / 1e9 }
    }

    private var conns: [Conn] = []  // open, in the order they came; on `queue`
    private var arrivals = 0

    static func peer(of c: NWConnection) -> String {
        if case .hostPort(let h, _) = c.endpoint { return "\(h)" }
        return "\(c.endpoint)"
    }

    /// Anyone can open connections and send nothing: up to 16 such sockets from one device
    /// used to fill every place and keep the phone out. Now one address keeps at most four
    /// that are silent, and a full server makes room by closing the oldest connection that
    /// has not sent its head, so a request that comes with its head always gets in.
    private func accept(_ c: NWConnection) {
        let peer = Remote.peer(of: c)
        trimIdle(peer)
        if conns.count >= Remote.maxConnections {
            guard let old = conns.first(where: { !$0.hasHead && !$0.closed }) else { c.cancel(); return }
            close(old)
        }
        arrivals += 1
        let conn = Conn(c, peer: peer, n: arrivals)
        conns.append(conn)
        c.stateUpdateHandler = { [weak self] st in
            switch st {
            case .failed, .cancelled: self?.close(conn)
            default: break
            }
        }
        c.start(queue: queue)
        arm(conn, Remote.headDeadline)
        // once it has been silent for a moment, it counts against its address
        queue.asyncAfter(deadline: .now() + Remote.idleAfter + 0.05) { [weak self] in self?.trimIdle(peer) }
        read(conn)
    }

    /// Closes the oldest silent connections of one address beyond perPeerIdle.
    private func trimIdle(_ peer: String) {
        let idle = conns.filter { $0.peer == peer && !$0.hasHead && !$0.closed && $0.waiting >= Remote.idleAfter }
        for old in idle.dropLast(Remote.perPeerIdle) { close(old) }
    }

    private func close(_ conn: Conn) {
        guard !conn.closed else { return }
        conn.closed = true
        conn.timer?.cancel()
        conns.removeAll { $0 === conn }
        conn.c.cancel()
    }

    /// Closes the connection unless something moves it on within `seconds`.
    private func arm(_ conn: Conn, _ seconds: TimeInterval) {
        conn.timer?.cancel()
        let w = DispatchWorkItem { [weak self] in self?.close(conn) }
        conn.timer = w
        queue.asyncAfter(deadline: .now() + seconds, execute: w)
    }

    private static let headEnd = Data("\r\n\r\n".utf8)

    private func read(_ conn: Conn) {
        conn.c.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] data, _, done, err in
            guard let self = self else { conn.c.cancel(); return }
            if conn.closed { return }
            if let data = data { conn.buf.append(data) }
            if conn.head == nil {
                guard let end = conn.buf.range(of: Remote.headEnd) else {
                    if conn.buf.count > Remote.headLimit { self.reply(conn, 431, "text/plain", Data()); return }
                    if done || err != nil { self.close(conn); return }
                    self.read(conn)
                    return
                }
                conn.hasHead = true
                let headBytes = conn.buf.distance(from: conn.buf.startIndex, to: end.lowerBound)
                if headBytes > Remote.headLimit { self.reply(conn, 431, "text/plain", Data()); return }
                guard let r = Remote.parseHead(conn.buf[conn.buf.startIndex..<end.lowerBound]) else {
                    self.reply(conn, 400, "text/plain", Data()); return
                }
                conn.buf = Data(conn.buf[end.upperBound...])
                // Without the right key, or without a body to wait for, answer now: the
                // body of a request without the key is never read.
                guard r.method == "POST", self.same(r.headers["x-ct-key"], self.key) else { self.route(conn, r); return }
                var len = 0
                if let cl = r.headers["content-length"] {
                    guard let n = Int(cl), n >= 0 else { self.reply(conn, 400, "text/plain", Data()); return }
                    len = n
                }
                if len > (r.path == "/api/upload" ? Uploads.maxPhone : Remote.bodyLimit) {
                    self.reply(conn, 413, "text/plain", Data()); return
                }
                conn.head = r
                conn.need = len
            }
            guard var r = conn.head else { return }
            if conn.buf.count >= conn.need {
                r.body = conn.buf.prefix(conn.need)
                conn.buf = Data()
                self.route(conn, r)
                return
            }
            if done || err != nil { self.close(conn); return }
            self.arm(conn, Remote.bodyIdle)
            self.read(conn)
        }
    }

    /// The request line and the headers, or nil when they cannot be read.
    private static func parseHead(_ bytes: Data) -> Request? {
        guard let head = String(data: bytes, encoding: .utf8) else { return nil }
        var lines = head.components(separatedBy: "\r\n")
        let first = lines.removeFirst().split(separator: " ")
        guard first.count >= 2 else { return nil }
        var r = Request()
        r.method = String(first[0])
        let parts = first[1].split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        r.path = parts.first.map(String.init) ?? "/"
        if r.path.isEmpty { r.path = "/" }
        if parts.count > 1 {
            for kv in parts[1].split(separator: "&") {
                let p = kv.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
                guard let k = p.first, !k.isEmpty else { continue }
                let v = p.count > 1 ? String(p[1]) : ""
                r.query[String(k)] = v.removingPercentEncoding ?? v
            }
        }
        for l in lines {
            guard let i = l.firstIndex(of: ":") else { continue }
            r.headers[l[..<i].lowercased()] = l[l.index(after: i)...].trimmingCharacters(in: .whitespaces)
        }
        return r
    }

    private func cookieKey(_ r: Request) -> String? {
        for part in (r.headers["cookie"] ?? "").split(separator: ";") {
            let kv = part.trimmingCharacters(in: .whitespaces).split(separator: "=", maxSplits: 1)
            if kv.count == 2, kv[0] == "ct" { return String(kv[1]) }
        }
        return nil
    }

    /// Compares without stopping at the first different character.
    private func same(_ a: String?, _ b: String) -> Bool {
        guard let a = a else { return false }
        let x = Array(a.utf8), y = Array(b.utf8)
        guard x.count == y.count else { return false }
        var d: UInt8 = 0
        for i in 0..<x.count { d |= x[i] ^ y[i] }
        return d == 0
    }

    private static let files: [String: String] = [
        "/": "index.html", "/index.html": "index.html", "/app.js": "app.js", "/i18n.js": "i18n.js",
        "/style.css": "style.css", "/phone.css": "phone.css",
        "/icon-180.png": "icon-180.png", "/icon-512.png": "icon-512.png",
    ]

    private func route(_ c: Conn, _ r: Request) {
        let k = key
        let pageKey = same(r.query["k"], k) || same(cookieKey(r), k)
        let apiKey = same(r.headers["x-ct-key"], k)

        if r.path == "/ping" {
            guard r.method == "GET" else { reply(c, 404, "text/plain", Data()); return }
            reply(c, 200, "application/json", Remote.ping(nonce: r.query["n"], key: k)); return
        }
        if r.path.hasPrefix("/api/") {
            guard apiKey else { reply(c, 403, "text/plain", Data()); return }
            if r.method == "GET", r.path == "/api/poll" { poll(c, r); return }
            if r.method == "POST", r.path == "/api/msg" { msg(c, r); return }
            if r.method == "POST", r.path == "/api/upload" { upload(c, r); return }
            reply(c, 404, "text/plain", Data()); return
        }
        guard r.method == "GET", pageKey else {
            // A Home Screen icon from before "New key" opens with the old key in its address:
            // tell that phone what to do instead of showing a blank page. Without any key,
            // still nothing.
            if r.method == "GET", r.query["k"] != nil, r.path == "/" || r.path == "/index.html" {
                reply(c, 403, "text/html; charset=utf-8", Data(Remote.oldKeyPage.utf8)); return
            }
            reply(c, 403, "text/plain", Data()); return
        }
        if r.path == "/manifest.json" {
            let m: [String: Any] = [
                "name": "Claude Tasks", "short_name": "Claude Tasks", "start_url": "/?k=\(k)", "scope": "/",
                "display": "standalone", "background_color": "#1b1c22", "theme_color": "#1b1c22",
                "icons": [["src": "/icon-180.png?k=\(k)", "sizes": "180x180", "type": "image/png"],
                          ["src": "/icon-512.png?k=\(k)", "sizes": "512x512", "type": "image/png"]],
            ]
            let d = (try? JSONSerialization.data(withJSONObject: m)) ?? Data()
            reply(c, 200, "application/manifest+json", d); return
        }
        guard let name = Remote.files[r.path],
              var data = try? Data(contentsOf: base("ui/\(name)")) else { reply(c, 404, "text/plain", Data()); return }
        var extra: [String] = []
        if name == "index.html" {
            data = Data(phonePage(String(decoding: data, as: UTF8.self), k).utf8)
            // the page's own files come without the key in their address
            extra.append("Set-Cookie: ct=\(k); Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict")
        }
        let type = [".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
                    ".css": "text/css; charset=utf-8", ".png": "image/png"]
            .first { name.hasSuffix($0.key) }?.value ?? "application/octet-stream"
        reply(c, 200, type, data, extra)
    }

    static let oldKeyPage = """
    <!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Claude Tasks</title></head><body style="margin:0;padding:48px 24px;background:#17181c;color:#e8e8ec;
    font:17px/1.5 -apple-system,sans-serif"><h2 style="font-weight:600">This key no longer works</h2>
    <p>Open Settings in Claude Tasks on the Mac, scan the new QR code, and add the page to the Home Screen again.
    You can delete this icon.</p><p style="color:#a7a8ae">Цей ключ більше не діє. Відкрийте Налаштування Claude Tasks
    на Mac, відскануйте новий QR-код і знову додайте сторінку на початковий екран. Цю іконку можна видалити.</p>
    </body></html>
    """

    /// The window's page, with what Safari needs to put it on the Home Screen.
    private func phonePage(_ html: String, _ k: String) -> String {
        let tags = """
        <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
        <meta name="apple-mobile-web-app-capable" content="yes">
        <meta name="mobile-web-app-capable" content="yes">
        <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
        <meta name="apple-mobile-web-app-title" content="Claude Tasks">
        <meta name="theme-color" content="#1b1c22">
        <link rel="apple-touch-icon" href="/icon-180.png?k=\(k)">
        <link rel="manifest" href="/manifest.json?k=\(k)">
        <link rel="stylesheet" href="phone.css">
        """
        var h = html.replacingOccurrences(of: "<meta name=\"viewport\" content=\"width=device-width\">", with: "")
        h = h.replacingOccurrences(of: "</head>", with: tags + "\n</head>")
        return h
    }

    private func poll(_ c: Conn, _ r: Request) {
        let v = Int(r.query["v"] ?? "") ?? -1
        let e = Int(r.query["e"] ?? "") ?? -1
        lock.lock()
        let ver = stateVer, st = stateJSON, cur = seq
        // the first poll only learns where the events stand; it gets the board instead
        let evs = e < 0 ? [] : events.filter { $0.seq > e }
        lock.unlock()
        DispatchQueue.main.async { self.lastSeen = Date() }
        var out = "{\"v\":\(ver),\"e\":\(cur),\"state\":\(v == ver ? "null" : st),\"events\":["
        out += evs.map { "{\"fn\":\"\($0.fn)\",\"data\":\($0.json)}" }.joined(separator: ",")
        out += "]}"
        reply(c, 200, "application/json", Data(out.utf8))
    }

    private func msg(_ c: Conn, _ r: Request) {
        guard var body = (try? JSONSerialization.jsonObject(with: r.body)) as? [String: Any],
              let action = body["action"] as? String, Remote.allowed.contains(action)
        else { reply(c, 400, "application/json", Data("{\"ok\":false}".utf8)); return }
        if action == "saveSettings", let d = body["data"] as? [String: Any] {
            body["data"] = d.filter { Remote.phoneSettings.contains($0.key) && Remote.validSetting($0.key, $0.value) }
        }
        if action == "start" {
            // a task from the phone: what to run and where, nothing else (no environment)
            let t = body["task"] as? [String: Any] ?? [:]
            body = ["action": "start", "task": t.filter { Remote.phoneTaskKeys.contains($0.key) && $0.value is String }]
        }
        let b = body
        DispatchQueue.main.async { self.handle(b) }
        reply(c, 200, "application/json", Data("{\"ok\":true}".utf8))
    }

    /// A file from the "+" on a card: stored like one picked on the Mac, and its path goes
    /// back to the phone, which puts it into the message.
    private func upload(_ c: Conn, _ r: Request) {
        let fail = Data("{\"ok\":false}".utf8)
        if r.body.count > Uploads.maxPhone { reply(c, 413, "application/json", fail); return }
        guard !r.body.isEmpty, let path = Uploads.store(Data(r.body), name: r.query["name"] ?? "")
        else { reply(c, 400, "application/json", fail); return }
        let out: [String: Any] = ["ok": true, "path": path, "size": r.body.count]
        reply(c, 200, "application/json", (try? JSONSerialization.data(withJSONObject: out)) ?? fail)
    }

    /// Who answers here, asked without the key (the iPhone app asks before it opens the board,
    /// ios/Sources/Address.swift): {"app": "claude-tasks", "v": 1}. With n=<nonce> (16 to 128
    /// characters of A-Z a-z 0-9 - _) it adds "proof": HMAC-SHA256 of "claude-tasks ping " +
    /// nonce under the pairing key (its UTF-8 bytes), in base64url without padding. The phone
    /// checks it with its own key, so it learns that this is its Mac without sending the key.
    static func ping(nonce: String?, key: String) -> Data {
        var d: [String: Any] = ["app": Remote.appTag, "v": 1]
        if let n = nonce, (16...128).contains(n.count), n.unicodeScalars.allSatisfy({ nonceChars.contains($0) }) {
            d["proof"] = pingProof(nonce: n, key: key)
        }
        return (try? JSONSerialization.data(withJSONObject: d, options: [.sortedKeys])) ?? Data()
    }

    static func pingProof(nonce: String, key: String) -> String {
        let mac = HMAC<SHA256>.authenticationCode(for: Data(("claude-tasks ping " + nonce).utf8),
                                                  using: SymmetricKey(data: Data(key.utf8)))
        return Data(mac).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private static let nonceChars = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")

    /// Sent with every answer, the 403s too: the iPhone app tells this server from anything
    /// else at the same address (a proxy's 502, a captive portal) by it.
    static let appTag = "claude-tasks"

    private func reply(_ c: Conn, _ code: Int, _ type: String, _ body: Data, _ extra: [String] = []) {
        let text = [200: "OK", 400: "Bad Request", 403: "Forbidden", 404: "Not Found", 413: "Too Large",
                    431: "Request Header Fields Too Large"][code] ?? "Error"
        var head = "HTTP/1.1 \(code) \(text)\r\nContent-Type: \(type)\r\nContent-Length: \(body.count)\r\n"
        head += "Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\n"
        head += "X-CT-App: \(Remote.appTag)\r\nConnection: close\r\n"
        for h in extra { head += h + "\r\n" }
        head += "\r\n"
        var out = Data(head.utf8)
        out.append(body)
        c.hasHead = true        // being answered: never closed to make room
        send(c, out, from: 0)
    }

    /// Sends the answer piece by piece. A phone that stops reading keeps the connection
    /// only `headDeadline` longer; one that reads slowly (a big history over a weak link)
    /// gets that much again for every piece it takes, so its answer is never cut off.
    private func send(_ c: Conn, _ out: Data, from i: Int) {
        if c.closed { return }
        let end = min(i + Remote.sendChunk, out.count)
        arm(c, Remote.headDeadline)
        c.c.send(content: out.subdata(in: i..<end), completion: .contentProcessed { [weak self] err in
            guard let self = self else { return }
            self.queue.async {
                if err != nil || end >= out.count { self.close(c) } else { self.send(c, out, from: end) }
            }
        })
    }
}

// ----- away from home: Tailscale -----
//
// When Tailscale runs on the Mac, Settings shows a second QR code with the Mac's Tailscale
// address, http://100.x.y.z:8787/?k=KEY. The iPhone reaches it from anywhere while
// Tailscale is on there too. Plain HTTP is fine inside the tailnet: Tailscale already
// encrypts everything between the two devices. For HTTPS as well, run once on the Mac:
//
//     tailscale serve --bg --https=443 http://127.0.0.1:8787
//
// and an https://<mac>.<tailnet>.ts.net address appears under the code. Claude Tasks
// only reads Tailscale's state, never changes it. Both QR codes carry every address
// (ip=, local=, ts=, tsn=, tsh=), so one scan teaches the iPhone app every way to the Mac
// (ios/Sources/Pairing.swift).

extension Remote {
    /// Adds `tailnet` {host, ip, url, httpsUrl, qr} to the settings info and puts the
    /// Tailscale addresses into the home QR code too. Nothing when Tailscale is not running.
    func addTailnet(_ d: inout [String: Any], url home: String, key k: String, lan: String?) {
        let p = Int(port)
        guard let t = Tailnet.current(port: p) else { return }
        let away = "http://\(t.ip):\(p)/?k=\(k)"
        var out: [String: Any] = ["ip": t.ip, "url": away]
        if let h = t.host { out["host"] = h }
        if let u = t.httpsURL(key: k) { out["httpsUrl"] = u }
        if let q = qrDataURL(home + t.pairingParams(lan: lan, local: nil)) { d["qr"] = q }
        if let q = qrDataURL(away + t.pairingParams(lan: lan, local: hostName)) { out["qr"] = q }
        d["tailnet"] = out
    }
}

/// The Mac's place in the tailnet, read from the Tailscale CLI: the app's own
/// (/Applications/Tailscale.app), or `tailscale` on the PATH. CLAUDE_TASKS_TAILSCALE
/// names another one (tests use a fake that prints a sample); empty turns it off.
struct Tailnet: Equatable {
    let ip: String          // 100.x.y.z
    let host: String?       // <mac>.<tailnet>.ts.net
    let httpsPort: Int?     // where `tailscale serve` gives our port HTTPS, usually 443

    func httpsURL(key k: String) -> String? {
        guard let h = host, let s = httpsPort else { return nil }
        return "https://\(h)\(s == 443 ? "" : ":\(s)")/?k=\(k)"
    }

    /// The other ways to the Mac, added to a QR code's address for the iPhone app.
    func pairingParams(lan: String?, local: String?) -> String {
        var q = ""
        if let l = lan { q += "&ip=\(l)" }
        if let l = local, l.hasSuffix(".local") { q += "&local=\(l)" }
        q += "&ts=\(ip)"
        if let h = host {
            q += "&tsn=\(h)"
            if let s = httpsPort { q += "&tsh=\(s)" }
        }
        return q
    }

    // The settings screen asks every 3 seconds on the main thread: it gets what is known
    // at once, and the CLI runs in the background at most every 20 seconds.
    private static let lock = NSLock()
    private static var known: (port: Int, at: Date, value: Tailnet?)?
    private static var reading = false

    static func current(port: Int) -> Tailnet? {
        lock.lock()
        defer { lock.unlock() }
        let fresh = known.map { $0.port == port && Date().timeIntervalSince($0.at) < 20 } ?? false
        if !fresh && !reading {
            reading = true
            DispatchQueue.global(qos: .utility).async {
                let v = read(port: port)
                lock.lock()
                known = (port, Date(), v)
                reading = false
                lock.unlock()
            }
        }
        return known?.port == port ? known?.value : nil
    }

    static func read(port: Int, cli: String? = cliPath()) -> Tailnet? {
        guard let cli = cli, let status = run(cli, ["status", "--json"]) else { return nil }
        return parse(status: status, serve: run(cli, ["serve", "status", "--json"]), port: port)
    }

    static func cliPath(_ env: [String: String] = ProcessInfo.processInfo.environment) -> String? {
        let fm = FileManager.default
        if let o = env["CLAUDE_TASKS_TAILSCALE"] { return !o.isEmpty && fm.isExecutableFile(atPath: o) ? o : nil }
        let app = "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
        if fm.isExecutableFile(atPath: app) { return app }
        // an app started from the Finder has a short PATH: look where Homebrew puts it too
        let dirs = (env["PATH"] ?? "").split(separator: ":").map(String.init) + ["/opt/homebrew/bin", "/usr/local/bin"]
        return dirs.map { $0 + "/tailscale" }.first { fm.isExecutableFile(atPath: $0) }
    }

    /// The CLI's output, or nil when it fails or takes more than 3 seconds. The pipe is read
    /// here with a deadline and then closed: a CLI that exits while something it started
    /// still holds its output open (or one that hangs) costs 3 seconds, never a thread
    /// blocked for good in a read.
    static func run(_ exe: String, _ args: [String], timeout: TimeInterval = 3) -> Data? {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: exe)
        p.arguments = args
        let out = Pipe()
        p.standardOutput = out
        p.standardError = FileHandle.nullDevice
        p.standardInput = FileHandle.nullDevice
        do { try p.run() } catch { return nil }
        let fd = out.fileHandleForReading.fileDescriptor
        _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK)
        let end = Date().addingTimeInterval(timeout)
        var data = Data()
        var eof = false
        var quiet = 0           // waits in a row with nothing to read after the CLI ended
        var buf = [UInt8](repeating: 0, count: 65536)
        while !eof {
            let left = end.timeIntervalSinceNow
            if left <= 0 { break }
            // short waits, so an exit is noticed: once the CLI has exited, whatever still
            // holds the pipe gets a moment (quiet), not the whole 3 seconds
            let running = p.isRunning
            var pfd = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            let r = poll(&pfd, 1, Int32(max(1, min(left, 0.1) * 1000)))
            if r < 0 && errno == EINTR { continue }
            if r <= 0 {
                if running { quiet = 0; continue }
                quiet += 1
                if quiet >= 2 { break }
                continue
            }
            let n = Darwin.read(fd, &buf, buf.count)
            if n > 0 { data.append(contentsOf: buf[0..<n]) }
            else if n == 0 { eof = true }
            else if errno != EAGAIN && errno != EINTR { break }
        }
        try? out.fileHandleForReading.close()
        // after its last word the CLI gets a moment to exit; one still running is stopped
        let exitBy = Date().addingTimeInterval(eof ? max(end.timeIntervalSinceNow, 0.5) : 0)
        while p.isRunning && Date() < exitBy { usleep(10_000) }
        if p.isRunning {
            p.terminate()
            let stop = Date().addingTimeInterval(1)
            while p.isRunning && Date() < stop { usleep(10_000) }
            return nil
        }
        return p.terminationStatus == 0 && !data.isEmpty ? data : nil
    }

    /// From `tailscale status --json` (BackendState, Self.TailscaleIPs, Self.DNSName) and
    /// `tailscale serve status --json` (which HTTPS port proxies to 127.0.0.1:<port>).
    static func parse(status: Data, serve: Data?, port: Int) -> Tailnet? {
        guard let s = (try? JSONSerialization.jsonObject(with: status)) as? [String: Any],
              s["BackendState"] as? String == "Running", let me = s["Self"] as? [String: Any],
              let ip = (me["TailscaleIPs"] as? [String] ?? []).first(where: isTailnetIP) else { return nil }
        var name = (me["DNSName"] as? String ?? "").lowercased()
        if name.hasSuffix(".") { name.removeLast() }
        let host = isTsNet(name) ? name : nil
        return Tailnet(ip: ip, host: host, httpsPort: host.flatMap { servedPort(serve, host: $0, port: port) })
    }

    /// 100.64.0.0/10, written plainly.
    static func isTailnetIP(_ s: String) -> Bool {
        let n = s.split(separator: ".", omittingEmptySubsequences: false).map { Int($0) }
        guard n.count == 4, n.allSatisfy({ $0 != nil && (0...255).contains($0!) }) else { return false }
        return n[0] == 100 && (64...127).contains(n[1]!)
    }

    static func isTsNet(_ h: String) -> Bool {
        let labels = h.split(separator: ".", omittingEmptySubsequences: false)
        let ok = Set("abcdefghijklmnopqrstuvwxyz0123456789-")
        return labels.count >= 3 && h.hasSuffix(".ts.net")
            && labels.allSatisfy { (1...63).contains($0.count) && $0.allSatisfy { ok.contains($0) } }
    }

    /// The HTTPS port whose "/" proxies to our server, in the serve config or in a
    /// foreground `tailscale serve` session; 443 when there are several.
    static func servedPort(_ data: Data?, host: String, port: Int) -> Int? {
        guard let data = data, let cfg = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
        var configs = [cfg]
        if let fg = cfg["Foreground"] as? [String: Any] { configs += fg.values.compactMap { $0 as? [String: Any] } }
        let targets = ["127.0.0.1:\(port)", "localhost:\(port)", "[::1]:\(port)"]
        var found: [Int] = []
        for c in configs {
            let tcp = c["TCP"] as? [String: Any] ?? [:]
            for (hostPort, v) in c["Web"] as? [String: Any] ?? [:] {
                guard let i = hostPort.lastIndex(of: ":"), hostPort[..<i].lowercased() == host,
                      let sp = Int(hostPort[hostPort.index(after: i)...]),
                      (tcp[String(sp)] as? [String: Any])?["HTTPS"] as? Bool == true,
                      let root = ((v as? [String: Any])?["Handlers"] as? [String: Any])?["/"] as? [String: Any],
                      var proxy = root["Proxy"] as? String else { continue }
                if proxy.hasPrefix("http://") { proxy.removeFirst(7) }
                while proxy.hasSuffix("/") { proxy.removeLast() }
                if targets.contains(proxy) { found.append(sp) }
            }
        }
        return found.contains(443) ? 443 : found.min()
    }
}
