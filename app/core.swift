// What every part of the Mac app shares: where the data lives, test mode, and
// reading and writing the JSON files. Nothing here needs a window, so test
// harnesses compile this file together with the parts they check.

import Foundation

let fm = FileManager.default
let HOME = fm.homeDirectoryForCurrentUser
let ENV = ProcessInfo.processInfo.environment

/// Test mode: CLAUDE_TASKS_HOME names the data folder. The app then writes no
/// LaunchAgent, registers no global hot key, never touches ~/.claude, and only
/// records (in test/actions.jsonl) what it would open outside that folder: other
/// apps, Terminal, notifications. Programs it runs see that folder's home/ as HOME.
let TEST_MODE: Bool = !(ENV["CLAUDE_TASKS_HOME"] ?? "").isEmpty

let BASE: URL = {
    if TEST_MODE, let h = ENV["CLAUDE_TASKS_HOME"] {
        return URL(fileURLWithPath: (h as NSString).expandingTildeInPath, isDirectory: true).standardizedFileURL
    }
    return HOME.appendingPathComponent(".claude-tasks")
}()

func base(_ p: String) -> URL { BASE.appendingPathComponent(p) }

/// The port of the iPhone server: CLAUDE_TASKS_PORT, else 8787.
let REMOTE_PORT: UInt16 = {
    if let s = ENV["CLAUDE_TASKS_PORT"], let n = UInt16(s), n > 0 { return n }
    return 8787
}()

/// The home folder of the programs the app runs (setup, wrapup, mail, export):
/// the real one, or in test mode the test folder's home/.
var CHILD_HOME: URL { TEST_MODE ? base("home") : HOME }

func childEnvironment() -> [String: String] {
    var e = ENV
    if TEST_MODE {
        try? fm.createDirectory(at: CHILD_HOME, withIntermediateDirectories: true)
        e["HOME"] = CHILD_HOME.path
    }
    return e
}

/// Test mode only: one JSON line for each thing the app would have done outside its folder.
func testRecord(_ what: String, _ info: [String: Any] = [:]) {
    guard TEST_MODE else { return }
    var o = info
    o["what"] = what
    o["t"] = Date().timeIntervalSince1970
    guard JSONSerialization.isValidJSONObject(o),
          var d = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]) else { return }
    d.append(10)
    let url = base("test/actions.jsonl")
    try? fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    if let h = try? FileHandle(forWritingTo: url) {
        h.seekToEndOfFile()
        h.write(d)
        try? h.close()
    } else {
        try? d.write(to: url)
    }
}

/// The language of the app's own words (notifications, the corner button): settings "lang"
/// is "uk", "en" or "auto" (the default); auto follows the system's first language.
func uiIsUkrainian(_ lang: String?) -> Bool {
    switch lang {
    case "uk": return true
    case nil, "auto": return (Locale.preferredLanguages.first ?? "").lowercased().hasPrefix("uk")
    default: return false
    }
}

/// A line in the system log. The text is never a format string.
func ctLog(_ text: String) { NSLog("%@", text) }

// ---------- files ----------

func readJSON(_ url: URL) -> Any? {
    guard let d = try? Data(contentsOf: url), !d.isEmpty else { return nil }
    return try? JSONSerialization.jsonObject(with: d)
}

func writeJSON(_ obj: Any, _ url: URL) {
    guard JSONSerialization.isValidJSONObject(obj),
          let d = try? JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys])
    else { return }
    let tmp = url.deletingLastPathComponent().appendingPathComponent(".\(url.lastPathComponent).\(getpid()).tmp")
    do {
        try d.write(to: tmp)
        rename(tmp.path, url.path)
    } catch {
        ctLog("Claude Tasks: cannot write \(url.path): \(error)")
    }
}

/// Every *.json in a folder, keyed by file name without the extension.
func jsonFiles(_ dir: URL) -> [(String, Any, Date)] {
    guard let names = try? fm.contentsOfDirectory(atPath: dir.path) else { return [] }
    var out: [(String, Any, Date)] = []
    for n in names where n.hasSuffix(".json") && !n.hasPrefix(".") {
        let u = dir.appendingPathComponent(n)
        if let obj = readJSON(u) {
            let m = (try? fm.attributesOfItem(atPath: u.path)[.modificationDate] as? Date) ?? .distantPast
            out.append((String(n.dropLast(5)), obj, m))
        }
    }
    return out
}

