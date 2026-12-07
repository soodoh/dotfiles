import AppKit
import CoreGraphics
import Foundation

/// Click-to-open popovers, shared by the notch statistics item and every
/// provider item. Clicking a host toggles its popover and closes any other;
/// a detached watcher closes it on the next click anywhere outside it.
/// Sketchybar only reports clicks on its own windows, hence the watcher.
extension BarController {
  var openPopupFile: URL { stateDirectory.appendingPathComponent("popup-open") }
  var popupWatchLock: URL { stateDirectory.appendingPathComponent("popup-watch.lock") }

  func popupHost(_ name: String) -> Bool { name == "notch.stats" || accountItem(name) }

  /// Styles `name` as a popover host and routes its clicks to `popup`.
  func addPopupHost(_ name: String, height: Int, to c: inout Commands) {
    c.set(
      name,
      [
        "script=\(script("popup"))", "popup.align=center", "popup.height=\(height)",
        "popup.y_offset=-1",
        "popup.background.color=\(palette.background)", "popup.background.corner_radius=5",
        "popup.background.border_color=\(palette.border)", "popup.background.border_width=1",
      ])
    c.command("--subscribe", name, "mouse.clicked")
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

  func popup(name: String, sender: String) throws {
    guard sender == "mouse.clicked", popupHost(name) else { return }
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
    // Record before launching so the watcher always sees this popover.
    writeFile(openPopupFile, name)
    try launch(["popup-watch"])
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

  /// Handles a click anywhere on screen; returns whether a popover remains open.
  func dismissPopup(at point: CGPoint) throws -> Bool {
    guard let open = openPopup else { return false }
    guard let host = try? bar.query(open, as: ItemState.self), host.popup?.drawing == "on" else {
      forgetPopup(open)
      return openPopup != nil
    }
    if try popupContains(host, point) { return true }
    var c = Commands()
    c.set(open, ["popup.drawing=off"])
    try bar.apply(c)
    forgetPopup(open)
    return openPopup != nil
  }

  /// Detached `popup-watch` worker: lives only while a popover is open.
  /// Global mouse monitors need no accessibility or input-monitoring grant.
  func watchPopups() throws {
    try FileManager.default.createDirectory(at: stateDirectory, withIntermediateDirectories: true)
    let lock = open(popupWatchLock.path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
    // A later open waits for the current watcher, then adopts what is open.
    guard lock >= 0, flock(lock, LOCK_EX) == 0 else {
      throw HelperError("Cannot lock popup watcher")
    }
    guard openPopup != nil else { return }
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
    let monitor = NSEvent.addGlobalMonitorForEvents(
      matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]
    ) { event in
      guard let point = event.cgEvent?.location else { return }
      if (try? dismissPopup(at: point)) != true { exit(0) }
    }
    guard monitor != nil else { throw HelperError("Cannot monitor clicks") }
    // Hosts closed by their own click clear the record; stop promptly.
    Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { _ in
      if openPopup == nil { exit(0) }
    }
    app.run()
  }
}
