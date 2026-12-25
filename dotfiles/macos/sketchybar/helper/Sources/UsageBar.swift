import Foundation

/// A notch-side usage item plus its stacked-number overlays, as currently drawn.
struct NotchUsageGroup {
  var name: String
  var item: ItemState
  var overlays: [String: ItemState] = [:]

  init(name: String, state: BarState, bar: BarClient) throws {
    self.name = name
    item = try bar.query(name)
    guard accountItem(name) else { return }
    for part in Usage.overlays where state.items.contains("\(name).\(part)") {
      overlays[part] = try bar.query("\(name).\(part)")
    }
  }
  var isProviderIcon: Bool { providerIconItem(name) }
  var isFraction: Bool { overlays["top"] != nil && overlays["bottom"] != nil }
  /// A one-line item whose reset time is drawn by its suffix overlay.
  var hasReset: Bool { !isFraction && overlays["suffix"] != nil }
  /// The item's text without its reset time, whichever mode last drew it.
  var resetHost: String {
    let label = item.label?.value ?? ""
    let inline = " " + overlayText("suffix")
    return label.hasSuffix(inline) ? String(label.dropLast(inline.count)) : label
  }
  var separator: UsageSeparator { UsageSeparator(item: item) }
  /// Glyphs never contain spaces; inline labels append text after one.
  var glyph: String { String((item.label?.value ?? "").prefix { $0 != " " }) }
  /// Overlays keep their text while hidden, so either mode can be restored.
  func overlayText(_ part: String) -> String { overlays[part]?.label?.value ?? "" }
}

/// Shared stacked-fraction overlay application used by both bar rendering and
/// notch layout/scrolling so stacked numbers behave identically everywhere.
private func applyFractionOverlays(
  name: String,
  icon: String,
  top: (text: String, color: String),
  bottom: (text: String, color: String),
  suffix: (text: String, color: String),
  geometry: FractionGeometry,
  notch: Bool,
  hostColor: String,
  preserveScrolling: Bool = false,
  commands c: inout Commands
) -> [String] {
  let parts = [("top", top.text, top.color), ("bottom", bottom.text, bottom.color), ("suffix", suffix.text, suffix.color)]
  for (part, text, color) in parts {
    let overlay = "\(name).\(part)"
    if preserveScrolling {
      var p = ["label=\(text)", "label.color=\(color)"]
      if part == "suffix" { p.append("drawing=\(text.isEmpty ? "off" : "on")") }
      c.set(overlay, p)
      continue
    }
    var p = geometry.overlayProperties(part, text: text, color: color, rtl: !notch)
    p.append("position=\(notch ? "e" : "right")")
    if part == "suffix" && text.isEmpty { p.append("drawing=off") }
    c.set(overlay, p)
  }
  if preserveScrolling {
    return ["label=\(icon)", "label.color=\(hostColor)"]
  }
  if icon.isEmpty {
    // SketchyBar collapses empty dynamic labels to zero width, ignoring padding.
    // Reserve the overlay area via a fixed label width while keeping the item dynamic.
    return [
      "label=", "label.color=\(hostColor)", "label.width=\(geometry.reserved)",
      "label.padding_right=0",
    ]
  }
  return [
    "label=\(icon)", "label.color=\(hostColor)", "label.width=dynamic",
    "label.padding_right=\(geometry.reserved)",
  ]
}

/// Shared one-line reset-suffix overlay application used by both bar rendering
/// and notch layout.
private func applyResetOverlay(
  name: String,
  hostLabel: String,
  reset: String,
  color: String,
  geometry: ResetGeometry,
  notch: Bool,
  commands c: inout Commands
) -> [String] {
  var p = geometry.overlayProperties(text: reset, color: color, rtl: !notch)
  p.append("position=\(notch ? "e" : "right")")
  c.set("\(name).suffix", p)
  return [
    "label=\(hostLabel)", "label.color=\(color)", "label.width=dynamic",
    "label.padding_right=\(geometry.reserved)",
  ]
}

extension BarController {
  var armedFile: URL { stateDirectory.appendingPathComponent("ai-usage-armed") }

  // MARK: Rendering

