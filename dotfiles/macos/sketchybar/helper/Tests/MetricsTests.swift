import Foundation

final class MetricsTests {
  private func makeMetrics(
    now: Date = Date(timeIntervalSince1970: 1_700_000_000),
    focusedApp: String? = "Terminal",
    battery: (Int, Bool)? = (82, false),
    volume: Int? = 67,
    cpuPercent: Int? = 23,
    ramPercent: Int? = 58
  ) -> SystemMetrics {
    SystemMetrics(
      now: { now },
      focusedApp: { focusedApp },
      battery: { battery },
      volume: { volume },
      cpuPercent: { cpuPercent },
      ramPercent: { ramPercent }
    )
  }

  func testAppearanceAndSetupOwnDefaultsFrontAppAndMetricScripts() throws {
    let fake = FakeBar()
    let controller = fake.controller()
    try controller.appearance()
    try requireEqual(fake.properties["color"], "0xff101314")
    try requireEqual(fake.defaults["icon.color"], "0xffffffff")
    try requireEqual(fake.defaults["label.color"], "0xffffffff")
    try requireEqual(fake.defaults["icon.font"], "FiraCode Nerd Font:Bold:17.0")
    try requireEqual(fake.defaults["label.font"], "FiraCode Nerd Font:Bold:14.0")

    try controller.setup()
    try requireEqual(fake.items["front_app"]?["position"], "left")
    try requireEqual(fake.items["front_app"]?["icon.drawing"], "off")
    try requireEqual(fake.subscriptions["front_app"], ["front_app_switched"])
    try require((fake.items["front_app"]?["script"] ?? "").contains("front-app"))

    for metric in MetricKind.allCases {
      let name = metric.rawValue
      let script = fake.items[name]?["script"] ?? ""
      try require(script.contains("/fixture/helper"), "\(name) should invoke helper binary")
      try require(script.contains("'metric' '\(name)'"), "\(name) should pass metric kind")
      try requireFalse(script.contains(".sh"), "\(name) should not invoke shell plugins")
    }
    try requireEqual(fake.items["ai_usage.providers"]?["script"], nil)
    try requireEqual(fake.items["ai_usage.providers"]?["drawing"], "off")
    try requireEqual(fake.items["right_separator.ai"]?["drawing"], "off")
  }

  func testSetupRendersSectionDescriptorProperties() throws {
    let fake = FakeBar()
    var controller = fake.controller()
    controller.sections = [
      Section(
        name: "custom.metric", kind: .metric, metric: .volume, updateFrequency: 45,
        icon: "X", subscriptions: ["event_a", "event_b"]),
      Section(
        name: "custom.hidden", kind: .text, updateFrequency: 0, initiallyHidden: true),
    ]

    try controller.setup()
    try require((fake.items["custom.metric"]?["script"] ?? "").contains("'metric' 'volume'"))
    try requireEqual(fake.items["custom.metric"]?["update_freq"], "45")
    try requireEqual(fake.items["custom.metric"]?["icon"], "X")
    try requireEqual(fake.subscriptions["custom.metric"], ["event_a", "event_b"])
    try requireEqual(fake.items["custom.metric"]?["drawing"], nil)

    try requireEqual(fake.items["custom.hidden"]?["script"], nil)
    try requireEqual(fake.items["custom.hidden"]?["update_freq"], "0")
    try requireEqual(fake.items["custom.hidden"]?["drawing"], "off")
    try requireEqual(fake.subscriptions["custom.hidden"], nil)
  }

  func testFrontAppHandlesSwitchFallbackAndAeroSpaceQuery() throws {
    let fake = FakeBar()
    try fake.ready()
    let controller = MetricsController(bar: fake.client, metrics: makeMetrics(focusedApp: "Terminal"))

    try controller.frontApp(sender: "front_app_switched", info: "Ghostty")
    try requireEqual(fake.items["front_app"]?["label"], "Ghostty")

    // Empty INFO on front_app_switched clears the label without falling back to AeroSpace.
    try controller.frontApp(sender: "front_app_switched", info: "")
    try requireEqual(fake.items["front_app"]?["label"], "")

    try controller.frontApp(fallback: "Zen")
    try requireEqual(fake.items["front_app"]?["label"], "Zen")

    try controller.frontApp()
    try requireEqual(fake.items["front_app"]?["label"], "Terminal")

    // Missing focused app skips mutation.
    fake.mutations = []
    let emptyController = MetricsController(bar: fake.client, metrics: makeMetrics(focusedApp: nil))
    try emptyController.frontApp()
    try require(fake.mutations.isEmpty)
  }

