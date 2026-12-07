import Darwin
import Foundation

struct HelperError: Error, CustomStringConvertible {
  let description: String
  init(_ description: String) { self.description = description }
}

struct ProcessResult {
  var status: Int32
  var output: Data
  var diagnostics: Data = Data()
}

// argv, not shell interpolation. Drain stdout while the process runs; stderr
// goes to a temporary file so neither pipe can deadlock the other.
func runProcess(_ executable: String, _ arguments: [String], environment: [String: String]) throws
  -> ProcessResult
{
  try runProcess(executable, arguments, environment: environment, every: nil, tick: {})
}

/// Like `runProcess`, calling `tick` periodically while the child runs (for
/// redrawing progress such as a pending sign-in code).
func runProcess(
  _ executable: String, _ arguments: [String], environment: [String: String],
  every interval: TimeInterval?, tick: () -> Void
) throws -> ProcessResult {
  // posix_spawn/waitpid, not Foundation.Process: waitUntilExit polls its run
  // loop and added ~70ms to every Sketchybar call (a popover click makes
  // several), while the call itself takes ~3ms.
  let temporary = FileManager.default.temporaryDirectory.appendingPathComponent(
    "sketchybar-\(UUID().uuidString)")
  let diagnostics = open(temporary.path, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0o600)
  guard diagnostics >= 0 else { throw HelperError("Cannot create diagnostics file") }
  defer {
    close(diagnostics)
    unlink(temporary.path)
  }
  var pipeEnds: [Int32] = [0, 0]
  guard pipe(&pipeEnds) == 0 else { throw HelperError("Cannot create output pipe") }
  let reading = FileHandle(fileDescriptor: pipeEnds[0], closeOnDealloc: true)
  var writing: Int32? = pipeEnds[1]
  defer { if let writing { close(writing) } }

  var attributes: posix_spawnattr_t?
  posix_spawnattr_init(&attributes)
  defer { posix_spawnattr_destroy(&attributes) }
  // Only the three standard streams reach the child.
  posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_CLOEXEC_DEFAULT))
  var actions: posix_spawn_file_actions_t?
  posix_spawn_file_actions_init(&actions)
  defer { posix_spawn_file_actions_destroy(&actions) }
  posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0)
  posix_spawn_file_actions_adddup2(&actions, pipeEnds[1], 1)
  posix_spawn_file_actions_adddup2(&actions, diagnostics, 2)
  let argv = ([executable] + arguments).map { strdup($0) } + [nil]
  let envp = environment.map { strdup("\($0.key)=\($0.value)") } + [nil]
  defer {
    for pointer in argv { free(pointer) }
    for pointer in envp { free(pointer) }
  }
  var pid: pid_t = 0
  let spawned = posix_spawn(&pid, executable, &actions, &attributes, argv, envp)
  close(pipeEnds[1])
  writing = nil
  guard spawned == 0 else { throw HelperError("Cannot start \(executable)") }

  var data = Data()
  let reader = DispatchGroup()
  reader.enter()
  DispatchQueue.global().async {
    data = reading.readDataToEndOfFile()
    reader.leave()
  }
  var status: Int32 = 0
  var exited = false
  func reap(_ options: Int32) throws {
    while true {
      let result = waitpid(pid, &status, options)
      if result == pid { exited = true }
      if result >= 0 { return }
      if errno != EINTR { throw HelperError("Cannot wait for \(executable)") }
    }
  }
  if let interval {
    try reap(WNOHANG)
    while !exited {
      Thread.sleep(forTimeInterval: interval)
      tick()
      try reap(WNOHANG)
    }
  }
  reader.wait()
  if !exited { try reap(0) }
  // Exit code, or 128 + signal like a shell.
  let signal = status & 0x7f
  return ProcessResult(
    status: signal == 0 ? (status >> 8) & 0xff : 128 + signal, output: data,
    diagnostics: (try? Data(contentsOf: temporary)) ?? Data())
}

