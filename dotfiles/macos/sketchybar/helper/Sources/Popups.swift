import AppKit
import CoreGraphics
import Foundation

/// Click-to-open popovers, shared by the notch statistics item and every
/// provider item. One always-running `popup-watch` process routes every
/// click: a click on a host toggles its popover and closes any other; a
/// click anywhere outside the open popover closes it.
///
/// Sketchybar's own click events cannot do this. It only sees clicks on its
/// windows, and on a notched display with an auto-hidden menu bar, macOS
/// reveals the menu bar over the bar and takes the click. A global mouse
/// monitor still sees that click wherever it lands.
extension BarController {
  var openPopupFile: URL { stateDirectory.appendingPathComponent("popup-open") }
  var popupWatchLock: URL { stateDirectory.appendingPathComponent("popup-watch.lock") }

  func popupHost(_ name: String) -> Bool { name == "notch.stats" || accountItem(name) }

  /// Styles `name` as a popover host. Clicks reach it through `popup-watch`.
  func addPopupHost(_ name: String, height: Int, to c: inout Commands) {
    c.set(
      name,
      [
        "popup.align=center", "popup.height=\(height)", "popup.y_offset=-1",
        "popup.background.color=\(palette.background)", "popup.background.corner_radius=5",
        "popup.background.border_color=\(palette.border)", "popup.background.border_width=1",
      ])
  }

  // MARK: State files

  func readFile(_ url: URL) -> String? {
    (try? String(contentsOf: url, encoding: .utf8))?.trimmingCharacters(
      in: .whitespacesAndNewlines)
  }
  func writeFile(_ url: URL, _ value: String?) {
    if let value {
      try? FileManager.default.createDirectory(
        at: stateDirectory, withIntermediateDirectories: true)
      try? value.write(to: url, atomically: true, encoding: .utf8)
    } else {
      try? FileManager.default.removeItem(at: url)
    }
  }
  /// The recorded open host. The file feeds `--set`, so only hosts count.
  var openPopup: String? { readFile(openPopupFile).flatMap { popupHost($0) ? $0 : nil } }
  private func forgetPopup(_ name: String) {
    if openPopup == name { writeFile(openPopupFile, nil) }
  }

  // MARK: Click handling

  /// Routes one click. `onBar` says whether it landed in a display's bar
  /// strip, where hosts live; elsewhere no host lookup is needed.
  func routeClick(at point: CGPoint, onBar: Bool) throws {
    if onBar, let host = try hostUnder(point) {
      try togglePopup(host)
    } else {
      try dismissPopup(at: point)
    }
  }

  func hostUnder(_ point: CGPoint) throws -> String? {
    let state: BarState = try bar.query("bar")
    for name in state.items where popupHost(name) {
      let item: ItemState = try bar.query(name)
      if visible(item).values.contains(where: { $0.contains(point) }) { return name }
    }
    return nil
  }

  func togglePopup(_ name: String) throws {
    guard popupHost(name) else { return }
    let item: ItemState = try bar.query(name)
    var c = Commands()
    if item.popup?.drawing == "on" {
      c.set(name, ["popup.drawing=off"])
      try bar.apply(c)
      forgetPopup(name)
      return
    }
    if let open = openPopup, open != name, (try? bar.query(open, as: ItemState.self)) != nil {
      c.set(open, ["popup.drawing=off"])
    }
    c.set(name, ["popup.drawing=on"])
    try bar.apply(c)
    writeFile(openPopupFile, name)
  }

  private func visible(_ item: ItemState) -> [String: CGRect] {
    (item.boundingRects ?? [:]).filter { $0.value.origin[0] > -9000 }.mapValues {
      CGRect(x: $0.origin[0], y: $0.origin[1], width: $0.size[0], height: $0.size[1])
    }
  }

