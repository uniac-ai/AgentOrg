import Foundation

// The launcher supplies a port and a one-use value. It never chooses a URL.
// After the pipe hands this to the main actor, just one view can consume it.
final class Dashboard {
    enum Page { case signIn, shell }

    let bootstrap: URL
    let port: Int
    private(set) var label: String?
    private let root: String
    private var ticket: String?
    private var active = true

    init?(port: String, ticket: String, label: String? = nil) {
        if let label {
            let prefix = "Mac · "
            let suffix = label.dropFirst(prefix.count)
            guard label.hasPrefix(prefix), (6...32).contains(suffix.utf8.count),
                  suffix.allSatisfy({ $0.isASCII && $0.isHexDigit && !$0.isLowercase })
            else { return nil }
        }
        self.label = label
        guard let number = Int(port), String(number) == port,
              (1024...65535).contains(number), number != 7731,
              ticket.utf8.count == 43, ticket.allSatisfy({
                  $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_")
              }) else { return nil }
        self.port = number
        root = "http://127.0.0.1:\(number)/"
        bootstrap = URL(string: root + "signin")!
        self.ticket = ticket
    }

    // Compare full strings so aliases, credentials, queries, alternate paths
    // and even an empty fragment on the bootstrap cannot pass.
    func page(at url: URL?) -> Page? {
        guard active, let address = url?.absoluteString else { return nil }
        if ticket != nil { return address == bootstrap.absoluteString ? .signIn : nil }
        return address == root || address.hasPrefix(root + "#") ? .shell : nil
    }

    func allows(_ url: URL?, main: Bool, method: String?, download: Bool) -> Bool {
        main && !download && method == "GET" && page(at: url) != nil
    }

    func html(_ url: URL?, status: Int, mime: String?) -> Page? {
        guard status == 200, mime == "text/html" else { return nil }
        return page(at: url)
    }

    // Only a deliberate link to an HTTPS DNS name may leave the shell.
    // Reject IP literals, numeric aliases and local names without resolving them.
    func permitsLink(_ url: URL?, activated: Bool) -> Bool {
        guard active, ticket == nil, activated, let url,
              url.scheme == "https", url.user == nil, url.password == nil,
              let host = url.host?.lowercased(), host.contains("."),
              !host.hasSuffix(".localhost"), !host.hasSuffix(".local"),
              !host.contains(":"), !host.contains("%"),
              let suffix = host.components(separatedBy: ".").last,
              suffix.first?.isLetter == true else { return false }
        return true
    }

    func takeTicket(at url: URL?) -> String? {
        guard page(at: url) == .signIn else { return nil }
        defer { ticket = nil }
        return ticket
    }

    func invalidate() {
        active = false
        ticket = nil
        label = nil
    }
}

@MainActor
protocol DashboardPresenter: AnyObject {
    func load(_ dashboard: Dashboard, connected: @escaping @MainActor (Bool) -> Void,
              failed: @escaping @MainActor () -> Void)
    func reveal()
    func dismiss()
}
