import Foundation

/// The archive: finished chats the user sent away from the board. The hook deletes a
/// session's file two days after it ends, and Claude Code deletes its transcript after 30
/// days, so the archive keeps its own record of each chat (archive.json) and a copy of its
/// transcript (archive/<sid>.jsonl). A chat can then be found, read in the work log and
/// resumed (`claude --resume`) months later. Only the Mac app writes here, on the main
/// thread; transcript copies are made on a background queue.
///
///   archive.json: {"v": 1, "items": [{"sid", "at", "title", "project", "cwd", "prompt",
///                  "last", "created", "ended", "transcript", "tokens", "taskId"}]}
enum Archive {
    static var file: URL { base("archive.json") }
    static var copies: URL { base("archive") }
    static let maxItems = 2000
    /// The newest this many go to the archive view; the file keeps up to maxItems.
    static let listMax = 500

    static func load() -> [[String: Any]] {
        ((readJSON(file) as? [String: Any])?["items"] as? [[String: Any]]) ?? []
    }

    static func save(_ items: [[String: Any]]) {
        writeJSON(["v": 1, "items": Array(items.suffix(maxItems))], file)
    }

    /// A string value, trimmed and cut to n characters; nil when there is none.
    static func clip(_ v: Any?, _ n: Int) -> String? {
        guard let s = v as? String else { return nil }
        let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.isEmpty { return nil }
        return t.count > n ? String(t.prefix(n)) + "…" : t
    }

