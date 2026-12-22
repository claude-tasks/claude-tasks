// Unit checks of app/core.swift, compiled with it by tests/test_app.py:
//   swiftc -o unit app/core.swift tests/app_unit/main.swift && ./unit
// Prints PASS or FAIL per check.

import Foundation

func expect(_ name: String, _ ok: Bool, _ detail: @autoclosure () -> Any = "") {
    print((ok ? "PASS " : "FAIL ") + name + (ok ? "" : "  \(detail())"))
}

// bug 27: a prompt starting with "-" stays a prompt
let line = claudeLine(cwd: "/tmp/a b", prompt: "- fix X", taskId: "t1", resume: "")
expect("bug 27: the prompt follows --", line.hasSuffix("claude -- $'- fix X'"), line)
expect("bug 27: the folder follows cd --", line.hasPrefix("cd -- $'/tmp/a b' && "), line)
expect("bug 27: quotes in the prompt stay one word",
       claudeLine(cwd: "/", prompt: "it's done", taskId: "", resume: "").hasSuffix("claude -- $'it\\x27s done'"))
expect("bug 27: a one-word prompt is no subcommand", claudeLine(cwd: "/", prompt: "doctor", taskId: "", resume: "").hasSuffix("claude -- $'doctor '"))
expect("bug 27: resume keeps --resume", claudeLine(cwd: "/", prompt: "x", taskId: "", resume: "abc-1").hasSuffix("claude --resume $'abc-1'"))
expect("bug 27: no prompt, plain claude", claudeLine(cwd: "/", prompt: "", taskId: "", resume: "").hasSuffix("claude"))

// finding 8: the line is typed into a shell: no key in it may reach the line editor
// (tests/test_app.py runs these lines in a real zsh and /bin/bash through a terminal)
expect("finding 8: a tab is \\t", ansiq("a\tb") == "$'a\\tb'", ansiq("a\tb"))
expect("finding 8: newline, return, backslash", ansiq("a\nb\rc\\d") == "$'a\\nb\\rc\\\\d'", ansiq("a\nb\rc\\d"))
expect("finding 8: quote and ! are escapes", ansiq("it's !!") == "$'it\\x27s \\x21\\x21'", ansiq("it's !!"))
expect("finding 8: control characters by byte", ansiq("\u{1b}[A\u{3}\u{7f}\u{85}") == "$'\\x1b[A\\x03\\x7f\\xc2\\x85'", ansiq("\u{1b}[A\u{3}\u{7f}\u{85}"))
expect("finding 8: NUL is left out, the rest stays", ansiq("a\u{0}b ünï 🙂 $(x) `y` \"z\"") == "$'ab ünï 🙂 $(x) `y` \"z\"'")
let typed = claudeLine(cwd: "/tmp/x", prompt: "one\ttwo\nthree", taskId: "t1", resume: "")
expect("finding 8: no raw control character in the line",
       !typed.unicodeScalars.contains { $0.value < 0x20 || (0x7f...0x9f).contains($0.value) } && !typed.contains("!"), typed)
expect("finding 8: the one-word rule stays", claudeLine(cwd: "/", prompt: "doctor", taskId: "", resume: "").hasSuffix("-- $'doctor '"))
expect("finding 10: osascript gets the line as its argument, not as AppleScript text",
       terminalArgs("cd \"x\" \\ y") == ["-e", "on run argv", "-e", "tell application \"Terminal\"", "-e", "activate",
                                          "-e", "do script (item 1 of argv)", "-e", "end tell", "-e", "end run", "cd \"x\" \\ y"])

// finding 6: tmux takes a final ";" as the end of a command. This is how tmux reads an
// argument (cmd_parse_from_arguments in tmux's cmd-parse.c): a final ";" is dropped and
// ends the command, unless a backslash stands before it, which then becomes the ";".
func tmuxReads(_ a: String) -> (String, ends: Bool) {
    guard a.hasSuffix(";") else { return (a, false) }
    let rest = String(a.dropLast())
    if rest.hasSuffix("\\") { return (String(rest.dropLast()) + ";", false) }
    return (rest, true)
}
for text in [";", "run tests;", "a;;", "x;;;", "end\\;", "a;b", "plain", "\\", ";\\"] {
    let args = tmuxKeyArgs(text)
    let (got, ends) = tmuxReads(args.last ?? "")
    expect("finding 6: \(text.debugDescription) reaches the pane whole", args.prefix(2) == ["-l", "--"] && got == text && !ends, args)
}
expect("finding 6: only the last ; is escaped", tmuxKeyArgs("a;;") == ["-l", "--", "a;\\;"])
expect("finding 6: ; alone", tmuxKeyArgs(";") == ["-l", "--", "\\;"])

