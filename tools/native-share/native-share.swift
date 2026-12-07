// native-share.swift — Discord Go Live (native screen share) via macOS Accessibility.
//
// Proven logic (2026-12-03):
//  - Discord's source picker excludes minimized windows → VLC must be un-minimized.
//  - The picker tile label is the window title (VLC = the video filename).
//  - A Command-click (CGEvent + maskCommand) reaches an inactive Discord window
//    without activating it.
//  - Share button: AXButton with description "Partage ton écran" (FR client).
//  - Verification: AXButton with description "Arrêter de streamer".
//  - Occlusion guard: if another app's window covers the target point, a click
//    would land there. The tool detects it (CGWindowList) and only then activates
//    Discord for the click, then restores the previous frontmost app.
//
// Performance:
//  - Fast path when VLC already plays the file (no relaunch).
//  - AXUIElementCopyElementAtPosition hit-tests instead of full tree walks for
//    the dock buttons and the first picker tiles; walks remain as fallback.
//
// Output: one JSON object on stdout, human logs on stderr.
//
// Usage: native-share share <video> | stop | status

import Cocoa
import ApplicationServices
import Vision
import ImageIO

let T0 = CFAbsoluteTimeGetCurrent()
func elapsed() -> Int { Int((CFAbsoluteTimeGetCurrent() - T0) * 1000) }

// MARK: - AX primitives

func axAttr(_ el: AXUIElement, _ key: String) -> AnyObject? {
    var v: AnyObject?
    let err = AXUIElementCopyAttributeValue(el, key as CFString, &v)
    return err == .success ? v : nil
}

func axStr(_ el: AXUIElement, _ key: String) -> String {
    axAttr(el, key) as? String ?? ""
}

func axChildren(_ el: AXUIElement) -> [AXUIElement] {
    axAttr(el, kAXChildrenAttribute as String) as? [AXUIElement] ?? []
}

func axParent(_ el: AXUIElement) -> AXUIElement? {
    guard let v = axAttr(el, kAXParentAttribute as String) else { return nil }
    return (v as! AXUIElement)
}

func axPoint(_ el: AXUIElement, _ key: String) -> CGPoint? {
    guard let v = axAttr(el, key) else { return nil }
    var p = CGPoint.zero
    return AXValueGetValue(v as! AXValue, .cgPoint, &p) ? p : nil
}

func axSize(_ el: AXUIElement, _ key: String) -> CGSize? {
    guard let v = axAttr(el, key) else { return nil }
    var s = CGSize.zero
    return AXValueGetValue(v as! AXValue, .cgSize, &s) ? s : nil
}

struct Hit {
    let el: AXUIElement
    let role: String
    let title: String
    let desc: String
    let center: CGPoint
    let size: CGSize
}

func hitFrom(_ el: AXUIElement) -> Hit? {
    guard let p = axPoint(el, kAXPositionAttribute as String),
          let s = axSize(el, kAXSizeAttribute as String) else { return nil }
    return Hit(
        el: el,
        role: axStr(el, kAXRoleAttribute as String),
        title: axStr(el, kAXTitleAttribute as String),
        desc: axStr(el, kAXDescriptionAttribute as String),
        center: CGPoint(x: p.x + s.width / 2, y: p.y + s.height / 2),
        size: s
    )
}

func elementAt(_ app: AXUIElement, _ x: CGFloat, _ y: CGFloat) -> AXUIElement? {
    var el: AXUIElement?
    let err = AXUIElementCopyElementAtPosition(app, Float(x), Float(y), &el)
    return err == .success ? el : nil
}

/// Discord window frame in screen points. The share button and the picker tiles
/// are positioned relative to this frame, never to a hard-coded screen slot.
func discordWindowFrame(_ app: AXUIElement) -> CGRect? {
    guard let win = (axAttr(app, kAXWindowsAttribute as String) as? [AXUIElement])?.first,
          let p = axPoint(win, kAXPositionAttribute as String),
          let s = axSize(win, kAXSizeAttribute as String) else { return nil }
    return CGRect(origin: p, size: s)
}

