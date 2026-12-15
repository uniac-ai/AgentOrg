import Foundation

// Pure lifecycle tests. No app, child process, network or run loop is started.
@MainActor
private final class Stub: RuntimeChild {
    var events: [String] = []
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

    func open() throws {
        events.append("open")
        if failure == .open { throw LauncherReply.Reason.open }
    }

    func closeInput() { events.append("eof") }
    func terminate() { events.append("terminate") }
    func forceStop() { events.append("kill") }
}

@main
private struct SessionTests {
    @MainActor
    static func main() throws {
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
    }

    @MainActor
    static func checkRecovery() {
        let previous = "https://office.invalid"
        let target = "https://studio.invalid"
        var saved: [String] = []
        let desktop = Desktop(remembered: previous) { saved.append($0) }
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
        cancelled.reply?(.ready)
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
        let recovered = Stub()
        desktop.launch(retry, child: recovered)
        cancelled.reply?(.ready)
        precondition(saved.isEmpty && desktop.session.phase == .starting)
        recovered.reply?(.ready)
        recovered.reply?(.ready)
        precondition(desktop.remembered == target && saved == [target])
        precondition(desktop.session.phase == .running && desktop.connectTitle == "Connect")
        desktop.stop()
        recovered.exit?()
        precondition(desktop.address == target && !desktop.pairing)
    }

    @MainActor
    static func checkFailures() {
        let desktop = Desktop(remembered: nil)
        let request = LaunchRequest.local(home: URL(fileURLWithPath: "/Fixture"))
        let missing = Stub()
        missing.failure = .startup
        desktop.launch(request, child: missing)
        precondition(missing.events == ["start"])
        precondition(desktop.session.child == nil && desktop.session.phase == .failed)
        precondition(desktop.message != nil)

        // The command may fail to write, or the child can refuse an open.
        for refused in [false, true] {
            let child = Stub()
            desktop.launch(request, child: child)
            child.reply?(.ready)
            precondition(desktop.session.phase == .running && desktop.message == nil)
            if !refused { child.failure = .open }
            desktop.reopen()
            desktop.reopen()
            if refused { child.reply?(.error(.open)) }
            precondition(!desktop.opening && desktop.session.phase == .stopping)
            precondition(child.events == ["start", "open", "eof"])
            child.reply?(.ready)
            var quit = false
            desktop.quit { quit = true }
            precondition(!quit)
            child.exit?()
            precondition(quit && desktop.session.phase == .failed && desktop.message != nil)
        }
        print("PASS failed launch, refused reopen, pipe failure and quit waits for child exit")
    }
}
