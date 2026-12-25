import CoreGraphics
import Foundation

final class UsageTests {
  func testSnapshotValidation() throws {
    try requireNoThrow(try snapshot())
    for invalid in [
      [providerFixture(), providerFixture()],
      [providerFixture("providers")],
      [providerFixture("Bad Id")],
      [
        providerFixture(
          "openai",
          popup: [
            ["kind": "action", "action": ["type": "reset", "provider": "openai", "id": "x; rm"]]
          ])
      ],
      [
        providerFixture(
          "openai", popup: [["kind": "action", "action": ["type": "reset", "provider": "openai"]]])
      ],
      [
        providerFixture(
          "openai",
          popup: [["kind": "action", "action": ["type": "login", "provider": "anthropic"]]])
      ],
      [providerFixture("openai", popup: [["kind": "action", "action": ["type": "exec", "provider": "openai"]]])],
      // Resets name their account only by a CLIProxyAPI auth index.
      [
        providerFixture(
          "openai",
          popup: [
            [
              "kind": "action",
              "action": ["type": "reset", "provider": "openai", "id": "x", "account": "a b"],
            ]
          ])
      ],
      // Actions outside the closed vocabulary (such as opening a URL) are rejected.
      [
        providerFixture(
          "copilot",
          popup: [
            ["kind": "action", "action": ["type": "open", "provider": "copilot", "url": "https://evil.example"]]
          ])
      ],
      // Account ids and per-account popup actions are validated on decode.
      [
        {
          var p = providerFixture("antigravity")
          p["accounts"] = [
            ["id": "bad id", "compact": ["kind": "text", "text": "10%", "level": "ok"], "popup": []]
          ]
          return p
        }()
      ],
      [
        {
          var p = providerFixture("antigravity")
          p["accounts"] = [
            ["id": "dup", "compact": ["kind": "text", "text": "10%", "level": "ok"], "popup": []],
            ["id": "dup", "compact": ["kind": "text", "text": "20%", "level": "ok"], "popup": []],
          ]
          return p
        }()
      ],
      [
        {
          var p = providerFixture("antigravity")
          p["accounts"] = [
            [
              "id": "acct1", "compact": ["kind": "text", "text": "10%", "level": "ok"],
              "popup": [["kind": "action", "action": ["type": "login", "provider": "anthropic"]]],
            ]
          ]
          return p
        }()
      ],
    ] {
      try requireThrows(try snapshot(invalid))
    }
    try requireThrows(
      try UsageSnapshot.decode(jsonData(["schema": 2, "generatedAt": 0, "providers": []])))
    try requireThrows(try UsageSnapshot.decode(Data("not JSON".utf8)))
  }

  func testRenderOrderOverlaysAndRemoval() throws {
    let fake = FakeBar()
    try fake.ready()
    let controller = fake.controller()
    // Items left by the previous proxy-account layout are cleaned up.
    let legacy = "ai_usage.proxy." + String(repeating: "a", count: 64)
    fake.add(legacy, ["position": "right"])
    fake.add(legacy + ".detail.0", ["position": "popup." + legacy])
    try controller.render(snapshot(), now: testNow)
    try requireNil(fake.items[legacy])
    try requireNil(fake.items[legacy + ".detail.0"])
    for prefix in ["", "notch."] {
      let anchor = prefix + "ai_usage.providers"
      let copilot = prefix + "ai_usage.copilot"
      let claude = prefix + "ai_usage.anthropic"
      let overlays = ["top", "bottom", "suffix"].map { "\(claude).\($0)" }
      let reset = copilot + ".suffix"
      // Visual left-to-right order. Right-side items are stored right-to-left;
      // zero-width overlays sit on the side their text anchors to.
      let expected =
        prefix.isEmpty
        ? [anchor, copilot, reset, claude] + overlays
        : [anchor, reset, copilot] + overlays + [claude]
      let visual = prefix.isEmpty ? Array(fake.order.reversed()) : fake.order
      try requireEqual(visual.filter { expected.contains($0) }, expected)
      // One-line reset times are drawn smaller by an overlay in reserved space.
      try requireEqual(fake.items[copilot]?["label"], "\u{F09B} 73%")
      try requireEqual(fake.items[copilot]?["label.color"], Palette(environment: [:]).warning)
      try requireEqual(fake.items[reset]?["label"], "(20d)")
      try requireEqual(fake.items[reset]?["label.color"], Palette(environment: [:]).warning)
      try requireEqual(fake.items[reset]?["width"], "0")
      try requireGreater(
        Int(fake.items[copilot]?["label.padding_right"] ?? "") ?? 0,
        textWidth("(20d)", size: ResetGeometry.size))
      try requireEqual(fake.items[claude]?["label"], "\u{EC82}")
      try requireEqual(fake.items[claude]?["icon.drawing"], "on", "separator before the second item")
      try requireEqual(fake.items["\(claude).top"]?["label"], "73%")
      try requireEqual(fake.items["\(claude).top"]?["width"], "0")
      try requireEqual(fake.items["\(claude).bottom"]?["label.y_offset"], "-5")
      try requireEqual(fake.items["\(claude).suffix"]?["label"], "↻2")
      try requireEqual(fake.items[anchor]?["drawing"], "off")
      if prefix.isEmpty {
        // Right-anchored overlay boxes must lie inside the item's reserved label space.
        let reserved = Int(fake.items[claude]?["label.padding_right"] ?? "") ?? 0
        let box = Int(fake.items["\(claude).top"]?["label.width"] ?? "") ?? .max
        try requireGreater(reserved, box)
      }
      let action = try unwrap(fake.items["\(claude).detail.4"]?["click_script"])
      try require(action.contains("'action' 'reset' 'anthropic' 'grant_1'"))
      try requireEqual(fake.items["\(claude).detail.3"]?["click_script"], "")
    }
    try requireEqual(fake.items["right_separator.ai"]?["drawing"], "on")
    // A provider switching to one-line text drops its stacked overlays.
    try controller.render(snapshot([providerFixture("anthropic")]), now: testNow)
    try requireFalse(fake.order.contains { $0.contains("ai_usage.copilot") })
    try requireFalse(
      fake.order.contains { accountOrRow($0) && ($0.hasSuffix(".top") || $0.hasSuffix(".bottom")) })
    try requireEqual(fake.items["ai_usage.anthropic.suffix"]?["label"], "(20d)")
    try requireEqual(fake.items["notch.ai_usage.anthropic.suffix"]?["drawing"], "on")
    try requireEqual(fake.items["ai_usage.anthropic"]?["icon.drawing"], "off")
    try controller.render(snapshot([]), now: testNow)
    try requireFalse(fake.order.contains(where: usageOwned))
    try requireEqual(fake.items["right_separator.ai"]?["drawing"], "off")
  }

