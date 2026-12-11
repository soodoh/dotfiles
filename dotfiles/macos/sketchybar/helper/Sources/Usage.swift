import Foundation

// Item names: ai_usage.<provider>[.top|.bottom|.suffix|.detail.N], each with
// an optional notch. prefix. "providers" and "refresh" are fixed bar items.
let providerIdPattern = "[a-z][a-z0-9-]{0,31}"
let reservedUsageNames: Set<String> = ["providers", "refresh"]

func usageComponents(_ name: String) -> (prefix: String, provider: String, part: String)? {
  guard
    let match = name.range(
      of: "^(notch[.])?ai_usage[.](\(providerIdPattern))(([.](top|bottom|suffix))|([.]detail[.][0-9]+))?$",
      options: .regularExpression)
  else { return nil }
  _ = match
  var rest = Substring(name)
  var prefix = ""
  if rest.hasPrefix("notch.") {
    prefix = "notch."
    rest = rest.dropFirst(6)
  }
  rest = rest.dropFirst("ai_usage.".count)
  let provider = String(rest.prefix { $0 != "." })
  guard !reservedUsageNames.contains(provider) else { return nil }
  let part = String(rest.dropFirst(provider.count)).drop(while: { $0 == "." })
  return (prefix, provider, String(part))
}

/// Any dynamic item under the usage namespace (not the fixed anchor/timer).
func usageOwned(_ name: String) -> Bool {
  guard let range = name.range(of: "^(notch[.])?ai_usage[.]", options: .regularExpression)
  else { return false }
  return !reservedUsageNames.contains(String(name[range.upperBound...]))
}

/// The click target that owns a provider's popup.
func accountItem(_ name: String) -> Bool { usageComponents(name)?.part == "" }
/// Any item rendered for a provider (target, overlays, popup rows).
func accountOrRow(_ name: String) -> Bool { usageComponents(name) != nil }
func usageParent(_ name: String) -> String? {
  usageComponents(name).map { "\($0.prefix)ai_usage.\($0.provider)" }
}

enum UsageLevel: String, Decodable { case ok, warn, error, dim }

enum UsageCompact: Decodable, Equatable {
  case text(String, UsageLevel)
  case fraction(top: String, topLevel: UsageLevel, bottom: String, bottomLevel: UsageLevel,
    suffix: String)
  enum Keys: String, CodingKey {
    case kind, text, level, top, topLevel, bottom, bottomLevel, suffix
  }
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: Keys.self)
    switch try c.decode(String.self, forKey: .kind) {
    case "text":
      self = .text(try c.decode(String.self, forKey: .text), try c.decode(UsageLevel.self, forKey: .level))
    case "fraction":
      self = .fraction(
        top: try c.decode(String.self, forKey: .top),
        topLevel: try c.decode(UsageLevel.self, forKey: .topLevel),
        bottom: try c.decode(String.self, forKey: .bottom),
        bottomLevel: try c.decode(UsageLevel.self, forKey: .bottomLevel),
        suffix: try c.decode(String.self, forKey: .suffix))
    default: throw HelperError("Unknown compact kind")
    }
  }
}

let resetIdPattern = "^[A-Za-z0-9_][A-Za-z0-9_-]{0,79}$"
/// CLIProxyAPI auth indexes name which account a reset spends from.
let accountIdPattern = "^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$"

func matches(_ value: String?, _ pattern: String) -> Bool {
  value?.range(of: pattern, options: .regularExpression) != nil
}

struct RowAction: Decodable, Equatable {
  var type: String
  var provider: String
  var id: String?
  var account: String?
  init(type: String, provider: String, id: String? = nil, account: String? = nil) {
    self.type = type
    self.provider = provider
    self.id = id
    self.account = account
  }
  /// Only the fields each action needs, each from a closed vocabulary.
  var isValid: Bool {
    switch type {
    case "reset":
      return matches(id, resetIdPattern) && (account == nil || matches(account, accountIdPattern))
    case "login", "retry": return id == nil && account == nil
    default: return false
    }
  }
  /// argv tail for `sketchybar-helper action`; values are validated on decode.
  var arguments: [String] { [type, provider] + [id, account].compactMap { $0 } }
}

struct UsageRow: Decodable {
  var kind: String
  var title: String?
  var value: String?
  var action: RowAction?
}

struct UsageProvider: Decodable {
  var id: String
  var name: String
  var icon: String
  var auth: String
  var stale: Bool
  var compact: UsageCompact
  var popup: [UsageRow]
}