// contracts C1, C8, C10: which actions are dropped as stale
let perm: [String: Any] = ["status": "needs_input", "status_at": 1000.5, "reason": ["k": "permission", "v": "Bash"]]
func stale(_ body: [String: Any], _ s: [String: Any] = perm, answered: Double? = nil) -> Bool {
    answerIsStale(body, s, status: s["status"] as? String ?? "", answered: answered)
}
expect("C1: an answer to the prompt shown goes", !stale(["at": 1000.5004]))
expect("C1: an answer to another prompt is dropped", stale(["at": 999.0]))
expect("C1: an at that is no number is dropped", stale(["at": "1000.5"]) && stale(["at": true]))
expect("C8 a: the same at again is dropped", stale(["at": 1000.5], answered: 1000.5))
expect("C8 a: an answer that went to an older prompt does not count", !stale(["at": 1000.5], answered: 990))
expect("C10: words without at while a permission waits are dropped", stale(["keys": ["ok"]]))
expect("C8 b: once answered or interrupted, words without at are a message", !stale(["keys": ["continue"]], answered: 1000.5))
expect("C8 b: null at is no at", !stale(["at": NSNull()], answered: 1000.5) && stale(["at": NSNull()]))
for (k, sub) in [("question", nil), ("message", "permission"), ("message", "elicitation"), ("message", nil)] as [(String, String?)] {
    var s = perm
    var r: [String: Any] = ["k": k, "v": "x"]
    if let sub = sub { r["sub"] = sub }
    s["reason"] = r
    expect("C10: \(k)\(sub.map { " " + $0 } ?? "") is a menu", stale([:], s) && !stale([:], s, answered: 1000.5))
}
var replying = perm
replying["reason"] = ["k": "reply", "v": "Shall I?"]
expect("C10: a question in Claude's reply is no menu", !stale([:], replying))
var working = perm
working["status"] = "working"
expect("C10: a working session takes messages", !stale([:], working))
var noReason = perm
noReason["reason"] = NSNull()
expect("C10: needs_input without a reason kind takes messages", !stale([:], noReason))
expect("C9: the message id", messageId(["mid": "a1"]) == "a1" && messageId(["mid": 5]) == nil
       && messageId(["mid": ""]) == nil && messageId(["mid": String(repeating: "x", count: 200)]) == nil)

// bug 13
expect("bug 13: a uuid is a session id", validSid("0b6f64c2-1234-4abc-9def-0123456789ab"))
for bad in ["", "../x", "a/b", "a.b", "x\u{0}", "é", String(repeating: "a", count: 200)] {
    expect("bug 13: \(bad.debugDescription.prefix(20)) is not a session id", !validSid(bad))
}

// pids from files
expect("pidAlive: a pid above Int32.max is not alive", !pidAlive(99_999_999_999))
expect("pidAlive: this process is alive", pidAlive(Int(getpid())))
expect("pidAlive: 0 and negatives are not", !pidAlive(0) && !pidAlive(-5))

// C3: config.json is read forgivingly
let parsed = Config(try! JSONSerialization.jsonObject(with: Data("""
{"projectRoots": ["~/a", 3, ""], "vault": "", "features": {"wrapup": 1, "mail": true}, "mailServer": "~/m.py"}
""".utf8)))
expect("C3: only non-empty strings are project roots", parsed.projectRoots == ["~/a"], parsed.projectRoots)
expect("C3: an empty vault is no vault", parsed.vault == nil)
expect("C3: a feature switch must be true or false", parsed.wrapup == false && parsed.mail == true)
expect("C3: mailServer is kept", parsed.mailServer == "~/m.py")
expect("C3: no file means the defaults", Config(nil) == Config() && Config().defaultCwd == HOME.path)
expect("C3: ~ is the home folder", expandPath("~/x") == HOME.appendingPathComponent("x").path)

// C5: hosts
expect("C5: Cursor's window is Cursor", editorHost(app: "Cursor", host: "vscode") == "cursor")
expect("C5: Windsurf by host when the window has no app", editorHost(app: nil, host: "windsurf") == "windsurf")
expect("C5: VS Code Insiders is VS Code", editorHost(app: "Visual Studio Code - Insiders", host: nil) == "vscode")
expect("C5: bundle ids", editorBundleId("cursor") == "com.todesktop.230313mzl4w4u92"
       && editorBundleId("windsurf") == "com.exafunction.windsurf" && editorBundleId("x") == "com.microsoft.VSCode")
expect("C5: Enter, Escape and arrows by name", tmuxKeyArgs("\r") == ["Enter"] && tmuxKeyArgs("\u{1b}") == ["Escape"]
       && tmuxKeyArgs("\u{1b}[C") == ["Right"] && tmuxKeyArgs("\u{1b}[D") == ["Left"]
       && tmuxKeyArgs("\u{1b}[A") == ["Up"] && tmuxKeyArgs("\u{1b}[B") == ["Down"])
expect("C5: text is literal, even when it starts with -", tmuxKeyArgs("-x 1") == ["-l", "--", "-x 1"])
let tm: [String: Any] = ["host": "tmux", "tmux_pane": "%12", "tmux_socket": "/private/tmp/tmux-501/default"]
expect("C5: a tmux session's target", tmuxTarget(tm).map { $0.pane == "%12" && $0.socket == "/private/tmp/tmux-501/default" } == true)
for (k, v) in [("tmux_pane", "%1;x"), ("tmux_pane", "1"), ("tmux_pane", "%"), ("tmux_socket", "rel/sock")] {
    var bad = tm; bad[k] = v
    expect("C5: \(k) \(v) is refused", tmuxTarget(bad) == nil)
}
expect("C5: not tmux, no target", tmuxTarget(["host": "vscode", "tmux_pane": "%1", "tmux_socket": "/s"]) == nil)
expect("C5: the parent of this process", parentPid(getpid()) == getppid())

// the app's own language: "auto" follows the system
let sysUk = (Locale.preferredLanguages.first ?? "").lowercased().hasPrefix("uk")
expect("lang: uk and en are what they say", uiIsUkrainian("uk") && !uiIsUkrainian("en"))
expect("lang: auto and none follow the system", uiIsUkrainian("auto") == sysUk && uiIsUkrainian(nil) == sysUk)