  func testResetSplitsOnlyOneLineValues() throws {
    try requireEqual(splitReset("95% (21d)")?.value, "95%")
    try requireEqual(splitReset("95% (21d ↻2) !")?.reset, "(21d ↻2) !")
    // Several accounts share one line; splitting off the last would misattribute it.
    try requireNil(splitReset("95% (21d), 40% (3d)"))
    try requireNil(splitReset("$12.40"))
    let fake = FakeBar()
    try fake.ready()
    let accounts = providerFixture(
      compact: ["kind": "text", "text": "95% (21d), 40% (3d)", "level": "ok"])
    try fake.controller().render(snapshot([accounts]), now: testNow)
    try requireEqual(fake.items["ai_usage.copilot"]?["label"], "\u{F09B} 95% (21d), 40% (3d)")
    try requireNil(fake.items["ai_usage.copilot.suffix"])
  }

  func testEmptySuffixIsHidden() throws {
    let fake = FakeBar()
    try fake.ready()
    try fake.controller().render(snapshot([fractionFixture(suffix: "")]), now: testNow)
    try requireEqual(fake.items["ai_usage.anthropic.suffix"]?["drawing"], "off")
    try requireEqual(fake.items["ai_usage.anthropic.top"]?["drawing"], "on")
  }

  func testDimmedFractionDimsHostAndSuffix() throws {
    let fake = FakeBar()
    try fake.ready()
    var fixture = fractionFixture(suffix: "↻2")
    fixture["compact"] = [
      "kind": "fraction", "top": "95% (2h)", "topLevel": "dim", "bottom": "26% (3d)",
      "bottomLevel": "dim", "suffix": "↻2",
    ]
    try fake.controller().render(snapshot([fixture]), now: testNow)
    let dimmed = Palette(environment: [:]).dimmed
    for prefix in ["", "notch."] {
      let host = prefix + "ai_usage.anthropic"
      try requireEqual(fake.items[host]?["label.color"], dimmed)
      try requireEqual(fake.items["\(host).top"]?["label.color"], dimmed)
      try requireEqual(fake.items["\(host).bottom"]?["label.color"], dimmed)
      try requireEqual(fake.items["\(host).suffix"]?["label.color"], dimmed)
    }
  }

  func testStackedNumbersShareLeftEdge() throws {
    let fake = FakeBar()
    try fake.ready()
    var fixture = fractionFixture()
    fixture["compact"] = [
      "kind": "fraction", "top": "100% (2h)", "topLevel": "error", "bottom": "6% (13h)",
      "bottomLevel": "ok", "suffix": "↻2",
    ]
    try fake.controller().render(snapshot([fixture]), now: testNow)
    for prefix in ["", "notch."] {
      // Where SketchyBar draws each line inside its fixed label box.
      func start(_ part: String) throws -> Int {
        let p = try unwrap(fake.items["\(prefix)ai_usage.anthropic.\(part)"])
        let box = Int(p["label.width"] ?? "") ?? 0
        let left = Int(p["label.padding_left"] ?? "0") ?? 0
        let right = Int(p["label.padding_right"] ?? "0") ?? 0
        switch p["label.align"] {
        case "right": return box - right - textWidth(p["label"] ?? "", size: FractionGeometry.numberSize)
        case "center": return (box - left - right - textWidth(p["label"] ?? "", size: FractionGeometry.numberSize)) / 2 + left
        default: return left
        }
      }
      try requireEqual(try start("top"), try start("bottom"))
    }
  }

