// Tests for where the iPhone app may connect (ios/Sources/Address.swift, Pairing.swift).
// Built and run on the Mac by ios/test.sh; no iPhone needed.

import Foundation

private var failures = 0
private var passed = 0

private func check(_ ok: Bool, _ what: String, line: Int = #line) {
    if ok { passed += 1 } else { failures += 1; print("FAIL line \(line): \(what)") }
}

private let key = "Ab3_-xY9Ab3_-xY9Ab3_-xY9Ab3_-xY9Ab3_-xY9Ab3"   // 43 characters, as the Mac makes them

private func parsed(_ s: String) -> Pairing? {
    if case .success(let p) = Pairing.parse(s) { return p }
    return nil
}

private func problem(_ s: String) -> Pairing.Problem? {
    if case .failure(let e) = Pairing.parse(s) { return e }
    return nil
}

private func origins(_ p: Pairing?) -> [String] { p?.origins.map { $0.string } ?? [] }

@main
enum PairingTests {
    static func main() {
        hosts()
        keys()
        parsing()
        hostileCodes()
        saved()
        navigation()
        bridgeOrigin()
        choosing()
        identifying()
        mainFrame()
        probing()
        print(failures == 0 ? "pairing: all \(passed) checks passed" : "pairing: \(failures) of \(passed + failures) checks FAILED")
        exit(failures == 0 ? 0 : 1)
    }

    // ----- contract C7: which hosts -----
    static func hosts() {
        let ok: [(String, HostKind)] = [
            ("Annas-MacBook-Air.local", .local), ("mac.local.", .local), ("a.b.local", .local),
            ("10.0.0.1", .lan), ("10.255.255.255", .lan), ("172.16.0.1", .lan), ("172.31.255.1", .lan),
            ("192.168.1.5", .lan), ("100.64.0.1", .tailnetIP), ("100.101.102.103", .tailnetIP),
            ("100.127.255.255", .tailnetIP), ("mac.tail1234.ts.net", .tailnetName), ("MAC.TAIL-1.TS.NET.", .tailnetName),
        ]
        for (h, k) in ok { check(Address.kind(ofHost: h) == k, "\(h) is \(k)") }
        let refused = [
            "example.com", "evil.local.example.com", "local", ".local", "localhost", "127.0.0.1", "8.8.8.8",
            "172.15.0.1", "172.32.0.1", "192.169.1.1", "100.63.255.255", "100.128.0.1", "169.254.1.1",
            "ts.net", "evil.ts.net.example.com", "ts.net.evil.com", "192.168.1.5.example.com",
            "0xC0.0xA8.1.5", "3232235781", "192.168.001.005", "192.168.1", "192.168.1.256", "1.2.3.4.5",
            "[fd7a:115c:a1e0::1]", "mac_book.local", "mac..local", "", "mac local", "évil.local",
            String(repeating: "a", count: 64) + ".local",
        ]
        for h in refused { check(Address.kind(ofHost: h) == nil, "\(h) refused") }
    }

    static func keys() {
        check(Address.isKey(key), "the Mac's key format")
        check(!Address.isKey(String(key.dropLast())), "42 characters refused")
        check(!Address.isKey(key + "A"), "44 characters refused")
        check(!Address.isKey(String(key.dropLast()) + "="), "padding refused")
        check(!Address.isKey(String(key.dropLast()) + "+"), "plain base64 refused")
        check(!Address.isKey(""), "empty refused")
    }

