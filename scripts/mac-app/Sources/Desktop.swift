import Foundation
import Observation

@MainActor @Observable
final class Desktop {
    enum Mode { case local, connect }
    var mode = Mode.local
    var pairing = false
    var address = "" {
        didSet {
            if address != oldValue {
                code = ""
                message = nil
            }
        }
    }
    var code = ""
    var message: String?
    private(set) var remembered: String?
    private(set) var opening = false
    let session = RuntimeSession()

    private let saveOrigin: (String) -> Void
    private var timeout: Task<Void, Never>?
    private var onQuit: (() -> Void)?

    convenience init() {
        let key = "coordinatorOrigin"
        self.init(remembered: UserDefaults.standard.string(forKey: key)) {
            UserDefaults.standard.set($0, forKey: key)
        }
    }

    init(remembered origin: String?, saveOrigin: @escaping (String) -> Void = { _ in }) {
        self.saveOrigin = saveOrigin
        if let origin, LaunchRequest.validOrigin(origin) {
            remembered = origin
            address = origin
        }
    }

    var canConnect: Bool { LaunchRequest.validOrigin(address) }

    var connectTitle: String {
        if canConnect, address != remembered, LaunchRequest.pairingCode(code) == nil {
            return "Try saved pairing"
        }
        return "Connect"
    }

    func back() {
        code = ""
        message = nil
        address = remembered ?? ""
        pairing = false
    }

    func start() {
        guard session.child == nil else { return }
        message = nil
        if mode == .connect && !pairing {
            pairing = true
            return
        }
        guard let support = FileManager.default.urls(for: .applicationSupportDirectory,
                                                     in: .userDomainMask).first else {
            message = "Couldn’t find the Application Support folder."
            return
        }
        let home = support.appendingPathComponent("AgentOrg Desktop", isDirectory: true)
        let request: LaunchRequest
        switch mode {
        case .local:
            request = .local(home: home)
        case .connect:
            guard let input = LaunchRequest.connect(home: home, address: address, code: code) else { return }
            request = input
        }
        launch(request, child: Launcher(contents: Bundle.main.bundleURL.appendingPathComponent("Contents")))
    }

    func launch(_ request: LaunchRequest, child: any RuntimeChild) {
        guard session.begin(child) else { return }
        message = nil
        code = ""
        do {
            armTimeout(child)
            try child.start(request) { [weak self, weak child, origin = request.coordinator] reply in
                guard let self, let child, self.session.child === child else { return }
                self.receive(reply, from: child, origin: origin)
            } exited: { [weak self, weak child] in
                guard let self, let child else { return }
                self.exited(child)
            }
        } catch {
            // No process started. Once started, all exits arrive via the callback.
            exited(child)
        }
    }

    func reopen() {
        guard let child = session.child, session.phase == .running, !opening else { return }
        opening = true
        armTimeout(child)
        do { try child.open() }
        catch { receive(.error(.open), from: child) }
    }

    func stop() {
        timeout?.cancel()
        session.stop()
    }

    func quit(whenStopped: @escaping () -> Void) {
        onQuit = whenStopped
        stop()
    }

    private func armTimeout(_ child: any RuntimeChild) {
        timeout?.cancel()
        timeout = Task { [weak self, weak child] in
            do { try await Task.sleep(for: .seconds(60)) }
            catch { return }
            guard let self, let child, self.session.child === child else { return }
            self.receive(.error(.startup), from: child)
        }
    }

    private func receive(_ reply: LauncherReply, from child: any RuntimeChild, origin: String? = nil) {
        guard session.phase != .stopping else { return }
        timeout?.cancel()
        opening = false
        switch reply {
        case .ready:
            // Only a completed start changes the last successful selection.
            // An interrupted attempt can still be retried at its explicit address.
            if session.ready(child), let origin {
                address = origin
                remembered = origin
                saveOrigin(origin)
            }
        case .error(let reason):
            switch reason {
            case .pairing:
                message = "Couldn’t pair this Mac. Check the address or enter a new code."
            case .startup:
                message = mode == .connect ? "Couldn’t connect. Check the coordinator address." :
                    "Couldn’t start AgentOrg on this Mac. Try again."
            case .open:
                message = mode == .connect ? "Couldn’t open AgentOrg. Try again or ask the owner for a new code." :
                    "Couldn’t open AgentOrg. Check your default browser and try again."
            }
            session.stop(failed: true)
        }
    }

    private func exited(_ child: any RuntimeChild) {
        guard session.child === child else { return }
        timeout?.cancel()
        timeout = nil
        opening = false
        session.exited(child)
        if let onQuit {
            self.onQuit = nil
            onQuit()
        } else if session.phase == .idle {
            back()
        } else if message == nil {
            message = "AgentOrg stopped unexpectedly. Try again."
        }
    }
}
