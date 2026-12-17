import Foundation

private let example = String(repeating: "x", count: 42) + "_"

func sampleDashboard(label: String? = nil) -> Dashboard {
    Dashboard(port: "49157", ticket: example, label: label)!
}

func checkDashboard() throws {
    func decode(_ fields: String) throws -> [LauncherReply] {
        var replies: [LauncherReply] = []
        var stream = LauncherReplies()
        try stream.read(Data((fields + "\n").utf8)) { replies.append($0) }
        return replies
    }
    func reject(_ fields: String) {
        do {
            _ = try decode(fields)
            preconditionFailure("unexpected launcher frame accepted")
        } catch {}
    }
    let ready = #"{"event":"ready","port":"49157","ticket":"\#(example)"}"#
    let failed = #"{"event":"error","reason":"pairing"}"#
    var stream = LauncherReplies()
    var events: [LauncherReply] = []
    try stream.read(Data(ready.prefix(7).utf8)) { events.append($0) }
    precondition(events.isEmpty)
    try stream.read(Data((ready.dropFirst(7) + "\n" + failed + "\n").utf8)) { events.append($0) }
    precondition(events.count == 2)
    guard case .ready(let dashboard) = events[0], case .error(.pairing) = events[1]
    else { preconditionFailure("lost or reordered launcher frames") }

    precondition(dashboard.label == nil)
    func named(_ value: String) -> String {
        ready.dropLast() + #","label":"\#(value)"}"#
    }
    for label in ["Mac · 7B42A1", "Mac · 7B42A19", "Mac · " + String(repeating: "F", count: 32)] {
        let frame = named(label)
        precondition(frame.utf8.count + 1 <= 256)
        guard case .ready(let page) = try decode(frame).first else { preconditionFailure() }
        precondition(page.label == label && page.bootstrap == dashboard.bootstrap)
        precondition(page.takeTicket(at: page.bootstrap) == example)
        page.invalidate()
        precondition(page.label == nil)
    }
    for value in ["", "Mac · ABCDE", "Mac · abcdef", "Mac · 7B42A1 ", "Mac · 7B42A1\\n",
                  "Mac · 7B42Ａ1", "Mac · " + String(repeating: "F", count: 33),
                  "https://fixture.invalid", "Mac · 7B42A1,"] {
        reject(named(value))
    }
    reject(named("Mac · 7B42A1").dropLast() + #","label":"Mac · 7B42A1"}"#)
    reject(ready.dropLast() + #","label":null}"#)

    for frame in ["{}", #"{"event":"ready"}"#, #"{"event":"error","reason":"unknown"}"#,
                  failed.dropLast() + #","extra":"x"}"#, ready.dropLast() + #","port":"49157"}"#,
                  ready.dropLast() + #","host":"localhost"}"#, String(repeating: "x", count: 256),
                  #"{"event":"folders","id":"1","state":"off"}"#,
                  #"{"event":"folders","request":1,"state":"off"}"#,
                  #"{"event":"ready","port":49157,"ticket":"\#(example)"}"#] {
        reject(frame)
    }
    for port in ["", "0", "80", "1023", "7731", "65536", "049157", "+49157", "49157 ", "4.5"] {
        reject(ready.replacingOccurrences(of: "49157", with: port))
    }
    let short = String(example.dropLast())
    for ticket in ["", example + "a", short, short + "/", short + "+", short + "=", short + "é"] {
        reject(ready.replacingOccurrences(of: example, with: ticket))
    }
    for port in ["1024", "65535"] {
        let accepted = try decode(ready.replacingOccurrences(of: "49157", with: port))
        precondition(accepted.count == 1)
    }
    print("PASS exact ready frame, bounded decoding, split and combined replies")

    let root = "http://127.0.0.1:49157/"
    let signIn = URL(string: root + "signin")!
    let shell = URL(string: root)!
    precondition(dashboard.bootstrap == signIn)
    precondition(dashboard.page(at: signIn) == .signIn && dashboard.page(at: shell) == nil)
    let refused = [
        "http://localhost:49157/", "http://127.0.0.1:49158/", "http://127.0.0.1:49157@localhost/",
        "http://name@127.0.0.1:49157/", "https://127.0.0.1:49157/", "https://example.invalid/",
        "file:///fixture", "about:blank", "data:text/plain,fixture", root + "?q", root + "signin#x",
        root + "signin?", root + "%73ignin", root + "api/session", root + "signin/../",
    ]
    func checkDenied() {
        for address in refused {
            precondition(dashboard.page(at: URL(string: address)) == nil)
        }
        precondition(dashboard.page(at: nil) == nil)
    }
    checkDenied()
    precondition(dashboard.allows(signIn, main: true, method: "GET", download: false))
    precondition(!dashboard.allows(signIn, main: false, method: "GET", download: false))
    precondition(!dashboard.allows(signIn, main: true, method: "POST", download: false))
    precondition(!dashboard.allows(signIn, main: true, method: "GET", download: true))
    precondition(dashboard.html(signIn, status: 200, mime: "text/html") == .signIn)
    for status in [204, 301, 302, 307, 401, 404, 500] {
        precondition(dashboard.html(signIn, status: status, mime: "text/html") == nil)
    }
    precondition(dashboard.html(signIn, status: 200, mime: "application/json") == nil)
    precondition(dashboard.takeTicket(at: shell) == nil)
    precondition(dashboard.takeTicket(at: signIn) == example)
    precondition(dashboard.takeTicket(at: signIn) == nil)
    precondition(dashboard.page(at: signIn) == nil)
    precondition(dashboard.page(at: shell) == .shell)
    for route in ["#/chat", "#/team/fake", "#/settings"] {
        precondition(dashboard.page(at: URL(string: root + route)) == .shell)
    }
    checkDenied()
    let usage = URL(string: "https://example.invalid/settings/usage")!
    precondition(dashboard.permitsLink(usage, activated: true))
    precondition(!dashboard.permitsLink(usage, activated: false))
    for url in [root, "file:///fixture", "javascript:void(0)", "http://example.invalid/",
                "https://localhost/", "https://localhost./", "https://sub.localhost/",
                "https://127.0.0.1/", "https://127.1/", "https://[::1]/", "https://machine.local/",
                "https://intranet/", "https://user@example.invalid/"] {
        precondition(!dashboard.permitsLink(URL(string: url), activated: true))
    }
    dashboard.invalidate()
    precondition(dashboard.page(at: shell) == nil)
    precondition(!dashboard.permitsLink(usage, activated: true))
    let cancelled = sampleDashboard()
    cancelled.invalidate()
    precondition(cancelled.takeTicket(at: signIn) == nil)
    print("PASS one-use bootstrap, exact origin and paths, main frame, response and invalidation")
    print("PASS HTTPS link policy and inactive, scripted or local destinations denied")
}
