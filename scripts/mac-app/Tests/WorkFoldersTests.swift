import Foundation

// No filesystem, connection or service. An acknowledgement is the only source
// of switch state, including when an activation fails or the grant is withdrawn.
@MainActor
func checkWorkFolders() throws {
    typealias Request = WorkFolders.Request
    var sent: [Request] = []
    let folders = WorkFolders(origin: nil, uncertain: { preconditionFailure() }) { sent.append($0) }
    func reply(_ number: Int, _ state: String) throws -> WorkFolders.Reply {
        let frame = #"{"event":"folders","request":"\#(number)","state":"\#(state)"}"#
        var stream = LauncherReplies()
        var result: WorkFolders.Reply?
        try stream.read(Data((frame + "\n").utf8)) {
            if case .folders(let answer) = $0 { result = answer }
        }
        return result!
    }
    func check(_ number: Int, _ value: String) throws {
        precondition(sent.count == number)
        let line = try sent.last!.line()
        let fields = try JSONDecoder().decode([String: String].self, from: line)
        precondition(line.last == 10 && line.count <= 256)
        precondition(fields == ["action": "folders", "request": String(number), "value": value])
    }
    try check(1, "status")
    precondition(folders.owner == "This Mac" && !folders.canChange)
    folders.setEnabled(true)
    folders.receive(try reply(1, "off"))
    precondition(sent.count == 1 && folders.canChange && folders.state == .off)
    folders.setEnabled(false)
    folders.setEnabled(true)
    folders.setEnabled(true)
    try check(2, "on")
    precondition(folders.state == .off && !folders.canChange)
    folders.receive(try reply(1, "on"))
    precondition(folders.state == .off && !folders.canChange)
    folders.receive(try reply(2, "off"))
    precondition(folders.canChange && folders.state == .off)
    folders.setEnabled(true)
    try check(3, "on")
    folders.receive(try reply(3, "on"))
    folders.setEnabled(false)
    try check(4, "off")
    precondition(folders.state == .on && !folders.canChange)
    folders.receive(try reply(4, "off"))
    precondition(folders.state == .off && folders.canChange)
    folders.setEnabled(true)
    try check(5, "on")
    folders.receive(try reply(5, "on"))
    precondition(folders.canChange && folders.state == .on)
    folders.setEnabled(false)
    try check(6, "off")
    folders.receive(try reply(0, "unavailable"))
    folders.receive(try reply(6, "off"))
    folders.setEnabled(true)
    precondition(!folders.canChange && folders.state == .unavailable && sent.count == 6)

    // A document replacement invalidates both committed and pending access.
    // A new authenticated document and verified withdrawal are both required.
    for (pending, reconnectFirst) in [(false, false), (false, true), (true, false), (true, true)] {
        sent.removeAll()
        let page = WorkFolders(origin: "https://studio.invalid", uncertain: { preconditionFailure() }) { sent.append($0) }
        page.receive(try reply(1, "off"))
        page.setEnabled(true)
        if !pending { page.receive(try reply(2, "on")) }
        page.connectionChanged(false)
        page.connectionChanged(false)
        try check(3, "off")
        if reconnectFirst { page.connectionChanged(true) }
        page.receive(try reply(2, "on"))
        page.setEnabled(true)
        precondition(!page.canChange && sent.count == 3)
        page.receive(try reply(3, "off"))
        if !reconnectFirst {
            page.setEnabled(true)
            precondition(!page.canChange && sent.count == 3)
            page.connectionChanged(true)
        }
        page.setEnabled(true)
        try check(4, "status")
        precondition(!page.canChange)
        page.receive(try reply(4, "off"))
        page.receive(try reply(2, "on"))
        precondition(page.canChange && page.state == .off && sent.count == 4)
        page.setEnabled(true)
        try check(5, "on")
        page.receive(try reply(5, "on"))
        page.retire()
        precondition(!page.canChange)
    }

    // Healthy chat survives confirmed withdrawal. Missing Off confirmation is
    // different: terminate only that child and never restore access on a late reply.
    var failures = 0
    sent.removeAll()
    let lost = WorkFolders(origin: nil, uncertain: { failures += 1 }) { sent.append($0) }
    lost.receive(try reply(1, "off"))
    lost.setEnabled(true)
    lost.expired(sent[1])
    try check(3, "off")
    lost.expired(sent[1])
    precondition(failures == 0)
    lost.expired(sent[2])
    lost.receive(try reply(3, "off"))
    precondition(failures == 1 && !lost.canChange)

    for state in ["unpaired", "unavailable", "on"] {
        sent.removeAll()
        let remote = WorkFolders(origin: "https://studio.invalid:8443",
                                 uncertain: { failures += 1 }) { sent.append($0) }
        precondition(remote.owner == "studio.invalid:8443")
        try check(1, "status")
        remote.receive(try reply(1, state))
        remote.setEnabled(true)
        precondition(!remote.canChange && sent.count == 1)
        if state == "unpaired" { precondition(remote.state == .unpaired) }
        else { precondition(remote.state == .unavailable) }
    }
    precondition(failures == 2)
    let broken = WorkFolders(origin: nil, uncertain: { preconditionFailure() }) { _ in
        throw LauncherReply.Reason.startup
    }
    precondition(broken.state == .unavailable && !broken.canChange)
    for bad in [("0", "on"), ("01", "off"), ("1", "other"), ("-1", "off"), ("1000000000", "on")] {
        let frame = #"{"event":"folders","request":"\#(bad.0)","state":"\#(bad.1)"}"#
        var stream = LauncherReplies()
        do {
            try stream.read(Data((frame + "\n").utf8)) { _ in preconditionFailure("invalid acknowledgement") }
            preconditionFailure("invalid frame")
        } catch {}
    }
    print("PASS confirmed folder access, withdrawal, explicit reactivation, old pairing and loss")
}
