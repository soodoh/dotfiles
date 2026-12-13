import Foundation

struct SystemMetrics {
  var now: () -> Date
  var focusedApp: () -> String?
  var battery: () -> (percentage: Int, charging: Bool)?
  var volume: () -> Int?
  var cpuPercent: () -> Int?
  var ramPercent: () -> Int?

  static func live(environment: [String: String], aerospace: AeroSpaceClient) -> SystemMetrics {
    SystemMetrics(
      now: Date.init,
      focusedApp: aerospace.focusedApp,
      battery: {
        guard let result = try? runProcess("/usr/bin/pmset", ["-g", "batt"], environment: environment),
          result.status == 0,
          let output = String(data: result.output, encoding: .utf8)
        else { return nil }
        return parseBattery(output)
      },
      volume: {
        guard
          let result = try? runProcess(
            "/usr/bin/osascript",
            ["-e", "output volume of (get volume settings)"],
            environment: environment
          ),
          result.status == 0,
          let output = String(data: result.output, encoding: .utf8)
        else { return nil }
        return parseVolume(output)
      },
      cpuPercent: {
        let cores = ProcessInfo.processInfo.processorCount
        guard cores > 0,
          let psResult = try? runProcess("/bin/ps", ["-eo", "pcpu"], environment: environment),
          psResult.status == 0,
          let psOutput = String(data: psResult.output, encoding: .utf8)
        else { return nil }
        return parseCpuPercent(psOutput, coreCount: cores)
      },
      ramPercent: {
        let totalBytes = ProcessInfo.processInfo.physicalMemory
        guard let result = try? runProcess("/usr/bin/vm_stat", [], environment: environment),
          result.status == 0,
          let output = String(data: result.output, encoding: .utf8)
        else { return nil }
        return parseRamPercent(output, totalBytes: totalBytes)
      }
    )
  }

  static func parseBattery(_ output: String) -> (percentage: Int, charging: Bool)? {
    guard let range = output.range(of: #"\d+%"#, options: .regularExpression) else { return nil }
    let digits = output[range].dropLast()
    guard let percentage = Int(digits) else { return nil }
    return (percentage, output.contains("AC Power"))
  }

  static func parseVolume(_ raw: String) -> Int? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.allSatisfy(\.isASCII), trimmed.allSatisfy(\.isNumber),
      let value = Int(trimmed), (0...100).contains(value)
    else { return nil }
    return value
  }

  static func parseCpuPercent(_ psOutput: String, coreCount: Int) -> Int? {
    guard coreCount > 0 else { return nil }
    var sum = 0.0
    var hasSample = false
    for line in psOutput.split(whereSeparator: \.isNewline) {
      let trimmed = line.trimmingCharacters(in: .whitespaces)
      if let value = Double(trimmed), value.isFinite, value >= 0 {
        sum += value
        hasSample = true
      }
    }
    guard hasSample else { return nil }
    let average = (sum / Double(coreCount)).rounded()
    guard average.isFinite, average <= Double(Int.max) else { return nil }
    return Int(average)
  }

