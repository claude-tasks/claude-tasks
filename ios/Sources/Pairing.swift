import Foundation
import Security

/// Every way to the Mac and the key it gave this phone. The addresses are kept in the
/// app's settings; the key in the Keychain, where only this app can read it.
struct Pairing {
    let key: String
    /// In the order the phone tries them: *.ts.net, the Tailscale address, the .local
    /// name, the numeric address on the home Wi-Fi (HostKind).
    let origins: [Origin]

    enum Problem: Error, Equatable {
        case notOurs      // no key, or not the Mac's kind of key: some other QR code
        case notAllowed   // the Mac's kind of address, but pointing outside the home network and Tailscale
        case nameOnly     // a *.ts.net name on its own: it may be someone's public Funnel host
    }

    /// The Mac's QR code holds http://<mac>.local:8787/?k=<key>, then the other ways to it:
    /// ip=<home Wi-Fi address>, local=<name>.local, ts=<Tailscale address>,
    /// tsn=<name>.ts.net and tsh=<port> when `tailscale serve` gives it HTTPS there
    /// (app/remote.swift, Tailnet). An extra address that breaks the rules is left out;
    /// the main one must keep them, and must be the .local name, a home Wi-Fi address or a
    /// Tailscale address: a *.ts.net name comes only as tsn=, and is used only once it has
    /// proved to be the same Mac as one of those (Reach.choose).
    static func parse(_ text: String) -> Result<Pairing, Problem> {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let c = URLComponents(string: t), let items = c.queryItems,
              let key = items.first(where: { $0.name == "k" })?.value, Address.isKey(key) else { return .failure(.notOurs) }
        guard let main = Origin(components: c) else { return .failure(.notAllowed) }
        if main.kind == .tailnetName { return .failure(.nameOnly) }
        func item(_ n: String) -> String? { items.first { $0.name == n }?.value.flatMap { $0.isEmpty ? nil : $0 } }
        var all = [main]
        // the other ways use the same port; only an http address tells which one
        if main.scheme == "http" {
            let more: [(String, HostKind)] = [("ip", .lan), ("local", .local), ("ts", .tailnetIP)]
            for (name, kind) in more {
                if let h = item(name), let o = Origin(scheme: "http", host: h, port: main.port), o.kind == kind { all.append(o) }
            }
            if let h = item("tsn") {
                let https = item("tsh").flatMap { Int($0) }
                let o = https.map { Origin(scheme: "https", host: h, port: $0) } ?? Origin(scheme: "http", host: h, port: main.port)
                if let o = o, o.kind == .tailnetName { all.append(o) }
            }
        }
        return .success(Pairing(key: key, origins: sorted(all)))
    }

    /// Without repeats, in the order of HostKind; HTTPS first within a kind.
    static func sorted(_ list: [Origin]) -> [Origin] {
        var seen = Set<Origin>()
        let unique = list.filter { seen.insert($0).inserted }
        return unique.enumerated().sorted { a, b in
            if a.element.kind != b.element.kind { return a.element.kind < b.element.kind }
            if a.element.scheme != b.element.scheme { return a.element.scheme == "https" }
            return a.offset < b.offset
        }.map { $0.element }
    }

    /// The order to try now: the address that worked last, then the rest.
    func ordered(first: Origin?) -> [Origin] {
        guard let f = first, origins.contains(f) else { return origins }
        return [f] + origins.filter { $0 != f }
    }

    /// The Mac's own page: same scheme, host and port as one of the paired addresses.
    /// WebKit gives host names in lower case (Annas-MacBook-Air.local arrives as
    /// annas-macbook-air.local), so Origin compares without case.
    func isMac(_ url: URL) -> Bool {
        guard let o = Origin(url: url) else { return false }
        return origins.contains(o)
    }

    /// The same for where a message from the page came from (WKSecurityOrigin).
    func isMac(scheme: String, host: String, webKitPort: Int) -> Bool {
        guard let o = Origin(scheme: scheme, host: host, webKitPort: webKitPort) else { return false }
        return origins.contains(o)
    }

    /// What the board's web view does with a navigation: the Mac's page stays in the
    /// app, a link to the web or Mail opens outside it (never from a frame inside the
    /// page), everything else is dropped.
    func navigation(to url: URL?, mainFrame: Bool) -> NavigationDecision {
        guard let u = url else { return .cancel }
        if isMac(u) { return .allow }
        let scheme = u.scheme?.lowercased() ?? ""
        if !mainFrame { return scheme == "about" && ["about:blank", "about:srcdoc"].contains(u.absoluteString) ? .allow : .cancel }
        return ["http", "https", "mailto"].contains(scheme) ? .openOutside : .cancel
    }

    // ----- kept between launches -----

    /// Saved addresses go through the same rules: a phone paired with a hostile code
    /// before these rules existed is asked to scan again.
    static func restore(origins: [String]?, base: String?, ip: String?, key: String?) -> Pairing? {
        guard let key = key, Address.isKey(key) else { return nil }
        var list: [Origin] = []
        if let o = origins {
            list = o.compactMap { Origin(string: $0) }
        } else if let b = base.flatMap({ Origin(string: $0) }) {
            // saved by the first version: the .local address and the numeric one
            list = [b]
            if let ip = ip, let n = Origin(scheme: "http", host: ip, port: b.port), n.kind == .lan { list.append(n) }
        }
        // a *.ts.net name alone (a pasted https address, before this rule): scan again
        guard list.contains(where: { $0.kind != .tailnetName }) else { return nil }
        return Pairing(key: key, origins: sorted(list))
    }

    static func saved() -> Pairing? {
        let d = UserDefaults.standard
        return restore(origins: d.stringArray(forKey: "origins"), base: d.string(forKey: "base"),
                       ip: d.string(forKey: "ip"), key: Keychain.read())
    }

    func save() {
        let d = UserDefaults.standard
        d.set(origins.map { $0.string }, forKey: "origins")
        d.removeObject(forKey: "base")
        d.removeObject(forKey: "ip")
        d.removeObject(forKey: "trusted")
        Keychain.write(key)
    }

    /// The *.ts.net names that proved to be this Mac next to one of its main addresses
    /// (Reach.confirmed); away from home they are used on their own. A new pairing forgets them.
    static var trusted: Set<Origin> {
        get { Set((UserDefaults.standard.stringArray(forKey: "trusted") ?? []).compactMap { Origin(string: $0) }) }
        set { UserDefaults.standard.set(newValue.map { $0.string }.sorted(), forKey: "trusted") }
    }

    /// The address the board last opened at, tried first next time.
    static var lastWorking: Origin? {
        get { UserDefaults.standard.string(forKey: "last").flatMap { Origin(string: $0) } }
        set { UserDefaults.standard.set(newValue?.string, forKey: "last") }
    }
}

enum Keychain {
    private static let item: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                              kSecAttrService as String: "claude-tasks",
                                              kSecAttrAccount as String: "mac-key"]

    static func read() -> String? {
        var q = item
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
        return String(data: d, encoding: .utf8)
    }

    static func write(_ key: String) {
        SecItemDelete(item as CFDictionary)
        var q = item
        q[kSecValueData as String] = Data(key.utf8)
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(q as CFDictionary, nil)
    }
}