  func testClickRoutingOpensAndDismissesPopovers() throws {
    let fake = FakeBar()
    try fake.ready()
    let controller = fake.controller()
    try controller.render(snapshot(), now: testNow)
    let claude = "ai_usage.anthropic"
    let copilot = "ai_usage.copilot"
    func drawing(_ name: String) -> String { fake.items[name]?["popup.drawing"] ?? "off" }
    func click(_ x: Double, _ y: Double, onBar: Bool = true) throws {
      try controller.routeClick(at: CGPoint(x: x, y: y), onBar: onBar)
    }
    // Only the router toggles hosts; a Sketchybar click handler would toggle twice.
    for host in [claude, copilot] {
      try requireEqual(fake.subscriptions[host] ?? [], [])
      try requireEqual(fake.items[host]?["script"] ?? "", "")
    }
    fake.rects[claude] = [100, 0, 80, 32]
    fake.rects[copilot] = [200, 0, 30, 32]
    fake.rects[claude + ".detail.0"] = [50, 40, 380, 26]
    fake.rects[claude + ".detail.4"] = [50, 144, 380, 26]
    // Clicking a host opens it; one popover at a time; clicking again closes.
    try click(120, 10)
    try requireEqual(drawing(claude), "on")
    try click(210, 10)
    try requireEqual(drawing(claude), "off")
    try requireEqual(drawing(copilot), "on")
    try click(210, 10)
    try requireEqual(drawing(copilot), "off")
    // Host lookup only happens for clicks in the bar strip.
    try click(120, 10, onBar: false)
    try requireEqual(drawing(claude), "off")

    try click(120, 10)
    // Clicks on the popover or the gap above it leave it open.
    for point in [(300.0, 150.0), (60.0, 36.0)] {
      try click(point.0, point.1, onBar: false)
      try requireEqual(drawing(claude), "on")
    }
    // Any click elsewhere, including beside the host on the bar, closes it.
    try click(60, 10)
    try requireEqual(drawing(claude), "off")
    // A popover closed some other way (layout, reload) is left untouched.
    try click(120, 10)
    fake.items[claude]?["popup.drawing"] = "off"
    let count = fake.mutations.count
    try click(900, 900, onBar: false)
    try requireEqual(fake.mutations.count, count)
    // The record is never trusted as a command argument.
    try "--remove".write(to: controller.openPopupFile, atomically: true, encoding: .utf8)
    try click(900, 900, onBar: false)
    try requireEqual(fake.mutations.count, count)
  }

  func testLayoutStartsOnePopupWatcher() throws {
    let fake = FakeBar()
    try fake.ready()
    let controller = fake.controller()
    try controller.layout()
    try requireEqual(fake.launched, [["popup-watch"]])
    // A running watcher holds the lock; layout leaves it alone.
    let lock = open(controller.popupWatchLock.path, O_RDWR)
    defer { close(lock) }
    try requireEqual(flock(lock, LOCK_EX | LOCK_NB), 0)
    try controller.layout()
    try requireEqual(fake.launched, [["popup-watch"]])
  }

  func testActionsArmResetsAndLaunchDetached() throws {
    let fake = FakeBar()
    try fake.ready()
    let controller = fake.controller()
    try controller.render(snapshot(), now: testNow)
    let row = "ai_usage.anthropic.detail.4"
    let reset = ["reset", "anthropic", "grant_1"]
    try controller.action(row: row, arguments: reset, now: testNow)
    try require(fake.launched.isEmpty, "The first click only arms the reset")
    try require(fake.items[row]?["icon"]?.contains("Click again") == true)
    // An expired arm needs a fresh confirmation.
    try controller.action(row: row, arguments: reset, now: testNow.addingTimeInterval(30))
    try require(fake.launched.isEmpty)
    try controller.action(row: row, arguments: reset, now: testNow.addingTimeInterval(32))
    try requireEqual(fake.launched, [["run-action"] + reset])
    try controller.action(row: row, arguments: ["login", "anthropic"], now: testNow)
    try requireEqual(fake.launched.last, ["run-action", "login", "anthropic"])
    for invalid in [
      ["reset", "anthropic"], ["reset", "anthropic", "x y"], ["exec", "anthropic"], ["login", "Bad"],
      ["reset", "anthropic", "grant_1", "--force"], ["open", "copilot", "https://evil.example"],
    ] {
      try requireThrows(try controller.action(row: row, arguments: invalid, now: testNow))
    }
    try requireEqual(
      try usageActionCommand(["retry", "llm-hub"]),
      ["refresh", "--force", "--wait", "--provider", "llm-hub"])
    try requireEqual(try usageActionCommand(reset), ["reset", "anthropic", "grant_1"])
    try requireEqual(
      try usageActionCommand(reset + ["e04a902accc31292"]),
      ["reset", "anthropic", "grant_1", "--account", "e04a902accc31292"])
    for invalid in [
      ["reset", "anthropic", "--force"], ["reset", "anthropic", "grant_1", "--wait"],
      ["login", "copilot", "https://github.com/login/device"],
    ] {
      try requireThrows(try usageActionCommand(invalid))
    }
  }

