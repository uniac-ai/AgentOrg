import Foundation

// Pure lifecycle tests. No app, child process, network or run loop is started.
@MainActor
private final class Stub: RuntimeChild {
    var events: [String] = []
    var requests: [WorkFolders.Request] = []
    var failure: LauncherReply.Reason?
    var reply: (@MainActor (LauncherReply) -> Void)?
    var exit: (@MainActor () -> Void)?

    func start(_ request: LaunchRequest, reply: @escaping @MainActor (LauncherReply) -> Void,
               exited: @escaping @MainActor () -> Void) throws {
        events.append("start")
        if failure == .startup { throw LauncherReply.Reason.startup }
        self.reply = reply
        self.exit = exited
    }

    func folders(_ request: WorkFolders.Request) throws { requests.append(request) }
    func closeInput() { events.append("eof") }
    func terminate() { events.append("terminate") }
    func forceStop() { events.append("kill") }
}

@MainActor
private final class Preview: DashboardPresenter {
    var events: [String] = []
    var ready: (@MainActor () -> Void)?
    var disconnected: (@MainActor () -> Void)?
    var failed: (@MainActor () -> Void)?

    func load(_ dashboard: Dashboard, connected: @escaping @MainActor (Bool) -> Void,
              failed: @escaping @MainActor () -> Void) {
        events.append("load")
        ready = { connected(true) }
        disconnected = { connected(false) }
        self.failed = failed
    }

    func reveal() { events.append("show") }
    func dismiss() { events.append("dismiss") }
}

@main
private struct SessionTests {
    @MainActor
    static func main() throws {
        checkDashboardFrame()
        let session = RuntimeSession()
        let first = Stub()
        let second = Stub()
        precondition(session.begin(first))
        precondition(!session.begin(second))
        precondition(session.ready(first))
        precondition(!session.ready(first))
        precondition(session.phase == .running)

        // Stop is idempotent. Wait for confirmed exit before allowing a new owner.
        session.stop()
        session.stop()
        precondition(!session.begin(second))
        precondition(first.events == ["eof"])
        session.exited(first)
        precondition(session.phase == .idle)
        precondition(session.begin(second))
        session.exited(first)
        precondition(!session.ready(first))
        precondition(session.phase == .starting)
        precondition(second.events.isEmpty)

        // Cancel startup before the first reply. Neither a late reply nor an
        // unplanned exit should publish a session or trigger a replacement.
        session.stop()
        precondition(!session.ready(second))
        session.exited(second)
        precondition(session.phase == .idle)
        let third = Stub()
        precondition(session.begin(third))
        session.exited(third)
        precondition(session.phase == .failed)
        precondition(third.events.isEmpty)
        let fourth = Stub()
        precondition(session.begin(fourth))
        session.stop(failed: true)
        precondition(!session.ready(fourth))
        session.stop()
        session.exited(fourth)
        precondition(session.phase == .failed)
        precondition(fourth.events == ["eof"])
        checkRecovery()
        print("PASS single owner, cancelled or failed recovery preserves selection, successful retry")
        checkFailures()
        try checkLauncher()
        try checkWorkFolders()
    }

