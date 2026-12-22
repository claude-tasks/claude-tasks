import Foundation

/// The "Хід роботи" tab: a Claude Code transcript (one JSON object per line) read into a
/// short list of events the page draws as a timeline, like the VS Code panel.
///
/// Events, in file order, each with `t` (seconds since 1970) and `id`:
///   user     a prompt the user typed (`mid`: typed while Claude was working)
///   peer     a message from another Claude session (`name`)
///   cmd      a slash command
///   note     a line from the harness: an agent finished, a request interrupted
///   text     Claude's words
///   tool     a tool call: `name`, `inp` (its input, long strings cut)
///   res      a tool's result for the call `id`: `out`, `err`, `n` lines, `cut`
///   end      the turn ended, `ms` long
///   compact  the conversation was summarised to free context (`text`)
/// Thinking, the harness's own records and subagents' inner steps are left out.
enum Timeline {
    static let maxOut = 4000, maxOutLines = 40, maxText = 20000, maxPrompt = 8000, maxInp = 3000

    /// `from`: everything after this byte offset (the live update). Otherwise the last `limit`
    /// visible events that end before `before` (nil: the end of the file).
    static func read(path: String, from: Int?, before: Int?, limit: Int) -> [String: Any] {
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: path), options: .alwaysMapped) else {
            return ["error": "missing", "events": [], "start": 0, "end": 0, "more": false]
        }
        return data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> [String: Any] in
            let b = raw.bindMemory(to: UInt8.self)
            let size = b.count
            // only whole lines: a line still being written ends without "\n"
            var end = size
            while end > 0 && b[end - 1] != 10 { end -= 1 }

            func lineEvents(_ s: Int, _ e: Int) -> [[String: Any]] {
                guard e > s, let base = b.baseAddress,
                      let o = try? JSONSerialization.jsonObject(with: Data(bytes: base + s, count: e - s)) as? [String: Any]
                else { return [] }
                return events(o)
            }

            if let from = from {
                if from > size { return ["reset": true, "events": [], "start": 0, "end": end, "more": false] }
                var out: [[String: Any]] = []
                var s = from
                var i = from
                while i < end {
                    if b[i] == 10 { out += lineEvents(s, i); s = i + 1 }
                    i += 1
                }
                return ["events": out, "start": from, "end": max(end, from), "more": false]
            }

            let stop = min(before ?? end, end)
            var chunks: [[[String: Any]]] = []
            var seen = 0
            var e = stop
            var i = stop - 1
            var start = stop
            while i >= 0 && seen < limit {
                if i == 0 || b[i - 1] == 10 {
                    let s = i
                    let lineEnd = (e > s && b[e - 1] == 10) ? e - 1 : e
                    let evs = lineEvents(s, lineEnd)
                    if !evs.isEmpty {
                        chunks.append(evs)
                        seen += evs.filter { ($0["k"] as? String) != "res" }.count
                    }
                    start = s
                    e = s
                }
                i -= 1
            }
            return ["events": Array(chunks.reversed().joined()), "start": start, "end": stop, "more": start > 0]
        }
    }

    // ----- one transcript line -----

    static let iso: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    static let isoPlain = ISO8601DateFormatter()

    static func time(_ v: Any?) -> Double {
        guard let s = v as? String else { return 0 }
        return (iso.date(from: s) ?? isoPlain.date(from: s))?.timeIntervalSince1970 ?? 0
    }

    static func events(_ d: [String: Any]) -> [[String: Any]] {
        if d["isSidechain"] as? Bool == true { return [] }
        let type = d["type"] as? String ?? ""
        let t = time(d["timestamp"])
        let uuid = d["uuid"] as? String ?? ""
        let msg = d["message"] as? [String: Any] ?? [:]
        switch type {
        case "user":
            if d["isCompactSummary"] as? Bool == true {
                return [["k": "compact", "t": t, "id": uuid, "text": cut(text(of: msg["content"]), maxPrompt)]]
            }
            if d["isMeta"] as? Bool == true { return [] }
            var out: [[String: Any]] = []
            var words: [String] = []
            if let s = msg["content"] as? String { words.append(s) }
            for (n, blk) in ((msg["content"] as? [Any]) ?? []).enumerated() {
                guard let blk = blk as? [String: Any] else { continue }
                switch blk["type"] as? String {
                case "tool_result":
                    out.append(result(blk, t: t, fallback: "\(uuid).\(n)"))
                case "text":
                    if let s = blk["text"] as? String { words.append(s) }
                case "image":
                    words.append("[image]")
                default: break
                }
            }
            let said = words.joined(separator: "\n")
            if !said.isEmpty, let ev = prompt(said, origin: d["origin"] as? [String: Any], t: t, id: uuid, mid: false) {
                out.insert(ev, at: 0)
            }
            return out
        case "assistant":
            var out: [[String: Any]] = []
            for (n, blk) in ((msg["content"] as? [Any]) ?? []).enumerated() {
                guard let blk = blk as? [String: Any] else { continue }
                switch blk["type"] as? String {
                case "text":
                    let s = (blk["text"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    if !s.isEmpty { out.append(["k": "text", "t": t, "id": "\(uuid).\(n)", "text": cut(s, maxText)]) }
                case "tool_use":
                    out.append(["k": "tool", "t": t, "id": blk["id"] as? String ?? "\(uuid).\(n)",
                                "name": blk["name"] as? String ?? "?", "inp": trim(blk["input"] ?? [:], 0)])
                default: break
                }
            }
            return out
        case "attachment":
            // a message typed while Claude was working reaches it as a queued command
            guard let a = d["attachment"] as? [String: Any], a["type"] as? String == "queued_command" else { return [] }
            let said = text(of: a["prompt"])
            guard !said.isEmpty, let ev = prompt(said, origin: nil, t: t, id: uuid, mid: true) else { return [] }
            return [ev]
        case "system":
            if d["subtype"] as? String == "turn_duration" {
                return [["k": "end", "t": t, "id": uuid, "ms": (d["durationMs"] as? NSNumber)?.doubleValue ?? 0]]
            }
            return []
        default:
            return []
        }
    }

    /// A user line: what the user typed, or what the harness put in the user's place.
    static func prompt(_ raw: String, origin: [String: Any]?, t: Double, id: String, mid: Bool) -> [String: Any]? {
        if origin?["kind"] as? String == "peer" {
            let body = origin?["body"] as? String ?? clean(raw)
            return ["k": "peer", "t": t, "id": id, "name": origin?["name"] as? String ?? "", "text": cut(body, maxPrompt)]
        }
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("<local-command-stdout>") || s.hasPrefix("<local-command-caveat>") || s.hasPrefix("<local-command-stderr>") {
            return nil
        }
        if s.contains("<command-name>") {
            let name = tag(s, "command-name") ?? ""
            let args = tag(s, "command-args") ?? ""
            return ["k": "cmd", "t": t, "id": id, "text": (name + " " + args).trimmingCharacters(in: .whitespaces)]
        }
        if s.hasPrefix("<task-notification>") {
            let what = tag(s, "summary") ?? tag(s, "status") ?? ""
            return ["k": "note", "t": t, "id": id, "what": "task", "text": cut(what, 600)]
        }
        if s.hasPrefix("[Request interrupted by user") {
            return ["k": "note", "t": t, "id": id, "what": "interrupt", "text": ""]
        }
        let said = clean(s)
        if said.isEmpty { return nil }
        var ev: [String: Any] = ["k": "user", "t": t, "id": id, "text": cut(said, maxPrompt)]
        if mid { ev["mid"] = true }
        return ev
    }

    static func result(_ blk: [String: Any], t: Double, fallback: String) -> [String: Any] {
        let full = text(of: blk["content"])
        let lines = full.split(separator: "\n", omittingEmptySubsequences: false)
        var out = lines.prefix(maxOutLines).joined(separator: "\n")
        var cutOff = lines.count > maxOutLines
        if out.count > maxOut { out = String(out.prefix(maxOut)); cutOff = true }
        return ["k": "res", "t": t, "id": blk["tool_use_id"] as? String ?? fallback,
                "out": out, "err": blk["is_error"] as? Bool ?? false, "n": lines.count, "cut": cutOff]
    }

    /// Text of a message's content: a string, or the text parts of a list (pictures as [image]).
    static func text(of v: Any?) -> String {
        if let s = v as? String { return s }
        guard let a = v as? [Any] else { return "" }
        return a.compactMap { x -> String? in
            guard let x = x as? [String: Any] else { return nil }
            if x["type"] as? String == "image" { return "[image]" }
            return x["text"] as? String
        }.joined(separator: "\n")
    }

    /// The harness's reminders are not the user's words.
    static func clean(_ s: String) -> String {
        var r = s
        while let a = r.range(of: "<system-reminder>") {
            if let b = r.range(of: "</system-reminder>", range: a.upperBound..<r.endIndex) {
                r.removeSubrange(a.lowerBound..<b.upperBound)
            } else {
                r.removeSubrange(a.lowerBound..<r.endIndex)
            }
        }
        return r.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func tag(_ s: String, _ name: String) -> String? {
        guard let a = s.range(of: "<\(name)>"), let b = s.range(of: "</\(name)>", range: a.upperBound..<s.endIndex)
        else { return nil }
        return String(s[a.upperBound..<b.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func cut(_ s: String, _ n: Int) -> String { s.count > n ? String(s.prefix(n)) + "…" : s }

    /// A tool's input with long strings and lists shortened, so one call stays small.
    static func trim(_ v: Any, _ depth: Int) -> Any {
        if let s = v as? String { return cut(s, maxInp) }
        if depth > 4 { return "…" }
        if let d = v as? [String: Any] {
            var o: [String: Any] = [:]
            for (k, x) in d { o[k] = trim(x, depth + 1) }
            return o
        }
        if let a = v as? [Any] { return a.prefix(30).map { trim($0, depth + 1) } }
        return v
    }

    /// `ClaudeTasks --timeline <transcript> [limit]` prints the tail as JSON (for the tests).
    static func cli(_ args: [String]) {
        guard let i = args.firstIndex(of: "--timeline"), i + 1 < args.count else { return }
        let limit = i + 2 < args.count ? Int(args[i + 2]) ?? 150 : 150
        var out = read(path: args[i + 1], from: nil, before: nil, limit: limit)
        if let j = args.firstIndex(of: "--from"), j + 1 < args.count, let f = Int(args[j + 1]) {
            out = read(path: args[i + 1], from: f, before: nil, limit: limit)
        }
        if let j = args.firstIndex(of: "--before"), j + 1 < args.count, let f = Int(args[j + 1]) {
            out = read(path: args[i + 1], from: nil, before: f, limit: limit)
        }
        if let d = try? JSONSerialization.data(withJSONObject: out, options: [.sortedKeys]) {
            FileHandle.standardOutput.write(d)
        }
        exit(0)
    }
}