/// Start a process in its own session so it outlives Sketchybar's 60-second
/// script limit (browser sign-ins can take minutes). Output goes to `log`.
func spawnDetached(
  _ executable: String, _ arguments: [String], environment: [String: String], log: String
) throws {
  var attributes: posix_spawnattr_t?
  posix_spawnattr_init(&attributes)
  defer { posix_spawnattr_destroy(&attributes) }
  posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETSID))
  var actions: posix_spawn_file_actions_t?
  posix_spawn_file_actions_init(&actions)
  defer { posix_spawn_file_actions_destroy(&actions) }
  try? FileManager.default.createDirectory(
    at: URL(fileURLWithPath: log).deletingLastPathComponent(), withIntermediateDirectories: true)
  posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0)
  posix_spawn_file_actions_addopen(&actions, 1, "/dev/null", O_WRONLY, 0)
  posix_spawn_file_actions_addopen(&actions, 2, log, O_WRONLY | O_CREAT | O_APPEND, 0o600)
  let argv = ([executable] + arguments).map { strdup($0) } + [nil]
  let envp = environment.map { strdup("\($0.key)=\($0.value)") } + [nil]
  defer {
    for pointer in argv { free(pointer) }
    for pointer in envp { free(pointer) }
  }
  var pid: pid_t = 0
  let status = posix_spawn(&pid, executable, &actions, &attributes, argv, envp)
  guard status == 0 else { throw HelperError("Cannot start background action") }
}

func executable(_ name: String, environment: [String: String]) -> String? {
  if name.contains("/") { return FileManager.default.isExecutableFile(atPath: name) ? name : nil }
  return (environment["PATH"] ?? "/opt/homebrew/bin:/usr/bin:/bin").split(separator: ":")
    .map { "\($0)/\(name)" }.first { FileManager.default.isExecutableFile(atPath: $0) }
}

func shellQuote(_ value: String) -> String {
  "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
}

struct BarClient {
  var request: ([String]) throws -> Data
  func query<T: Decodable>(_ name: String, as type: T.Type = T.self) throws -> T {
    let decoder = JSONDecoder()
    decoder.keyDecodingStrategy = .convertFromSnakeCase
    // Sketchybar's Mach client exits successfully with no output after a
    // 100ms reply timeout. A large setup/update batch can occupy the daemon
    // longer than that. Retry read-only empty replies, never mutations or
    // malformed nonempty JSON, and keep an unavailable bar bounded.
    for attempt in 0..<6 {
      let data = try request(["--query", name])
      if !data.isEmpty { return try decoder.decode(type, from: data) }
      if attempt < 5 { Thread.sleep(forTimeInterval: 0.05) }
    }
    throw HelperError("Sketchybar query timed out")
  }
  func apply(_ commands: Commands) throws {
    for batch in commands.batches() { _ = try request(batch) }
  }
  static func live(environment: [String: String]) throws -> BarClient {
    guard
      let path = executable(environment["SKETCHYBAR_BIN"] ?? "sketchybar", environment: environment)
    else {
      throw HelperError("Sketchybar is not installed")
    }
    return BarClient { args in
      let result = try runProcess(path, args, environment: environment)
      guard result.status == 0 else { throw HelperError("Sketchybar command failed") }
      return result.output
    }
  }
}

struct Commands {
  var args: [String] = []
  mutating func command(_ arguments: String...) { args += arguments }
  mutating func add(_ arguments: [String]) { args += arguments }
  mutating func set(_ name: String, _ properties: [String]) {
    args += ["--set", name] + properties
  }
  /// Foundation refuses to launch a process with more than 4096 arguments,
  /// and execve shares ARG_MAX with the environment. Split between commands
  /// (arguments starting with `--`; names and `key=value` properties never
  /// do); Sketchybar applies invocations in order, so the result is the same.
  func batches(maxArguments: Int = 2000, maxBytes: Int = 256 * 1024) -> [[String]] {
    var batches: [[String]] = []
    var batch: [String] = []
    var bytes = 0
    var start = 0
    while start < args.count {
      var end = start + 1
      while end < args.count && !args[end].hasPrefix("--") { end += 1 }
      let command = args[start..<end]
      let size = command.reduce(0) { $0 + $1.utf8.count + 1 }
      if !batch.isEmpty && (batch.count + command.count > maxArguments || bytes + size > maxBytes) {
        batches.append(batch)
        batch = []
        bytes = 0
      }
      batch += command
      bytes += size
      start = end
    }
    if !batch.isEmpty { batches.append(batch) }
    return batches
  }
}