    static func num(_ v: Any?) -> Double? {
        guard let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), n.doubleValue.isFinite else { return nil }
        return n.doubleValue
    }

    static func copyPath(_ sid: String) -> URL { copies.appendingPathComponent("\(sid).jsonl") }

    /// Puts a chat into the archive, or refreshes its entry. `card` is what only the page
    /// knows: the title the user gave it, its project, its folder, its task and its tokens.
    /// `s` is the session file, when the hook has not deleted it yet.
    @discardableResult
    static func add(sid: String, card: [String: Any], session s: [String: Any]?, now: Double) -> Bool {
        guard validSid(sid) else { return false }
        let old = load().first { $0["sid"] as? String == sid }
        var e: [String: Any] = ["sid": sid, "at": now]
        func put(_ k: String, _ v: Any?) { if let v = v { e[k] = v } else if let o = old?[k] { e[k] = o } }
        let prompt = clip(s?["prompt"], 600)
        var title: String? = clip(card["title"], 200)
        if title == nil { title = clip(s?["title"], 200) }
        if title == nil, let p = prompt {
            let line: Substring = p.split(separator: "\n").first ?? Substring(p)
            title = String(line.prefix(120))
        }
        put("title", title)
        put("project", clip(card["project"], 120))
        put("cwd", clip(card["cwd"], 1000) ?? clip(s?["cwd"], 1000))
        put("prompt", prompt)
        put("last", clip(s?["reply"], 1200) ?? clip(s?["last_message"], 1200))
        put("created", num(s?["created"]))
        let ended = num(s?["ended"]) ?? (s?["status"] as? String == "ended" ? num(s?["updated"]) : nil)
        put("ended", ended)
        put("transcript", clip(s?["transcript"], 2000))
        put("taskId", clip(card["taskId"], 80))
        put("tokens", num(card["tokens"]))
        if card["auto"] as? Bool == true { e["auto"] = true }
        if e["title"] == nil && e["prompt"] == nil && e["transcript"] == nil { return false }
        var items = load().filter { $0["sid"] as? String != sid }
        items.append(e)
        save(items)
        if let t = e["transcript"] as? String { keepCopy(sid, from: (t as NSString).expandingTildeInPath) }
        return true
    }

    /// A copy of the transcript in archive/, made off the main thread. A copy made earlier
    /// is replaced: the chat may have gone on since.
    static func keepCopy(_ sid: String, from path: String) {
        DispatchQueue.global(qos: .utility).async {
            guard fm.fileExists(atPath: path) else { return }
            try? fm.createDirectory(at: copies, withIntermediateDirectories: true)
            let dst = copyPath(sid)
            let tmp = copies.appendingPathComponent(".\(sid).\(getpid()).tmp")
            try? fm.removeItem(at: tmp)
            do {
                try fm.copyItem(at: URL(fileURLWithPath: path), to: tmp)
                rename(tmp.path, dst.path)
            } catch {
                try? fm.removeItem(at: tmp)
            }
        }
    }

    /// Takes a chat out of the archive. With `forget`, its transcript copy goes too.
    @discardableResult
    static func remove(_ sid: String, forget: Bool = false) -> Bool {
        guard validSid(sid) else { return false }
        let items = load()
        let rest = items.filter { $0["sid"] as? String != sid }
        if rest.count == items.count { return false }
        save(rest)
        if forget { try? fm.removeItem(at: copyPath(sid)) }
        return true
    }

    /// Before a chat is resumed: Claude Code may have deleted its transcript (after 30
    /// days), and `claude --resume` needs it in its place. The copy goes back there, dated
    /// now, so Claude Code's own cleanup at start does not take it again.
    static func restoreTranscript(_ e: [String: Any]) {
        guard let sid = e["sid"] as? String, validSid(sid), let t = e["transcript"] as? String else { return }
        let path = (t as NSString).expandingTildeInPath
        let copy = copyPath(sid)
        guard !fm.fileExists(atPath: path), fm.fileExists(atPath: copy.path) else { return }
        try? fm.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        if (try? fm.copyItem(at: copy, to: URL(fileURLWithPath: path))) != nil {
            try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: path)
        }
    }

    /// Where the work log reads an archived chat: its transcript, else the archive's copy.
    static func transcript(_ sid: String) -> String? {
        guard validSid(sid), let e = load().first(where: { $0["sid"] as? String == sid }) else { return nil }
        if let t = e["transcript"] as? String {
            let p = (t as NSString).expandingTildeInPath
            if fm.fileExists(atPath: p) { return p }
        }
        let c = copyPath(sid).path
        return fm.fileExists(atPath: c) ? c : nil
    }

    /// For the board: when each chat was archived, for the chats whose session file is still
    /// there (the others are not on the board anyway). A chat that was written to again
    /// after it was archived (working or waiting since) leaves the archive by itself.
    static func board(_ sessions: [[String: Any]]) -> [String: Double] {
        // read every second: the file is parsed again only when it changed
        let mtime = (try? fm.attributesOfItem(atPath: file.path)[.modificationDate] as? Date) ?? nil
        guard let mt = mtime else { cache = nil; return [:] }
        if cache?.mtime != mt {
            var m: [String: Double] = [:]
            for e in load() { if let sid = e["sid"] as? String, let a = num(e["at"]) { m[sid] = a } }
            cache = (mt, m)
        }
        let at = cache?.at ?? [:]
        if at.isEmpty { return [:] }
        var out: [String: Double] = [:]
        var back: [String] = []
        for s in sessions {
            guard let sid = s["session_id"] as? String, let a = at[sid] else { continue }
            let st = s["status"] as? String ?? ""
            let alive = (s["alive"] as? Bool) ?? true
            if alive, st == "working" || st == "needs_input", let sa = num(s["status_at"]), sa > a + 1 {
                back.append(sid)
            } else {
                out[sid] = a
            }
        }
        if !back.isEmpty { save(load().filter { !back.contains($0["sid"] as? String ?? "") }) }
        return out
    }
    /// archive.json's date and what board() read from it.
    private static var cache: (mtime: Date, at: [String: Double])?

    /// Closed chats go to the archive by themselves (Settings "autoArchive", on unless turned
    /// off), when they leave the board: 15 minutes after they close, or after a day when the
    /// board shows closed sessions. A chat the user hid, or deleted from the archive while its
    /// session file was still there (the page hides it then), is left alone, and so is one
    /// with nothing in it. The hook keeps a closed chat's file until it is archived (hooklib.py
    /// cleanup), so a Mac that was off for two days loses nothing. Returns how many went.
    @discardableResult
    static func auto(sessions: [[String: Any]], tasks: [String: Any], showClosed: Bool, now: Double) -> Int {
        let have = Set(load().compactMap { $0["sid"] as? String })
        let metas = tasks["sessions"] as? [String: Any] ?? [:]
        let list = tasks["tasks"] as? [[String: Any]] ?? []
        let delay: Double = showClosed ? 86_400 : 900
        var n = 0
        for s in sessions {
            guard let sid = s["session_id"] as? String, validSid(sid), !have.contains(sid) else { continue }
            let updated = num(s["updated"]) ?? 0
            let alive = s["alive"] as? Bool
            // the page's liveState(): ended, its process gone, or silent for six hours
            let ended = (s["status"] as? String) == "ended" || alive == false || (alive == nil && now - updated > 6 * 3600)
            guard ended, now - (num(s["ended"]) ?? updated) >= delay else { continue }
            let meta = metas[sid] as? [String: Any] ?? [:]
            if meta["hidden"] as? Bool == true { continue }
            let task = (s["task_id"] as? String).flatMap { id in list.first { $0["id"] as? String == id } }
            let sl = s["sl"] as? [String: Any]
            let filled = task != nil || [s["prompt"], s["title"], s["last_message"], sl?["session_name"]]
                .contains { ($0 as? String).map { !$0.isEmpty } ?? false }
            guard filled else { continue }
            // a session file writes a missing value as null, so each step skips null and ""
            let text = { (v: Any?) -> String? in (v as? String).flatMap { $0.isEmpty ? nil : $0 } }
            var card: [String: Any] = ["auto": true]
            if let v = text(task?["title"]) ?? text(meta["title"]) ?? text(sl?["session_name"]) { card["title"] = v }
            // as projectOfSession() in ui/app.js: the project the user picked wins, even "none"
            let project = text(task?["project"]) ?? (meta.keys.contains("project") ? text(meta["project"])
                : text(s["launch_project"]) ?? text(s["text_project"]) ?? text(s["cwd_project"]))
            if let p = project { card["project"] = p }
            if let c = text(s["cwd"]) ?? text(task?["cwd"]) { card["cwd"] = c }
            if let id = text(task?["id"]) { card["taskId"] = id }
            let full = readJSON(base("sessions/\(sid).json")) as? [String: Any] ?? s
            if add(sid: sid, card: card, session: full, now: now) { n += 1 }
        }
        return n
    }

    /// For the archive view, newest first: each entry with whether its session still runs
    /// (`alive`: the card returns to the board instead of a second `claude --resume`) and
    /// whether it can be resumed (a transcript or the archive's copy of it is there).
    static func list() -> [String: Any] {
        let items = load()
        var out: [[String: Any]] = []
        for e in items.reversed().prefix(listMax) {
            var x = e
            let sid = e["sid"] as? String ?? ""
            let s = validSid(sid) ? readJSON(base("sessions/\(sid).json")) as? [String: Any] : nil
            let pid = (s?["pid"] as? NSNumber)?.intValue ?? 0
            x["alive"] = s != nil && (s?["status"] as? String) != "ended" && pid > 0 && pidAlive(pid)
            let t = (e["transcript"] as? String).map { ($0 as NSString).expandingTildeInPath }
            let has = t.map { fm.fileExists(atPath: $0) } ?? false
            x["resumable"] = has || fm.fileExists(atPath: copyPath(sid).path)
            x["copy"] = fm.fileExists(atPath: copyPath(sid).path)
            out.append(x)
        }
        return ["items": out, "total": items.count]
    }
}
