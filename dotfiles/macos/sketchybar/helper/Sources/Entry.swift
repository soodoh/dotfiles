import AppKit
import Foundation

@main
struct Entry {
  static func main() {
    let environment = ProcessInfo.processInfo.environment
    let mode = CommandLine.arguments.dropFirst().first ?? ""
    let cli = UsageCLI(environment: environment)
    do {
      let configDirectory =
        environment["CONFIG_DIR"]
        ?? "\(environment["HOME"] ?? NSHomeDirectory())/.config/sketchybar"
      let binary = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL.path
      let palette = Palette(environment: environment)
      let bar = try BarClient.live(environment: environment)
      let cacheRoot =
        environment["XDG_CACHE_HOME"].flatMap { $0.isEmpty ? nil : $0 }
        ?? "\(environment["HOME"] ?? NSHomeDirectory())/.cache"
      var controller = BarController(
        bar: bar,
        configDirectory: configDirectory,
        binary: binary,
        palette: palette
      )
      controller.stateDirectory = URL(fileURLWithPath: cacheRoot).appendingPathComponent(
        "sketchybar")
      controller.openURL = { url in
        if let url = URL(string: url) { NSWorkspace.shared.open(url) }
      }
      controller.copyText = { text in
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
      }
      controller.launch = { arguments in
        try spawnDetached(
          binary, arguments, environment: environment, log: cli.diagnosticsPath)
      }
      let aerospace = AeroSpaceClient.live(environment: environment)
      let metricsController = MetricsController(
        bar: bar,
        metrics: SystemMetrics.live(environment: environment, aerospace: aerospace)
      )
      func workspaceController() -> WorkspaceController {
        WorkspaceController(
          bar: bar,
          aerospace: aerospace,
          configDirectory: configDirectory,
          binary: binary,
          palette: palette,
          stateDirectory: URL(fileURLWithPath: cacheRoot).appendingPathComponent("sketchybar"),
          xdgCacheHome: environment["XDG_CACHE_HOME"]
        )
      }
      switch mode {
      case "appearance": try controller.appearance()
      case "setup": try controller.setup()
      case "layout": try controller.layout()
      case "refresh": try controller.render(cli.read())
      case "action":
        try controller.action(
          row: environment["NAME"] ?? "", arguments: Array(CommandLine.arguments.dropFirst(2)))
      case "run-action":
        // Detached from Sketchybar: may wait minutes for a browser sign-in.
        let command = try usageActionCommand(Array(CommandLine.arguments.dropFirst(2)))
        let snapshot =
          try (try? cli.callWatching(command) { try? controller.render($0) }) ?? cli.read()
        try controller.render(snapshot)
      case "popup":
        try controller.popup(name: environment["NAME"] ?? "", sender: environment["SENDER"] ?? "")
      case "guard": try controller.guardClick(name: environment["NAME"] ?? "")
      case "front-app":
        try metricsController.frontApp(
          name: environment["NAME"] ?? "front_app",
          sender: environment["SENDER"] ?? "",
          info: environment["INFO"],
          fallback: environment["FRONT_APP_FALLBACK"]
        )
      case "metric":
        guard let rawKind = CommandLine.arguments.dropFirst(2).first, !rawKind.isEmpty else {
          throw HelperError("Usage: sketchybar-helper metric <\(MetricKind.usageList)>")
        }
        guard let kind = MetricKind(rawValue: rawKind) else {
          throw HelperError("Unknown metric kind: \(rawKind)")
        }
        try metricsController.metric(
          kind: kind,
          name: environment["NAME"] ?? kind.rawValue,
          sender: environment["SENDER"] ?? "",
          info: environment["INFO"],
          fallbackVolume: environment["VOLUME_FALLBACK"]
        )
      case "workspaces-setup": try workspaceController().setup()
      case "workspaces-refresh":
        let extra = Array(CommandLine.arguments.dropFirst(2))
        guard let generation = extra.first, !generation.isEmpty else {
          throw HelperError("Usage: sketchybar-helper workspaces-refresh <generation> <workspace...>")
        }
        try workspaceController().refresh(
          generation: generation,
          workspaces: Array(extra.dropFirst()),
          focusedWorkspace: environment["FOCUSED_WORKSPACE"],
          sender: environment["SENDER"] ?? ""
        )
      default:
        throw HelperError(
          "Usage: sketchybar-helper appearance|setup|layout|refresh|popup|action|run-action|guard|front-app|metric|workspaces-setup|workspaces-refresh"
        )
      }
    } catch {
      // Decoding/process errors can include provider output. Report only
      // our own fixed messages; never raw JSON, argv, or environment.
      let detail: String
      switch error {
      case DecodingError.keyNotFound(let key, _): detail = "missing field \(key.stringValue)"
      case DecodingError.typeMismatch(_, let context), DecodingError.valueNotFound(_, let context),
        DecodingError.dataCorrupted(let context):
        detail = "invalid JSON at \(context.codingPath.map(\.stringValue).joined(separator: "."))"
      default: detail = "\((error as NSError).domain) \((error as NSError).code)"
      }
      let message =
        (error as? HelperError)?.description ?? "Sketchybar helper \(mode) failed: \(detail)"
      if ["refresh", "action", "run-action"].contains(mode) {
        appendDiagnostics(
          Data("\(ISO8601DateFormatter().string(from: Date())) \(message)\n".utf8),
          path: cli.diagnosticsPath)
      } else {
        FileHandle.standardError.write(Data((message + "\n").utf8))
        exit(1)
      }
    }
  }
}
