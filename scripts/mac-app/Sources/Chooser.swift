import SwiftUI

struct Chooser: View {
    @Bindable var desktop: Desktop
    let icon: NSImage
    @Environment(\.colorScheme) private var scheme

    func makeWindow() -> NSWindow {
        let view = NSHostingView(rootView: self)
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: view.fittingSize),
                              styleMask: [.titled, .closable, .miniaturizable, .fullSizeContentView],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.title = "AgentOrg"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isMovableByWindowBackground = true
        window.contentView = view
        return window
    }

    private var dark: Bool { scheme == .dark }
    private var accent: Color {
        dark ? Color(red: 0.58, green: 0.84, blue: 0.73) : Color(red: 0.14, green: 0.37, blue: 0.31)
    }
    private var wash: Color {
        dark ? Color(red: 0.16, green: 0.24, blue: 0.21) : Color(red: 0.92, green: 0.96, blue: 0.94)
    }

    var body: some View {
        VStack(spacing: 8) {
            switch desktop.session.phase {
            case .idle, .failed:
                if desktop.pairing { connect } else { choose }
                if let message = desktop.message {
                    Text(message).font(.callout).foregroundStyle(.red)
                }
                Spacer(minLength: 0)
                controls
            case .starting, .stopping:
                Spacer()
                ProgressView().controlSize(.small).padding(.bottom, 8)
                if desktop.session.phase == .stopping {
                    Text("Stopping AgentOrg…")
                } else {
                    Text(desktop.mode == .local ? "Starting AgentOrg…" : "Connecting this Mac…")
                    Button("Cancel", action: desktop.stop)
                        .keyboardShortcut(.cancelAction).padding(.top, 12)
                }
                Spacer()
            case .running:
                running
            }
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, 34).padding(.top, 38).padding(.bottom, 30)
        .frame(width: 498, height: 472)
        .background(dark ? Color(white: 0.15) : Color(white: 0.98))
        .tint(accent)
        .ignoresSafeArea()
    }

    private func heading(_ title: String, _ detail: String) -> some View {
        VStack(spacing: 7) {
            Text(title).font(.system(size: 24, weight: .semibold)).tracking(-0.6)
                .accessibilityAddTraits(.isHeader)
            Text(detail).foregroundStyle(.secondary)
        }
    }

    private var choose: some View {
        Group {
            Image(nsImage: icon)
                .resizable().frame(width: 62, height: 62).padding(.bottom, 7)
                .accessibilityHidden(true)
            heading("Welcome to AgentOrg", "Where should your agents and chats live?")
            VStack(spacing: 10) {
                choice(.local, "laptopcomputer", "Run on this Mac",
                       "Start a local coordinator and run your agents here.")
                choice(.connect, "server.rack", "Connect to an existing coordinator",
                       "Run agents on this Mac while keeping their chats on another coordinator.")
            }
            .padding(.top, 15)
        }
    }

    private func choice(_ mode: Desktop.Mode, _ symbol: String, _ title: String,
                        _ detail: String) -> some View {
        let selected = desktop.mode == mode
        let border = RoundedRectangle(cornerRadius: 13, style: .continuous)
        return Button {
            desktop.mode = mode
            desktop.message = nil
        } label: {
            HStack(spacing: 16) {
                Image(systemName: symbol).font(.system(size: 22)).frame(width: 26)
                    .foregroundStyle(selected ? accent : Color.secondary)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(title).font(.system(size: 14, weight: .semibold))
                    Text(detail).foregroundStyle(.secondary).lineSpacing(1)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: selected ? "circle.inset.filled" : "circle")
                    .font(.system(size: 17)).foregroundStyle(selected ? accent : Color.secondary)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, 18).frame(minHeight: 84)
            .background(selected ? wash : Color(white: dark ? 0.19 : 1), in: border)
            .overlay(border.strokeBorder(selected ? accent : Color.primary.opacity(0.14),
                                         lineWidth: selected ? 1.5 : 1))
            .contentShape(border)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func badge(_ symbol: String) -> some View {
        Image(systemName: symbol).font(.system(size: 23, weight: .medium))
            .foregroundStyle(accent).frame(width: 52, height: 52)
            .background(wash, in: RoundedRectangle(cornerRadius: 16))
            .padding(.top, 6).padding(.bottom, 10).accessibilityHidden(true)
    }

    private var connect: some View {
        Group {
            badge("link")
            heading("Connect this Mac", "Use the pairing details from your coordinator.")
            VStack(alignment: .leading, spacing: 9) {
                Text("Coordinator address").fontWeight(.medium)
                TextField("https://coordinator.example", text: $desktop.address)
                    .accessibilityLabel("Coordinator address")
                    .autocorrectionDisabled()
                Text("One-time pairing code").fontWeight(.medium)
                SecureField(desktop.remembered == desktop.address ? "Leave blank to reconnect" :
                                "Enter a pairing code", text: $desktop.code)
                    .accessibilityLabel("One-time pairing code")
                Text("A desktop pairing gives this Mac owner access and lets it run agents for the coordinator.")
                    .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            .controlSize(.large)
            .textFieldStyle(.roundedBorder)
            .multilineTextAlignment(.leading)
            .padding(.top, 15)
        }
    }

    private var controls: some View {
        HStack {
            if desktop.pairing {
                Button("Back", action: desktop.back).keyboardShortcut(.cancelAction)
            } else {
                Button("Quit") { NSApp.terminate(nil) }.keyboardShortcut(.cancelAction)
            }
            Spacer()
            primary(desktop.pairing ? desktop.connectTitle : "Continue", action: desktop.start)
                .disabled(desktop.pairing && !desktop.canConnect)
        }
        .controlSize(.large)
    }

    private var running: some View {
        VStack(spacing: 8) {
            Spacer()
            badge("checkmark")
            if desktop.mode == .local {
                heading("Running on this Mac", "The local coordinator and this Mac are ready for AgentOrg.")
            } else {
                heading("Connected", "This Mac is ready to run agents for the existing coordinator.")
                Text(desktop.address).lineLimit(1).truncationMode(.middle).foregroundStyle(.secondary)
            }
            primary(desktop.opening ? "Opening…" : "Open AgentOrg", action: desktop.reopen)
                .disabled(desktop.opening)
                .padding(.top, 16)
            Spacer()
            Button(desktop.mode == .local ? "Stop and return to setup" : "Disconnect and return to setup",
                   action: desktop.stop)
        }
        .controlSize(.large)
    }

    private func primary(_ title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title).frame(minWidth: 94)
        }
        .buttonStyle(.borderedProminent)
        .keyboardShortcut(.defaultAction)
    }
}