  func testVolumeHandlesEventFallbackLiveProbeAndValidation() throws {
    let fake = FakeBar()
    try fake.ready()
    let controller = MetricsController(bar: fake.client, metrics: makeMetrics(volume: 67))

    try controller.metric(kind: .volume, name: "volume", sender: "volume_change", info: "34")
    try requireEqual(fake.items["volume"]?["icon"], "󰖀")
    try requireEqual(fake.items["volume"]?["label"], "34%")

    try controller.metric(kind: .volume, name: "notch.volume", fallbackVolume: "0")
    try requireEqual(fake.items["notch.volume"]?["icon"], "󰖁")
    try requireEqual(fake.items["notch.volume"]?["label"], "0%")

    try controller.metric(kind: .volume, name: "volume")
    try requireEqual(fake.items["volume"]?["icon"], "󰕾")
    try requireEqual(fake.items["volume"]?["label"], "67%")

    fake.mutations = []
    try controller.metric(kind: .volume, name: "volume", fallbackVolume: "101")
    try controller.metric(kind: .volume, name: "volume", sender: "volume_change", info: "abc")
    try require(fake.mutations.isEmpty)
  }

  func testBatteryClockCpuRamFormattingAndParsers() throws {
    let fake = FakeBar()
    try fake.ready()
    let utc = try unwrap(TimeZone(secondsFromGMT: 0))
    let controller = MetricsController(
      bar: fake.client,
      metrics: makeMetrics(
        now: Date(timeIntervalSince1970: 1_700_000_000),  // Tue 11/14 22:13 UTC
        battery: (95, true),
        cpuPercent: 18,
        ramPercent: 64
      ),
      timeZone: utc
    )

    try controller.metric(kind: .clock, name: "clock")
    try requireEqual(fake.items["clock"]?["label"], "Tue 11/14 22:13")

    let palette = Palette(environment: [:])
    try controller.metric(kind: .battery, name: "battery")
    try requireEqual(fake.items["battery"]?["icon"], "")
    try requireEqual(fake.items["battery"]?["icon.color"], palette.accent)
    try requireEqual(fake.items["battery"]?["label"], "95%")
    try requireEqual(fake.items["battery"]?["label.color"], palette.accent)

    // Low battery uses warning/error colors on battery power; charging clears them.
    var lowBattery = controller
    lowBattery.metrics = makeMetrics(battery: (25, false))
    try lowBattery.metric(kind: .battery, name: "battery")
    try requireEqual(fake.items["battery"]?["icon.color"], palette.warning)
    try requireEqual(fake.items["battery"]?["label"], "25%")
    try requireEqual(fake.items["battery"]?["label.color"], palette.warning)

    lowBattery.metrics = makeMetrics(battery: (8, false))
    try lowBattery.metric(kind: .battery, name: "notch.battery")
    try requireEqual(fake.items["notch.battery"]?["icon.color"], palette.error)
    try requireEqual(fake.items["notch.battery"]?["label"], "8%")
    try requireEqual(fake.items["notch.battery"]?["label.color"], palette.error)

    lowBattery.metrics = makeMetrics(battery: (8, true))
    try lowBattery.metric(kind: .battery, name: "notch.battery")
    try requireEqual(fake.items["notch.battery"]?["icon"], "")
    try requireEqual(fake.items["notch.battery"]?["icon.color"], palette.accent)
    try requireEqual(fake.items["notch.battery"]?["label.color"], palette.accent)

    // CPU over RAM, on whichever host (regular or notch) ran the script.
    for host in ["system", "notch.system"] {
      try controller.metric(kind: .system, name: host)
      try requireEqual(fake.items[host + ".top"]?["label"], "18%")
      try requireEqual(fake.items[host + ".bottom"]?["label"], "64%")
      try requireEqual(fake.items[host + ".top"]?["label.color"], palette.accent)
      try requireEqual(fake.items[host + ".bottom"]?["label.color"], palette.accent)
    }
    // Load is colored per line; a failed sample keeps that line's last value.
    var busy = controller
    busy.metrics = makeMetrics(cpuPercent: 95, ramPercent: 75)
    try busy.metric(kind: .system, name: "system")
    try requireEqual(fake.items["system.top"]?["label"], "95%")
    try requireEqual(fake.items["system.top"]?["label.color"], palette.error)
    try requireEqual(fake.items["system.bottom"]?["label"], "75%")
    try requireEqual(fake.items["system.bottom"]?["label.color"], palette.warning)

    busy.metrics = makeMetrics(cpuPercent: 40, ramPercent: nil)
    try busy.metric(kind: .system, name: "system")
    try requireEqual(fake.items["system.top"]?["label"], "40%")
    try requireEqual(fake.items["system.top"]?["label.color"], palette.accent)
    try requireEqual(fake.items["system.bottom"]?["label"], "75%")

    busy.metrics = makeMetrics(cpuPercent: nil, ramPercent: nil)
    let count = fake.mutations.count
    try busy.metric(kind: .system, name: "system")
    try requireEqual(fake.mutations.count, count)
    try requireEqual(SystemMetrics.usedLevel(70), .ok)
    try requireEqual(SystemMetrics.usedLevel(71), .warn)
    try requireEqual(SystemMetrics.usedLevel(90), .warn)
    try requireEqual(SystemMetrics.usedLevel(91), .error)
    try requireEqual(SystemMetrics.batteryLevel(percentage: 30, charging: false), .ok)
    try requireEqual(SystemMetrics.batteryLevel(percentage: 29, charging: false), .warn)
    try requireEqual(SystemMetrics.batteryLevel(percentage: 10, charging: false), .warn)
    try requireEqual(SystemMetrics.batteryLevel(percentage: 9, charging: false), .error)
    try requireEqual(SystemMetrics.batteryLevel(percentage: 5, charging: true), .ok)

    // Parsers
    let parsedBatt = try unwrap(
      SystemMetrics.parseBattery(
        "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t74%; charging; 0:45 remaining\n")
    )
    try requireEqual(parsedBatt.percentage, 74)
    try requireEqual(parsedBatt.charging, true)
    try requireEqual(SystemMetrics.batteryIcon(percentage: 74, charging: false), "")
    try requireEqual(SystemMetrics.batteryIcon(percentage: 5, charging: false), "")

    try requireEqual(
      SystemMetrics.parseCpuPercent("  %CPU\n 120.0\n  40.0\n", coreCount: 8),
      20
    )
    try requireEqual(SystemMetrics.parseCpuPercent("  %CPU\n", coreCount: 8), nil)
    try requireEqual(
      SystemMetrics.parseCpuPercent("  %CPU\n  nan\n  inf\n", coreCount: 8),
      nil
    )

    let vmStat = """
      Mach Virtual Memory Statistics: (page size of 16384 bytes)
      Pages free:                               10000.
      Pages inactive:                           22768.
      """
    // (10000 + 22768) * 16384 / 1024 / 1024 = 512 MB free out of 2048 MB -> 75% used.
    try requireEqual(
      SystemMetrics.parseRamPercent(vmStat, totalBytes: 2048 * 1024 * 1024),
      75
    )

    let hugeVmStat = """
      Mach Virtual Memory Statistics: (page size of 16384 bytes)
      Pages free:                               18446744073709551615.
      Pages inactive:                           18446744073709551615.
      """
    try requireEqual(
      SystemMetrics.parseRamPercent(hugeVmStat, totalBytes: 2048 * 1024 * 1024),
      0
    )
  }

  static let allTests: [(String, (MetricsTests) -> () throws -> Void)] = [
    ("testAppearanceAndSetupOwnDefaultsFrontAppAndMetricScripts", testAppearanceAndSetupOwnDefaultsFrontAppAndMetricScripts),
    ("testSetupRendersSectionDescriptorProperties", testSetupRendersSectionDescriptorProperties),
    ("testFrontAppHandlesSwitchFallbackAndAeroSpaceQuery", testFrontAppHandlesSwitchFallbackAndAeroSpaceQuery),
    ("testVolumeHandlesEventFallbackLiveProbeAndValidation", testVolumeHandlesEventFallbackLiveProbeAndValidation),
    ("testBatteryClockCpuRamFormattingAndParsers", testBatteryClockCpuRamFormattingAndParsers),
  ]
}