  func testNotchKeepsStackingAcrossShrinkAndScroll() throws {
    let fake = FakeBar()
    try fake.ready()
    var controller = fake.controller()
    var claudeFixture = fractionFixture()
    claudeFixture["compact"] = [
      "kind": "fraction", "top": "100% (4d21h)", "topLevel": "error", "bottom": "26% (6d12h)",
      "bottomLevel": "ok", "suffix": "↻2",
    ]
    let usage = try snapshot([providerFixture(), claudeFixture])
    try controller.render(usage, now: testNow)
    fake.displays = [display(1, native: 73, width: 1512)]
    controller.notches = { [NotchedDisplay(id: 73, notchWidth: 185)] }
    try controller.layout()
    let claude = "notch.ai_usage.anthropic"
    try requireEqual(fake.items[claude]?["label"], "\u{EC82}")
    try requireEqual(fake.items[claude + ".top"]?["drawing"], "on")
    try requireEqual(fake.items[claude + ".top"]?["scroll_texts"], "off")
    // Too narrow for full width: stacked numbers stay stacked and scroll in place.
    fake.displays = [display(1, native: 73, width: 700)]
    try controller.layout()
    try requireEqual(fake.items[claude]?["label"], "\u{EC82}")
    try requireEqual(fake.items[claude]?["scroll_texts"], "off")
    try requireEqual(fake.items[claude + ".top"]?["drawing"], "on")
    try requireEqual(fake.items[claude + ".bottom"]?["drawing"], "on")
    try requireEqual(fake.items[claude + ".top"]?["scroll_texts"], "on")
    let topCap = try unwrap(Int(fake.items[claude + ".top"]?["label.max_chars"] ?? ""))
    try requireGreater(topCap, 0)
    let copilot = "notch.ai_usage.copilot"
    try requireEqual(fake.items[copilot]?["label"], "\u{F09B} 73% (20d)")
    try requireEqual(fake.items[copilot + ".suffix"]?["drawing"], "off")
    // A refresh preserves the notch scroll layout instead of flickering.
    try controller.render(usage, now: testNow)
    try requireEqual(fake.items[claude]?["label"], "\u{EC82}")
    try requireEqual(fake.items[claude + ".top"]?["drawing"], "on")
    try requireEqual(fake.items[claude + ".top"]?["scroll_texts"], "on")
    try requireEqual(fake.items[claude + ".top"]?["label.max_chars"], String(topCap))
    try requireEqual(fake.items[copilot]?["label"], "\u{F09B} 73% (20d)")
    try requireEqual(fake.items[copilot + ".suffix"]?["drawing"], "off")
    // Widening the display restores full stacked layout without scrolling.
    fake.displays = [display(1, native: 73, width: 1512)]
    try controller.layout()
    try requireEqual(fake.items[claude]?["label"], "\u{EC82}")
    try requireEqual(fake.items[claude + ".top"]?["scroll_texts"], "off")
    try requireEqual(fake.items[claude + ".top"]?["label.max_chars"], "0")
    try requireEqual(fake.items[claude + ".suffix"]?["drawing"], "on")
    try requireEqual(fake.items[copilot]?["label"], "\u{F09B} 73%")
    try requireEqual(fake.items[copilot + ".suffix"]?["drawing"], "on")
  }