struct UsageSnapshot: Decodable {
  var schema: Int
  var generatedAt: Double
  var providers: [UsageProvider]
  static func decode(_ data: Data) throws -> UsageSnapshot {
    let snapshot = try JSONDecoder().decode(Self.self, from: data)
    guard snapshot.schema == 1 else { throw HelperError("Unsupported usage snapshot schema") }
    let ids = snapshot.providers.map(\.id)
    guard Set(ids).count == ids.count,
      ids.allSatisfy({
        $0.range(of: "^\(providerIdPattern)$", options: .regularExpression) != nil
          && !reservedUsageNames.contains($0)
      })
    else { throw HelperError("Invalid provider ids") }
    for provider in snapshot.providers {
      for action in provider.popup.compactMap(\.action) {
        guard action.isValid, action.provider == provider.id else {
          throw HelperError("Invalid popup action")
        }
      }
    }
    return snapshot
  }
}

struct PopupRow: Equatable {
  enum Kind: String { case detail, header, status, divider, spacer, note, action }
  var kind: Kind = .detail
  var title: String = ""
  var value: String = ""
  var action: RowAction? = nil

  init(kind: Kind = .detail, title: String = "", value: String = "", action: RowAction? = nil) {
    self.kind = kind
    self.title = title
    self.value = value
    self.action = action
  }
  init(_ row: UsageRow) {
    self.init(
      kind: Kind(rawValue: row.kind) ?? .note, title: row.title ?? "", value: row.value ?? "",
      action: row.action)
  }

  func properties(palette: Palette, clickScript: String = "") -> [String] {
    var p = [
      "drawing=on", "width=380", "padding_left=0", "padding_right=0", "update_freq=0",
      "updates=on", "script=", "click_script=\(clickScript)",
      "background.drawing=off",
      "icon=\(title)", "icon.drawing=on", "icon.font=FiraCode Nerd Font:Bold:12.0",
      "icon.color=\(palette.dimmed)", "icon.width=130", "icon.align=left", "icon.padding_left=12",
      "icon.padding_right=0", "icon.max_chars=0",
      "label=\(value)", "label.drawing=on", "label.font=FiraCode Nerd Font:Bold:12.0",
      "label.color=\(palette.accent)", "label.width=250", "label.align=right",
      "label.padding_left=0", "label.padding_right=12", "label.max_chars=0", "scroll_texts=off",
    ]
    switch kind {
    case .header:
      p += [
        "icon.width=200", "icon.color=\(palette.accent)", "icon.max_chars=24", "label.width=180",
        "label.font=FiraCode Nerd Font:Bold:10.0", "label.color=\(palette.dimmed)",
      ]
    case .status: p += ["icon.width=380", "label.width=0"]
    case .divider:
      p += [
        "width=356", "icon.width=0", "label.width=0", "background.drawing=on",
        "background.height=1", "background.color=\(palette.border)", "padding_left=12",
        "padding_right=12",
      ]
    case .note:
      p += [
        "icon.width=0", "label.width=380", "label.align=left", "label.padding_left=12",
        "label.font=FiraCode Nerd Font:Bold:10.0", "label.color=\(palette.dimmed)",
      ]
    case .action:
      p += [
        "icon=\(title) ›", "icon.color=\(palette.warning)", "label.color=\(palette.dimmed)",
        "label.font=FiraCode Nerd Font:Bold:10.0", "background.drawing=on",
        "background.color=\(palette.itemBackground)", "background.corner_radius=4",
        "background.height=22",
      ]
    case .detail, .spacer: break
    }
    return p
  }
}

extension Palette {
  func color(_ level: UsageLevel) -> String {
    switch level {
    case .ok: return accent
    case .warn: return warning
    case .error: return error
    case .dim: return dimmed
    }
  }
}

/// Glyph-to-text spacing: the Codicon brand glyphs are wider than their advance.
func iconGap(_ icon: String) -> String { ["\u{EC81}", "\u{EC82}"].contains(icon) ? "  " : " " }

func inlineText(_ provider: UsageProvider) -> (text: String, level: UsageLevel) {
  switch provider.compact {
  case .text(let text, let level): return (text, level)
  case .fraction(let top, let topLevel, let bottom, let bottomLevel, let suffix):
    let rank: [UsageLevel: Int] = [.dim: 0, .ok: 1, .warn: 2, .error: 3]
    let level = (rank[topLevel] ?? 0) >= (rank[bottomLevel] ?? 0) ? topLevel : bottomLevel
    return ("\(top)/\(bottom)\(suffix.isEmpty ? "" : " \(suffix)")", level)
  }
}

/// A one-line value and its trailing reset time, such as `95%` and `(21d)`.
/// Text holding several parentheticals (several accounts) stays whole.
func splitReset(_ text: String) -> (value: String, reset: String)? {
  guard let range = text.range(of: " \\([^()]+\\)( !)?$", options: .regularExpression)
  else { return nil }
  let value = String(text[..<range.lowerBound])
  guard !value.isEmpty, !value.contains(where: { $0 == "(" || $0 == ")" }) else { return nil }
  return (value, String(text[range].dropFirst()))
}