    // ----- the Mac's QR codes -----
    static func parsing() {
        // the home code of the first version still pairs
        let old = parsed("http://Annas-MacBook-Air.local:8787/?k=\(key)&ip=192.168.1.5")
        check(origins(old) == ["http://annas-macbook-air.local:8787", "http://192.168.1.5:8787"], "first version's code: \(origins(old))")
        check(old?.key == key, "key kept")

        // the home code with Tailscale: every way, in the order the phone tries them
        let home = parsed("http://mac.local:8787/?k=\(key)&ip=192.168.1.5&ts=100.101.102.103&tsn=mac.tail1234.ts.net")
        check(origins(home) == ["http://mac.tail1234.ts.net:8787", "http://100.101.102.103:8787",
                                "http://mac.local:8787", "http://192.168.1.5:8787"], "home code with Tailscale: \(origins(home))")

        // the away code, with HTTPS from tailscale serve
        let away = parsed("http://100.101.102.103:8787/?k=\(key)&ip=192.168.1.5&local=mac.local&ts=100.101.102.103&tsn=mac.tail1234.ts.net&tsh=443")
        check(origins(away) == ["https://mac.tail1234.ts.net", "http://100.101.102.103:8787",
                                "http://mac.local:8787", "http://192.168.1.5:8787"], "away code: \(origins(away))")
        check(away?.origins.first?.page(key: key)?.absoluteString == "https://mac.tail1234.ts.net/?k=\(key)", "https page address")
        check(away?.origins[1].page(key: key)?.absoluteString == "http://100.101.102.103:8787/?k=\(key)", "http page address")

        // a *.ts.net name is only an extra: alone (a pasted https address) it is refused,
        // since a public Tailscale Funnel host is a *.ts.net name too
        check(problem("  https://mac.tail1234.ts.net/?k=\(key)\n") == .nameOnly, "pasted https address alone refused")
        check(problem("http://mac.tail1234.ts.net:8787/?k=\(key)&ip=192.168.1.5") == .nameOnly, "ts.net main with extras refused")

        // an extra that breaks the rules is left out, the rest pairs
        let mixed = parsed("http://mac.local:8787/?k=\(key)&ip=8.8.8.8&ts=192.168.1.9&tsn=evil.com&local=evil.com")
        check(origins(mixed) == ["http://mac.local:8787"], "bad extras dropped: \(origins(mixed))")

        // remembered address first, then the usual order
        if let h = home {
            let local = h.origins[2]
            check(h.ordered(first: local).map { $0.string } == ["http://mac.local:8787", "http://mac.tail1234.ts.net:8787",
                                                                "http://100.101.102.103:8787", "http://192.168.1.5:8787"], "last working first")
            check(h.ordered(first: Origin(string: "http://10.0.0.9:8787")) == h.origins, "unknown last ignored")
            check(h.ordered(first: nil) == h.origins, "no last")
        }
    }

    // ----- bug 8: a hostile QR code -----
    static func hostileCodes() {
        let notAllowed = [
            "http://evil.example.com:8787/?k=\(key)",
            "https://evil.example.com/?k=\(key)",
            "http://8.8.8.8:8787/?k=\(key)",
            "http://localhost:8787/?k=\(key)",
            "https://mac.local:8787/?k=\(key)",            // https only for *.ts.net
            "https://192.168.1.5:8787/?k=\(key)",
            "ftp://mac.local/?k=\(key)",
            "javascript:alert(1)//?k=\(key)",
            "http://mac.local@evil.example.com:8787/?k=\(key)",
            "http://user:pw@mac.local:8787/?k=\(key)",
            "http://evil.example.com%2F.local:8787/?k=\(key)",
            "http://evil.example.com#.local:8787/?k=\(key)",
            "http://0xC0.0xA8.1.5:8787/?k=\(key)",
            "http://[fd7a:115c:a1e0::1]:8787/?k=\(key)",
            "http://mac.local:0/?k=\(key)",
        ]
        for s in notAllowed { check(parsed(s) == nil, "refused: \(s) → \(origins(parsed(s)))") }
        check(problem("http://evil.example.com:8787/?k=\(key)") == .notAllowed, "says why: outside the home network")
        // finding 5: a public Tailscale Funnel host is a *.ts.net name too
        check(problem("https://evil-funnel.tail9999.ts.net/?k=\(key)") == .nameOnly, "a ts.net name as the main address")
        let funnel = parsed("http://192.168.1.77:8787/?k=\(key)&tsn=evil-funnel.tail9999.ts.net&tsh=443")
        check(origins(funnel) == ["https://evil-funnel.tail9999.ts.net", "http://192.168.1.77:8787"],
              "a hostile code with a Funnel name pairs, but the name waits for the main address: \(origins(funnel))")
        let notOurs = [
            "http://mac.local:8787/", "http://mac.local:8787/?k=short", "http://mac.local:8787/?k=\(key)A",
            "http://mac.local:8787/?key=\(key)", "WIFI:S:home;T:WPA;P:secret;;", "", "hello",
        ]
        for s in notOurs { check(problem(s) == .notOurs, "not ours: \(s) → \(String(describing: problem(s)))") }
    }

