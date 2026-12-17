import Foundation
import Observation

// Private commands go only to the child whose shell has authenticated.
// Reopening a sheet observes the same state. Each new child starts from status.
@MainActor @Observable
final class WorkFolders {
    enum State: String { case unavailable, unpaired, off, on }

    struct Request: Encodable {
        enum Value: String, Encodable { case status, on, off }
        let action = "folders"
        let request: String
        let value: Value

        func line() throws -> Data {
            var data = try JSONEncoder().encode(self)
            data.append(10)
            return data
        }
    }

    struct Reply {
        let request: String
        let state: State

        init?(_ fields: [String: String]) {
            guard fields.count == 3, fields["event"] == "folders",
                  let id = fields["request"], let number = Int(id),
                  (0...999_999_999).contains(number), id == String(number),
                  let value = fields["state"], let state = State(rawValue: value),
                  number > 0 || state == .unavailable else { return nil }
            request = id
            self.state = state
        }
    }

    let title: String
    let owner: String
    private(set) var state: State?
    private(set) var authenticated = true
    private var pending: Request?
    private var refresh = false
    private var number = 0
    private let uncertain: () -> Void
    private let send: (Request) throws -> Void
    @ObservationIgnored private var deadline: Task<Void, Never>?

    init(origin: String?, label: String? = nil, uncertain: @escaping () -> Void,
         send: @escaping (Request) throws -> Void) {
        title = label ?? "This Mac"
        // The submitted coordinator is a validated canonical origin. Keep the
        // explicit port visible to distinguish coordinators on the same host.
        owner = origin?.components(separatedBy: "://").last ?? "This Mac"
        self.uncertain = uncertain
        self.send = send
        ask(.status)
    }

    var canChange: Bool { authenticated && pending == nil && (state == .off || state == .on) }

    // The sole supersession is an immediate Off when the document is lost.
    // Even a very fast reconnect must await teardown and a fresh read.
    func connectionChanged(_ connected: Bool) {
        guard authenticated != connected else { return }
        authenticated = connected
        if connected {
            refreshIfNeeded()
        } else {
            refresh = true
            if pending?.value == .on || (state == .on && pending == nil) { ask(.off) }
        }
    }

    private func refreshIfNeeded() {
        guard refresh, authenticated, pending == nil, state == .off else { return }
        refresh = false
        state = nil
        ask(.status)
    }

    func setEnabled(_ enabled: Bool) {
        guard canChange, enabled != (state == .on) else { return }
        ask(enabled ? .on : .off)
    }

    private func ask(_ value: Request.Value) {
        guard number < 999_999_999 else { return failClosed() }
        number += 1
        let request = Request(request: String(number), value: value)
        pending = request
        deadline?.cancel()
        deadline = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(15)) }
            catch { return }
            self?.expired(request)
        }
        do { try send(request) }
        catch {
            if value == .status { retire() }
            else { failClosed() }
        }
    }

    func expired(_ request: Request) {
        guard pending?.request == request.request else { return }
        switch request.value {
        case .status: retire()
        case .on: ask(.off)
        case .off: failClosed()
        }
    }

    func receive(_ reply: Reply) {
        if reply.request == "0" { return retire() }
        guard let pending, pending.request == reply.request else { return }
        deadline?.cancel()
        self.pending = nil
        // The host reports unavailable only after verified teardown. A
        // contradictory acknowledgement cannot leave an active grant behind.
        if reply.state == .on && pending.value != .on { return failClosed() }
        state = reply.state
        refreshIfNeeded()
    }

    private func failClosed() {
        retire()
        uncertain()
    }

    func retire() {
        deadline?.cancel()
        pending = nil
        state = .unavailable
    }
}
