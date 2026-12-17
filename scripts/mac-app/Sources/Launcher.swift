import Darwin
import Foundation

// One bundled Node child per desktop session. All input travels over its
// private pipe. A handoff belongs exclusively to the current native window.
@MainActor
final class Launcher: RuntimeChild {
    let process = Process()
    private let input = Pipe()
    private let output = Pipe()

    init(contents: URL) {
        let directory = contents.appendingPathComponent("Resources/agentorg", isDirectory: true)
        process.executableURL = contents.appendingPathComponent("MacOS/node")
        process.arguments = [directory.appendingPathComponent("launch.mjs").path]
        process.currentDirectoryURL = directory
        process.environment = ["PATH": "/usr/bin:/bin"]
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
    }

    func start(_ request: LaunchRequest,
               reply: @escaping @MainActor (LauncherReply) -> Void,
               exited: @escaping @MainActor () -> Void) throws {
        let bytes = try request.line()
        // Return a write error if the child closes its input during startup.
        guard fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1) != -1
        else { throw LauncherReply.Reason.startup }
        try process.run()
        let reader = output.fileHandleForReading
        DispatchQueue.global(qos: .utility).async { [process] in
            var replies = LauncherReplies()
            var buffer = [UInt8](repeating: 0, count: 1024)
            do {
                // Consume a short ready frame immediately, even while the
                // launcher keeps stdout open for the rest of the session.
                while true {
                    let count = Darwin.read(reader.fileDescriptor, &buffer, buffer.count)
                    if count < 0 && errno == EINTR { continue }
                    // An unexpected EOF also retires the view immediately.
                    // During normal shutdown the owner ignores further replies.
                    guard count > 0 else { throw LauncherReply.Reason.startup }
                    try replies.read(Data(buffer.prefix(count))) { event in
                        DispatchQueue.main.async { reply(event) }
                    }
                }
            } catch {
                DispatchQueue.main.async { reply(.error(.startup)) }
            }
            try? reader.close()
            // Queue termination after the last frame, including pairing refusals.
            process.waitUntilExit()
            DispatchQueue.main.async { exited() }
        }
        do {
            try input.fileHandleForWriting.write(contentsOf: bytes)
        } catch {
            // The child exists. Let the supervisor close and reap it.
            reply(.error(.startup))
        }
    }

    func folders(_ request: WorkFolders.Request) throws {
        try input.fileHandleForWriting.write(contentsOf: request.line())
    }

    func closeInput() {
        try? input.fileHandleForWriting.close()
    }

    func terminate() {
        if process.isRunning { process.terminate() }
    }

    func forceStop() {
        if process.isRunning { kill(process.processIdentifier, SIGKILL) }
    }
}
