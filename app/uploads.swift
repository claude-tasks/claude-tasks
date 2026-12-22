// Files the user attaches with the "+" on a card: picked in the Mac's open panel, or
// sent from the phone. Each is copied to ~/.claude-tasks/uploads/<date>/ under a plain
// name, and the message to Claude carries that path. Claude Code then reads the copy
// there, so macOS never has to ask VS Code for the Desktop, Downloads or Documents folder.
// An iPhone photo in HEIC also gets a JPEG beside it, because Claude cannot view HEIC.

import Foundation

enum Uploads {
    /// The most one file from the phone may weigh.
    static let maxPhone = 50 * 1024 * 1024

    static var dir: URL {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "yyyy-MM-dd"
        return base("uploads").appendingPathComponent(f.string(from: Date()))
    }

    /// A name that reads safely in a terminal line: letters (any alphabet), digits, dot,
    /// dash and underscore; spaces and everything else become "_". Never empty or hidden.
    static func clean(_ name: String) -> String {
        let last = (name as NSString).lastPathComponent.precomposedStringWithCanonicalMapping
        var out = ""
        for u in last.unicodeScalars {
            let keep = CharacterSet.alphanumerics.contains(u) || u == "." || u == "-" || u == "_"
            out.unicodeScalars.append(keep ? u : "_")
        }
        while out.hasPrefix(".") { out.removeFirst() }
        if out.count > 100 {
            let ext = String((out as NSString).pathExtension.prefix(12))
            let stem = String((out as NSString).deletingPathExtension.prefix(80))
            out = ext.isEmpty ? stem : stem + "." + ext
        }
        return out.isEmpty ? "file" : out
    }

    /// Where a new file of that name goes: name.ext, then name-2.ext, name-3.ext…
    static func target(_ name: String) -> URL {
        let d = dir
        try? fm.createDirectory(at: d, withIntermediateDirectories: true)
        let n = clean(name)
        let ext = (n as NSString).pathExtension, stem = (n as NSString).deletingPathExtension
        var url = d.appendingPathComponent(n)
        var i = 2
        while fm.fileExists(atPath: url.path) {
            url = d.appendingPathComponent(ext.isEmpty ? "\(stem)-\(i)" : "\(stem)-\(i).\(ext)")
            i += 1
        }
        return url
    }

    /// A file from the phone. Returns the path Claude should open, or nil.
    static func store(_ data: Data, name: String) -> String? {
        let url = target(name)
        do { try data.write(to: url, options: .withoutOverwriting) } catch { return nil }
        return viewable(url)
    }

    /// A file picked on the Mac. Returns the path Claude should open, or nil.
    static func copy(_ src: URL) -> String? {
        let url = target(src.lastPathComponent)
        do { try fm.copyItem(at: src, to: url) } catch { return nil }
        return viewable(url)
    }

    /// The path to hand to Claude: a HEIC or HEIF photo is converted to a JPEG next to it
    /// (sips is part of macOS); if that fails, the original path.
    static func viewable(_ url: URL) -> String {
        let ext = url.pathExtension.lowercased()
        guard ext == "heic" || ext == "heif" else { return url.path }
        var jpg = url.deletingPathExtension().appendingPathExtension("jpg")
        var i = 2
        while fm.fileExists(atPath: jpg.path) {
            jpg = url.deletingLastPathComponent()
                .appendingPathComponent(url.deletingPathExtension().lastPathComponent + "-\(i).jpg")
            i += 1
        }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/sips")
        p.arguments = ["-s", "format", "jpeg", url.path, "--out", jpg.path]
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { return url.path }
        p.waitUntilExit()
        return p.terminationStatus == 0 && fm.fileExists(atPath: jpg.path) ? jpg.path : url.path
    }
}