  func testMultiAccountItemsStackIndependentlyWithIsolatedPopups() throws {
    let fake = FakeBar()
    try fake.ready()
    var controller = fake.controller()
    var antigravity = providerFixture("antigravity")
    antigravity["icon"] = "\u{F1A0}"
    antigravity["accounts"] = [
      [
        "id": "ent1",
        "compact": ["kind": "text", "text": "48% (3d5h)", "level": "ok"],
        "popup": [
          ["kind": "header", "title": "Antigravity", "value": "Updated at 19:34"],
          ["kind": "subtitle", "title": "Gemini Enterprise Standard"],
          ["kind": "status", "title": "Current"],
          ["kind": "divider"],
          ["kind": "detail", "title": "Weekly budget", "value": "48% used"],
          ["kind": "subdetail", "title": "Resets", "value": "Dec 15, 00:00 · 3d5h"],
        ],
      ],
      [
        "id": "pers1",
        "compact": [
          "kind": "fraction", "top": "15% (2h)", "topLevel": "ok", "bottom": "30% (3d)",
          "bottomLevel": "ok", "suffix": "",
        ],
        "popup": [
          ["kind": "header", "title": "Antigravity", "value": "Updated at 19:34"],
          ["kind": "subtitle", "title": "Google AI Pro"],
          ["kind": "status", "title": "Current"],
          ["kind": "divider"],
          ["kind": "detail", "title": "Gemini 5-hour", "value": "15% used"],
          ["kind": "subdetail", "title": "Resets", "value": "Dec 11, 21:34 · 2h"],
        ],
      ],
    ]
    let multiUsage = try snapshot([providerFixture(), antigravity, fractionFixture()])
    try controller.render(multiUsage, now: testNow)
    let palette = Palette(environment: [:])
    for prefix in ["", "notch."] {
      let anchor = prefix + "ai_usage.providers"
      let copilot = prefix + "ai_usage.copilot"
      let groupIcon = prefix + "ai_usage.antigravity.icon"
      let ent = prefix + "ai_usage.antigravity__ent1"
      let pers = prefix + "ai_usage.antigravity__pers1"
      let claude = prefix + "ai_usage.anthropic"
      let expected =
        prefix.isEmpty
        ? [
          anchor, copilot, copilot + ".suffix", groupIcon, ent, ent + ".suffix", pers,
          pers + ".top", pers + ".bottom", pers + ".suffix", claude, claude + ".top",
          claude + ".bottom", claude + ".suffix",
        ]
        : [
          anchor, copilot + ".suffix", copilot, groupIcon, ent + ".suffix", ent, pers + ".top",
          pers + ".bottom", pers + ".suffix", pers, claude + ".top", claude + ".bottom",
          claude + ".suffix", claude,
        ]
      let visual = prefix.isEmpty ? Array(fake.order.reversed()) : fake.order
      try requireEqual(visual.filter { expected.contains($0) }, expected)
      // Shared provider icon owns the group middot separator and is not a popup host.
      try requireEqual(fake.items[groupIcon]?["icon"], Usage.groupSeparator)
      try requireEqual(fake.items[groupIcon]?["icon.drawing"], "on")
      try requireEqual(fake.items[groupIcon]?["label"], "\u{F1A0}")
      try requireEqual(fake.items[groupIcon]?["label.color"], palette.accent)
      try requireEqual(fake.items[groupIcon]?["label.padding_right"], String(Usage.groupIconGap))
      try requireNil(fake.items[groupIcon]?["popup.align"])
      // First account immediately follows the icon without repeating it or adding a separator.
      try requireEqual(fake.items[ent]?["icon.drawing"], "off")
      try requireEqual(fake.items[ent]?["label.padding_left"], "0")
      try requireEqual(fake.items[ent]?["label"], "48%")
      try requireEqual(fake.items[ent + ".suffix"]?["label"], "(3d5h)")
      try requireNil(fake.items[ent + ".top"])
      // Subsequent account uses the intra-group │ separator and reserves stacked space via fixed label width.
      try requireEqual(fake.items[pers]?["icon"], Usage.accountSeparator)
      try requireEqual(fake.items[pers]?["icon.drawing"], "on")
      try requireEqual(fake.items[pers]?["label"], "")
      try requireEqual(fake.items[pers]?["label.padding_right"], "0")
      let reserved = try unwrap(Int(fake.items[pers]?["label.width"] ?? ""))
      try requireGreater(reserved, 0)
      try requireEqual(fake.items[pers + ".top"]?["label"], "15% (2h)")
      try requireEqual(fake.items[pers + ".bottom"]?["label"], "30% (3d)")
      if prefix.isEmpty {
        try requireEqual(fake.items[pers + ".top"]?["label.width"], String(reserved))
      } else {
        try requireEqual(
          fake.items[pers + ".top"]?["label.padding_left"],
          fake.items[pers + ".bottom"]?["label.padding_left"])
        let lead = try unwrap(Int(fake.items[pers + ".top"]?["label.padding_left"] ?? ""))
        try requireGreater(lead, 0)
      }
      // Next provider group starts with a middot separator again.
      try requireEqual(fake.items[claude]?["icon"], Usage.groupSeparator)
      try requireEqual(fake.items[claude]?["icon.drawing"], "on")
    }
    let groupIcon = "ai_usage.antigravity.icon"
    let ent = "ai_usage.antigravity__ent1"
    let pers = "ai_usage.antigravity__pers1"
    // Subtitle sits underneath the header with full width and tighter vertical spacing.
    try requireEqual(fake.items[ent + ".detail.0"]?["icon"], "Antigravity")
    try requireEqual(fake.items[ent + ".detail.0"]?["icon.max_chars"], "0")
    try requireEqual(fake.items[ent + ".detail.1"]?["icon"], "Gemini Enterprise Standard")
    try requireEqual(fake.items[ent + ".detail.1"]?["icon.width"], String(PopupRow.width))
    let headerHeight = try unwrap(Int(fake.items[ent + ".detail.0"]?["background.height"] ?? ""))
    let detailHeight = try unwrap(Int(fake.items[ent + ".detail.4"]?["background.height"] ?? ""))
    try requireGreater(detailHeight, headerHeight)
    // Subdetail ("Resets") is indented further than its parent detail row.
    let parentIndent = try unwrap(Int(fake.items[ent + ".detail.4"]?["icon.padding_left"] ?? ""))
    let resetIndent = try unwrap(Int(fake.items[ent + ".detail.5"]?["icon.padding_left"] ?? ""))
    try requireGreater(resetIndent, parentIndent)
    // Clicking each account opens only that account's popup; clicking the provider icon does nothing.
    fake.rects[groupIcon] = [70, 0, 24, 32]
    fake.rects[ent] = [100, 0, 70, 32]
    fake.rects[pers] = [180, 0, 70, 32]
    try controller.routeClick(at: CGPoint(x: 80, y: 10), onBar: true)
    try requireEqual(fake.items[groupIcon]?["popup.drawing"], "off")
    try requireEqual(fake.items[ent]?["popup.drawing"], "off")
    try requireEqual(fake.items[pers]?["popup.drawing"], "off")
    try controller.routeClick(at: CGPoint(x: 120, y: 10), onBar: true)
    try requireEqual(fake.items[ent]?["popup.drawing"], "on")
    try requireEqual(fake.items[pers]?["popup.drawing"], "off")
    // Clicking the provider icon while a popover is open dismisses it without opening another.
    try controller.routeClick(at: CGPoint(x: 80, y: 10), onBar: true)
    try requireEqual(fake.items[ent]?["popup.drawing"], "off")
    try requireEqual(fake.items[groupIcon]?["popup.drawing"], "off")
    try controller.routeClick(at: CGPoint(x: 200, y: 10), onBar: true)
    try requireEqual(fake.items[ent]?["popup.drawing"], "off")
    try requireEqual(fake.items[pers]?["popup.drawing"], "on")
    // Notch shrink & scroll shrinks the shared icon without scrolling and preserves iconless fraction width across refreshes.
    fake.displays = [display(1, native: 73, width: 700)]
    controller.notches = { [NotchedDisplay(id: 73, notchWidth: 185)] }
    try controller.layout()
    let notchIcon = "notch." + groupIcon
    let notchPers = "notch." + pers
    try requireEqual(fake.items[notchIcon]?["label.font.size"], "9")
    try requireEqual(fake.items[notchIcon]?["scroll_texts"], "off")
    try requireEqual(fake.items[notchIcon]?["label.max_chars"], "0")
    try requireEqual(fake.items[notchPers + ".top"]?["scroll_texts"], "on")
    let scrolledWidth = try unwrap(fake.items[notchPers]?["label.width"])
    try controller.render(multiUsage, now: testNow)
    try requireEqual(fake.items[notchPers]?["label.width"], scrolledWidth)
    try requireEqual(fake.items[notchPers + ".top"]?["scroll_texts"], "on")
    // All-dimmed accounts dim the shared provider icon; one active account keeps it accented.
    var dimmedAntigravity = antigravity
    dimmedAntigravity["accounts"] = [
      ["id": "ent1", "compact": ["kind": "text", "text": "48% (3d5h)", "level": "dim"], "popup": []],
      [
        "id": "pers1",
        "compact": [
          "kind": "fraction", "top": "15% (2h)", "topLevel": "dim", "bottom": "30% (3d)",
          "bottomLevel": "dim", "suffix": "",
        ], "popup": [],
      ],
    ]
    try controller.render(snapshot([dimmedAntigravity]), now: testNow)
    try requireEqual(fake.items[groupIcon]?["icon.drawing"], "off")
    try requireEqual(fake.items[groupIcon]?["label.color"], palette.dimmed)
    // Dropping back to one account cleans up the shared icon and multi-account items.
    try controller.render(snapshot([providerFixture("antigravity")]), now: testNow)
    try requireNil(fake.items[groupIcon])
    try requireNil(fake.items[ent])
    try requireNil(fake.items[pers])
    try require(fake.items["ai_usage.antigravity"] != nil)
  }