/// Pixels before a provider item's text: its leading padding, then either the
/// middot separator or the bar gutter.
func usageLead(separator: Bool, itemPaddingLeft: Int, size: Int) -> Int {
  itemPaddingLeft
    + (separator
      ? Usage.separatorPadding.left + textWidth("·", size: size) + Usage.separatorPadding.right
      : BarStyle.gutter)
}

/// A one-line item's reset time, drawn smaller and closer to its value by the
/// item's zero-width suffix overlay, anchored like the stacked suffix.
struct ResetGeometry {
  static let size = FractionGeometry.numberSize
  static let gap = 2
  /// Extra label padding on the item that reserves room for the overlay.
  var reserved: Int
  /// Distance from the anchored edge to the overlay's text.
  var offset: Int
  /// Lowers the smaller text so both sizes share a baseline.
  var yOffset: Int

  init(
    label: String, reset: String, size: Int, separator: Bool, itemPaddingLeft: Int, trailing: Int,
    rtl: Bool
  ) {
    reserved = Self.gap + textWidth(reset, size: Self.size) + trailing
    offset =
      rtl
      ? trailing
      : usageLead(separator: separator, itemPaddingLeft: itemPaddingLeft, size: size)
        + textWidth(label, size: size) + Self.gap
    yOffset = -Int((Double(size - Self.size) * 0.3).rounded())
  }

  func overlayProperties(text: String, color: String, rtl: Bool) -> [String] {
    [
      "drawing=on", "width=0", "padding_left=0", "padding_right=0", "icon.drawing=off",
      "background.drawing=off", "label=\(text)", "label.color=\(color)", "label.drawing=on",
      "label.font=FiraCode Nerd Font:Bold:\(Self.size).0", "label.max_chars=0",
      "scroll_texts=off", "updates=off", "script=", "click_script=", "label.width=dynamic",
      "label.y_offset=\(yOffset)", "label.align=left", "label.padding_left=\(rtl ? 0 : offset)",
      "label.padding_right=\(rtl ? offset : 0)",
    ]
  }
}

/// Stacked 5-hour/weekly numbers drawn by zero-width overlays on top of the
/// provider item. LTR (notch) overlays anchor to the item's left edge; RTL
/// (regular right side) overlays anchor to its right edge.
struct FractionGeometry {
  static let numberSize = 9
  static let gap = 5
  var numberWidth: Int
  var suffixWidth: Int
  /// Extra label padding on the item that reserves room for the overlays.
  var reserved: Int
  /// Distance from the anchored edge to the overlays' text box.
  var numbersOffset: Int
  var suffixOffset: Int

  init(
    icon: String, top: String, bottom: String, suffix: String, size: Int, separator: Bool,
    itemPaddingLeft: Int, trailing: Int, rtl: Bool
  ) {
    // Rendered advance exceeds glyph-path bounds; clipped boxes need slack.
    numberWidth = max(
      textWidth(top, size: Self.numberSize), textWidth(bottom, size: Self.numberSize)) + 4
    suffixWidth = suffix.isEmpty ? 0 : textWidth(suffix, size: size)
    let suffixPart = suffix.isEmpty ? 0 : Self.gap + suffixWidth
    reserved = Self.gap + numberWidth + suffixPart + trailing
    if rtl {
      numbersOffset = suffixPart + trailing
      suffixOffset = trailing
    } else {
      let lead = usageLead(separator: separator, itemPaddingLeft: itemPaddingLeft, size: size)
      numbersOffset = lead + textWidth(icon, size: size) + Self.gap
      suffixOffset = numbersOffset + numberWidth + Self.gap
    }
  }

  func overlayProperties(_ part: String, text: String, color: String, rtl: Bool) -> [String] {
    let offset = part == "suffix" ? suffixOffset : numbersOffset
    var p = [
      "drawing=on", "width=0", "padding_left=0", "padding_right=0", "icon.drawing=off",
      "background.drawing=off", "label=\(text)", "label.color=\(color)", "label.drawing=on",
      "label.max_chars=0", "scroll_texts=off", "updates=off", "script=", "click_script=",
    ]
    if part == "suffix" {
      p += [
        "label.width=dynamic", "label.y_offset=0", "label.align=left",
        "label.padding_left=\(rtl ? 0 : offset)", "label.padding_right=\(rtl ? offset : 0)",
      ]
    } else {
      // Each item's window is its fixed label box, so the box spans from the
      // anchored edge through the number column. Both lines start at the
      // column's left edge so their percentages align whatever follows them:
      // LTR insets that edge from the box start; RTL's box starts there.
      p += [
        "label.font=FiraCode Nerd Font:Bold:\(Self.numberSize).0",
        "label.y_offset=\(part == "top" ? 5 : -5)", "label.align=left",
        "label.width=\(offset + numberWidth)", "label.padding_left=\(rtl ? 0 : offset)",
        "label.padding_right=0",
      ]
    }
    return p
  }
}

