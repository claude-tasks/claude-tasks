// Tests for the Mac's side of reaching the iPhone away from home: the Tailnet part of
// app/remote.swift, which ios/test.sh cuts out of that file and builds with these tests
// and the phone's own rules (ios/Sources/Address.swift, Pairing.swift). The Tailscale
// CLI is the fake next to this file (CLAUDE_TASKS_TAILSCALE).

import Foundation

private var failures = 0
private var passed = 0

private func check(_ ok: Bool, _ what: String, line: Int = #line) {
    if ok { passed += 1 } else { failures += 1; print("FAIL line \(line): \(what)") }
}

private let key = "Ab3_-xY9Ab3_-xY9Ab3_-xY9Ab3_-xY9Ab3_-xY9Ab3"

private func status(_ state: String = "Running", ips: [String] = ["fd7a:115c:a1e0::1", "100.101.102.103"],
                    dns: String = "Mac.tail1234.ts.net.") -> Data {
    let d: [String: Any] = ["BackendState": state, "Self": ["DNSName": dns, "TailscaleIPs": ips, "Online": true]]
    return try! JSONSerialization.data(withJSONObject: d)
}

private func serve(_ web: [String: String], tcp: [String: [String: Bool]] = ["443": ["HTTPS": true]]) -> Data {
    let w = web.mapValues { ["Handlers": ["/": ["Proxy": $0]]] }
    return try! JSONSerialization.data(withJSONObject: ["TCP": tcp, "Web": w])
}

@main
enum TailnetTests {
    static func main() {
        parsing()
        serving()
        cli()
        addresses()
        print(failures == 0 ? "tailnet: all \(passed) checks passed" : "tailnet: \(failures) of \(passed + failures) checks FAILED")
        exit(failures == 0 ? 0 : 1)
    }

    static func parsing() {
        let t = Tailnet.parse(status: status(), serve: nil, port: 8787)
        check(t == Tailnet(ip: "100.101.102.103", host: "mac.tail1234.ts.net", httpsPort: nil), "running: \(String(describing: t))")
        check(Tailnet.parse(status: status("Stopped"), serve: nil, port: 8787) == nil, "stopped")
        check(Tailnet.parse(status: status("NeedsLogin"), serve: nil, port: 8787) == nil, "logged out")
        check(Tailnet.parse(status: status(ips: ["fd7a:115c:a1e0::1"]), serve: nil, port: 8787) == nil, "no IPv4")
        check(Tailnet.parse(status: status(ips: ["8.8.8.8"]), serve: nil, port: 8787) == nil, "not a Tailscale address")
        check(Tailnet.parse(status: status(dns: ""), serve: nil, port: 8787) == Tailnet(ip: "100.101.102.103", host: nil, httpsPort: nil), "no MagicDNS name")
        check(Tailnet.parse(status: status(dns: "mac.example.com."), serve: nil, port: 8787)?.host == nil, "a name outside ts.net is left out")
        check(Tailnet.parse(status: Data("not json".utf8), serve: nil, port: 8787) == nil, "garbage")
        check(Tailnet.parse(status: Data("{}".utf8), serve: nil, port: 8787) == nil, "empty")
        for ip in ["100.64.0.0", "100.127.255.255"] { check(Tailnet.isTailnetIP(ip), ip) }
        for ip in ["100.63.0.1", "100.128.0.1", "10.0.0.1", "100.64.0", "100.64.0.256", "x"] { check(!Tailnet.isTailnetIP(ip), ip) }
    }

    static func serving() {
        let h = "mac.tail1234.ts.net"
        func port(_ d: Data?) -> Int? { Tailnet.servedPort(d, host: h, port: 8787) }
        check(port(serve(["mac.tail1234.ts.net:443": "http://127.0.0.1:8787"])) == 443, "served on 443")
        check(port(serve(["MAC.tail1234.ts.net:443": "http://localhost:8787/"])) == 443, "localhost, any case")
        check(port(serve(["mac.tail1234.ts.net:8443": "http://127.0.0.1:8787"], tcp: ["8443": ["HTTPS": true]])) == 8443, "another HTTPS port")
        check(port(serve(["mac.tail1234.ts.net:443": "http://127.0.0.1:3000"])) == nil, "serves something else")
        check(port(serve(["mac.tail1234.ts.net:80": "http://127.0.0.1:8787"], tcp: ["80": ["HTTP": true]])) == nil, "plain HTTP serve is not HTTPS")
        check(port(serve(["other.tail1234.ts.net:443": "http://127.0.0.1:8787"])) == nil, "another host")
        check(port(Data("{}".utf8)) == nil, "nothing served")
        check(port(nil) == nil, "no answer")
        let sub = try! JSONSerialization.data(withJSONObject: [
            "TCP": ["443": ["HTTPS": true]],
            "Web": ["mac.tail1234.ts.net:443": ["Handlers": ["/ct": ["Proxy": "http://127.0.0.1:8787"]]]]])
        check(port(sub) == nil, "mounted under a path: the page's /api addresses would miss it")
        let fg = try! JSONSerialization.data(withJSONObject: ["Foreground": ["session1": [
            "TCP": ["443": ["HTTPS": true]],
            "Web": ["mac.tail1234.ts.net:443": ["Handlers": ["/": ["Proxy": "http://127.0.0.1:8787"]]]]]]])
        check(port(fg) == 443, "a foreground tailscale serve")
        let t = Tailnet(ip: "100.101.102.103", host: h, httpsPort: 443)
        check(t.httpsURL(key: key) == "https://mac.tail1234.ts.net/?k=\(key)", "https address")
        check(Tailnet(ip: "100.101.102.103", host: h, httpsPort: 8443).httpsURL(key: key) == "https://mac.tail1234.ts.net:8443/?k=\(key)", "https on 8443")
        check(Tailnet(ip: "100.101.102.103", host: h, httpsPort: nil).httpsURL(key: key) == nil, "no https without serve")
    }