  /// The point is on the host, its open popover, or the gap between them.
  func popupContains(_ host: ItemState, _ point: CGPoint) throws -> Bool {
    let anchors = visible(host)
    var areas = Array(anchors.values)
    if let rows = host.popup?.items, let first = rows.first, let last = rows.last {
      let rects = try Set([first, last]).map { visible(try bar.query($0)) }
      for (display, rect) in rects[0] {
        var popup = rects.dropFirst().reduce(rect) { sum, row in row[display].map(sum.union) ?? sum }
        if let anchor = anchors[display], anchor.maxY < popup.minY {
          popup = popup.union(CGRect(x: popup.minX, y: anchor.maxY, width: popup.width, height: 0))
        }
        areas.append(popup)
      }
    }
    return areas.contains { $0.insetBy(dx: -3, dy: -3).contains(point) }
  }

  /// Closes the open popover unless the point is on it, its host, or the gap.
  func dismissPopup(at point: CGPoint) throws {
    guard let open = openPopup else { return }
    guard let host = try? bar.query(open, as: ItemState.self), host.popup?.drawing == "on" else {
      forgetPopup(open)
      return
    }
    if try popupContains(host, point) { return }
    var c = Commands()
    c.set(open, ["popup.drawing=off"])
    try bar.apply(c)
    forgetPopup(open)
  }

  // MARK: Watcher lifecycle

  /// Starts `popup-watch` unless one already holds the lock. Layout runs
  /// this at setup, every 30 seconds, and on display changes and wake.
  func ensurePopupWatcher() throws {
    try FileManager.default.createDirectory(at: stateDirectory, withIntermediateDirectories: true)
    let lock = open(popupWatchLock.path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
    guard lock >= 0 else { throw HelperError("Cannot open popup watcher lock") }
    defer { close(lock) }
    guard flock(lock, LOCK_EX | LOCK_NB) == 0 else { return }
    flock(lock, LOCK_UN)
    try launch(["popup-watch"])
  }

  /// Detached `popup-watch` worker. Global mouse monitors need no
  /// accessibility or input-monitoring grant. It exits when Sketchybar is
  /// gone and re-executes itself when the helper binary is rebuilt.
  func watchPopups() throws {
    try FileManager.default.createDirectory(at: stateDirectory, withIntermediateDirectories: true)
    let lock = open(popupWatchLock.path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
    guard lock >= 0 else { throw HelperError("Cannot open popup watcher lock") }
    // Another watcher is already routing clicks.
    guard flock(lock, LOCK_EX | LOCK_NB) == 0 else { return }
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
    // App Nap throttles this windowless process, delaying popovers by a
    // noticeable beat; clicks are user-initiated. Idle sleep stays allowed.
    let activity = ProcessInfo.processInfo.beginActivity(
      options: .userInitiatedAllowingIdleSystemSleep, reason: "Routing Sketchybar popover clicks")
    let monitor = NSEvent.addGlobalMonitorForEvents(
      matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]
    ) { event in
      guard let point = event.cgEvent?.location else { return }
      let onBar = event.type == .leftMouseDown && onBarStrip(point)
      try? routeClick(at: point, onBar: onBar)
    }
    guard monitor != nil else { throw HelperError("Cannot monitor clicks") }
    let executable = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL.path
    let started = fileIdentity(executable)
    var ticks = 0
    Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { _ in
      ticks += 1
      if let current = fileIdentity(executable), current != started {
        // build.sh replaces the binary atomically; the lock closes on exec.
        let argv = [strdup(executable), strdup("popup-watch"), nil]
        execv(executable, argv)
        exit(1)
      }
      if ticks % 15 == 0, (try? bar.query("bar", as: BarState.self)) == nil { exit(0) }
    }
    app.run()
    ProcessInfo.processInfo.endActivity(activity)
  }
}

/// Whether a global point lies within the bar-height strip at the top of
/// the display under it.
func onBarStrip(_ point: CGPoint) -> Bool {
  var display: CGDirectDisplayID = 0
  var count: UInt32 = 0
  guard CGGetDisplaysWithPoint(point, 1, &display, &count) == .success, count > 0 else {
    return false
  }
  return point.y - CGDisplayBounds(display).minY < CGFloat(BarStyle.height)
}

private func fileIdentity(_ path: String) -> [UInt64]? {
  var info = stat()
  guard stat(path, &info) == 0 else { return nil }
  return [UInt64(info.st_ino), UInt64(info.st_mtimespec.tv_sec), UInt64(info.st_mtimespec.tv_nsec)]
}
