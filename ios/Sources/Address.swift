import CryptoKit
import Foundation

// Where the phone may look for the Mac. A QR code, a pasted address or a saved one is
// used only when it points to one of these (contract C7):
//   - a .local name (the Mac's Bonjour name on the home Wi-Fi),
//   - a private IPv4 address: 10/8, 172.16/12, 192.168/16,
//   - a Tailscale address, 100.64.0.0/10, or a *.ts.net name,
// over http, or https for *.ts.net. A *.ts.net name is only ever an extra next to one of
// the others (a public Tailscale Funnel host is a *.ts.net name too), and the phone uses
// it only once it has proved to be the same Mac as one of them (Reach.choose). So a
// hostile QR code cannot send the key, the board or the microphone's words to a site on
// the internet.
//
// Plain Foundation and no UIKit, so ios/test.sh builds and tests it on the Mac.

/// The kinds of address, in the order the phone tries them after the one that worked last.
enum HostKind: Int, CaseIterable, Comparable {
    case tailnetName, tailnetIP, local, lan

    static func < (a: HostKind, b: HostKind) -> Bool { a.rawValue < b.rawValue }
}

enum Address {
    /// Lower case and without a final dot, as WebKit compares host names.
    static func normalized(_ host: String) -> String {
        var h = host.lowercased()
        if h.hasSuffix(".") { h.removeLast() }
        return h
    }

    /// What kind of allowed host this is, or nil when the phone may not connect to it.
    static func kind(ofHost raw: String) -> HostKind? {
        let h = normalized(raw)
        if let ip = ipv4(h) {
            switch (ip[0], ip[1]) {
            case (10, _), (172, 16...31), (192, 168): return .lan
            case (100, 64...127): return .tailnetIP
            default: return nil
            }
        }
        let labels = h.split(separator: ".", omittingEmptySubsequences: false)
        guard h.count <= 253, labels.allSatisfy(isLabel) else { return nil }
        if labels.count >= 2, labels.last == "local" { return .local }
        if labels.count >= 3, labels[labels.count - 2] == "ts", labels.last == "net" { return .tailnetName }
        return nil
    }

    /// Four decimal numbers 0-255, with no leading zeros, so no odd form (octal, hex, one
    /// big number) can mean a different address to WebKit than to this check.
    static func ipv4(_ s: String) -> [Int]? {
        let parts = s.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        var out: [Int] = []
        for p in parts {
            guard (1...3).contains(p.count), p.allSatisfy({ $0.isASCII && $0.isNumber }),
                  p.count == 1 || p.first != "0", let n = Int(p), n <= 255 else { return nil }
            out.append(n)
        }
        return out
    }

    private static let labelChars = Set("abcdefghijklmnopqrstuvwxyz0123456789-")

    private static func isLabel(_ l: Substring) -> Bool {
        (1...63).contains(l.count) && l.allSatisfy { labelChars.contains($0) }
    }

    /// The key exactly as the Mac makes it (app/remote.swift, makeKey): 32 random bytes in
    /// base64url without padding, 43 characters.
    static func isKey(_ s: String) -> Bool {
        s.count == 43 && s.unicodeScalars.allSatisfy { keyChars.contains($0) }
    }

    private static let keyChars = CharacterSet(charactersIn:
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
}

/// One way to the Mac: scheme, host and port, already checked against the rules above.
struct Origin: Hashable, CustomStringConvertible {
    let scheme: String
    let host: String
    let port: Int
    let kind: HostKind

    var description: String { string }

    init?(scheme: String, host: String, port: Int?) {
        let s = scheme.lowercased()
        let h = Address.normalized(host)
        guard s == "http" || s == "https", let k = Address.kind(ofHost: h), s == "http" || k == .tailnetName else { return nil }
        let p = port ?? (s == "https" ? 443 : 80)
        guard (1...65535).contains(p) else { return nil }
        self.scheme = s
        self.host = h
        self.port = p
        self.kind = k
    }

    /// From a whole address; only its scheme, host and port count. An address with a user
    /// name or password, or with an encoded host, is refused.
    init?(url: URL) {
        guard let c = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        self.init(components: c)
    }

    init?(string: String) {
        guard let c = URLComponents(string: string) else { return nil }
        self.init(components: c)
    }

    init?(components c: URLComponents) {
        guard c.user == nil, c.password == nil, let scheme = c.scheme,
              let host = c.percentEncodedHost, !host.contains("%") else { return nil }
        self.init(scheme: scheme, host: host, port: c.port)
    }

