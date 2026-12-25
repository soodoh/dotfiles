import Foundation

// Item names: ai_usage.<provider>.icon or ai_usage.<provider>[__<account>][.top|.bottom|.suffix|.detail.N],
// each with an optional notch. prefix. "providers" and "refresh" are fixed bar items.
let providerIdPattern = "[a-z][a-z0-9-]{0,31}"
let usageAccountIdPattern = "[A-Za-z0-9_][A-Za-z0-9_-]{0,63}"
let usageItemIdPattern = "\(providerIdPattern)(__\(usageAccountIdPattern))?"
let reservedUsageNames: Set<String> = ["providers", "refresh"]

func usageComponents(_ name: String) -> (prefix: String, provider: String, part: String)? {
  guard
    name.range(
      of:
        "^(notch[.])?ai_usage[.]((\(providerIdPattern)[.]icon)|(\(usageItemIdPattern)(([.](top|bottom|suffix))|([.]detail[.][0-9]+))?))$",
      options: .regularExpression) != nil
  else { return nil }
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

/// The click target that owns a provider's or account's popup.
func accountItem(_ name: String) -> Bool { usageComponents(name)?.part == "" }
/// Non-clickable leading icon for a multi-account provider group.
func providerIconItem(_ name: String) -> Bool { usageComponents(name)?.part == "icon" }
/// Top-level bar item rendered for usage (a clickable account or a group icon).
func usageBarItem(_ name: String) -> Bool {
  let part = usageComponents(name)?.part
  return part == "" || part == "icon"
}
/// Any item rendered for a provider (group icon, target, overlays, popup rows).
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
  var isDimmed: Bool {
    switch self {
    case .text(_, let level): return level == .dim
    case .fraction(_, let topLevel, _, let bottomLevel, _):
      return topLevel == .dim && bottomLevel == .dim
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

struct UsageAccount: Decodable {
  var id: String
  /// Another quota pool of the previous entry's account, not a new account.
  var continuesAccount: Bool?
  var compact: UsageCompact
  var popup: [UsageRow]
}

struct UsageProvider: Decodable {
  var id: String
  var name: String
  var icon: String
  var auth: String
  var stale: Bool
  var compact: UsageCompact
  var popup: [UsageRow]
  var accounts: [UsageAccount]?
}

struct UsageBarEntry {
  enum Kind {
    /// Leading non-clickable provider icon for a multi-account provider group.
    case providerIcon(dimmed: Bool)
    /// Clickable single-account provider or individual account in a group.
    case account(compact: UsageCompact, popup: [UsageRow])
  }
  var itemId: String
  var providerId: String
  /// Glyph drawn in the item's label; empty for accounts grouped under a shared provider icon.
  var icon: String
  var separator: UsageSeparator
  /// Blank space before the item, setting apart quota pools of one account.
  var gap = 0
  var kind: Kind
}

struct UsageSnapshot: Decodable {
  var schema: Int
  var generatedAt: Double
  var providers: [UsageProvider]
  var barEntries: [UsageBarEntry] {
    providers.enumerated().flatMap { providerIndex, provider -> [UsageBarEntry] in
      let groupSeparator: UsageSeparator = providerIndex == 0 ? .leading : .group
      guard let accounts = provider.accounts, !accounts.isEmpty else {
        return [
          UsageBarEntry(
            itemId: provider.id, providerId: provider.id, icon: provider.icon,
            separator: groupSeparator,
            kind: .account(compact: provider.compact, popup: provider.popup))
        ]
      }
      if accounts.count == 1, let only = accounts.first {
        return [
          UsageBarEntry(
            itemId: provider.id, providerId: provider.id, icon: provider.icon,
            separator: groupSeparator,
            kind: .account(compact: only.compact, popup: only.popup))
        ]
      }
      let allDimmed = accounts.allSatisfy { $0.compact.isDimmed }
      let header = UsageBarEntry(
        itemId: "\(provider.id).icon", providerId: provider.id, icon: provider.icon,
        separator: groupSeparator, kind: .providerIcon(dimmed: allDimmed))
      let items = accounts.enumerated().map { accountIndex, account in
        UsageBarEntry(
          itemId: "\(provider.id)__\(account.id)", providerId: provider.id, icon: "",
          separator: accountIndex == 0 || account.continuesAccount == true ? .none : .account,
          gap: accountIndex > 0 && account.continuesAccount == true ? Usage.poolGap : 0,
          kind: .account(compact: account.compact, popup: account.popup))
      }
      return [header] + items
    }
  }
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
      if let accounts = provider.accounts {
        let accountIds = accounts.map(\.id)
        guard Set(accountIds).count == accountIds.count,
          accountIds.allSatisfy({ matches($0, accountIdPattern) })
        else { throw HelperError("Invalid account ids") }
        for account in accounts {
          for action in account.popup.compactMap(\.action) {
            guard action.isValid, action.provider == provider.id else {
              throw HelperError("Invalid popup action")
            }
          }
        }
      }
    }
    return snapshot
  }
}

struct PopupRow: Equatable {
  enum Kind: String { case detail, subdetail, header, subtitle, status, divider, spacer, note, action }
  static let width = 400
  static let titleWidth = 150
  static let valueWidth = width - titleWidth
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

  func properties(palette: Palette, clickScript: String = "", hasSubtitle: Bool = false) -> [String] {
    var p = [
      "drawing=on", "width=\(Self.width)", "padding_left=0", "padding_right=0", "update_freq=0",
      "updates=on", "script=", "click_script=\(clickScript)",
      "background.drawing=on", "background.color=0x00000000", "background.height=26",
      "background.corner_radius=0",
      "icon=\(title)", "icon.drawing=on", "icon.font=FiraCode Nerd Font:Bold:12.0",
      "icon.color=\(palette.dimmed)", "icon.width=\(Self.titleWidth)", "icon.align=left",
      "icon.padding_left=12", "icon.padding_right=0", "icon.max_chars=0", "icon.y_offset=0",
      "label=\(value)", "label.drawing=on", "label.font=FiraCode Nerd Font:Bold:12.0",
      "label.color=\(palette.accent)", "label.width=\(Self.valueWidth)", "label.align=right",
      "label.padding_left=0", "label.padding_right=12", "label.max_chars=0", "label.y_offset=0",
      "scroll_texts=off",
    ]
    switch kind {
    case .header:
      p += [
        "icon.width=220", "icon.color=\(palette.accent)", "icon.max_chars=0", "label.width=180",
        "label.font=FiraCode Nerd Font:Bold:10.0", "label.color=\(palette.dimmed)",
      ]
      if hasSubtitle {
        p += ["background.height=20", "icon.y_offset=-2", "label.y_offset=-2"]
      }
    case .subtitle:
      p += [
        "background.height=18", "icon.width=\(Self.width)",
        "icon.font=FiraCode Nerd Font:Bold:11.0", "icon.color=\(palette.accent)",
        "icon.y_offset=2", "label.width=0",
      ]
    case .status: p += ["background.height=24", "icon.width=\(Self.width)", "label.width=0"]
    case .divider:
      p += [
        "width=\(Self.width - 24)", "icon.width=0", "label.width=0", "background.drawing=on",
        "background.height=1", "background.color=\(palette.border)", "padding_left=12",
        "padding_right=12",
      ]
    case .subdetail:
      p += [
        "background.height=22", "icon.padding_left=24",
        "icon.font=FiraCode Nerd Font:Bold:11.0", "icon.color=\(palette.dimmed)",
        "icon.y_offset=2", "label.font=FiraCode Nerd Font:Bold:11.0",
        "label.color=\(palette.dimmed)", "label.y_offset=2",
      ]
    case .spacer:
      p += ["background.drawing=off", "background.height=0"]
    case .note:
      p += [
        "background.height=22", "icon.width=0", "label.width=\(Self.width)", "label.align=left",
        "label.padding_left=12", "label.font=FiraCode Nerd Font:Bold:10.0",
        "label.color=\(palette.dimmed)",
      ]
    case .action:
      p += [
        "icon=\(title) ›", "icon.color=\(palette.warning)", "label.color=\(palette.dimmed)",
        "label.font=FiraCode Nerd Font:Bold:10.0", "background.drawing=on",
        "background.color=\(palette.itemBackground)", "background.corner_radius=4",
        "background.height=22",
      ]
    case .detail: break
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

/// A one-line value and its trailing reset time, such as `95%` and `(21d)`.
/// Text holding several parentheticals (several accounts) stays whole.
func splitReset(_ text: String) -> (value: String, reset: String)? {
  guard let range = text.range(of: " \\([^()]+\\)( !)?$", options: .regularExpression)
  else { return nil }
  let value = String(text[..<range.lowerBound])
  guard !value.isEmpty, !value.contains(where: { $0 == "(" || $0 == ")" }) else { return nil }
  return (value, String(text[range].dropFirst()))
}

/// Leading separator drawn in an item's icon slot before its usage label.
enum UsageSeparator: Equatable {
  /// First item on the bar: no separator glyph, leading bar gutter.
  case leading
  /// First account immediately after its provider-group icon item: no separator, no gutter.
  case none
  /// Between provider groups: `·` with wide padding.
  case group
  /// Between accounts in the same provider group: `│` with tighter padding.
  case account

  init(item: ItemState) {
    if item.icon?.drawing == "on" {
      self = item.icon?.value == Usage.accountSeparator ? .account : .group
    } else {
      self = (item.label?.paddingLeft ?? 0) > 0 ? .leading : .none
    }
  }

  var glyph: String {
    switch self {
    case .leading, .none: return ""
    case .group: return Usage.groupSeparator
    case .account: return Usage.accountSeparator
    }
  }

  var iconDrawing: Bool {
    switch self {
    case .group, .account: return true
    case .leading, .none: return false
    }
  }

  var iconPadding: (left: Int, right: Int) {
    switch self {
    case .group: return Usage.separatorPadding
    case .account: return Usage.accountSeparatorPadding
    case .leading, .none: return (0, 0)
    }
  }

  var labelPaddingLeft: Int { self == .leading ? BarStyle.gutter : 0 }

  /// Pixels before an item's label text: its leading padding, then either its
  /// separator icon (with padding) or the leading bar gutter.
  func leadWidth(itemPaddingLeft: Int, size: Int) -> Int {
    switch self {
    case .leading: return itemPaddingLeft + BarStyle.gutter
    case .none: return itemPaddingLeft
    case .group, .account:
      let pad = iconPadding
      return itemPaddingLeft + pad.left + textWidth(glyph, size: size) + pad.right
    }
  }
}

/// A one-line item's reset time, drawn smaller and closer to its value by the
/// item's zero-width suffix overlay, anchored like the stacked suffix.
struct ResetGeometry {
  static let size = FractionGeometry.numberSize
  static let gap = 2
  var resetSize: Int
  /// Extra label padding on the item that reserves room for the overlay.
  var reserved: Int
  /// Distance from the anchored edge to the overlay's text.
  var offset: Int
  /// Lowers the smaller text so both sizes share a baseline.
  var yOffset: Int

  init(
    label: String, reset: String, size: Int, resetSize: Int = Self.size,
    separator: UsageSeparator, itemPaddingLeft: Int, trailing: Int, rtl: Bool
  ) {
    self.resetSize = resetSize
    reserved = Self.gap + textWidth(reset, size: resetSize) + trailing
    offset =
      rtl
      ? trailing
      : separator.leadWidth(itemPaddingLeft: itemPaddingLeft, size: size)
        + textWidth(label, size: size) + Self.gap
    yOffset = -Int((Double(size - resetSize) * 0.3).rounded())
  }

  func overlayProperties(text: String, color: String, rtl: Bool) -> [String] {
    [
      "drawing=on", "width=0", "padding_left=0", "padding_right=0", "icon.drawing=off",
      "background.drawing=off", "label=\(text)", "label.color=\(color)", "label.drawing=on",
      "label.font=FiraCode Nerd Font:Bold:\(resetSize).0", "label.font.size=\(resetSize)",
      "label.max_chars=0", "scroll_texts=off", "updates=off", "script=", "click_script=",
      "label.width=dynamic", "label.y_offset=\(yOffset)", "label.align=left",
      "label.padding_left=\(rtl ? 0 : offset)", "label.padding_right=\(rtl ? offset : 0)",
    ]
  }
}

/// Stacked 5-hour/weekly numbers drawn by zero-width overlays on top of the
/// provider item. LTR (notch) overlays anchor to the item's left edge; RTL
/// (regular right side) overlays anchor to its right edge.
struct FractionGeometry {
  static let numberSize = 9
  static let gap = 5
  static func numberSize(for hostSize: Int) -> Int { hostSize >= 11 ? Self.numberSize : 8 }

  var size: Int
  var numberSize: Int
  var maxChars: Int
  var numberWidth: Int
  var suffixWidth: Int
  /// Space reserved on the host item for the overlays (label right padding when
  /// the host carries a glyph, or fixed label width when the host is iconless).
  var reserved: Int
  /// Distance from the anchored edge to the overlays' text box.
  var numbersOffset: Int
  var suffixOffset: Int

  init(
    icon: String, top: String, bottom: String, suffix: String, size: Int,
    numberSize: Int = Self.numberSize, maxChars: Int = 0, separator: UsageSeparator,
    itemPaddingLeft: Int, trailing: Int, rtl: Bool
  ) {
    self.size = size
    self.numberSize = numberSize
    self.maxChars = maxChars
    func lineWidth(_ text: String) -> Int {
      if maxChars > 0, text.unicodeScalars.count > maxChars {
        // Measure monospaced cells with non-whitespace glyphs so trailing spaces
        // in a scroll slice do not collapse glyph-path bounds.
        return textWidth(String(repeating: "0", count: maxChars), size: numberSize)
      }
      return textWidth(text, size: numberSize)
    }
    // Rendered advance exceeds glyph-path bounds; clipped boxes need slack.
    numberWidth = max(lineWidth(top), lineWidth(bottom)) + 4
    suffixWidth = suffix.isEmpty ? 0 : textWidth(suffix, size: size)
    let suffixPart = suffix.isEmpty ? 0 : Self.gap + suffixWidth
    let iconGap = icon.isEmpty ? 0 : Self.gap
    reserved = iconGap + numberWidth + suffixPart + trailing
    if rtl {
      numbersOffset = suffixPart + trailing
      suffixOffset = trailing
    } else {
      let lead = separator.leadWidth(itemPaddingLeft: itemPaddingLeft, size: size)
      numbersOffset = lead + textWidth(icon, size: size) + iconGap
      suffixOffset = numbersOffset + numberWidth + Self.gap
    }
  }

  func overlayProperties(
    _ part: String, text: String, color: String, rtl: Bool, includeScroll: Bool = true
  ) -> [String] {
    let offset = part == "suffix" ? suffixOffset : numbersOffset
    let scrolls = part != "suffix" && maxChars > 0 && text.unicodeScalars.count > maxChars
    let cap = scrolls ? maxChars : 0
    var p = [
      "drawing=on", "width=0", "padding_left=0", "padding_right=0", "icon.drawing=off",
      "background.drawing=off", "label=\(text)", "label.color=\(color)", "label.drawing=on",
      "updates=off", "script=", "click_script=",
    ]
    if includeScroll {
      p += [
        "label.max_chars=\(cap)", "scroll_texts=\(scrolls ? "on" : "off")",
        "label.scroll_duration=100",
      ]
    }
    if part == "suffix" {
      p += [
        "label.font=FiraCode Nerd Font:Bold:\(size).0", "label.font.size=\(size)",
        "label.width=dynamic", "label.y_offset=0", "label.align=left",
        "label.padding_left=\(rtl ? 0 : offset)", "label.padding_right=\(rtl ? offset : 0)",
      ]
    } else {
      let yOffset = numberSize >= 9 ? 5 : 4
      // Each item's window is its fixed label box, so the box spans from the
      // anchored edge through the number column. Both lines start at the
      // column's left edge so their percentages align whatever follows them:
      // LTR insets that edge from the box start; RTL's box starts there.
      p += [
        "label.font=FiraCode Nerd Font:Bold:\(numberSize).0", "label.font.size=\(numberSize)",
        "label.y_offset=\(part == "top" ? yOffset : -yOffset)", "label.align=left",
        "label.width=\(offset + numberWidth)", "label.padding_left=\(rtl ? 0 : offset)",
        "label.padding_right=0",
      ]
    }
    return p
  }
}

enum Usage {
  static let groupSeparator = "·"
  static let accountSeparator = "│"
  static let separatorPadding = (left: 10, right: 15)
  static let accountSeparatorPadding = (left: 4, right: 10)
  static let poolGap = 10
  static let groupIconGap = FractionGeometry.gap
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