  static func parseRamPercent(_ vmStatOutput: String, totalBytes: UInt64) -> Int? {
    let totalMB = Double(totalBytes) / (1024.0 * 1024.0)
    guard totalMB > 0 else { return nil }
    var pageSize: UInt64?
    var freePages: UInt64?
    var inactivePages: UInt64?
    for line in vmStatOutput.split(whereSeparator: \.isNewline) {
      if line.contains("page size of"),
        let range = line.range(of: #"page size of (\d+) bytes"#, options: .regularExpression)
      {
        let matched = line[range]
        if let digits = matched.split(separator: " ").dropFirst(3).first {
          pageSize = UInt64(digits)
        }
      } else if line.hasPrefix("Pages free:") {
        freePages = trailingInteger(line)
      } else if line.hasPrefix("Pages inactive:") {
        inactivePages = trailingInteger(line)
      }
    }
    guard let pageSize, pageSize > 0, let freePages, let inactivePages else { return nil }
    let freeActualMB =
      (Double(freePages) + Double(inactivePages)) * Double(pageSize) / (1024.0 * 1024.0)
    let usedMB = max(0, totalMB - freeActualMB)
    return Int(((usedMB / totalMB) * 100.0).rounded())
  }

  private static func trailingInteger(_ line: Substring) -> UInt64? {
    guard let colon = line.firstIndex(of: ":") else { return nil }
    let value = line[line.index(after: colon)...]
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .trimmingCharacters(in: CharacterSet(charactersIn: "."))
    return UInt64(value)
  }

  static func batteryIcon(percentage: Int, charging: Bool) -> String {
    if charging { return "" }
    switch percentage {
    case 90...100: return ""
    case 60...89: return ""
    case 30...59: return ""
    case 10...29: return ""
    default: return ""
    }
  }

  /// Matches ai-usage and statusline context thresholds: warn above 70% used,
  /// error above 90% used.
  static func usedLevel(_ percent: Int) -> UsageLevel {
    percent > 90 ? .error : percent > 70 ? .warn : .ok
  }

  /// Mirror of `usedLevel` for remaining charge (<30% warn, <10% error),
  /// matching `batteryIcon`'s low/empty breakpoints; charging clears the warning.
  static func batteryLevel(percentage: Int, charging: Bool) -> UsageLevel {
    charging ? .ok : usedLevel(100 - percentage)
  }

  static func volumeIcon(volume: Int) -> String {
    switch volume {
    case 60...100: return "󰕾"
    case 30...59: return "󰖀"
    case 1...29: return "󰕿"
    default: return "󰖁"
    }
  }

  static func formatClock(_ date: Date, timeZone: TimeZone = .current) -> String {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = timeZone
    formatter.dateFormat = "EEE MM/dd HH:mm"
    return formatter.string(from: date)
  }
}

struct MetricsController {
  var bar: BarClient
  var metrics: SystemMetrics
  var palette = Palette(environment: [:])
  var timeZone: TimeZone = .current

  func frontApp(
    name: String = "front_app",
    sender: String = "",
    info: String? = nil,
    fallback: String? = nil
  ) throws {
    let target = name.isEmpty ? "front_app" : name
    let label: String
    if sender == "front_app_switched" {
      label = info ?? ""
    } else if let fallback, !fallback.isEmpty {
      label = fallback
    } else if let focused = metrics.focusedApp(), !focused.isEmpty {
      label = focused
    } else {
      return
    }
    var c = Commands()
    c.set(target, ["label=\(label)"])
    try bar.apply(c)
  }

  func metric(
    kind: MetricKind,
    name: String = "",
    sender: String = "",
    info: String? = nil,
    fallbackVolume: String? = nil
  ) throws {
    let target = name.isEmpty ? kind.rawValue : name
    var c = Commands()
    switch kind {
    case .clock:
      c.set(target, ["label=\(SystemMetrics.formatClock(metrics.now(), timeZone: timeZone))"])
    case .battery:
      guard let state = metrics.battery() else { return }
      let icon = SystemMetrics.batteryIcon(percentage: state.percentage, charging: state.charging)
      let level = SystemMetrics.batteryLevel(percentage: state.percentage, charging: state.charging)
      let color = palette.color(level)
      c.set(
        target,
        [
          "icon=\(icon)", "icon.color=\(color)", "label=\(state.percentage)%",
          "label.color=\(color)",
        ])
    case .volume:
      let resolved: Int?
      if sender == "volume_change", let info, !info.isEmpty {
        resolved = SystemMetrics.parseVolume(info)
      } else if let fallbackVolume, !fallbackVolume.isEmpty {
        resolved = SystemMetrics.parseVolume(fallbackVolume)
      } else {
        resolved = metrics.volume()
      }
      guard let volume = resolved else { return }
      c.set(target, ["icon=\(SystemMetrics.volumeIcon(volume: volume))", "label=\(volume)%"])
    case .system:
      // CPU over RAM. A failed sample keeps that line's last value.
      let samples = [
        metrics.cpuPercent().map { ($0, SystemMetrics.usedLevel($0)) },
        metrics.ramPercent().map { ($0, SystemMetrics.usedLevel($0)) },
      ]
      for (overlay, sample) in zip(Stacked.overlays(target), samples) {
        guard let (percent, level) = sample else { continue }
        c.set(overlay, ["label=\(percent)%", "label.color=\(palette.color(level))"])
      }
      if c.args.isEmpty { return }
    }
    try bar.apply(c)
  }
}