struct BarState: Decodable {
  var items: [String]
  var topmost: String?
  var paddingLeft: Int?
  var paddingRight: Int?
  var height: Int?
}
struct Display: Decodable {
  var arrangementId: Int
  var directDisplayID: UInt32
  var frame: Frame
  enum CodingKeys: String, CodingKey {
    case arrangementId = "arrangement-id"
    case directDisplayID = "DirectDisplayID"
    case frame
  }
  struct Frame: Decodable {
    var x: Double
    var y: Double
    var w: Double
    var h: Double
  }
}
struct ItemState: Decodable {
  struct Text: Decodable {
    var value: String?
    var color: String?
    var drawing: String?
    var font: String?
    var width: Int?
    var paddingLeft: Int?
    var paddingRight: Int?
    var align: String?
  }
  struct Geometry: Decodable {
    var drawing: String?
    var position: String?
    var width: Int?
    var scrollTexts: String?
    var paddingLeft: Int?
    var paddingRight: Int?
  }
  struct Popup: Decodable {
    var drawing: String?
    var items: [String]?
  }
  struct Scripting: Decodable { var updates: String? }
  struct Rect: Decodable {
    var origin: [Double]
    var size: [Double]
  }
  var icon: Text?
  var label: Text?
  var geometry: Geometry?
  var popup: Popup?
  var scripting: Scripting?
  var boundingRects: [String: Rect]?
}

struct Palette {
  var accent: String
  var dimmed: String
  var background: String
  var border: String
  var active: String
  var itemBackground: String
  var warning: String
  var error: String
  init(environment: [String: String]) {
    accent = environment["ACCENT_COLOR"] ?? "0xffffffff"
    dimmed = environment["DIMMED_COLOR"] ?? "0x88ffffff"
    background = environment["BAR_COLOR"] ?? "0xff101314"
    border = environment["INACTIVE_BORDER_COLOR"] ?? "0x44ffffff"
    active = environment["ACTIVE_COLOR"] ?? "0x88FF00FF"
    itemBackground = environment["ITEM_BG_COLOR"] ?? "0xff353c3f"
    warning = environment["WARNING_COLOR"] ?? "0xfff9e2af"
    error = environment["ERROR_COLOR"] ?? "0xfff38ba8"
  }
  var environmentArguments: [String] {
    [
      "ACCENT_COLOR=\(accent)",
      "DIMMED_COLOR=\(dimmed)",
      "BAR_COLOR=\(background)",
      "INACTIVE_BORDER_COLOR=\(border)",
      "ACTIVE_COLOR=\(active)",
      "ITEM_BG_COLOR=\(itemBackground)",
      "WARNING_COLOR=\(warning)",
      "ERROR_COLOR=\(error)",
    ]
  }
}

// Sketchybar runs scripts through a shell. Quote only fixed configuration;
// account/provider text travels as Process argv, never executable script.
func helperCommand(
  binary: String,
  configDirectory: String,
  palette: Palette,
  extraEnvironment: [(String, String)] = [],
  arguments: [String]
) -> String {
  var parts = ["/usr/bin/env", "CONFIG_DIR=\(configDirectory)"] + palette.environmentArguments
  for (key, value) in extraEnvironment where !value.isEmpty {
    parts.append("\(key)=\(value)")
  }
  parts.append(binary)
  parts += arguments
  return parts.map(shellQuote).joined(separator: " ")
}

// Serialize only writers of the bounded diagnostics log. Logging failures must
// never prevent rendering and never print provider output or credentials.
func appendDiagnostics(_ data: Data, path: String) {
  guard !data.isEmpty else { return }
  let url = URL(fileURLWithPath: path)
  do {
    try FileManager.default.createDirectory(
      at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    let fd = open(path + ".lock", O_CREAT | O_RDWR, 0o600)
    guard fd >= 0 else { return }
    defer { close(fd) }
    guard flock(fd, LOCK_EX | LOCK_NB) == 0 else { return }
    defer { flock(fd, LOCK_UN) }
    var contents = (try? Data(contentsOf: url)) ?? Data()
    contents.append(data)
    if contents.count > 65536 { contents = Data(contents.suffix(32768)) }
    try contents.write(to: url, options: .atomic)
  } catch { /* Diagnostics are best-effort. */  }
}