/// A process id from a file is only a number: one that is no pid at all is not alive
/// (pid_t(pid) traps above Int32.max, so it is checked first).
func pidAlive(_ pid: Int) -> Bool {
    guard pid > 0, pid <= Int(Int32.max) else { return false }
    return kill(pid_t(pid), 0) == 0 || errno == EPERM
}

/// A session id names a file in sessions/: only letters, digits, "-" and "_", so an id
/// from the phone such as "../../x" can never reach another file.
func validSid(_ sid: String) -> Bool {
    guard !sid.isEmpty, sid.utf8.count <= 128 else { return false }
    return sid.utf8.allSatisfy { c in
        (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 45 || c == 95
    }
}

// ---------- command lines ----------

/// One shell word, whatever the text holds.
func shq(_ s: String) -> String { "'" + s.replacingOccurrences(of: "'", with: "'\\''") + "'" }

/// One shell word for a line that is typed into an interactive zsh or bash (Terminal's
/// "do script"): ANSI-C quoting, $'…', in which nothing reaches the line editor as a key.
/// A tab would start completion, a newline or a carriage return would run the line early,
/// and other control characters are editing keys, so they are written as escapes; "!" and
/// "'" are escapes too, so history expansion never sees either, not even in bash 3.2,
/// which does not know that \' inside $'…' is no closing quote. NUL cannot be in an
/// argument and is left out. Works in zsh and in /bin/bash 3.2 alike.
func ansiq(_ s: String) -> String {
    var out = "$'"
    for u in s.unicodeScalars {
        switch u.value {
        case 0: continue
        case 0x5C: out += "\\\\"
        case 0x27: out += "\\x27"
        case 0x21: out += "\\x21"
        case 0x09: out += "\\t"
        case 0x0A: out += "\\n"
        case 0x0D: out += "\\r"
        case 0x01...0x1F, 0x7F...0x9F:
            // C0, DEL and C1 controls byte by byte, as their UTF-8 bytes (two hex digits each)
            for b in String(u).utf8 { out += String(format: "\\x%02x", b) }
        default: out.unicodeScalars.append(u)
        }
    }
    return out + "'"
}

/// The line Terminal runs to start Claude Code for a task. `--` ends the options, so a
/// prompt that starts with "-" is still the prompt and not an option (bug 27).
/// Commander still runs a subcommand when the first operand after "--" is exactly its name
/// ("doctor", "update"), so a one-word prompt gets a trailing space, as the bridge does.
/// The line is typed into the shell, so every word is ANSI-C quoted (ansiq).
func claudeLine(cwd: String, prompt: String, taskId: String, resume: String) -> String {
    let p = prompt.contains(where: { $0.isWhitespace }) ? prompt : prompt + " "
    let args = !resume.isEmpty ? " --resume \(ansiq(resume))" : (prompt.isEmpty ? "" : " -- \(ansiq(p))")
    return "cd -- \(ansiq(cwd)) && CLAUDE_TASK_ID=\(ansiq(taskId)) claude\(args)"
}

/// The AppleScript that starts a task in Terminal; the line comes as its first argument
/// (`osascript -e … <line>`), so it never has to be escaped for AppleScript.
let TERMINAL_SCRIPT = ["on run argv", "tell application \"Terminal\"", "activate",
                       "do script (item 1 of argv)", "end tell", "end run"]

/// osascript's arguments for TERMINAL_SCRIPT with this line.
func terminalArgs(_ line: String) -> [String] {
    TERMINAL_SCRIPT.flatMap { ["-e", $0] } + [line]
}

// ---------- answers to prompts (contracts C1, C8, C10) ----------

/// A session waits on a menu: every needs_input whose reason.k is not "reply" (a permission,
/// a question, a message about a permission prompt or an elicitation dialog). Keys typed
/// there pick options, so only an answer made for that very prompt may reach it.
func waitsOnMenu(_ s: [String: Any], status: String) -> Bool {
    guard status == "needs_input", let k = (s["reason"] as? [String: Any])?["k"] as? String else { return false }
    return k != "reply"
}

/// Whether an action for a session must be dropped (the page then gets a "stale" event).
/// `answered` is the status_at of the prompt the last answer, interrupt or pause went to (C8).
///  - C1: `at` is the status_at the card showed; another prompt since, and it is dropped.
///  - C8 (a): that prompt was answered already (from the other device, or a retry): dropped.
///  - C10: words without `at` while the session waits on a menu come from a card that has not
///    seen the menu, and are dropped,
///  - C8 (b): unless that menu was answered or interrupted already: then they are a message.
func answerIsStale(_ body: [String: Any], _ s: [String: Any], status: String, answered: Double?) -> Bool {
    let cur = (s["status_at"] as? NSNumber)?.doubleValue ?? 0
    let done = answered.map { abs($0 - cur) <= 0.001 } ?? false
    if let raw = body["at"], !(raw is NSNull) {
        guard let n = raw as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite else { return true }
        if abs(n.doubleValue - cur) > 0.001 { return true }
        return done
    }
    return waitsOnMenu(s, status: status) && !done
}

/// The page's id for an action (contract C9), echoed in a "stale" event; nil when there is none.
func messageId(_ body: [String: Any]) -> String? {
    guard let m = body["mid"] as? String, !m.isEmpty, m.utf16.count <= 128 else { return nil }
    return m
}

// ---------- config.json (contract C3) ----------

/// The user's own places and features, in config.json in the data folder:
///   {"projectRoots": ["~/Documents/Projects"], "vault": "~/Documents/Notes",
///    "features": {"wrapup": true, "mail": true}, "mailServer": "~/…/mail_server.py"}
/// A missing file or key is the default: no roots, no vault, wrapup and mail off.
/// mailServer (the Claude Mail server's mail_server.py) is read only by the Mac app.
struct Config: Equatable {
    var projectRoots: [String] = []
    var vault: String? = nil
    var wrapup = false
    var mail = false
    var mailServer: String? = nil

    static var file: URL { base("config.json") }

    /// Reading is forgiving: a key of the wrong type is its default.
    init(_ obj: Any? = nil) {
        guard let d = obj as? [String: Any] else { return }
        projectRoots = ((d["projectRoots"] as? [Any]) ?? []).compactMap { $0 as? String }.filter { !$0.isEmpty }
        vault = (d["vault"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let f = d["features"] as? [String: Any] ?? [:]
        wrapup = Config.isBool(f["wrapup"]) ? (f["wrapup"] as! Bool) : false
        mail = Config.isBool(f["mail"]) ? (f["mail"] as! Bool) : false
        mailServer = (d["mailServer"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    }

    static func load() -> Config { Config(readJSON(file)) }

    /// What the page gets in its state.
    var json: [String: Any] {
        var d: [String: Any] = ["projectRoots": projectRoots, "vault": vault ?? NSNull(),
                                "features": ["wrapup": wrapup, "mail": mail]]
        if let m = mailServer { d["mailServer"] = m }
        return d
    }

    /// Where a task with no folder starts: the first project root, else the home folder.
    var defaultCwd: String {
        if let r = projectRoots.first {
            let p = expandPath(r)
            var dir: ObjCBool = false
            if fm.fileExists(atPath: p, isDirectory: &dir), dir.boolValue { return p }
        }
        return HOME.path
    }

    static func isBool(_ v: Any?) -> Bool {
        guard let n = v as? NSNumber else { return false }
        return CFGetTypeID(n) == CFBooleanGetTypeID()
    }

    /// saveConfig from the window: each key the page sent, checked. A key it leaves out keeps
    /// its stored value; vault or mailServer null removes it; keys this app does not know are
    /// written as they came. Returns the reason when refused.
    static func save(_ obj: Any?) -> String? {
        guard let new = obj as? [String: Any] else { return "config must be an object" }
        func okPath(_ v: Any?) -> Bool {
            guard let s = v as? String else { return false }
            return !s.trimmingCharacters(in: .whitespaces).isEmpty && s.utf8.count <= 4096 && !s.contains("\0")
        }
        var d = (readJSON(file) as? [String: Any]) ?? [:]
        if let r = new["projectRoots"] {
            guard let a = r as? [Any], a.count <= 50, a.allSatisfy(okPath) else {
                return "projectRoots must be a list of folders"
            }
            d["projectRoots"] = a
        }
        for k in ["vault", "mailServer"] {
            guard let v = new[k] else { continue }
            if v is NSNull { d.removeValue(forKey: k); continue }
            guard okPath(v) else { return "\(k) must be a path or null" }
            d[k] = v
        }
        if let f = new["features"] {
            guard let fd = f as? [String: Any] else { return "features must be an object" }
            var cur = d["features"] as? [String: Any] ?? [:]
            for (k, v) in fd {
                if (k == "wrapup" || k == "mail") && !isBool(v) { return "features.\(k) must be true or false" }
                cur[k] = v
            }
            d["features"] = cur
        }
        // keys this app does not know are kept as the page sent them
        for (k, v) in new where !["projectRoots", "vault", "mailServer", "features"].contains(k) { d[k] = v }
        guard JSONSerialization.isValidJSONObject(d),
              let data = try? JSONSerialization.data(withJSONObject: d, options: [.prettyPrinted, .sortedKeys])
        else { return "config cannot be written" }
        // atomically: a reader sees the old file or the new one, never half of it
        let tmp = file.deletingLastPathComponent().appendingPathComponent(".config.json.\(getpid()).tmp")
        do { try data.write(to: tmp); guard rename(tmp.path, file.path) == 0 else { return "config cannot be written" } }
        catch { return "config cannot be written" }
        return nil
    }
}

/// "~" at the start is the home folder.
func expandPath(_ p: String) -> String { (p as NSString).expandingTildeInPath }

// ---------- hosts (contract C5) ----------

/// The editors the bridge extension runs in: a session's host, and the app's bundle id.
let EDITORS: [(host: String, id: String)] = [
    ("vscode", "com.microsoft.VSCode"),
    ("cursor", "com.todesktop.230313mzl4w4u92"),
    ("windsurf", "com.exafunction.windsurf"),
]

func editorBundleId(_ host: String) -> String {
    EDITORS.first { $0.host == host }?.id ?? EDITORS[0].id
}

/// Which editor holds a terminal: the bridge window's `app` (vscode.env.appName, such as
/// "Visual Studio Code", "Cursor", "Windsurf"), else the session's host, else VS Code.
func editorHost(app: String?, host: String?) -> String {
    let a = (app ?? "").lowercased()
    if a.contains("cursor") { return "cursor" }
    if a.contains("windsurf") { return "windsurf" }
    if !a.isEmpty { return "vscode" }
    if let h = host, EDITORS.contains(where: { $0.host == h }) { return h }
    return "vscode"
}

/// tmux send-keys arguments for one key string as the page and the bridge use them:
/// Enter, Escape and the arrows by name, everything else typed literally.
func tmuxKeyArgs(_ k: String) -> [String] {
    switch k {
    case "\r", "\n", "\r\n": return ["Enter"]
    case "\u{1b}": return ["Escape"]
    case "\u{1b}[A": return ["Up"]
    case "\u{1b}[B": return ["Down"]
    case "\u{1b}[C": return ["Right"]
    case "\u{1b}[D": return ["Left"]
    case "\t": return ["Tab"]
    default: return ["-l", "--", tmuxArg(k)]
    }
}

/// tmux reads an argument that ends in ";" as the end of a command and drops that ";";
/// written as "\;" it stays (and only the last one counts: "a;;" ends as "a;\;").
func tmuxArg(_ s: String) -> String {
    s.hasSuffix(";") ? String(s.dropLast()) + "\\;" : s
}

/// A session's tmux pane and server socket, when both look like what the hook stores
/// ($TMUX_PANE "%12", the socket path from $TMUX).
func tmuxTarget(_ s: [String: Any]) -> (socket: String, pane: String)? {
    guard s["host"] as? String == "tmux", let pane = s["tmux_pane"] as? String,
          let sock = s["tmux_socket"] as? String else { return nil }
    let digits = pane.dropFirst()
    guard pane.hasPrefix("%"), !digits.isEmpty, digits.allSatisfy({ $0.isASCII && $0.isNumber }),
          sock.hasPrefix("/"), !sock.contains("\0"), sock.utf8.count < 1024 else { return nil }
    return (sock, pane)
}

/// The tmux program: CLAUDE_TASKS_TMUX in test mode, else the usual places.
var tmuxPath: String? {
    if TEST_MODE, let t = ENV["CLAUDE_TASKS_TMUX"], !t.isEmpty { return t }
    return ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/opt/local/bin/tmux", "/usr/bin/tmux"]
        .first { fm.isExecutableFile(atPath: $0) }
}

/// The parent of a process, from the kernel.
func parentPid(_ pid: pid_t) -> pid_t? {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    guard sysctl(&mib, UInt32(mib.count), &info, &size, nil, 0) == 0, size > 0 else { return nil }
    return info.kp_eproc.e_ppid
}