    /// The same check for what WebKit says a frame came from (WKSecurityOrigin): port 0
    /// there means the scheme's usual port.
    init?(scheme: String, host: String, webKitPort: Int) {
        self.init(scheme: scheme, host: host, port: webKitPort == 0 ? nil : webKitPort)
    }

    private var usualPort: Bool { port == (scheme == "https" ? 443 : 80) }

    /// "http://mac.local:8787", the form kept between launches.
    var string: String { "\(scheme)://\(host)" + (usualPort ? "" : ":\(port)") }

    /// The board's page with the key; WebKit keeps it in a cookie from there on.
    func page(key: String) -> URL? {
        var c = URLComponents()
        c.scheme = scheme
        c.host = host
        if !usualPort { c.port = port }
        c.path = "/"
        c.queryItems = [URLQueryItem(name: "k", value: key)]
        return c.url
    }

    /// Where the Mac answers who it is (Identify), without the key.
    var base: URL? { URL(string: string) }
}

/// What the board's web view does with a navigation.
enum NavigationDecision: Equatable {
    case allow          // the paired Mac
    case openOutside    // a link to the web or to Mail: Safari or Mail opens it
    case cancel         // anything else (other schemes, other sites in a frame)
}


// ----- is it the Mac? -----

/// What an address said when asked who it is: GET /ping?n=<nonce>, without the key
/// (app/remote.swift, Remote.ping). The Mac answers 200 with the header X-CT-App:
/// claude-tasks and {"app": "claude-tasks", "v": 1, "proof": …}, where proof is
/// HMAC-SHA256 of "claude-tasks ping " + nonce under the pairing key's UTF-8 bytes, in
/// base64url without padding. So the phone learns that it is its Mac without sending the key.
enum Ping: Equatable {
    case mac        // the paired Mac: Claude Tasks, and it holds this phone's key
    case otherKey   // Claude Tasks, but not with this key (a new key was made on the Mac)
    case notMac     // no answer, or anything else: a proxy's 502, a captive portal, a redirect
}

enum Identify {
    static let header = "X-CT-App"
    static let tag = "claude-tasks"

    /// 16 random bytes in base64url, 22 characters.
    static func nonce() -> String {
        var bytes = [UInt8](repeating: 0, count: 16)
        for i in bytes.indices { bytes[i] = UInt8.random(in: 0...255) }
        return base64url(Data(bytes))
    }

    static func proof(key: String, nonce: String) -> String {
        let mac = HMAC<SHA256>.authenticationCode(for: Data(("claude-tasks ping " + nonce).utf8),
                                                  using: SymmetricKey(data: Data(key.utf8)))
        return base64url(Data(mac))
    }

    static func base64url(_ d: Data) -> String {
        d.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    /// The address to ask: <origin>/ping?n=<nonce>.
    static func url(_ base: URL, nonce: String) -> URL? {
        URL(string: base.absoluteString + "/ping?n=" + nonce)
    }

    /// The Mac's own answer (any status): it carries the header.
    static func isMac(_ r: HTTPURLResponse) -> Bool {
        r.value(forHTTPHeaderField: header) == tag
    }

    /// What one answer to /ping means for a phone with this key.
    static func judge(_ r: URLResponse?, _ body: Data?, key: String, nonce: String) -> Ping {
        guard let h = r as? HTTPURLResponse, h.statusCode == 200, isMac(h), let b = body,
              let d = (try? JSONSerialization.jsonObject(with: b)) as? [String: Any], d["app"] as? String == tag
        else { return .notMac }
        guard let p = d["proof"] as? String else { return .otherKey }
        // compared without stopping at the first different character
        let x = Array(p.utf8), y = Array(proof(key: key, nonce: nonce).utf8)
        guard x.count == y.count else { return .otherKey }
        var diff: UInt8 = 0
        for i in 0..<x.count { diff |= x[i] ^ y[i] }
        return diff == 0 ? .mac : .otherKey
    }
}

enum Reach {
    /// After asking every address at once: the first one, in the order the phone prefers
    /// them, that is the paired Mac. `results[i]` is what address i said, nil while it is
    /// still being asked. A later address waits for the earlier ones, so the preferred way
    /// wins whenever it works.
    ///
    /// A *.ts.net name counts only when it is `trusted` (it proved itself next to a main
    /// address before) or when a main address (.local, home Wi-Fi, 100.x) proves itself in
    /// the same round: until then it may be anyone's Tailscale Funnel host that knows the
    /// key from a hostile QR code, and it waits for the main addresses.
    enum Choice: Equatable { case wait, use(Int), none }