  func render(_ usage: UsageSnapshot, now: Date = Date()) throws {
    let state: BarState = try bar.query("bar")
    let entries = usage.barEntries
    var c = Commands()
    var wanted: Set<String> = []
    for prefix in ["", "notch."] {
      let anchor = prefix + "ai_usage.providers"
      guard state.items.contains(anchor) else { continue }
      let notch = !prefix.isEmpty
      let size = notch ? 12 : 14
      c.set(anchor, ["drawing=off"])
      var previous = anchor
      for (index, entry) in entries.enumerated() {
        let name = prefix + "ai_usage." + entry.itemId
        let separator = entry.separator
        let pad = separator.iconPadding
        let trailing = index == entries.count - 1 ? BarStyle.gutter : 0
        let itemPaddingLeft = notch && index == 0 ? BarStyle.notchInset : entry.gap
        wanted.insert(name)
        if !state.items.contains(name) {
          c.command("--clone", name, anchor)
          c.set(name, ["popup.drawing=off"])
        }
        var properties =
          [
            "position=\(notch ? "e" : "right")", "drawing=on", "width=dynamic",
            "padding_left=\(itemPaddingLeft)", "padding_right=0", "background.drawing=off",
            "icon=\(separator.glyph)", "icon.drawing=\(separator.iconDrawing ? "on" : "off")",
            "icon.width=dynamic", "icon.color=\(palette.dimmed)",
            "icon.padding_left=\(pad.left)", "icon.padding_right=\(pad.right)",
            "label.drawing=on", "label.padding_left=\(separator.labelPaddingLeft)",
            "update_freq=0", "updates=on", "click_script=",
          ]
        // Notch font size and scroll caps belong to layout; keep them across refreshes.
        if !notch || !state.items.contains(name) {
          properties += [
            "icon.font.size=\(size)", "label.font.size=\(size)", "label.max_chars=0",
            "scroll_texts=off",
          ]
        }
        var sequence = [name]
        switch entry.kind {
        case .providerIcon(let dimmed):
          properties += [
            "label=\(entry.icon)",
            "label.color=\(dimmed ? palette.dimmed : palette.accent)",
            "label.width=dynamic",
            "label.padding_right=\(Usage.groupIconGap)",
          ]
          c.set(name, properties)
          for item in sequence {
            c.command("--move", item, notch ? "after" : "before", previous)
            previous = item
          }
        case .account(let compact, let popup):
          if case .fraction(let top, let topLevel, let bottom, let bottomLevel, let suffix) =
            compact
          {
            let overlays = ["top", "bottom", "suffix"].map { "\(name).\($0)" }
            for overlay in overlays {
              wanted.insert(overlay)
              if !state.items.contains(overlay) { c.command("--clone", overlay, anchor) }
            }
            let scrolling =
              notch
              && ["top", "bottom"].contains { part in
                let overlay = "\(name).\(part)"
                guard state.items.contains(overlay) else { return false }
                return (try? bar.query(overlay, as: ItemState.self))?.geometry?.scrollTexts == "on"
              }
            let geometry = FractionGeometry(
              icon: entry.icon, top: top, bottom: bottom, suffix: suffix, size: size,
              separator: separator, itemPaddingLeft: itemPaddingLeft, trailing: trailing,
              rtl: !notch)
            let hostColor =
              topLevel == .dim && bottomLevel == .dim ? palette.dimmed : palette.accent
            properties += applyFractionOverlays(
              name: name, icon: entry.icon,
              top: (top, palette.color(topLevel)),
              bottom: (bottom, palette.color(bottomLevel)),
              suffix: (suffix, hostColor),
              geometry: geometry, notch: notch, hostColor: hostColor,
              preserveScrolling: scrolling, commands: &c)
            sequence = notch ? overlays + [name] : [name] + overlays
          } else if case .text(let text, let level) = compact,
            let (value, reset) = splitReset(text)
          {
            let overlay = name + ".suffix"
            wanted.insert(overlay)
            // The notch layout may have switched a reset item to inline scrolling; keep its choice.
            // A suffix left by a stacked fraction says nothing about that.
            var inline = false
            if notch, state.items.contains(overlay), !state.items.contains(name + ".top") {
              inline = try bar.query(overlay, as: ItemState.self).geometry?.drawing == "off"
            }
            if !state.items.contains(overlay) { c.command("--clone", overlay, anchor) }
            let label = entry.icon.isEmpty ? value : "\(entry.icon)\(iconGap(entry.icon))\(value)"
            let color = palette.color(level)
            if inline {
              c.set(overlay, ["drawing=off", "label=\(reset)", "label.color=\(color)"])
              properties += [
                "label=\(label) \(reset)", "label.color=\(color)", "label.width=dynamic",
                "label.padding_right=\(trailing)",
              ]
            } else {
              let geometry = ResetGeometry(
                label: label, reset: reset, size: size, separator: separator,
                itemPaddingLeft: itemPaddingLeft, trailing: trailing, rtl: !notch)
              properties += applyResetOverlay(
                name: name, hostLabel: label, reset: reset, color: color,
                geometry: geometry, notch: notch, commands: &c)
            }
            sequence = notch ? [overlay, name] : [name, overlay]
          } else if case .text(let text, let level) = compact {
            let label = entry.icon.isEmpty ? text : "\(entry.icon)\(iconGap(entry.icon))\(text)"
            properties += [
              "label=\(label)", "label.color=\(palette.color(level))", "label.width=dynamic",
              "label.padding_right=\(trailing)",
            ]
          }
          c.set(name, properties)
          addPopupHost(name, height: 16, to: &c)
          for item in sequence {
            c.command("--move", item, notch ? "after" : "before", previous)
            previous = item
          }
          for (rowIndex, usageRow) in popup.enumerated() {
            let row = PopupRow(usageRow)
            let hasSubtitle =
              row.kind == .header && rowIndex + 1 < popup.count
              && popup[rowIndex + 1].kind == PopupRow.Kind.subtitle.rawValue
            let detail = name + ".detail.\(rowIndex)"
            wanted.insert(detail)
            if !state.items.contains(detail) { c.command("--add", "item", detail, "popup." + name) }
            let click = row.action.map { script(["action"] + $0.arguments) } ?? ""
            c.set(
              detail, row.properties(palette: palette, clickScript: click, hasSubtitle: hasSubtitle))
            if rowIndex > 0 {
              c.command("--move", detail, "after", name + ".detail.\(rowIndex - 1)")
            }
          }
        }
      }
    }
    // Remove children before parents regardless of native item reordering,
    // including items left by older layouts of this helper.
    let obsolete = state.items.filter { usageOwned($0) && !wanted.contains($0) }
    for name in obsolete.filter({ $0.contains(".detail.") })
      + obsolete.filter({ !$0.contains(".detail.") })
    {
      c.command("--remove", name)
    }
    if state.items.contains("right_separator.ai") {
      c.set("right_separator.ai", ["drawing=\(entries.isEmpty ? "off" : "on")"])
    }
    c.command("--trigger", "notch_usage_change")
    try bar.apply(c)
  }