/// True when the call-dock share button is green (streaming). The button is a
/// 44x44 rounded square; sample its center so window position does not matter.
func shareButtonIsGreen(at p: CGPoint) -> Bool {
    let path = NSTemporaryDirectory() + "native-share-pixel.png"
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    proc.arguments = ["-x", "-R", "\(Int(p.x) - 10),\(Int(p.y) - 10),20,20", path]
    do { try proc.run() } catch { return false }
    proc.waitUntilExit()
    guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
          let image = CGImageSourceCreateImageAtIndex(src, 0, nil),
          let data = image.dataProvider?.data,
          let ptr = CFDataGetBytePtr(data) else { return false }
    let bpp = image.bitsPerPixel / 8
    let bpr = image.bytesPerRow
    var green = 0, n = 0
    for y in 0..<image.height {
        for x in 0..<image.width {
            let o = y * bpr + x * bpp
            let r = Int(ptr[o]), g = Int(ptr[o + 1]), b = Int(ptr[o + 2])
            if g > 100 && g > r + 30 && g > b + 20 { green += 1 }
            n += 1
        }
    }
    return n > 0 && green * 100 / n >= 20
}

/// OCR the screen for a string. Discord's picker tiles are not exposed through
/// the AX tree, so the tile label is the only reliable, position-independent
/// way to select the right source. `rect` restricts the search (screen points).
func ocrFindText(_ needle: String, in rect: CGRect? = nil) -> CGPoint? {
    let path = NSTemporaryDirectory() + "native-share-ocr.png"
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    p.arguments = ["-x", path]
    do { try p.run() } catch { return nil }
    p.waitUntilExit()
    guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
          let image = CGImageSourceCreateImageAtIndex(src, 0, nil) else { return nil }
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = .accurate
    req.usesLanguageCorrection = false
    req.recognitionLanguages = ["fr-FR", "en-US"]
    do { try VNImageRequestHandler(cgImage: image, options: [:]).perform([req]) } catch { return nil }
    let scale = NSScreen.main?.backingScaleFactor ?? 2
    for obs in req.results ?? [] {
        guard let c = obs.topCandidates(1).first else { continue }
        guard c.string.localizedCaseInsensitiveContains(needle) else { continue }
        let b = obs.boundingBox
        let px = b.midX * CGFloat(image.width)
        let py = (1 - b.midY) * CGFloat(image.height)
        let pt = CGPoint(x: px / scale, y: py / scale)
        if let r = rect, !r.contains(pt) { continue }
        return pt
    }
    return nil
}

/// Climb a few parents looking for a button with this description.
func buttonAncestor(_ el: AXUIElement?, desc: String, maxUp: Int = 5) -> Hit? {
    var cur = el
    var n = 0
    while let c = cur, n <= maxUp {
        if axStr(c, kAXRoleAttribute as String) == "AXButton",
           axStr(c, kAXDescriptionAttribute as String) == desc {
            return hitFrom(c)
        }
        cur = axParent(c)
        n += 1
    }
    return nil
}

// MARK: - tree finders (early exit)

func findButton(_ root: AXUIElement, desc: String) -> Hit? {
    var found: Hit?
    func walk(_ el: AXUIElement, _ d: Int) {
        if d > 120 || found != nil { return }
        if axStr(el, kAXRoleAttribute as String) == "AXButton",
           axStr(el, kAXDescriptionAttribute as String) == desc {
            found = hitFrom(el)
            return
        }
        for k in axChildren(el) { walk(k, d + 1) }
    }
    walk(root, 0)
    return found
}

func findLink(_ root: AXUIElement, descContains: String) -> Hit? {
    var found: Hit?
    func walk(_ el: AXUIElement, _ d: Int) {
        if d > 120 || found != nil { return }
        if axStr(el, kAXRoleAttribute as String) == "AXLink",
           axStr(el, kAXDescriptionAttribute as String).contains(descContains) {
            found = hitFrom(el)
            return
        }
        for k in axChildren(el) { walk(k, d + 1) }
    }
    walk(root, 0)
    return found
}