    static func choose(_ results: [Ping?], kinds: [HostKind], trusted: [Bool] = []) -> Choice {
        let mains = results.indices.filter { kinds[$0] != .tailnetName }
        let mainProved = mains.contains { results[$0] == .mac }
        let mainPending = mains.contains { results[$0] == nil }
        for i in results.indices {
            guard let r = results[i] else { return .wait }
            guard r == .mac else { continue }
            if kinds[i] != .tailnetName || (i < trusted.count && trusted[i]) || mainProved { return .use(i) }
            if mainPending { return .wait }
        }
        return .none
    }

    /// The *.ts.net names that proved themselves in this round next to a main address.
    static func confirmed(_ results: [Ping?], kinds: [HostKind]) -> [Int] {
        guard results.indices.contains(where: { kinds[$0] != .tailnetName && results[$0] == .mac }) else { return [] }
        return results.indices.filter { kinds[$0] == .tailnetName && results[$0] == .mac }
    }
}

/// Asks a few addresses at once who they are (Identify), and reports, on the main queue
/// and once, the preferred one that is the paired Mac (Reach.choose), with what each said.
/// Redirects are never followed: an answer that is not the Mac's own is .notMac.
final class Probe {
    private let key: String
    private let session: URLSession
    private let nonce = Identify.nonce()
    private var tasks: [URLSessionDataTask] = []
    private var results: [Ping?] = []
    private var kinds: [HostKind] = []
    private var trusted: [Bool] = []
    private var done: ((Int?, [Ping?]) -> Void)?

    init(key: String, timeout: TimeInterval = 4) {
        self.key = key
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = timeout
        c.timeoutIntervalForResource = timeout + 1
        c.waitsForConnectivity = false
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        c.httpCookieStorage = nil
        c.httpShouldSetCookies = false
        c.urlCache = nil
        session = URLSession(configuration: c, delegate: NoRedirects(), delegateQueue: nil)
    }

    /// `bases[i]` is an address's scheme, host and port (Origin.base); `done` gets the index
    /// of the one to use, or nil, and what every address said (nil: not asked to the end).
    func run(_ bases: [URL?], kinds: [HostKind], trusted: [Bool] = [], done: @escaping (Int?, [Ping?]) -> Void) {
        self.done = done
        self.kinds = kinds
        self.trusted = trusted
        results = bases.map { $0 == nil ? Ping.notMac : nil }
        for (i, b) in bases.enumerated() {
            guard let b = b, let u = Identify.url(b, nonce: nonce) else { results[i] = Ping.notMac; continue }
            let (key, nonce) = (self.key, self.nonce)
            let t = session.dataTask(with: u) { [weak self] data, response, error in
                let said = error == nil ? Identify.judge(response, data, key: key, nonce: nonce) : .notMac
                DispatchQueue.main.async { self?.answer(i, said) }
            }
            tasks.append(t)
        }
        tasks.forEach { $0.resume() }
        DispatchQueue.main.async { [weak self] in self?.decide() }   // no address to ask: never from inside run
    }

    func cancel() {
        done = nil
        session.invalidateAndCancel()
    }

    private func answer(_ i: Int, _ said: Ping) {
        guard done != nil else { return }
        results[i] = said
        decide()
    }

    private func decide() {
        let c = Reach.choose(results, kinds: kinds, trusted: trusted)
        if c == .wait { return }
        guard let d = done else { return }
        done = nil
        session.invalidateAndCancel()
        if case .use(let i) = c { d(i, results) } else { d(nil, results) }
    }
}

/// A redirect is an answer, not a way somewhere else: the probe never follows one.
private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

/// What the board does with an answer in its main frame (BoardController).
enum BoardRules {
    enum Refusal: Equatable {
        case askAgain       // the Mac's own 403: perhaps a new key, asked again before saying so
        case unreachable    // not the Mac's page: "Can't reach the Mac", and keep looking
    }

    /// nil: the Mac's page, shown. Only a 2xx that carries the Mac's header is the board; a
    /// proxy's 502, a captive portal's page or redirect, anything else is not.
    static func mainFrame(_ r: HTTPURLResponse) -> Refusal? {
        if Identify.isMac(r) {
            if (200..<300).contains(r.statusCode) { return nil }
            if r.statusCode == 403 { return .askAgain }
        }
        return .unreachable
    }
}