    // ----- kept between launches -----
    static func saved() {
        // saved by the first version: base and ip in the settings
        let old = Pairing.restore(origins: nil, base: "http://Mac.local:8787", ip: "192.168.1.5", key: key)
        check(origins(old) == ["http://mac.local:8787", "http://192.168.1.5:8787"], "first version's saved pairing: \(origins(old))")
        // paired with a hostile code before the rules: scan again
        check(Pairing.restore(origins: nil, base: "http://evil.example.com:8787", ip: nil, key: key) == nil, "hostile saved base dropped")
        check(Pairing.restore(origins: nil, base: "http://mac.local:8787", ip: "8.8.8.8", key: key).map(origins) == ["http://mac.local:8787"], "hostile saved ip dropped")
        check(Pairing.restore(origins: ["http://mac.local:8787"], base: nil, ip: nil, key: "short") == nil, "bad saved key")
        check(Pairing.restore(origins: ["http://mac.local:8787"], base: nil, ip: nil, key: nil) == nil, "no key")
        check(Pairing.restore(origins: ["https://mac.tail1.ts.net", "http://mac.tail1.ts.net:8787"], base: nil, ip: nil, key: key) == nil,
              "a saved ts.net name alone: scan again")
        let new = Pairing.restore(origins: ["http://192.168.1.5:8787", "https://evil.example.com", "https://mac.tail1.ts.net",
                                            "http://mac.local:8787"], base: nil, ip: nil, key: key)
        check(origins(new) == ["https://mac.tail1.ts.net", "http://mac.local:8787", "http://192.168.1.5:8787"], "saved list filtered and ordered: \(origins(new))")
        if let p = parsed("http://mac.local:8787/?k=\(key)&ip=192.168.1.5&ts=100.64.0.7&tsn=m.t.ts.net&tsh=8443") {
            let back = Pairing.restore(origins: p.origins.map { $0.string }, base: nil, ip: nil, key: key)
            check(back.map(origins) == origins(p), "saved and restored the same: \(origins(back))")
            check(origins(p).first == "https://m.t.ts.net:8443", "https on another port")
        }
    }

    // ----- bug 8: what the web view may load -----
    static func navigation() {
        guard let p = parsed("http://Mac.local:8787/?k=\(key)&ip=192.168.1.5&ts=100.101.102.103") else { return check(false, "pairing") }
        let cases: [(String, Bool, NavigationDecision)] = [
            ("http://mac.local:8787/?k=\(key)", true, .allow),
            ("http://MAC.LOCAL:8787/app.js", true, .allow),
            ("http://192.168.1.5:8787/", true, .allow),
            ("http://100.101.102.103:8787/", true, .allow),
            ("http://mac.local:8788/", true, .openOutside),       // another port is another site
            ("http://mac.local/", true, .openOutside),
            ("https://mac.local:8787/", true, .openOutside),     // not the paired scheme: a site like any other
            ("http://192.168.1.6:8787/", true, .openOutside),
            ("https://example.com/page", true, .openOutside),
            ("mailto:a@b.c", true, .openOutside),
            ("https://example.com/", false, .cancel),            // a frame never opens Safari
            ("http://mac.local:8787/x", false, .allow),
            ("about:blank", false, .allow),
            ("about:blank", true, .cancel),                       // the board is never replaced
            ("javascript:alert(1)", true, .cancel),
            ("data:text/html,<b>x</b>", true, .cancel),
            ("file:///etc/passwd", true, .cancel),
            ("tel:123", true, .cancel),
            ("facetime:someone", true, .cancel),
            ("blob:http://mac.local:8787/x", true, .cancel),
        ]
        for (u, main, want) in cases {
            check(p.navigation(to: URL(string: u), mainFrame: main) == want, "\(u) main=\(main) → \(want), got \(p.navigation(to: URL(string: u), mainFrame: main))")
        }
        check(p.navigation(to: nil, mainFrame: true) == .cancel, "no address")
    }