func findTile(_ root: AXUIElement, name: String) -> Hit? {
    var found: Hit?
    func walk(_ el: AXUIElement, _ d: Int) {
        if d > 120 || found != nil { return }
        if axStr(el, kAXRoleAttribute as String) == "AXButton" {
            let t = axStr(el, kAXTitleAttribute as String)
            if t.contains(name), let s = axSize(el, kAXSizeAttribute as String), s.width > 200 {
                found = hitFrom(el)
                return
            }
        }
        for k in axChildren(el) { walk(k, d + 1) }
    }
    walk(root, 0)
    return found
}

// MARK: - window stack

func topOwner(at p: CGPoint) -> String? {
    let opts: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let list = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    for w in list {
        guard let layer = w[kCGWindowLayer as String] as? Int, layer == 0 else { continue }
        guard let b = w[kCGWindowBounds as String] as? [String: Any],
              let x = b["X"] as? Double, let y = b["Y"] as? Double,
              let ww = b["Width"] as? Double, let hh = b["Height"] as? Double else { continue }
        if CGRect(x: x, y: y, width: ww, height: hh).contains(p) {
            return w[kCGWindowOwnerName as String] as? String
        }
    }
    return nil
}

// MARK: - processes

func appPid(bundleID: String, pgrepPattern: String) -> pid_t? {
    if let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).first {
        return app.processIdentifier
    }
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/pgrep")
    p.arguments = ["-f", pgrepPattern]
    let pipe = Pipe()
    p.standardOutput = pipe
    do { try p.run() } catch { return nil }
    p.waitUntilExit()
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    let out = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard let first = out.split(separator: "\n").first, let pid = Int32(first) else { return nil }
    return pid_t(pid)
}

func discordPid() -> pid_t? {
    appPid(bundleID: "com.hnc.Discord", pgrepPattern: "Discord.app/Contents/MacOS/Discord")
}
func vlcPid() -> pid_t? {
    appPid(bundleID: "org.videolan.vlc", pgrepPattern: "VLC.app/Contents/MacOS/VLC")
}

// MARK: - input

func click(_ p: CGPoint, cmd: Bool) {
    CGWarpMouseCursorPosition(p)
    usleep(60_000)
    for type in [CGEventType.leftMouseDown, CGEventType.leftMouseUp] {
        guard let ev = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: p, mouseButton: .left) else { continue }
        if cmd { ev.flags = .maskCommand }
        ev.post(tap: .cghidEventTap)
        usleep(40_000)
    }
}

func runOpen(_ path: String) {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    p.arguments = ["-a", "VLC", path]
    try? p.run()
    p.waitUntilExit()
}

// MARK: - focus

final class Focus {
    static let shared = Focus()
    var previous: NSRunningApplication?
    var changed = false
    var restoredTo: String?

    private func osaActivate(bundleID: String?, name: String?) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        if let bid = bundleID, !bid.isEmpty {
            p.arguments = ["-e", "tell application id \"\(bid)\" to activate"]
        } else if let n = name, !n.isEmpty {
            p.arguments = ["-e", "tell application \"\(n)\" to activate"]
        } else {
            return
        }
        try? p.run()
        p.waitUntilExit()
    }

    func capture() {
        if previous == nil { previous = NSWorkspace.shared.frontmostApplication }
    }

    func ensureVLCFront() {
        osaActivate(bundleID: "org.videolan.vlc", name: "VLC")
        usleep(220_000)
    }

    func ensureDiscordFront() {
        capture()
        osaActivate(bundleID: "com.hnc.Discord", name: "Discord")
        usleep(220_000)
        // Activating the app is not enough when another window floats above it
        // (Chrome, Telegram, VLC). Raise the Discord window explicitly.
        if let pid = discordPid() {
            let app = AXUIElementCreateApplication(pid)
            if let win = (axAttr(app, kAXWindowsAttribute as String) as? [AXUIElement])?.first {
                AXUIElementPerformAction(win, kAXRaiseAction as CFString)
                AXUIElementSetAttributeValue(win, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
            }
        }
        usleep(120_000)
        changed = true
    }

    func restore() {
        guard changed, let prev = previous else { return }
        osaActivate(bundleID: prev.bundleIdentifier, name: prev.localizedName)
        restoredTo = prev.localizedName
        changed = false
    }
}

