import Observation

// One launcher is responsible for every component started by this app.
// Keep ownership until that child actually exits, even during cancellation.
@MainActor
protocol RuntimeChild: AnyObject {
    func start(_ request: LaunchRequest, reply: @escaping @MainActor (LauncherReply) -> Void,
               exited: @escaping @MainActor () -> Void) throws
    func folders(_ request: WorkFolders.Request) throws
    func closeInput()
    func terminate()
    func forceStop()
}

@MainActor @Observable
final class RuntimeSession {
    enum Phase { case idle, starting, running, stopping, failed }
    private(set) var phase = Phase.idle
    private(set) var child: (any RuntimeChild)?
    private var deadline: Task<Void, Never>?
    private var expectedExit = false

    func begin(_ candidate: any RuntimeChild) -> Bool {
        guard child == nil else { return false }
        child = candidate
        expectedExit = false
        phase = .starting
        return true
    }

    func ready(_ sender: any RuntimeChild) -> Bool {
        guard sender === child, phase == .starting else { return false }
        phase = .running
        return true
    }

    func stop(failed: Bool = false) {
        guard let child, phase != .stopping else { return }
        phase = .stopping
        expectedExit = !failed
        child.closeInput()
        deadline = Task { [weak self, weak child] in
            do {
                try await Task.sleep(for: .seconds(8))
                guard self?.child === child else { return }
                child?.terminate()
                try await Task.sleep(for: .seconds(2))
                guard self?.child === child else { return }
                child?.forceStop()
            } catch { /* Exit cancels the shutdown deadline. */ }
        }
    }

    func exited(_ sender: any RuntimeChild) {
        guard child === sender else { return }
        deadline?.cancel()
        deadline = nil
        child = nil
        phase = expectedExit ? .idle : .failed
    }
}