  func testQuotaPoolsAreSetApartFromAccounts() throws {
    let fake = FakeBar()
    try fake.ready()
    func entry(_ id: String, continues: Bool = false) -> [String: Any] {
      var entry: [String: Any] = [
        "id": id, "popup": [],
        "compact": [
          "kind": "fraction", "top": "12% (2h)", "topLevel": "ok", "bottom": "3% (1d3h)",
          "bottomLevel": "ok", "suffix": "",
        ],
      ]
      if continues { entry["continuesAccount"] = true }
      return entry
    }
    var fixture = providerFixture("antigravity")
    fixture["accounts"] = [entry("a-gemini"), entry("a-claude", continues: true), entry("b")]
    try fake.controller().render(snapshot([fixture]), now: testNow)
    for prefix in ["", "notch."] {
      let item = { (id: String) in fake.items["\(prefix)ai_usage.antigravity__\(id)"] }
      // Only a different account gets the account separator.
      try requireEqual(item("a-claude")?["icon.drawing"], "off")
      try requireEqual(item("b")?["icon"], Usage.accountSeparator)
      try requireEqual(item("b")?["icon.drawing"], "on")
      let gap = try unwrap(Int(item("a-claude")?["padding_left"] ?? ""))
      try requireGreater(gap, 0)
      // Left-anchored numbers must start after the gap, not inside it.
      if !prefix.isEmpty {
        try requireEqual(item("a-claude.top")?["label.padding_left"], String(gap))
      }
    }
  }

