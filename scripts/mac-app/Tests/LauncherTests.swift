import Foundation

// Fixture-only strings. Inspect the command and bytes without running Node.
@MainActor
func checkLauncher() throws {
    let root = URL(fileURLWithPath: "/Moved Folder/AgentOrg.app/Contents")
    let launcher = Launcher(contents: root)
    let process = launcher.process
    let directory = root.appendingPathComponent("Resources/agentorg")
    precondition(process.executableURL?.path == root.appendingPathComponent("MacOS/node").path)
    precondition(process.currentDirectoryURL?.path == directory.path)
    precondition(process.arguments == [directory.appendingPathComponent("launch.mjs").path])
    precondition(process.environment == ["PATH": "/usr/bin:/bin"])
    precondition(!process.isRunning)

    let origin = "https://coordinator.invalid"
    let home = URL(fileURLWithPath: "/Private Fixture")
    func request(_ value: String, _ input: String = "") -> LaunchRequest? {
        LaunchRequest.connect(home: home, address: value, code: input)
    }
    func fields(_ request: LaunchRequest) throws -> [String: String] {
        let bytes = try request.line()
        precondition(bytes.last == 10 && bytes.filter { $0 == 10 }.count == 1)
        return try JSONDecoder().decode([String: String].self, from: bytes)
    }
    let local = try fields(.local(home: home))
    precondition(local == ["mode": "local", "home": home.path])
    let previous = try fields(request(origin)!)
    precondition(previous == ["mode": "connect", "home": home.path, "coordinator": origin])
    let other = "http://127.0.0.1:49160"
    for target in [other, origin + ":8443"] {
        let retry = try fields(request(target, "  ")!)
        precondition(retry == ["mode": "connect", "home": home.path, "coordinator": target])
    }
    let fresh = try fields(request(other, "synthetic")!)
    precondition(fresh == ["mode": "connect", "home": home.path, "coordinator": other, "code": "synthetic"])
    for valid in [origin, other, origin + ":8443", "https://127.0.0.1", "https://[::1]:65535"] {
        precondition(request(valid, "synthetic") != nil)
    }
    // Mirror the accepted and refused origins in packages/app/test/config.test.ts.
    for invalid in ["", "http://coordinator.invalid", "http://localhost:5001", "http://127.0.0.1",
                    "http://127.0.0.1:0", "http://127.0.0.1:80", "http://127.1:4000",
                    "https://COORDINATOR.invalid", "https://name@coordinator.invalid",
                    origin + ":0", origin + ":443", origin + ":0080", origin + ":65536",
                    origin + "/", origin + "?", origin + "#extra", origin + "/api", origin + " "] {
        precondition(request(invalid, "synthetic") == nil)
    }
    print("PASS bundle-relative command, local and origin-bound connect inputs")

    let form = Desktop(remembered: origin)
    precondition(form.mode == .local && !form.pairing)
    precondition(form.address == origin && form.canConnect && form.connectTitle == "Connect")
    form.mode = .connect
    form.pairing = true
    form.code = "synthetic"
    form.address = other
    precondition(form.code.isEmpty && form.canConnect && form.connectTitle == "Try saved pairing")
    form.code = "  "
    precondition(form.connectTitle == "Try saved pairing")
    form.code = "synthetic"
    precondition(form.canConnect && form.connectTitle == "Connect")
    precondition(form.session.child == nil && form.remembered == origin)
    form.back()
    precondition(!form.pairing && form.code.isEmpty && form.address == origin)
    let empty = Desktop(remembered: origin + "/path")
    precondition(empty.remembered == nil && !empty.canConnect)
    empty.address = other
    precondition(empty.canConnect && empty.connectTitle == "Try saved pairing")
    empty.address = other + "/path"
    precondition(!empty.canConnect && empty.session.child == nil)
    print("PASS primary action, exact saved-pairing retry, address edits and Back")

    var stream = LauncherReplies()
    var events: [LauncherReply] = []
    try stream.read(Data("{\"event\":\"rea".utf8)) { events.append($0) }
    precondition(events.isEmpty)
    try stream.read(Data("dy\"}\n{\"event\":\"error\",\"reason\":\"pairing\"}\n".utf8)) { events.append($0) }
    precondition(events == [.ready, .error(.pairing)])
    for bad in ["{}\n", "{\"event\":\"error\",\"reason\":\"unknown\"}\n",
                "{\"event\":\"ready\",\"extra\":\"fixture\"}\n", String(repeating: "x", count: 2048)] {
        var invalid = LauncherReplies()
        do {
            try invalid.read(Data(bad.utf8)) { _ in preconditionFailure("unexpected message") }
            preconditionFailure("invalid frame accepted")
        } catch {}
    }
    print("PASS fragmented and combined replies, unexpected and oversized output refused")
}
