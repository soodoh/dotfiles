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
  var isFraction: Bool { overlays["top"] != nil && overlays["bottom"] != nil }
  /// A one-line item whose reset time is drawn by its suffix overlay.
  var hasReset: Bool { !isFraction && overlays["suffix"] != nil }
  /// The item's text without its reset time, whichever mode last drew it.
  var resetHost: String {
    let label = item.label?.value ?? ""
    let inline = " " + overlayText("suffix")
    return label.hasSuffix(inline) ? String(label.dropLast(inline.count)) : label
  }
  var separator: Bool { item.icon?.drawing == "on" }
  /// Glyphs never contain spaces; inline labels append text after one.
  var glyph: String { String((item.label?.value ?? "").prefix { $0 != " " }) }
  /// Overlays keep their text while hidden, so either mode can be restored.
  func overlayText(_ part: String) -> String { overlays[part]?.label?.value ?? "" }
}

extension BarController {
  var armedFile: URL { stateDirectory.appendingPathComponent("ai-usage-armed") }

  // MARK: Rendering

  func render(_ usage: UsageSnapshot, now: Date = Date()) throws {
    let state: BarState = try bar.query("bar")
    var c = Commands()
    var wanted: Set<String> = []
    for prefix in ["", "notch."] {
      let anchor = prefix + "ai_usage.providers"
      guard state.items.contains(anchor) else { continue }
      let notch = !prefix.isEmpty
      let size = notch ? 12 : 14
      c.set(anchor, ["drawing=off"])
      var previous = anchor
      for (index, provider) in usage.providers.enumerated() {
        let name = prefix + "ai_usage." + provider.id
        let separator = index > 0
        let trailing = index == usage.providers.count - 1 ? BarStyle.gutter : 0
        let itemPaddingLeft = notch && index == 0 ? BarStyle.notchInset : 0
        wanted.insert(name)
        if !state.items.contains(name) {
          c.command("--clone", name, anchor)
          c.set(name, ["popup.drawing=off"])
        }
        var properties =
          [
            "position=\(notch ? "e" : "right")", "drawing=on", "width=dynamic",
            "padding_left=\(itemPaddingLeft)", "padding_right=0", "background.drawing=off",
            "icon=·", "icon.drawing=\(separator ? "on" : "off")", "icon.width=dynamic",
            "icon.color=\(palette.dimmed)", "icon.padding_left=\(Usage.separatorPadding.left)",
            "icon.padding_right=\(Usage.separatorPadding.right)",
            "label.drawing=on", "label.width=dynamic",
            "label.padding_left=\(separator ? 0 : BarStyle.gutter)", "update_freq=0",
            "updates=on", "click_script=",
          ]
        // Notch font size and scroll caps belong to layout; keep them across refreshes.
        if !notch || !state.items.contains(name) {
          properties += [
            "icon.font.size=\(size)", "label.font.size=\(size)", "label.max_chars=0",
            "scroll_texts=off",
          ]
        }
        var sequence = [name]
        if case .fraction(let top, let topLevel, let bottom, let bottomLevel, let suffix) =
          provider.compact
        {
          // The notch layout may have switched to one line; keep its choice.
          var inline = false
          if notch, state.items.contains(name + ".top") {
            inline = try bar.query(name + ".top", as: ItemState.self).geometry?.drawing == "off"
          }
          let geometry = FractionGeometry(
            icon: provider.icon, top: top, bottom: bottom, suffix: suffix, size: size,
            separator: separator, itemPaddingLeft: itemPaddingLeft, trailing: trailing,
            rtl: !notch)
          let overlays = [
            ("top", top, palette.color(topLevel)), ("bottom", bottom, palette.color(bottomLevel)),
            ("suffix", suffix, palette.accent),
          ]
          for (part, text, color) in overlays {
            let overlay = "\(name).\(part)"
            wanted.insert(overlay)
            if !state.items.contains(overlay) { c.command("--clone", overlay, anchor) }
            var p = geometry.overlayProperties(part, text: text, color: color, rtl: !notch)
            p += ["position=\(notch ? "e" : "right")", "label.font.size=\(part == "suffix" ? size : FractionGeometry.numberSize)"]
            if inline || (part == "suffix" && text.isEmpty) { p.append("drawing=off") }
            c.set(overlay, p)
          }
          sequence = notch ? overlays.map { "\(name).\($0.0)" } + [name] : [name] + overlays.map { "\(name).\($0.0)" }
          if inline {
            let text = inlineText(provider)
            properties += [
              "label=\(provider.icon)\(iconGap(provider.icon))\(text.text)",
              "label.color=\(palette.color(text.level))", "label.padding_right=\(trailing)",
            ]
          } else {
            properties += [
              "label=\(provider.icon)", "label.color=\(palette.accent)",
              "label.padding_right=\(geometry.reserved)",
            ]
          }
        } else if case .text(let text, let level) = provider.compact,
          let (value, reset) = splitReset(text)
        {
          let overlay = name + ".suffix"
          wanted.insert(overlay)
          // The notch layout may have switched to one line; keep its choice.
          // A suffix left by a stacked fraction says nothing about that.
          var inline = false
          if notch, state.items.contains(overlay), !state.items.contains(name + ".top") {
            inline = try bar.query(overlay, as: ItemState.self).geometry?.drawing == "off"
          }
          if !state.items.contains(overlay) { c.command("--clone", overlay, anchor) }
          let label = "\(provider.icon)\(iconGap(provider.icon))\(value)"
          let geometry = ResetGeometry(
            label: label, reset: reset, size: size, separator: separator,
            itemPaddingLeft: itemPaddingLeft, trailing: trailing, rtl: !notch)
          var p = geometry.overlayProperties(text: reset, color: palette.color(level), rtl: !notch)
          p.append("position=\(notch ? "e" : "right")")
          if inline { p.append("drawing=off") }
          c.set(overlay, p)
          sequence = notch ? [overlay, name] : [name, overlay]
          properties += [
            "label=\(inline ? "\(label) \(reset)" : label)", "label.color=\(palette.color(level))",
            "label.padding_right=\(inline ? trailing : geometry.reserved)",
          ]
        } else if case .text(let text, let level) = provider.compact {
          properties += [
            "label=\(provider.icon)\(iconGap(provider.icon))\(text)",
            "label.color=\(palette.color(level))", "label.padding_right=\(trailing)",
          ]
        }
        c.set(name, properties)
        addPopupHost(name, height: 26, to: &c)
        for item in sequence {
          c.command("--move", item, notch ? "after" : "before", previous)
          previous = item
        }
        for (rowIndex, usageRow) in provider.popup.enumerated() {
          let row = PopupRow(usageRow)
          let detail = name + ".detail.\(rowIndex)"
          wanted.insert(detail)
          if !state.items.contains(detail) { c.command("--add", "item", detail, "popup." + name) }
          let click = row.action.map { script(["action"] + $0.arguments) } ?? ""
          c.set(detail, row.properties(palette: palette, clickScript: click))
          if rowIndex > 0 { c.command("--move", detail, "after", name + ".detail.\(rowIndex - 1)") }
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
      c.set("right_separator.ai", ["drawing=\(usage.providers.isEmpty ? "off" : "on")"])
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

/// Prefer stacked numbers beside the notch; fall back to one line, then to
/// the existing font shrinking and proportional scrolling.
func fitNotchUsage(
  _ groups: [NotchUsageGroup], available: Int?, palette: Palette, commands c: inout Commands
) {
  guard let available else { return }
  let mains = groups.filter { accountItem($0.name) }
  let size = 12
  func trailing(_ group: NotchUsageGroup) -> Int {
    group.name == mains.last?.name ? BarStyle.gutter : 0
  }
  func geometry(_ group: NotchUsageGroup) -> FractionGeometry {
    FractionGeometry(
      icon: group.glyph, top: group.overlayText("top"), bottom: group.overlayText("bottom"),
      suffix: group.overlayText("suffix"), size: size, separator: group.separator,
      itemPaddingLeft: group.item.geometry?.paddingLeft ?? 0, trailing: trailing(group),
      rtl: false)
  }
  func resetGeometry(_ group: NotchUsageGroup) -> ResetGeometry {
    ResetGeometry(
      label: group.resetHost, reset: group.overlayText("suffix"), size: size,
      separator: group.separator, itemPaddingLeft: group.item.geometry?.paddingLeft ?? 0,
      trailing: trailing(group), rtl: false)
  }
  func separatorPart(_ group: NotchUsageGroup) -> (String, Int) {
    group.separator ? ("·", Usage.separatorPadding.left + Usage.separatorPadding.right) : ("", 0)
  }
  let stacked = groups.map { group -> UsagePart in
    let (icon, padding) = separatorPart(group)
    if group.hasReset {
      return UsagePart(
        text: group.resetHost, icon: icon, iconPadding: padding,
        extra: resetGeometry(group).reserved)
    }
    guard group.isFraction else { return UsagePart(item: group.item) }
    return UsagePart(text: group.glyph, icon: icon, iconPadding: padding, extra: geometry(group).reserved)
  }
  if groupWidth(stacked, size: size) <= available {
    for group in groups {
      c.set(
        group.name,
        [
          "position=e", "label.font.size=\(size)", "icon.font.size=\(size)", "label.max_chars=0",
          "scroll_texts=off",
        ])
      if group.hasReset {
        let geometry = resetGeometry(group)
        c.set(
          group.name, ["label=\(group.resetHost)", "label.padding_right=\(geometry.reserved)"])
        let color = group.item.label?.color ?? palette.accent
        c.set(
          "\(group.name).suffix",
          geometry.overlayProperties(text: group.overlayText("suffix"), color: color, rtl: false)
            + ["position=e"])
      }
      guard group.isFraction else { continue }
      let geometry = geometry(group)
      c.set(group.name, ["label=\(group.glyph)", "label.padding_right=\(geometry.reserved)"])
      for part in Usage.overlays {
        let text = group.overlayText(part)
        var p = geometry.overlayProperties(
          part, text: text, color: group.overlays[part]?.label?.color ?? palette.accent, rtl: false)
        p += ["position=e", "label.font.size=\(part == "suffix" ? size : FractionGeometry.numberSize)"]
        if part == "suffix" && text.isEmpty { p.append("drawing=off") }
        c.set("\(group.name).\(part)", p)
      }
    }
    return
  }
  var parts: [UsagePart] = []
  for group in groups {
    if group.hasReset {
      let text = "\(group.resetHost) \(group.overlayText("suffix"))"
      c.set(group.name, ["label=\(text)", "label.padding_right=\(trailing(group))"])
      c.set("\(group.name).suffix", ["drawing=off"])
      let (icon, padding) = separatorPart(group)
      parts.append(UsagePart(text: text, icon: icon, iconPadding: padding))
      continue
    }
    guard group.isFraction else {
      parts.append(UsagePart(item: group.item))
      continue
    }
    let suffix = group.overlayText("suffix")
    let text =
      "\(group.glyph)\(iconGap(group.glyph))\(group.overlayText("top"))/\(group.overlayText("bottom"))"
      + (suffix.isEmpty ? "" : " \(suffix)")
    let colors = ["top", "bottom"].compactMap { group.overlays[$0]?.label?.color }
    let color = colors.first { $0 == palette.error } ?? colors.first { $0 == palette.warning } ?? palette.accent
    c.set(group.name, ["label=\(text)", "label.color=\(color)", "label.padding_right=\(trailing(group))"])
    for part in Usage.overlays { c.set("\(group.name).\(part)", ["drawing=off"]) }
    let (icon, padding) = separatorPart(group)
    parts.append(UsagePart(text: text, icon: icon, iconPadding: padding))
  }
  let fit = fitUsage(parts, available: available)
  for (index, group) in groups.enumerated() {
    let cap = fit.caps[index]
    c.set(
      group.name,
      [
        "position=e", "label.font.size=\(fit.fontSize)", "icon.font.size=\(fit.fontSize)",
        "label.max_chars=\(cap)", "scroll_texts=\(cap > 0 ? "on" : "off")",
      ])
  }
}