  func testFitNotchUsageSkipsHiddenAnchorAndCountsPoolGap() throws {
    let fake = FakeBar()
    try fake.ready()
    func entry(_ id: String, continues: Bool = false) -> [String: Any] {
      var entry: [String: Any] = [
        "id": id, "popup": [],
        "compact": [
          "kind": "fraction", "top": "12% (2h)", "topLevel": "ok", "bottom": "3% (1d3h)",
          "bottomLevel": "ok", "suffix": "",
        ],
      ]
      if continues { entry["continuesAccount"] = true }
      return entry
    }
    var fixture = providerFixture("antigravity")
    fixture["accounts"] = [entry("a-gemini"), entry("a-claude", continues: true)]
    try fake.controller().render(snapshot([fixture]), now: testNow)
    func notchGroups() throws -> [NotchUsageGroup] {
      let state: BarState = try fake.client.query("bar")
      let names = state.items.filter {
        $0 == "notch.ai_usage.providers" || ($0.hasPrefix("notch.") && usageBarItem($0))
      }
      return try names.map { try NotchUsageGroup(name: $0, state: state, bar: fake.client) }
    }
    let palette = Palette(environment: [:])
    let groups = try notchGroups()
    try requireEqual(groups.first?.name, "notch.ai_usage.providers")
    try requireEqual(groups.first?.item.geometry?.drawing, "off")
    try requireEqual(groups[1].item.geometry?.paddingLeft, BarStyle.notchInset)
    let numberWidth = max(textWidth("12% (2h)", size: 9), textWidth("3% (1d3h)", size: 9)) + 4
    let exactWidth =
      textWidth(groups[1].item.label?.value ?? "", size: 12) + Usage.groupIconGap
      + numberWidth
      + Usage.poolGap + numberWidth + BarStyle.gutter
    var exact = Commands()
    fitNotchUsage(groups, available: exactWidth, palette: palette, commands: &exact)
    try fake.client.apply(exact)
    try requireEqual(fake.items["notch.ai_usage.antigravity.icon"]?["label.font.size"], "12")
    try requireEqual(fake.items["notch.ai_usage.antigravity__a-claude.top"]?["scroll_texts"], "off")
    var tight = Commands()
    fitNotchUsage(groups, available: exactWidth - 1, palette: palette, commands: &tight)
    try fake.client.apply(tight)
    try requireNotEqual(fake.items["notch.ai_usage.antigravity.icon"]?["label.font.size"], "12")
    // Hidden usage items after a visible anchor contribute neither width nor padding.
    for group in groups.dropFirst() { fake.items[group.name]?["drawing"] = "off" }
    fake.items["notch.ai_usage.providers"]?["drawing"] = "on"
    fake.items["notch.ai_usage.providers"]?["label"] = "12%"
    let anchorOnly = try notchGroups()
    var anchorFit = Commands()
    fitNotchUsage(
      anchorOnly, available: textWidth("12%", size: 12), palette: palette, commands: &anchorFit)
    try fake.client.apply(anchorFit)
    try requireEqual(fake.items["notch.ai_usage.providers"]?["label.font.size"], "12")
    try requireEqual(fake.items["notch.ai_usage.providers"]?["scroll_texts"], "off")
  }