    // ----- bug 8: who may use the phone's bridge -----
    static func bridgeOrigin() {
        guard let p = parsed("http://mac.local:8787/?k=\(key)&ip=192.168.1.5&tsn=mac.t.ts.net&tsh=443") else { return check(false, "pairing") }
        check(p.isMac(scheme: "http", host: "mac.local", webKitPort: 8787), "the Mac")
        check(p.isMac(scheme: "http", host: "192.168.1.5", webKitPort: 8787), "the Mac by number")
        check(p.isMac(scheme: "https", host: "mac.t.ts.net", webKitPort: 0), "https, usual port given as 0")
        check(p.isMac(scheme: "https", host: "mac.t.ts.net", webKitPort: 443), "https, port 443")
        check(!p.isMac(scheme: "http", host: "mac.t.ts.net", webKitPort: 0), "http on the ts.net name was not paired")
        check(!p.isMac(scheme: "http", host: "mac.local", webKitPort: 8788), "another port")
        check(!p.isMac(scheme: "https", host: "evil.example.com", webKitPort: 0), "another site")
        check(!p.isMac(scheme: "", host: "", webKitPort: 0), "opaque origin (data:, sandboxed frame)")
        check(!p.isMac(scheme: "file", host: "", webKitPort: 0), "file")
    }

    // ----- away from home: which address wins -----
    static func choosing() {
        let M = Ping.mac, O = Ping.otherKey, N = Ping.notMac
        let lan: [HostKind] = [.local, .lan, .lan, .lan]
        check(Reach.choose([], kinds: []) == .none, "nothing to ask")
        check(Reach.choose([nil, nil], kinds: lan) == .wait, "all waiting")
        check(Reach.choose([M, nil], kinds: lan) == .use(0), "preferred answered")
        check(Reach.choose([nil, M], kinds: lan) == .wait, "a later one waits for the preferred")
        check(Reach.choose([N, M], kinds: lan) == .use(1), "preferred failed")
        check(Reach.choose([N, N, nil, M], kinds: lan) == .wait, "still waiting for the third")
        check(Reach.choose([N, N, N, M], kinds: lan) == .use(3), "the last one")
        check(Reach.choose([N, N], kinds: lan) == .none, "none answered")
        check(Reach.choose([O, M], kinds: lan) == .use(1), "another key is not the Mac")
        check(Reach.choose([O, O], kinds: lan) == .none, "only other keys")

        // finding 5: a *.ts.net name proves itself next to a main address first
        let ts: [HostKind] = [.tailnetName, .tailnetIP, .local]
        check(Reach.choose([M, N, N], kinds: ts) == .none, "hostile code: only the Funnel name answers with the key")
        check(Reach.choose([M, nil, nil], kinds: ts) == .wait, "the name waits for a main address")
        check(Reach.choose([M, nil, M], kinds: ts) == .use(0), "a main address proved it: the name wins")
        check(Reach.choose([M, M, nil], kinds: ts) == .use(0), "the Tailscale address proved it")
        check(Reach.choose([M, N, N], kinds: ts, trusted: [true, false, false]) == .use(0), "trusted from before: away on its own")
        check(Reach.choose([N, M, nil], kinds: ts) == .use(1), "name silent: the Tailscale address")
        check(Reach.choose([M, O, N], kinds: ts) == .none, "a main address with another key proves nothing")
        check(Reach.confirmed([M, M, nil], kinds: ts) == [0], "confirmed next to the Tailscale address")
        check(Reach.confirmed([M, N, N], kinds: ts) == [], "not confirmed alone")
        check(Reach.confirmed([M, O, N], kinds: ts) == [], "not confirmed by another key")
    }