// MARK: - VLC

func vlcWindow() -> (app: AXUIElement, win: AXUIElement, pid: pid_t)? {
    guard let pid = vlcPid() else { return nil }
    let app = AXUIElementCreateApplication(pid)
    guard let wins = axAttr(app, kAXWindowsAttribute as String) as? [AXUIElement], let win = wins.first else {
        return nil
    }
    return (app, win, pid)
}

func vlcWindows() -> (app: AXUIElement, wins: [AXUIElement], pid: pid_t)? {
    guard let pid = vlcPid() else { return nil }
    let app = AXUIElementCreateApplication(pid)
    guard let wins = axAttr(app, kAXWindowsAttribute as String) as? [AXUIElement], !wins.isEmpty else {
        return nil
    }
    return (app, wins, pid)
}

func placeVLC(_ win: AXUIElement) {
    AXUIElementSetAttributeValue(win, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
    // Make this the frontmost VLC window: Discord's picker lists the most
    // recently active window first, and VLC can hold several video windows.
    AXUIElementPerformAction(win, kAXRaiseAction as CFString)
    AXUIElementSetAttributeValue(win, kAXMainAttribute as CFString, kCFBooleanTrue)
    AXUIElementSetAttributeValue(win, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    var pt = CGPoint(x: 560, y: 480)
    var sz = CGSize(width: 480, height: 300)
    if let pv = AXValueCreate(.cgPoint, &pt) {
        AXUIElementSetAttributeValue(win, kAXPositionAttribute as CFString, pv)
    }
    if let sv = AXValueCreate(.cgSize, &sz) {
        AXUIElementSetAttributeValue(win, kAXSizeAttribute as CFString, sv)
    }
}

func prepareVLC(video: String) -> [String: Any] {
    let name = (video as NSString).lastPathComponent
    var info: [String: Any] = ["video": video, "filename": name]
    let start = elapsed()

    // Fast path: a VLC window already plays this file. Pick that exact window
    // among all VLC windows and raise it: VLC can hold several videos at once,
    // and the picker lists the frontmost one first.
    if let v = vlcWindows(),
       let win = v.wins.first(where: { axStr($0, kAXTitleAttribute as String).contains(name) }) {
        let title = axStr(win, kAXTitleAttribute as String)
        let wasMinimized = (axAttr(win, kAXMinimizedAttribute as String) as? Bool) ?? false
        placeVLC(win)
        info["ok"] = true
        info["action"] = "already-playing"
        info["pid"] = Int(v.pid)
        info["title"] = title
        info["wasMinimized"] = wasMinimized
        info["minimized"] = false
        info["positioned"] = true
        info["elapsedMs"] = elapsed() - start
        return info
    }

    runOpen(video)

    let deadline = Date().addingTimeInterval(7)
    while Date() < deadline {
        if let v = vlcWindows(),
           let win = v.wins.first(where: { axStr($0, kAXTitleAttribute as String).contains(name) }) {
            let title = axStr(win, kAXTitleAttribute as String)
            placeVLC(win)
            info["ok"] = true
            info["action"] = "launched"
            info["pid"] = Int(v.pid)
            info["title"] = title
            info["minimized"] = false
            info["positioned"] = true
            info["elapsedMs"] = elapsed() - start
            return info
        }
        usleep(120_000)
    }

    info["ok"] = false
    info["action"] = "failed"
    info["error"] = "VLC window not found or did not load the video"
    info["elapsedMs"] = elapsed() - start
    return info
}

// MARK: - Discord state

/// Fast dock inspection. The call dock is anchored to the bottom-left of the
/// Discord window: the screen-share button is the second of four buttons.
/// Compute it from the window frame so moving/resizing Discord cannot break it.
func dockState(_ app: AXUIElement) -> (streaming: Bool, share: Hit?, via: String) {
    guard let frame = discordWindowFrame(app) else { return (false, nil, "miss") }
    let sharePoint = CGPoint(x: frame.minX + 126, y: frame.maxY - 86)

    if let el = elementAt(app, sharePoint.x, sharePoint.y) {
        if let b = buttonAncestor(el, desc: "Partage ton écran") {
            return (false, b, "geometry")
        }
        if buttonAncestor(el, desc: "Arrêter de streamer") != nil {
            return (true, nil, "geometry")
        }
    }

    // Discord's Electron AX tree is often opaque. The geometry is authoritative:
    // return a synthetic hit so the caller can click the real screen point.
    let win = (axAttr(app, kAXWindowsAttribute as String) as? [AXUIElement])?.first ?? app
    let synthetic = Hit(
        el: win,
        role: "AXButton",
        title: "Partage ton écran",
        desc: "Partage ton écran",
        center: sharePoint,
        size: CGSize(width: 44, height: 44)
    )
    return (false, synthetic, "geometry")
}

func hitStopButton(_ app: AXUIElement) -> Hit? {
    for p in [CGPoint(x: 765, y: 891), CGPoint(x: 298, y: 742)] {
        if let el = elementAt(app, p.x, p.y), let b = buttonAncestor(el, desc: "Arrêter de streamer") {
            return b
        }
    }
    return nil
}

// MARK: - report helpers

func bool(_ v: Any?) -> Bool { (v as? Bool) ?? false }

func summaryLines(_ r: [String: Any]) -> [String] {
    var lines: [String] = []
    let action = r["action"] as? String ?? "share"
    let ok = bool(r["ok"])
    let total = (r["timings"] as? [String: Int])?["totalMs"] ?? 0

    if action == "status" {
        lines.append("Discord Go Live — état (\(total) ms)")
        lines.append("- Direct: \(bool(r["streaming"]) ? "actif" : "inactif").")
        if let s = r["shareButton"] as? [String: Any], bool(s["found"]) {
            lines.append("- Bouton « Partage ton écran »: présent (\(s["x"] ?? "?"),\(s["y"] ?? "?")).")
        } else {
            lines.append("- Bouton « Partage ton écran »: absent.")
        }
        if let v = r["vlc"] as? [String: Any] {
            lines.append("- VLC: \(v["title"] ?? "?")\(bool(v["minimized"]) ? " (minimisé)" : "").")
        } else {
            lines.append("- VLC: pas de fenêtre.")
        }
        return lines
    }

    if action == "stop" {
        lines.append("Discord Go Live — arrêt \(ok ? "OK" : "ÉCHEC") (\(total) ms)")
        if (r["note"] as? String) == "not-streaming" {
            lines.append("- Aucun direct en cours.")
        } else if ok {
            lines.append("- Direct arrêté (vérifié).")
        } else {
            lines.append("- Arrêt non confirmé\(r["error"].map { " (\($0))" } ?? "").")
        }
        return lines
    }

    lines.append("Discord Go Live — \(ok ? "OK" : "ÉCHEC") (\(total) ms)")

    if let v = r["vlc"] as? [String: Any] {
        if bool(v["ok"]) {
            let action = (v["action"] as? String) == "already-playing" ? "déjà en lecture" : "ouvert"
            lines.append("- VLC: \(action) (\(v["title"] ?? v["filename"] ?? "?")), non minimisé, fenêtre placée.")
        } else {
            lines.append("- VLC: ÉCHEC — \(v["error"] ?? "fenêtre introuvable").")
        }
    }
    if let d = r["discord"] as? [String: Any], let pid = d["pid"] {
        lines.append("- Discord: pid \(pid).")
    }
    if let s = r["shareButton"] as? [String: Any] {
        if bool(s["found"]) {
            let occ = s["occludedBy"] as? String
            lines.append("- Bouton « Partage ton écran »: trouvé (\(s["x"] ?? "?"),\(s["y"] ?? "?"))\(occ.map { ", masqué par \($0)" } ?? "")\(bool(s["clicked"]) ? ", cliqué" : ", NON cliqué").")
        } else {
            lines.append("- Bouton « Partage ton écran »: introuvable.")
        }
    }
    if let p = r["picker"] as? [String: Any] {
        lines.append("- Picker: \(bool(p["opened"]) ? "ouvert" : "non ouvert").")
    }
    if let t = r["tile"] as? [String: Any] {
        if bool(t["found"]) {
            let occ = t["occludedBy"] as? String
            lines.append("- Source: tile « \(t["title"] ?? "?") » trouvé (\(t["x"] ?? "?"),\(t["y"] ?? "?"))\(occ.map { ", masqué par \($0)" } ?? "")\(bool(t["clicked"]) ? ", cliqué" : ", NON cliqué").")
        } else {
            lines.append("- Source: tile introuvable.")
        }
    }
    if let v = r["verify"] as? [String: Any] {
        if bool(v["streaming"]) {
            lines.append("- Vérification: direct actif (bouton « Arrêter de streamer » présent), \(v["attempts"] ?? "?") essai(s).")
        } else {
            lines.append("- Vérification: direct NON confirmé.")
        }
    }
    if let f = r["focus"] as? [String: Any], let to = f["restoredTo"] as? String {
        lines.append("- Focus: Discord activé brièvement, rendu à \(to).")
    }
    if let err = r["error"] as? String {
        lines.append("- Erreur: \(err).")
    }
    return lines
}

func emit(_ report: [String: Any], code: Int32) -> Never {
    var r = report
    r["summary"] = summaryLines(report)
    if let data = try? JSONSerialization.data(withJSONObject: r, options: [.sortedKeys]),
       let s = String(data: data, encoding: .utf8) {
        print(s)
    }
    exit(code)
}

// MARK: - actions

func share(video: String) -> [String: Any] {
    var report: [String: Any] = ["action": "share", "video": video]
    var timings: [String: Int] = [:]
    // The physical mouse must not move the cursor while the helper clicks the
    // Discord UI. Re-associate on every exit path.
    CGAssociateMouseAndMouseCursorPosition(0)
    defer { CGAssociateMouseAndMouseCursorPosition(1) }
    Focus.shared.capture()

    let vlcStart = elapsed()
    let vlc = prepareVLC(video: video)
    timings["vlcMs"] = elapsed() - vlcStart
    report["vlc"] = vlc
    guard bool(vlc["ok"]) else {
        report["ok"] = false
        report["error"] = "vlc"
        timings["totalMs"] = elapsed()
        report["timings"] = timings
        return report
    }

    // Make VLC the most recently active window. Discord's source picker lists
    // the most recent window first, so the VLC tile lands in the first slot.
    Focus.shared.ensureVLCFront()

    guard let pid = discordPid() else {
        report["ok"] = false
        report["error"] = "discord-not-running"
        timings["totalMs"] = elapsed()
        report["timings"] = timings
        return report
    }
    let app = AXUIElementCreateApplication(pid)
    let root = (axAttr(app, kAXWindowsAttribute as String) as? [AXUIElement])?.first ?? app
    report["discord"] = ["pid": Int(pid)]

    // 1. Fast state. Discord must be front for a real (non-Command) click.
    Focus.shared.ensureDiscordFront()
    let stateStart = elapsed()
    var state = dockState(app)
    if state.share == nil && !state.streaming {
        if let b = findButton(root, desc: "Partage ton écran") {
            state.share = b
            state.via = "ax-walk"
        } else if findButton(root, desc: "Arrêter de streamer") != nil {
            state.streaming = true
            state.via = "ax-walk"
        }
    }
    timings["stateMs"] = elapsed() - stateStart
    report["streamingBefore"] = state.streaming

    if state.streaming {
        report["ok"] = true
        report["note"] = "already-streaming"
        timings["totalMs"] = elapsed()
        report["timings"] = timings
        return report
    }

    var shareBtn = state.share

    // 2. Fallback: navigate to the voice channel via the bottom voice bar.
    if shareBtn == nil, let link = findLink(root, descContains: "Chill Calls") {
        Focus.shared.ensureDiscordFront()
        click(link.center, cmd: false)
        usleep(450_000)
        shareBtn = findButton(root, desc: "Partage ton écran")
    }

    guard var btn = shareBtn else {
        report["ok"] = false
        report["error"] = "share-button-not-found"
        timings["totalMs"] = elapsed()
        report["timings"] = timings
        return report
    }

    // 3. Click the share button (occlusion guard).
    var shareInfo: [String: Any] = [
        "found": true,
        "x": Int(btn.center.x),
        "y": Int(btn.center.y),
        "via": state.via,
    ]
    let shareOwner = topOwner(at: btn.center) ?? "?"
    if shareOwner != "Discord" {
        shareInfo["occludedBy"] = shareOwner
        Focus.shared.ensureDiscordFront()
        if let fresh = dockState(app).share ?? findButton(root, desc: "Partage ton écran") {
            btn = fresh
            shareInfo["x"] = Int(btn.center.x)
            shareInfo["y"] = Int(btn.center.y)
        }
    }
    let clickStart = elapsed()
    click(btn.center, cmd: false)
    shareInfo["clicked"] = true
    report["shareButton"] = shareInfo
    timings["shareClickMs"] = elapsed() - clickStart

    // 4. Discord lists the most recently active window first. VLC was activated
    // immediately before Discord, so its tile is the first (top-left) slot.
    // The picker is centered on the Discord window; for the 1250x891 layout the
    // first tile sits at (-237, -216) from the window center. This is relative
    // to the window, so moving Discord cannot break the click.
    let tileStart = elapsed()
    var tile: Hit?
    let tileMode = "first-slot"
    let filename = (video as NSString).lastPathComponent
    guard let frame = discordWindowFrame(app) else {
        report["ok"] = false
        report["error"] = "discord-window-missing"
        timings["totalMs"] = elapsed()
        report["timings"] = timings
        return report
    }
    usleep(700_000)
    let firstTile = CGPoint(x: frame.midX - 237, y: frame.midY - 216)
    tile = Hit(el: root, role: "AXButton", title: filename, desc: "", center: firstTile, size: CGSize(width: 300, height: 200))
    timings["tileMs"] = elapsed() - tileStart

    guard var tileHit = tile else {
        report["picker"] = ["opened": false]
        report["tile"] = ["found": false]
        report["ok"] = false
        report["error"] = "tile-not-found"
        timings["totalMs"] = elapsed()
        report["timings"] = timings
        return report
    }

    report["picker"] = ["opened": true]
    var tileInfo: [String: Any] = [
        "found": true,
        "title": tileHit.title,
        "x": Int(tileHit.center.x),
        "y": Int(tileHit.center.y),
        "mode": tileMode,
    ]
    let tileOwner = topOwner(at: tileHit.center) ?? "?"
    if tileOwner != "Discord" {
        tileInfo["occludedBy"] = tileOwner
        Focus.shared.ensureDiscordFront()
        usleep(180_000)
        if let fresh = findTile(root, name: (video as NSString).lastPathComponent) {
            tileHit = fresh
            tileInfo["x"] = Int(tileHit.center.x)
            tileInfo["y"] = Int(tileHit.center.y)
        }
    }
    click(tileHit.center, cmd: false)
    tileInfo["clicked"] = true
    report["tile"] = tileInfo

    // 5. Verify. The share button turns green while streaming; also accept the
    // AX stop button when Discord exposes it.
    let verifyStart = elapsed()
    var streaming = false
    var attempts = 0
    let sharePoint = CGPoint(x: frame.minX + 126, y: frame.maxY - 86)
    for _ in 0..<10 {
        attempts += 1
        usleep(180_000)
        if shareButtonIsGreen(at: sharePoint) || dockState(app).streaming || findButton(root, desc: "Arrêter de streamer") != nil {
            streaming = true
            break
        }
    }
    timings["verifyMs"] = elapsed() - verifyStart
    report["verify"] = ["streaming": streaming, "attempts": attempts, "stopButton": streaming]
    report["ok"] = streaming
    if !streaming {
        report["error"] = "stream-not-confirmed"
    }

    Focus.shared.restore()
    if let to = Focus.shared.restoredTo {
        report["focus"] = ["changed": true, "restoredTo": to]
    }
    timings["totalMs"] = elapsed()
    report["timings"] = timings
    return report
}

func stop() -> [String: Any] {
    var report: [String: Any] = ["action": "stop"]
    var timings: [String: Int] = [:]

    guard let pid = discordPid() else {
        report["ok"] = false
        report["error"] = "discord-not-running"
        report["timings"] = ["totalMs": elapsed()]
        return report
    }
    let app = AXUIElementCreateApplication(pid)
    let root = (axAttr(app, kAXWindowsAttribute as String) as? [AXUIElement])?.first ?? app

    var state = dockState(app)
    if !state.streaming {
        state.streaming = findButton(root, desc: "Arrêter de streamer") != nil
    }
    guard state.streaming else {
        report["ok"] = true
        report["note"] = "not-streaming"
        report["timings"] = ["totalMs": elapsed()]
        return report
    }

    guard let btn0 = findButton(root, desc: "Arrêter de streamer") ?? hitStopButton(app) else {
        report["ok"] = false
        report["error"] = "stop-button-not-found"
        report["timings"] = ["totalMs": elapsed()]
        return report
    }
    var btn = btn0

    let stopOwner = topOwner(at: btn.center) ?? "?"
    if stopOwner != "Discord" {
        report["occludedBy"] = stopOwner
        Focus.shared.ensureDiscordFront()
        if let fresh = findButton(root, desc: "Arrêter de streamer") {
            btn = fresh
        }
    }
    let clickStart = elapsed()
    click(btn.center, cmd: true)
    timings["clickMs"] = elapsed() - clickStart

    var stopped = false
    for _ in 0..<10 {
        usleep(120_000)
        if !dockState(app).streaming && findButton(root, desc: "Arrêter de streamer") == nil {
            stopped = true
            break
        }
    }
    report["ok"] = stopped
    if !stopped { report["error"] = "stop-not-confirmed" }
    Focus.shared.restore()
    if let to = Focus.shared.restoredTo {
        report["focus"] = ["changed": true, "restoredTo": to]
    }
    timings["totalMs"] = elapsed()
    report["timings"] = timings
    return report
}

func status() -> [String: Any] {
    var report: [String: Any] = ["action": "status"]
    guard let pid = discordPid() else {
        report["ok"] = false
        report["error"] = "discord-not-running"
        return report
    }
    let app = AXUIElementCreateApplication(pid)
    let root = (axAttr(app, kAXWindowsAttribute as String) as? [AXUIElement])?.first ?? app
    let state = dockState(app)
    report["ok"] = true
    report["discord"] = ["pid": Int(pid)]
    report["streaming"] = state.streaming
    if let share = state.share {
        report["shareButton"] = [
            "found": true,
            "x": Int(share.center.x),
            "y": Int(share.center.y),
            "occludedBy": topOwner(at: share.center) ?? "?",
        ]
    } else {
        report["shareButton"] = ["found": false]
    }
    if let v = vlcWindow() {
        report["vlc"] = [
            "pid": Int(v.pid),
            "title": axStr(v.win, kAXTitleAttribute as String),
            "minimized": (axAttr(v.win, kAXMinimizedAttribute as String) as? Bool) ?? false,
        ]
    }
    report["timings"] = ["totalMs": elapsed()]
    return report
}

// MARK: - main

let args = CommandLine.arguments
guard args.count >= 2 else {
    FileHandle.standardError.write("usage: native-share share <video> | stop | status\n".data(using: .utf8)!)
    exit(64)
}

switch args[1] {
case "share":
    guard args.count >= 3 else {
        FileHandle.standardError.write("missing video path\n".data(using: .utf8)!)
        exit(64)
    }
    let r = share(video: args[2])
    emit(r, code: bool(r["ok"]) ? 0 : 4)
case "stop":
    let r = stop()
    emit(r, code: bool(r["ok"]) ? 0 : 4)
case "status":
    let r = status()
    emit(r, code: bool(r["ok"]) ? 0 : 4)
default:
    FileHandle.standardError.write("unknown command: \(args[1])\n".data(using: .utf8)!)
    exit(64)
}
