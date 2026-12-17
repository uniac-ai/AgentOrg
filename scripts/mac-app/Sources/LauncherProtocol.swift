import Foundation

// The launcher alone checks for a saved desktop pairing at the submitted
// origin. A blank code requests recovery, never a new enrollment.
struct LaunchRequest: Encodable {
    let mode: String
    let home: String
    let coordinator: String?
    private let code: String?

    static func local(home: URL) -> Self {
        Self(mode: "local", home: home.path, coordinator: nil, code: nil)
    }

    // Early feedback only. Shared configOf in the launcher checks the exact
    // WHATWG origin (including IP serialization) before any coordinator I/O.
    static func validOrigin(_ address: String) -> Bool {
        guard let parts = URLComponents(string: address, encodingInvalidCharacters: false),
              let host = parts.encodedHost, !host.isEmpty, !host.contains("%"),
              let scheme = parts.scheme else { return false }
        let port = parts.port
        if let port, !(1...65535).contains(port) { return false }
        let loopback = scheme == "http" && host == "127.0.0.1" && port != nil && port != 80
        guard loopback || (scheme == "https" && port != 443) else { return false }
        return address == "\(scheme)://\(host.lowercased())" + (port.map { ":\($0)" } ?? "")
    }

    static func pairingCode(_ code: String) -> String? {
        let input = code.trimmingCharacters(in: .whitespacesAndNewlines)
        return input.isEmpty ? nil : input
    }

    static func connect(home: URL, address: String, code: String) -> Self? {
        guard validOrigin(address) else { return nil }
        return Self(mode: "connect", home: home.path, coordinator: address, code: pairingCode(code))
    }

    func line() throws -> Data {
        var data = try JSONEncoder().encode(self)
        guard data.count <= 8192 else { throw LauncherReply.Reason.startup }
        data.append(10)
        return data
    }
}

enum LauncherReply {
    enum Reason: String, Error { case pairing, startup, open }
    case ready(Dashboard)
    case folders(WorkFolders.Reply)
    case error(Reason)
}

// Process output may split a frame or combine several. Only these finite
// results reach the app. Neither raw bytes nor decoder errors reach the UI.
struct LauncherReplies {
    private var line = Data()

    mutating func read(_ bytes: Data, emit: (LauncherReply) -> Void) throws {
        for byte in bytes {
            guard line.count < 256 else { throw LauncherReply.Reason.startup }
            guard byte == 10 else {
                line.append(byte)
                continue
            }
            let fields = try JSONDecoder().decode([String: String].self, from: line)
            // No permitted key or value contains a comma. Also reject duplicate
            // JSON keys, which a dictionary decoder would silently collapse.
            guard line.filter({ $0 == 44 }).count + 1 == fields.count else {
                throw LauncherReply.Reason.startup
            }
            line.removeAll(keepingCapacity: true)
            if fields.count == (fields["label"] == nil ? 3 : 4), fields["event"] == "ready",
               let port = fields["port"], let ticket = fields["ticket"],
               let dashboard = Dashboard(port: port, ticket: ticket, label: fields["label"]) {
                emit(.ready(dashboard))
            } else if let reply = WorkFolders.Reply(fields) {
                emit(.folders(reply))
            } else if fields.count == 2, fields["event"] == "error",
                      let reason = LauncherReply.Reason(rawValue: fields["reason"] ?? "") {
                emit(.error(reason))
            } else {
                throw LauncherReply.Reason.startup
            }
        }
    }
}