  func testCliSnapshotContract() throws {
    let repoRoot = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    try withTemporaryDirectory { root in
      try Data(
        "providers = [\"copilot\", \"anthropic\", \"llm-hub\"]\n[llm-hub]\nbase_url = \"https://hub.example\"\n"
          .utf8
      ).write(to: root.appendingPathComponent("config.toml"))
      try jsonData([
        "version": 1,
        "providers": [
          "anthropic": [
            "fetchedAt": Date().timeIntervalSince1970 * 1000,
            "data": [
              "accounts": [
                [
                  "id": "e04a902accc31292",
                  "account": "me@example.com",
                  "windows": [
                    ["id": "five_hour", "label": "5-hour", "kind": "session", "usedPercent": 73],
                    ["id": "seven_day", "label": "Weekly", "kind": "weekly", "usedPercent": 26],
                  ],
                  "resets": [
                    "observedAt": Date().timeIntervalSince1970 * 1000,
                    "items": [["id": "grant_1", "count": 1, "kind": "session", "usable": true]],
                  ],
                ]
              ]
            ],
          ],
          // CLIProxyAPI holds no Copilot account.
          "copilot": ["fetchedAt": Date().timeIntervalSince1970 * 1000, "data": ["accounts": []]],
        ],
      ]).write(to: root.appendingPathComponent("state.json"))
      var environment = ProcessInfo.processInfo.environment
      environment["AI_USAGE_CLI"] = repoRoot.appendingPathComponent("ai-usage/src/cli.ts").path
      environment["AI_USAGE_CONFIG"] = root.appendingPathComponent("config.toml").path
      environment["AI_USAGE_STATE_DIR"] = root.path
      environment["AI_USAGE_SNAPSHOT"] = root.appendingPathComponent("snapshot.json").path
      environment["AI_USAGE_LOG_PATH"] = root.appendingPathComponent("usage.log").path
      environment["XDG_CONFIG_HOME"] = root.path  // no miserc: run Bun directly
      environment["LLM_HUB_API_KEY"] = nil
      // `snapshot` reads stored data only; these never reach the network.
      environment["CLIPROXYAPI_BASE_URL"] = "https://cpa.invalid"
      environment["CLIPROXYAPI_MANAGEMENT_KEY"] = "unused"
      let decoded = try UsageCLI(environment: environment).call(["snapshot"])
      try requireEqual(decoded.providers.map(\.id), ["copilot", "anthropic", "llm-hub"])
      try requireEqual(decoded.providers[0].auth, "signed_out")
      try requireEqual(decoded.providers[0].compact, .text("\u{F033E}", .dim))
      // Accounts sign in at CLIProxyAPI's dashboard.
      try require(
        decoded.providers[0].popup.contains {
          $0.action == RowAction(type: "login", provider: "copilot")
        })
      try requireEqual(
        decoded.providers[1].compact,
        .fraction(top: "73%", topLevel: .warn, bottom: "26%", bottomLevel: .ok, suffix: "↻1"))
      try require(
        decoded.providers[1].popup.contains {
          $0.action
            == RowAction(
              type: "reset", provider: "anthropic", id: "grant_1", account: "e04a902accc31292")
        })
      try require(
        decoded.providers[2].popup.contains {
          $0.action == RowAction(type: "retry", provider: "llm-hub")
        })
      let fake = FakeBar()
      try fake.ready()
      try fake.controller().render(decoded, now: testNow)
      try require(fake.order.contains("ai_usage.anthropic.top"))
    }
  }

  func testLargeRenderStaysWithinProcessArgumentLimit() throws {
    // Foundation aborts the helper when one launch exceeds 4096 arguments.
    let rows: [[String: Any]] = (0..<40).map {
      ["kind": "detail", "title": "Window \($0)", "value": "\($0)% used"]
    }
    let providers = ["copilot", "llm-hub", "openai", "anthropic"].map {
      providerFixture($0, popup: rows)
    }
    let fake = FakeBar()
    try fake.ready()
    try fake.controller().render(snapshot(providers), now: testNow)
    try requireGreater(fake.mutations.count, 1)
    for batch in fake.mutations { try requireAtMost(batch.count, 4096) }
    for prefix in ["", "notch."] {
      try requireEqual(fake.items[prefix + "ai_usage.anthropic.detail.39"]?["icon"], "Window 39")
    }
    try requireEqual(fake.mutations.last?.suffix(2), ["--trigger", "notch_usage_change"])
  }

  static var allTests = [
    ("snapshot validation", testSnapshotValidation),
    ("large render within argument limit", testLargeRenderStaysWithinProcessArgumentLimit),
    ("render order, overlays, and removal", testRenderOrderOverlaysAndRemoval),
    ("reset splits only one-line values", testResetSplitsOnlyOneLineValues),
    ("empty reset suffix hidden", testEmptySuffixIsHidden),
    ("dimmed fraction dims host and suffix", testDimmedFractionDimsHostAndSuffix),
    ("stacked numbers share a left edge", testStackedNumbersShareLeftEdge),
    ("click routing opens and dismisses popovers", testClickRoutingOpensAndDismissesPopovers),
    ("layout starts one popup watcher", testLayoutStartsOnePopupWatcher),
    ("popover actions arm and launch", testActionsArmResetsAndLaunchDetached),
    ("notch keeps stacking across shrink and scroll", testNotchKeepsStackingAcrossShrinkAndScroll),
    ("multi-account stacking and isolated popups", testMultiAccountItemsStackIndependentlyWithIsolatedPopups),
    ("quota pools set apart from accounts", testQuotaPoolsAreSetApartFromAccounts),
    (
      "fitNotchUsage skips hidden anchor and counts pool gap",
      testFitNotchUsageSkipsHiddenAnchorAndCountsPoolGap
    ),
    ("TS -> Swift snapshot contract", testCliSnapshotContract),
  ]
}