    // ----- finding 4: who answers (GET /ping, app/remote.swift Remote.ping) -----
    static func identifying() {
        let nonce = "nonce-0123456789abcdef"
        // the same value as Python's hmac (tests/test_app.py checks the Mac against it too)
        check(Identify.proof(key: key, nonce: nonce) == "qeaaI8boP3540X6IJH7JBzR4M8T1byIkMHZuoK8xIrA", "proof vector")
        let n = Identify.nonce()
        check(n.count == 22 && n != Identify.nonce(), "nonce: 22 characters, new each time")
        let base = URL(string: "http://mac.local:8787")!
        check(Identify.url(base, nonce: nonce)?.absoluteString == "http://mac.local:8787/ping?n=\(nonce)", "ping address")
        func resp(_ code: Int, _ headers: [String: String]) -> HTTPURLResponse {
            HTTPURLResponse(url: base, statusCode: code, httpVersion: "HTTP/1.1", headerFields: headers)!
        }
        func body(_ d: [String: Any]) -> Data { try! JSONSerialization.data(withJSONObject: d) }
        let tag = ["X-CT-App": "claude-tasks"]
        let good = body(["app": "claude-tasks", "v": 1, "proof": Identify.proof(key: key, nonce: nonce)])
        func judge(_ r: URLResponse?, _ b: Data?) -> Ping { Identify.judge(r, b, key: key, nonce: nonce) }
        check(judge(resp(200, tag), good) == .mac, "the Mac with this key")
        check(judge(resp(200, ["x-ct-app": "claude-tasks"]), good) == .mac, "header in any case")
        check(judge(resp(200, tag), body(["app": "claude-tasks", "v": 1, "proof": Identify.proof(key: "x" + key.dropFirst(), nonce: nonce)])) == .otherKey, "another key")
        check(judge(resp(200, tag), body(["app": "claude-tasks", "v": 1])) == .otherKey, "no proof")
        check(judge(resp(200, [:]), good) == .notMac, "no header: a page that copies the body")
        check(judge(resp(200, tag), body(["app": "other"])) == .notMac, "another app")
        check(judge(resp(200, tag), Data("<html>".utf8)) == .notMac, "not JSON")
        check(judge(resp(403, tag), good) == .notMac, "403 is no answer to /ping")
        check(judge(resp(502, [:]), Data("Bad Gateway".utf8)) == .notMac, "Tailscale serve with the Mac app off")
        check(judge(resp(302, ["Location": "http://portal/"]), nil) == .notMac, "a captive portal's redirect")
        check(judge(nil, nil) == .notMac, "no answer")
    }

    // ----- findings 4 and 7: what the board shows -----
    static func mainFrame() {
        let u = URL(string: "http://mac.local:8787/")!
        func r(_ code: Int, mac: Bool) -> HTTPURLResponse {
            HTTPURLResponse(url: u, statusCode: code, httpVersion: "HTTP/1.1", headerFields: mac ? ["X-CT-App": "claude-tasks"] : [:])!
        }
        check(BoardRules.mainFrame(r(200, mac: true)) == nil, "the Mac's page")
        check(BoardRules.mainFrame(r(403, mac: true)) == .askAgain, "the Mac's 403: ask again before saying the key is bad")
        check(BoardRules.mainFrame(r(403, mac: false)) == .unreachable, "someone else's 403 is not a bad key")
        check(BoardRules.mainFrame(r(502, mac: false)) == .unreachable, "Tailscale serve's 502")
        check(BoardRules.mainFrame(r(200, mac: false)) == .unreachable, "a captive portal's page")
        check(BoardRules.mainFrame(r(302, mac: false)) == .unreachable, "a redirect")
        check(BoardRules.mainFrame(r(500, mac: true)) == .unreachable, "the Mac's own error")
        check(BoardRules.mainFrame(r(404, mac: true)) == .unreachable, "the Mac's 404")
    }

    // ----- the probe against real sockets -----
    static func probing() {
        let mac = TinyServer(.mac(key))                 // the paired Mac
        let renewed = TinyServer(.mac("N" + key.dropFirst()))   // the Mac after "New key"
        let proxy = TinyServer(.status(502))            // tailscale serve, the Mac app off
        let other = TinyServer(.status(403))            // a server that is not the Mac
        let portal = TinyServer(.redirect(mac.port))    // a captive portal: to the Mac, even
        let silent = TinyServer(.silent)                // accepts, never answers
        let refused = TinyServer.closedPort()
        func u(_ p: Int) -> URL? { URL(string: "http://127.0.0.1:\(p)") }
        let lan: [HostKind] = [.lan, .lan]
        check(run([u(refused), u(mac.port)], lan).0 == 1, "refused, then the Mac")
        check(run([u(mac.port), u(refused)], lan).0 == 0, "the Mac first")
        check(run([u(refused), u(refused)], lan).0 == nil, "nothing answers")
        check(run([nil, u(mac.port)], lan).0 == 1, "an address that cannot be asked")
        check(run([], []).0 == nil, "nothing to ask")
        let t0 = Date()
        check(run([u(silent.port), u(mac.port)], lan, timeout: 1.5).0 == 1, "the preferred one is silent: wait for it, then the Mac")
        check(Date().timeIntervalSince(t0) >= 1.2, "waited for the preferred one")
        // finding 4: only the Mac's own answer counts
        let (i, said) = run([u(proxy.port), u(other.port), u(portal.port), u(renewed.port)], [.lan, .lan, .lan, .lan])
        check(i == nil, "a 502, a 403, a redirect and another key: none of them is the Mac")
        check(said == [.notMac, .notMac, .notMac, .otherKey], "what each said: \(said)")
        let before = mac.requests.count
        _ = run([u(portal.port)], [.lan])
        check(mac.requests.count == before, "the redirect was not followed")
        // finding 5: a name proves itself next to a main address
        check(run([u(mac.port), u(refused)], [.tailnetName, .local]).0 == nil, "a name alone is not used")
        check(run([u(mac.port), u(mac.port)], [.tailnetName, .local]).0 == 0, "a name next to the proved main address")
        let all = [mac, renewed, proxy, other, portal, silent].flatMap { $0.requests }
        check(!all.isEmpty && all.allSatisfy { !$0.contains(key) && $0.hasPrefix("GET /ping?n=") }, "the probe only asks /ping, never sends the key")
    }