  func script(_ arguments: [String]) -> String {
    helperCommand(
      binary: binary, configDirectory: configDirectory, palette: palette, arguments: arguments)
  }

  // MARK: Popover actions

  static let armWindow: TimeInterval = 8

  /// Click handler for action rows. Spending a reset takes two clicks; the
  /// work itself runs detached because it can outlast script limits.
  func action(row: String, arguments: [String], now: Date = Date()) throws {
    guard accountOrRow(row), let type = arguments.first, arguments.count >= 2,
      arguments[1].range(of: "^\(providerIdPattern)$", options: .regularExpression) != nil
    else { throw HelperError("Invalid usage action") }
    let key = arguments.joined(separator: " ")
    var c = Commands()
    switch type {
    case "reset":
      guard arguments.count == 3 || arguments.count == 4,
        matches(arguments[2], resetIdPattern),
        arguments.count == 3 || matches(arguments[3], accountIdPattern)
      else { throw HelperError("Invalid reset action") }
      let armed = readFile(armedFile)?.split(separator: "\t").map(String.init)
      if let armed, armed.count == 2, armed[1] == key,
        let at = Double(armed[0]), now.timeIntervalSince1970 - at <= Self.armWindow
      {
        writeFile(armedFile, nil)
        c.set(row, ["icon=Spending reset…", "label=", "click_script="])
        try bar.apply(c)
        try launch(["run-action"] + arguments)
      } else {
        writeFile(armedFile, "\(now.timeIntervalSince1970)\t\(key)")
        c.set(row, ["icon=Click again to spend it ›", "icon.color=\(palette.error)"])
        try bar.apply(c)
      }
    case "login", "retry":
      guard arguments.count == 2 else { throw HelperError("Invalid usage action") }
      c.set(
        row,
        [
          "icon=\(type == "login" ? "Opening CLIProxyAPI…" : "Checking…")", "label=",
          "click_script=",
        ])
      try bar.apply(c)
      try launch(["run-action"] + arguments)
    default:
      throw HelperError("Invalid usage action")
    }
  }
}