enum Usage {
  static let separatorPadding = (left: 10, right: 15)
  static let overlays = ["top", "bottom", "suffix"]
}

/// Runs the shared ai-usage CLI through the installed mise profile. It never
/// parses credentials or contacts providers itself.
struct UsageCLI {
  var environment: [String: String]
  var run: (String, [String], [String: String]) throws -> ProcessResult = runProcess
  var isExecutable: (String) -> Bool = FileManager.default.isExecutableFile(atPath:)
  var exists: (String) -> Bool = FileManager.default.fileExists(atPath:)
  var home: String { environment["HOME"] ?? NSHomeDirectory() }
  var diagnosticsPath: String {
    environment["AI_USAGE_LOG_PATH"]
      ?? "\(environment["XDG_CACHE_HOME"] ?? home + "/.cache")/sketchybar/ai-usage.log"
  }
  var misePath: String { environment["MISE_BIN"] ?? "\(home)/.local/bin/mise" }
  var cliPath: String {
    environment["AI_USAGE_CLI"] ?? "\(home)/.local/share/dotfiles/ai-usage/src/cli.ts"
  }
  /// The checkout owning the CLI: <checkout>/ai-usage/src/cli.ts.
  var checkout: String {
    URL(fileURLWithPath: cliPath).resolvingSymlinksInPath()
      .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().path
  }

  func resolveBun(checkout: String) throws -> String {
    var bun = environment["BUN_BIN"] ?? "\(home)/.bun/bin/bun"
    if !isExecutable(bun), isExecutable(misePath) {
      let result = try run(misePath, ["-C", checkout, "which", "bun"], environment)
      if result.status == 0 {
        bun = String(decoding: result.output, as: UTF8.self).trimmingCharacters(
          in: .whitespacesAndNewlines)
      }
    }
    if !isExecutable(bun) { bun = executable("bun", environment: environment) ?? "" }
    guard !bun.isEmpty, isExecutable(bun) else { throw HelperError("Bun is unavailable") }
    return bun
  }

  /// argv for running the CLI with mise's profile environment (secrets stay in the child).
  func invocation(_ arguments: [String]) throws -> (String, [String], [String: String]) {
    guard exists(cliPath) else { throw HelperError("ai-usage CLI is missing") }
    let bun = try resolveBun(checkout: checkout)
    var child = environment
    if exists("\(environment["XDG_CONFIG_HOME"] ?? home + "/.config")/mise/miserc.toml") {
      guard isExecutable(misePath) else { throw HelperError("Mise is unavailable") }
      child["MISE_EXEC_AUTO_INSTALL"] = "false"
      return (misePath, ["-C", checkout, "exec", "--", bun, cliPath] + arguments, child)
    }
    return (bun, [cliPath] + arguments, child)
  }

  var snapshotPath: String {
    environment["AI_USAGE_SNAPSHOT"]
      ?? "\(environment["XDG_CACHE_HOME"] ?? home + "/.cache")/ai-usage/snapshot.json"
  }

  /// Run a long CLI action, redrawing whenever its snapshot file changes.
  func callWatching(_ arguments: [String], render: (UsageSnapshot) -> Void) throws
    -> UsageSnapshot
  {
    let (executable, argv, env) = try invocation(arguments)
    var seen: Date?
    let result = try runProcess(executable, argv, environment: env, every: 0.5) {
      let modified =
        (try? FileManager.default.attributesOfItem(atPath: snapshotPath))?[.modificationDate]
        as? Date
      guard let modified, modified != seen else { return }
      seen = modified
      if let data = FileManager.default.contents(atPath: snapshotPath),
        let snapshot = try? UsageSnapshot.decode(data)
      {
        render(snapshot)
      }
    }
    appendDiagnostics(result.diagnostics, path: diagnosticsPath)
    guard !result.output.isEmpty else {
      throw HelperError("ai-usage \(arguments.first ?? "") failed")
    }
    return try UsageSnapshot.decode(result.output)
  }

  func call(_ arguments: [String]) throws -> UsageSnapshot {
    let (executable, argv, env) = try invocation(arguments)
    let result = try run(executable, argv, env)
    appendDiagnostics(result.diagnostics, path: diagnosticsPath)
    guard !result.output.isEmpty else {
      throw HelperError("ai-usage \(arguments.first ?? "") failed")
    }
    do { return try UsageSnapshot.decode(result.output) } catch {
      throw HelperError("ai-usage returned an invalid snapshot")
    }
  }

  func read() throws -> UsageSnapshot { try call(["refresh"]) }
}
