import SwiftUI

struct WorkFoldersSheet: View {
    let folders: WorkFolders
    let done: () -> Void

    @MainActor
    static func show(_ folders: WorkFolders, in window: NSWindow) -> NSPanel {
        let panel = NSPanel(contentRect: .zero, styleMask: [.titled, .fullSizeContentView],
                            backing: .buffered, defer: false)
        let view = NSHostingView(rootView: WorkFoldersSheet(folders: folders) { [weak panel] in
            guard let panel else { return }
            panel.sheetParent?.endSheet(panel)
        })
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.setContentSize(view.fittingSize)
        panel.contentView = view
        window.beginSheet(panel)
        return panel
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(folders.title).font(.title2.bold()).accessibilityAddTraits(.isHeader)
                    .fixedSize(horizontal: false, vertical: true)
                Text("Coordinator · \(folders.owner)").foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            switch folders.state {
            case nil:
                ProgressView().controlSize(.small)
            case .unpaired:
                Text("This pairing doesn’t include computer access.")
            case .unavailable:
                LabeledContent("Agent work folders", value: "Unavailable")
            case .off, .on:
                HStack {
                    Text("Agent work folders")
                    Spacer()
                    if !folders.canChange { ProgressView().controlSize(.small) }
                    Toggle("Agent work folders", isOn: Binding(
                        get: { folders.state == .on }, set: folders.setEnabled
                    ))
                    .labelsHidden()
                    .toggleStyle(.switch)
                    .disabled(!folders.canChange)
                }
                .padding(12)
                .background(.background, in: RoundedRectangle(cornerRadius: 10))
                Text("Allow agents on this coordinator to use their own work folders on this Mac. Each agent still needs access to its tools.")
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Spacer()
                Button("Done", action: done)
                    .keyboardShortcut(.defaultAction)
                    .controlSize(.large)
            }
        }
        .padding(24)
        .frame(width: 370)
        .onChange(of: folders.authenticated) { if !folders.authenticated { done() } }
    }
}