    @MainActor
    static func checkRecovery() {
        let previous = "https://office.invalid"
        let target = "https://studio.invalid"
        var saved: [String] = []
        let desktop = Desktop(remembered: previous) { saved.append($0) }
        let preview = Preview()
        desktop.presenter = preview
        let home = URL(fileURLWithPath: "/Fixture")
        desktop.mode = .connect
        desktop.pairing = true
        desktop.address = target
        desktop.code = "synthetic"
        let cancelled = Stub()
        let initial = LaunchRequest.connect(home: home, address: target, code: desktop.code)!
        desktop.launch(initial, child: cancelled)
        precondition(desktop.code.isEmpty)
        desktop.stop()
        cancelled.reply?(.ready(sampleDashboard()))
        cancelled.exit?()
        precondition(cancelled.events == ["start", "eof"] && saved.isEmpty)
        precondition(desktop.address == previous && desktop.remembered == previous)
        precondition(desktop.code.isEmpty && !desktop.pairing && desktop.session.phase == .idle)

        // Missing enrollment, startup refusal and failed first dashboard open
        // all leave the submitted address available for an explicit retry.
        desktop.pairing = true
        desktop.address = target
        let retry = LaunchRequest.connect(home: home, address: target, code: "")!
        for reason in [LauncherReply.Reason.pairing, .startup, .open] {
            let refused = Stub()
            desktop.launch(retry, child: refused)
            refused.reply?(.error(reason))
            refused.exit?()
            precondition(desktop.session.phase == .failed && desktop.message != nil)
            precondition(desktop.remembered == previous && saved.isEmpty)
            precondition(desktop.address == target && desktop.connectTitle == "Try saved pairing")
        }
        // Launcher readiness does not select the address or reveal a page.
        let interrupted = Stub()
        desktop.launch(retry, child: interrupted)
        let pending = sampleDashboard(label: "Mac · ABCDEF")
        interrupted.reply?(.ready(pending))
        precondition(interrupted.requests.isEmpty && desktop.folders == nil)
        let stale = preview.ready
        let staleFailure = preview.failed
        precondition(preview.events == ["load"] && saved.isEmpty)
        desktop.stop()
        precondition(pending.takeTicket(at: pending.bootstrap) == nil && pending.label == nil)
        interrupted.exit?()
        precondition(preview.events == ["load", "dismiss"] && desktop.remembered == previous)

        desktop.pairing = true
        desktop.address = target
        let recovered = Stub()
        desktop.launch(retry, child: recovered)
        cancelled.reply?(.ready(sampleDashboard()))
        recovered.reply?(.ready(sampleDashboard(label: "Mac · 7B42A1")))
        stale?()
        staleFailure?()
        precondition(preview.events == ["load", "dismiss", "load"])
        precondition(saved.isEmpty && desktop.session.phase == .starting)
        preview.ready?()
        preview.ready?()
        precondition(recovered.requests.map(\.value) == [.status])
        precondition(desktop.folders?.owner == "studio.invalid")
        func receive(_ child: Stub, _ request: String, _ state: String) {
            let fields = ["event": "folders", "request": request, "state": state]
            child.reply?(.folders(WorkFolders.Reply(fields)!))
        }
        receive(interrupted, "0", "unavailable")
        receive(recovered, "1", "off")
        let control = desktop.folders!
        precondition(control.title == "Mac · 7B42A1" && control.state == .off)
        control.setEnabled(true)
        receive(recovered, "2", "on")
        preview.disconnected?()
        preview.ready?()
        precondition(!control.canChange)
        receive(recovered, "3", "off")
        precondition(!control.canChange)
        receive(recovered, "4", "off")
        control.setEnabled(true)
        receive(recovered, "0", "unavailable")
        receive(recovered, "5", "on")
        precondition(recovered.requests.map(\.value) == [.status, .on, .off, .status, .on])
        precondition(control.state == .unavailable && desktop.session.phase == .running)
        precondition(preview.events == ["load", "dismiss", "load", "show"])
        precondition(desktop.remembered == target && saved == [target])
        precondition(desktop.session.phase == .running && desktop.connectTitle == "Connect")
        desktop.stop()
        precondition(preview.events.last == "dismiss")
        recovered.exit?()
        control.setEnabled(true)
        precondition(desktop.folders == nil && recovered.requests.count == 5)
        precondition(desktop.address == target && !desktop.pairing)
    }

    @MainActor
    static func checkFailures() {
        let desktop = Desktop(remembered: nil)
        let preview = Preview()
        desktop.presenter = preview
        let request = LaunchRequest.local(home: URL(fileURLWithPath: "/Fixture"))
        let missing = Stub()
        missing.failure = .startup
        desktop.launch(request, child: missing)
        precondition(missing.events == ["start"])
        precondition(desktop.session.child == nil && desktop.session.phase == .failed)
        precondition(desktop.message != nil)

        // Failed exchange, duplicate reply, lost WebContent or unconfirmed withdrawal.
        for reason in ["bootstrap", "duplicate", "content", "withdrawal"] {
            let child = Stub()
            desktop.launch(request, child: child)
            child.reply?(.ready(sampleDashboard()))
            if reason == "content" || reason == "withdrawal" {
                preview.ready?()
                precondition(desktop.session.phase == .running)
            }
            switch reason {
            case "duplicate": child.reply?(.ready(sampleDashboard()))
            case "withdrawal":
                let folders = desktop.folders!
                let fields = ["event": "folders", "request": "1", "state": "off"]
                child.reply?(.folders(WorkFolders.Reply(fields)!))
                folders.setEnabled(true)
                preview.disconnected?()
                precondition(child.requests.map(\.value) == [.status, .on, .off])
                folders.expired(child.requests[2])
                precondition(desktop.folders == nil && !folders.canChange)
            default: preview.failed?()
            }
            precondition(desktop.session.phase == .stopping && preview.events.last == "dismiss")
            precondition(child.events == ["start", "eof"])
            preview.ready?()
            var quit = false
            desktop.quit { quit = true }
            precondition(!quit)
            child.exit?()
            precondition(quit && desktop.session.phase == .failed && desktop.message != nil)
        }
        let mislabeled = Stub()
        desktop.launch(request, child: mislabeled)
        let previous = preview.events
        mislabeled.reply?(.ready(sampleDashboard(label: "Mac · 7B42A1")))
        precondition(desktop.session.phase == .stopping && desktop.folders == nil)
        precondition(preview.events == previous)
        mislabeled.exit?()
        let lost = Stub()
        desktop.launch(request, child: lost)
        lost.reply?(.ready(sampleDashboard()))
        preview.ready?()
        precondition(desktop.folders?.title == "This Mac")
        lost.exit?()
        preview.failed?()
        precondition(preview.events.last == "dismiss" && desktop.session.phase == .failed)
        precondition(lost.events == ["start"])
        print("PASS failed startup, duplicate handoff, WebContent loss, child exit and deferred quit")
    }
}
