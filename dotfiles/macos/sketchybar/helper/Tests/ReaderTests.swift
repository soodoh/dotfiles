import Foundation

final class ReaderTests {
  func testNativeMiseExecutionAndBunDiscovery() throws {
    let fixture = try jsonData(["schema": 1, "generatedAt": 0, "providers": []])
    for configHome in ["/fixture/home/.config", "/fixture/work-config"] {
      var calls: [(String, [String], [String: String])] = []
      let env = [
        "HOME": "/fixture/home", "PATH": "/usr/bin:/bin", "XDG_CONFIG_HOME": configHome,
        "AI_USAGE_CLI": "/fixture/checkout/ai-usage/src/cli.ts", "AI_USAGE_LOG_PATH": "/dev/null",
      ]
      var cli = UsageCLI(environment: env)
      cli.isExecutable = { $0 == "/fixture/home/.local/bin/mise" || $0 == "/fixture/bun" }
      cli.exists = { $0.hasSuffix("cli.ts") || $0 == configHome + "/mise/miserc.toml" }
      cli.run = { exe, args, environment in
        calls.append((exe, args, environment))
        if args.contains("which") {
          return ProcessResult(status: 0, output: Data("/fixture/bun\n".utf8))
        }
        return ProcessResult(status: 0, output: fixture)
      }
      try requireEqual(try cli.read().providers.count, 0)
      try requireEqual(calls.count, 2)
      try requireEqual(calls[0].1, ["-C", "/fixture/checkout", "which", "bun"])
      try requireEqual(
        calls[1].1,
        [
          "-C", "/fixture/checkout", "exec", "--", "/fixture/bun",
          "/fixture/checkout/ai-usage/src/cli.ts", "refresh",
        ])
      try requireEqual(calls[1].2["MISE_EXEC_AUTO_INSTALL"], "false")
      try requireNil(calls[1].2["MISE_ENV"], "Native explicit profile selection belongs to mise")
    }
  }
  func testStandaloneAndFailureDoNotEraseBar() throws {
    let fake = FakeBar()
    try fake.ready()
    let controller = fake.controller()
    var cli = UsageCLI(environment: [
      "HOME": "/fixture", "BUN_BIN": "/fixture/bun", "AI_USAGE_CLI": "/fixture/usage.ts",
      "AI_USAGE_LOG_PATH": "/dev/null",
    ])
    cli.exists = { $0 == "/fixture/usage.ts" }
    cli.isExecutable = { $0 == "/fixture/bun" }
    cli.run = { exe, args, _ in
      try requireEqual(exe, "/fixture/bun")
      try requireEqual(args, ["/fixture/usage.ts", "refresh"])
      return ProcessResult(
        status: 0,
        output: try jsonData([
          "schema": 1, "generatedAt": 0, "providers": [providerFixture()],
        ]))
    }
    try controller.render(cli.read())
    try requireEqual(fake.items["ai_usage.copilot"]?["label"], "\u{F09B} 73% (20d)")
    let count = fake.mutations.count
    for result in [
      ProcessResult(status: 1, output: Data()),
      ProcessResult(status: 0, output: Data("invalid".utf8)),
    ] {
      cli.run = { _, _, _ in result }
      try requireThrows(try controller.render(cli.read()))
      try requireEqual(fake.mutations.count, count)
    }
  }
  func testProcessArgumentsAndDiagnostics() throws {
    let secretLikeText = "a 'quote' $(not-executed)\nnext line"
    let result = try runProcess("/usr/bin/printf", ["%s", secretLikeText], environment: [:])
    try requireEqual(result.status, 0)
    try requireEqual(String(decoding: result.output, as: UTF8.self), secretLikeText)
    // Both streams exceed pipe capacity: this used to be a possible deadlock
    // when a child filled stderr while its parent only drained stdout.
    let streams = try runProcess(
      "/bin/sh", ["-c", "head -c 131072 /dev/zero >&2; head -c 131072 /dev/zero"],
      environment: ["PATH": "/usr/bin:/bin"])
    try requireEqual(streams.output.count, 131072)
    try requireEqual(streams.diagnostics.count, 131072)
    // Callers gate on status; a long action redraws while it runs.
    try requireEqual(try runProcess("/bin/sh", ["-c", "exit 3"], environment: [:]).status, 3)
    var ticks = 0
    let watched = try runProcess(
      "/bin/sleep", ["0.3"], environment: [:], every: 0.05, tick: { ticks += 1 })
    try requireEqual(watched.status, 0)
    try require(ticks >= 2, "tick ran \(ticks) times while the child ran")
    try withTemporaryDirectory { root in
      let path = root.appendingPathComponent("usage.log").path
      appendDiagnostics(Data(repeating: 65, count: 70000), path: path)
      try requireAtMost(try Data(contentsOf: URL(fileURLWithPath: path)).count, 65536)
      appendDiagnostics(Data("latest\n".utf8), path: path)
      try require(try String(contentsOfFile: path, encoding: .utf8).hasSuffix("latest\n"))
    }
  }
  func testScriptQuotingAndNameGuards() throws {
    let fake = FakeBar()
    try fake.ready()
    var controller = fake.controller()
    controller.binary = "/tmp/it's a helper"
    let encoded = shellQuote(controller.binary)
    let result = try runProcess("/bin/sh", ["-c", "printf '%s' " + encoded], environment: [:])
    try requireEqual(String(decoding: result.output, as: UTF8.self), controller.binary)
    let count = fake.mutations.count
    try controller.togglePopup("--remove")
    try controller.guardClick(name: "--remove")
    try requireEqual(fake.mutations.count, count)
  }
  func testHelperCommandMarshaling() throws {
    let palette = Palette(environment: [
      "ACCENT_COLOR": "0xff111111",
      "DIMMED_COLOR": "0xff222222",
      "BAR_COLOR": "0xff333333",
      "INACTIVE_BORDER_COLOR": "0xff444444",
      "ACTIVE_COLOR": "0xff555555",
      "ITEM_BG_COLOR": "0xff666666",
    ])
    let command = helperCommand(
      binary: "/bin/sh",
      configDirectory: "/tmp/it's config",
      palette: palette,
      extraEnvironment: [("XDG_CACHE_HOME", "/tmp/cache dir"), ("EMPTY_VAR", "")],
      arguments: [
        "-c",
        "printf '%s|%s|%s|%s|%s' \"$CONFIG_DIR\" \"$ACTIVE_COLOR\" \"$ITEM_BG_COLOR\" \"$XDG_CACHE_HOME\" \"$1\"",
        "_",
        "arg with 'quote'",
      ]
    )
    try requireFalse(command.contains("EMPTY_VAR"), "Empty extraEnvironment entries must be omitted")
    let executed = try runProcess("/bin/sh", ["-c", command], environment: [:])
    try requireEqual(executed.status, 0)
    try requireEqual(
      String(decoding: executed.output, as: UTF8.self),
      "/tmp/it's config|0xff555555|0xff666666|/tmp/cache dir|arg with 'quote'"
    )
    let fake = FakeBar()
    let controller = fake.controller()
    let barScript = controller.script("refresh")
    try require(barScript.contains("ACTIVE_COLOR="), "BarController.script should forward ACTIVE_COLOR")
    try require(
      barScript.contains("ITEM_BG_COLOR="), "BarController.script should forward ITEM_BG_COLOR")
  }
  func testEmptyNativeRepliesRetryButMalformedRepliesDoNot() throws {
    var calls = 0
    let delayed = BarClient { args in
      try requireEqual(args, ["--query", "bar"])
      calls += 1
      return calls < 3 ? Data() : try jsonData(["items": []])
    }
    let state: BarState = try delayed.query("bar")
    try require(state.items.isEmpty)
    try requireEqual(calls, 3)
    calls = 0
    let malformed = BarClient { _ in
      calls += 1
      return Data("invalid".utf8)
    }
    try requireThrows(try malformed.query("bar", as: BarState.self))
    try requireEqual(calls, 1)
    calls = 0
    let unavailable = BarClient { _ in
      calls += 1
      return Data()
    }
    try requireThrows(try unavailable.query("bar", as: BarState.self))
    try require(calls > 1 && calls < 20, "Unavailable bar must have bounded read retries")
  }
  func testLiveCleanupSurvivesFailures() throws {
    for failBody in [false, true] {
      for failRestore in [false, true] {
        var restored: [String] = []
        let operation = {
          try preservingState(
            { if failBody { throw HelperError("Injected body failure") } },
            cleanup: [
              {
                restored.append("provider")
                if failRestore { throw HelperError("Injected restore failure") }
              },
              { restored.append("timer") }, { restored.append("pointer") },
            ])
        }
        if failBody || failRestore { try requireThrows(try operation()) } else { try operation() }
        try requireEqual(restored, ["provider", "timer", "pointer"])
      }
    }
  }
  static var allTests = [
    ("mise and Bun discovery", testNativeMiseExecutionAndBunDiscovery),
    ("standalone and failure preservation", testStandaloneAndFailureDoNotEraseBar),
    ("argv and bounded diagnostics", testProcessArgumentsAndDiagnostics),
    ("script quoting and name guards", testScriptQuotingAndNameGuards),
    ("helper command env marshaling", testHelperCommandMarshaling),
    ("native query timeouts", testEmptyNativeRepliesRetryButMalformedRepliesDoNot),
    ("live cleanup after failure", testLiveCleanupSurvivesFailures),
  ]
}