    static func cli() {
        let env = ProcessInfo.processInfo.environment
        guard let fake = env["CLAUDE_TASKS_TAILSCALE"] else { return check(false, "run through ios/test.sh") }
        check(Tailnet.cliPath(env) == fake, "the override")
        check(Tailnet.cliPath(["CLAUDE_TASKS_TAILSCALE": ""]) == nil, "empty override turns it off")
        check(Tailnet.cliPath(["CLAUDE_TASKS_TAILSCALE": "/nonexistent/tailscale"]) == nil, "missing override")

        func read(_ mode: String) -> Tailnet? {
            setenv("FAKE_TAILSCALE", mode, 1)
            defer { unsetenv("FAKE_TAILSCALE") }
            return Tailnet.read(port: 8787, cli: fake)
        }
        check(read("running") == Tailnet(ip: "100.101.102.103", host: "mac.tail1234.ts.net", httpsPort: nil), "fake running")
        check(read("serve") == Tailnet(ip: "100.101.102.103", host: "mac.tail1234.ts.net", httpsPort: 443), "fake serving HTTPS")
        check(read("stopped") == nil, "fake stopped")
        check(read("fail") == nil, "fake CLI fails")
        let t0 = Date()
        check(read("slow") == nil, "a CLI that hangs is given up on")
        check(Date().timeIntervalSince(t0) < 5.5, "within about 3 seconds: \(Date().timeIntervalSince(t0))")

        // finding 10: the CLI exits, but something it started keeps its output open; the
        // read used to wait for that, on a thread that stayed blocked
        func openFiles() -> Int { (try? FileManager.default.contentsOfDirectory(atPath: "/dev/fd").count) ?? -1 }
        let files = openFiles()
        let t1 = Date()
        check(read("orphan") == Tailnet(ip: "100.101.102.103", host: "mac.tail1234.ts.net", httpsPort: nil),
              "a CLI that leaves its output open behind it still answers")
        check(Date().timeIntervalSince(t1) < 2, "without waiting for what it left behind: \(Date().timeIntervalSince(t1))")
        check(openFiles() == files, "nothing is left reading its output: \(files) -> \(openFiles())")

        // the settings screen never waits: nothing at first, the answer a moment later
        let first = Tailnet.current(port: 8787)
        var later: Tailnet?
        let end = Date().addingTimeInterval(5)
        while later == nil && Date() < end { Thread.sleep(forTimeInterval: 0.05); later = Tailnet.current(port: 8787) }
        check(first == nil, "first ask returns at once")
        check(later?.ip == "100.101.102.103", "then the cached answer")
    }

    /// What the Mac puts in the QR codes is what the phone pairs with, in its order.
    static func addresses() {
        let t = Tailnet(ip: "100.101.102.103", host: "mac.tail1234.ts.net", httpsPort: 443)
        let home = "http://Mac.local:8787/?k=\(key)" + t.pairingParams(lan: "192.168.1.5", local: nil)
        let away = "http://100.101.102.103:8787/?k=\(key)" + t.pairingParams(lan: "192.168.1.5", local: "Mac.local")
        check(home.hasSuffix("&ip=192.168.1.5&ts=100.101.102.103&tsn=mac.tail1234.ts.net&tsh=443"), home)
        let want = ["https://mac.tail1234.ts.net", "http://100.101.102.103:8787", "http://mac.local:8787", "http://192.168.1.5:8787"]
        for code in [home, away] {
            if case .success(let p) = Pairing.parse(code) {
                check(p.origins.map { $0.string } == want, "phone reads \(code) as \(p.origins)")
            } else { check(false, "phone refuses \(code)") }
        }
        let plain = Tailnet(ip: "100.101.102.103", host: "mac.tail1234.ts.net", httpsPort: nil)
        if case .success(let p) = Pairing.parse("http://Mac.local:8787/?k=\(key)" + plain.pairingParams(lan: nil, local: nil)) {
            check(p.origins.map { $0.string } == ["http://mac.tail1234.ts.net:8787", "http://100.101.102.103:8787", "http://mac.local:8787"],
                  "without serve: \(p.origins)")
        } else { check(false, "phone refuses the plain code") }
        check(t.pairingParams(lan: nil, local: "localhost").contains("local=") == false, "no .local name, no local=")
    }
}