/// CLI arguments for a detached popover action.
func usageActionCommand(_ arguments: [String]) throws -> [String] {
  guard arguments.count >= 2,
    arguments[1].range(of: "^\(providerIdPattern)$", options: .regularExpression) != nil
  else { throw HelperError("Invalid usage action") }
  switch (arguments[0], arguments.count) {
  case ("reset", 3) where matches(arguments[2], resetIdPattern):
    return ["reset", arguments[1], arguments[2]]
  case ("reset", 4) where matches(arguments[2], resetIdPattern) && matches(arguments[3], accountIdPattern):
    return ["reset", arguments[1], arguments[2], "--account", arguments[3]]
  case ("login", 2): return ["login", arguments[1]]
  case ("retry", 2): return ["refresh", "--force", "--wait", "--provider", arguments[1]]
  default: throw HelperError("Invalid usage action")
  }
}

/// Fit notch-side usage items into `available` pixels while preserving the
/// stacked 5-hour/weekly layout across both font shrinking (12→9) and
/// proportional scrolling when space is tight.
func fitNotchUsage(
  _ groups: [NotchUsageGroup], available: Int?, palette: Palette, commands c: inout Commands
) {
  guard let available else { return }
  let mains = groups.filter { accountItem($0.name) }
  func trailing(_ group: NotchUsageGroup) -> Int {
    group.name == mains.last?.name ? BarStyle.gutter : 0
  }
  func separatorPart(_ group: NotchUsageGroup) -> (String, Int) {
    let sep = group.separator
    guard sep.iconDrawing else { return ("", 0) }
    let pad = sep.iconPadding
    return (sep.glyph, pad.left + pad.right)
  }
  func fractionGeometry(_ group: NotchUsageGroup, size: Int, maxChars: Int) -> FractionGeometry {
    FractionGeometry(
      icon: group.glyph, top: group.overlayText("top"), bottom: group.overlayText("bottom"),
      suffix: group.overlayText("suffix"), size: size,
      numberSize: FractionGeometry.numberSize(for: size), maxChars: maxChars,
      separator: group.separator, itemPaddingLeft: group.item.geometry?.paddingLeft ?? 0,
      trailing: trailing(group), rtl: false)
  }
  func resetGeometry(_ group: NotchUsageGroup, size: Int) -> ResetGeometry {
    ResetGeometry(
      label: group.resetHost, reset: group.overlayText("suffix"), size: size,
      resetSize: FractionGeometry.numberSize(for: size), separator: group.separator,
      itemPaddingLeft: group.item.geometry?.paddingLeft ?? 0, trailing: trailing(group),
      rtl: false)
  }
  func inlineResetText(_ group: NotchUsageGroup) -> String {
    "\(group.resetHost) \(group.overlayText("suffix"))"
  }
  func scrollableLength(_ group: NotchUsageGroup) -> Int {
    guard group.item.geometry?.drawing == "on", !group.isProviderIcon else { return 0 }
    if group.isFraction {
      return max(
        group.overlayText("top").unicodeScalars.count,
        group.overlayText("bottom").unicodeScalars.count)
    }
    if group.hasReset { return inlineResetText(group).unicodeScalars.count }
    return (group.item.label?.value ?? "").unicodeScalars.count
  }
  let lengths = groups.map(scrollableLength)
  func effectiveCap(_ cap: Int, index: Int) -> Int {
    cap > 0 && cap < lengths[index] ? cap : 0
  }
  let firstVisible = groups.firstIndex { $0.item.geometry?.drawing == "on" }
  func totalWidth(size: Int, caps: [Int]) -> Int {
    groups.enumerated().reduce(0) { total, pair in
      let (index, group) = pair
      guard group.item.geometry?.drawing == "on" else { return total }
      // `available` already excludes the first visible item's inset.
      let sum = total + (index == firstVisible ? 0 : group.item.geometry?.paddingLeft ?? 0)
      let cap = effectiveCap(caps[index], index: index)
      let (icon, padding) = separatorPart(group)
      if group.isProviderIcon {
        return sum
          + groupWidth(
            [
              UsagePart(
                text: group.item.label?.value ?? "", icon: icon, iconPadding: padding,
                extra: Usage.groupIconGap)
            ],
            size: size)
      }
      if group.isFraction {
        let geometry = fractionGeometry(group, size: size, maxChars: cap)
        return sum
          + groupWidth(
            [UsagePart(text: group.glyph, icon: icon, iconPadding: padding, extra: geometry.reserved)],
            size: size)
      }
      if group.hasReset {
        if cap == 0 {
          let geometry = resetGeometry(group, size: size)
          return sum
            + groupWidth(
              [UsagePart(text: group.resetHost, icon: icon, iconPadding: padding, extra: geometry.reserved)],
              size: size)
        }
        return sum
          + groupWidth(
            [UsagePart(text: inlineResetText(group), icon: icon, iconPadding: padding)],
            size: size, caps: [cap])
      }
      return sum + groupWidth([UsagePart(item: group.item)], size: size, caps: [cap])
    }
  }

  let zeroCaps = groups.map { _ in 0 }
  var chosenSize = 9
  var chosenCaps = zeroCaps
  var fitted = false
  for size in stride(from: 12, through: 9, by: -1) {
    if totalWidth(size: size, caps: zeroCaps) <= available {
      chosenSize = size
      chosenCaps = zeroCaps
      fitted = true
      break
    }
  }
  if !fitted {
    let total = lengths.reduce(0, +)
    func capsFor(budget: Int) -> [Int] {
      guard total > 0, budget > 0 else { return zeroCaps }
      return lengths.map { $0 > 0 ? max(1, budget * $0 / total) : 0 }
    }
    var budget = 1
    if total > 1 {
      for candidate in 1..<total where totalWidth(size: 9, caps: capsFor(budget: candidate)) <= available {
        budget = candidate
      }
    }
    chosenSize = 9
    chosenCaps = capsFor(budget: budget).enumerated().map { effectiveCap($0.element, index: $0.offset) }
  }

  for (index, group) in groups.enumerated() {
    let cap = chosenCaps[index]
    var host = [
      "position=e", "label.font.size=\(chosenSize)", "icon.font.size=\(chosenSize)",
    ]
    if group.isFraction {
      let geometry = fractionGeometry(group, size: chosenSize, maxChars: cap)
      host += ["label.max_chars=0", "scroll_texts=off"]
      host += applyFractionOverlays(
        name: group.name, icon: group.glyph,
        top: (group.overlayText("top"), group.overlays["top"]?.label?.color ?? palette.accent),
        bottom: (
          group.overlayText("bottom"), group.overlays["bottom"]?.label?.color ?? palette.accent
        ),
        suffix: (
          group.overlayText("suffix"), group.overlays["suffix"]?.label?.color ?? palette.accent
        ),
        geometry: geometry, notch: true,
        hostColor: group.item.label?.color ?? palette.accent, commands: &c)
    } else if group.hasReset {
      if cap == 0 {
        let geometry = resetGeometry(group, size: chosenSize)
        let color = group.item.label?.color ?? palette.accent
        host += ["label.max_chars=0", "scroll_texts=off"]
        host += applyResetOverlay(
          name: group.name, hostLabel: group.resetHost, reset: group.overlayText("suffix"),
          color: color, geometry: geometry, notch: true, commands: &c)
      } else {
        host += [
          "label=\(inlineResetText(group))", "label.width=dynamic",
          "label.padding_right=\(trailing(group))", "label.max_chars=\(cap)", "scroll_texts=on",
        ]
        c.set("\(group.name).suffix", ["drawing=off"])
      }
    } else {
      host += ["label.max_chars=\(cap)", "scroll_texts=\(cap > 0 ? "on" : "off")"]
    }
    c.set(group.name, host)
  }
}