    static func run(_ urls: [URL?], _ kinds: [HostKind], timeout: TimeInterval = 3) -> (Int?, [Ping?]) {
        var out: (Int?, [Ping?])?
        let p = Probe(key: key, timeout: timeout)
        p.run(urls, kinds: kinds) { out = ($0, $1) }
        let end = Date().addingTimeInterval(timeout + 3)
        while out == nil && Date() < end { RunLoop.main.run(until: Date().addingTimeInterval(0.02)) }
        if out == nil { check(false, "probe never answered") }
        return out ?? (nil, [])
    }
}

/// A listening socket on 127.0.0.1 that answers every request one way: as the Mac with a
/// key (GET /ping with the header and the proof), with a bare status, with a redirect to
/// another port, or not at all. It keeps the request lines it got.
final class TinyServer {
    enum Kind { case mac(String), status(Int), redirect(Int), silent }
    let port: Int
    private let lock = NSLock()
    private var got: [String] = []
    private var held: [Int32] = []
    var requests: [String] { lock.lock(); defer { lock.unlock() }; return got }
    func hits(path: String) -> Int { requests.filter { $0.hasPrefix("GET \(path)") }.count }

    init(_ kind: Kind) {
        let (s, p) = TinyServer.listen()
        port = p
        Thread.detachNewThread { [self] in
            while true {
                let c = accept(s, nil, nil)
                if c < 0 { continue }
                if case .silent = kind { held.append(c); continue }   // keep it open, answer nothing
                var buf = [UInt8](repeating: 0, count: 4096)
                let n = read(c, &buf, buf.count)
                let line = n > 0 ? String(decoding: buf[0..<n], as: UTF8.self).components(separatedBy: "\r\n")[0] : ""
                lock.lock(); got.append(line); lock.unlock()
                var r: String
                switch kind {
                case .mac(let k):
                    let nonce = line.components(separatedBy: "n=").dropFirst().first?.components(separatedBy: " ").first ?? ""
                    let b = line.hasPrefix("GET /ping")
                        ? "{\"app\":\"claude-tasks\",\"v\":1,\"proof\":\"\(Identify.proof(key: k, nonce: nonce))\"}" : ""
                    r = "HTTP/1.1 \(b.isEmpty ? "403 Forbidden" : "200 OK")\r\nX-CT-App: claude-tasks\r\nContent-Length: \(b.utf8.count)\r\n"
                    r += "Connection: close\r\n\r\n" + b
                case .status(let code):
                    r = "HTTP/1.1 \(code) X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                case .redirect(let to):
                    r = "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:\(to)/ping?n=x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                case .silent: r = ""
                }
                _ = r.withCString { write(c, $0, strlen($0)) }
                close(c)
            }
        }
    }

    static func listen() -> (Int32, Int) {
        let s = socket(AF_INET, SOCK_STREAM, 0)
        var a = sockaddr_in()
        a.sin_family = sa_family_t(AF_INET)
        a.sin_addr.s_addr = inet_addr("127.0.0.1")
        a.sin_port = 0
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        _ = withUnsafePointer(to: &a) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(s, $0, len) } }
        Darwin.listen(s, 16)
        _ = withUnsafeMutablePointer(to: &a) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(s, $0, &len) } }
        return (s, Int(UInt16(bigEndian: a.sin_port)))
    }

    /// A port nobody listens on: bound, then closed.
    static func closedPort() -> Int {
        let (s, p) = listen()
        close(s)
        return p
    }
}
