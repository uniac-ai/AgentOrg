import AppKit
import SwiftUI
import WebKit

@main @MainActor
private final class AgentOrg: NSObject, NSApplicationDelegate, NSWindowDelegate, DashboardPresenter {
    private let desktop = Desktop()
    private var window: NSWindow?
    private var chooser: NSView?
    private var chooserFrame: NSRect?
    private var dashboard: DashboardView?
    private let stopItem = NSMenuItem(title: "", action: #selector(stop), keyEquivalent: "")
    private let macItem = NSMenuItem(title: "This Mac…", action: #selector(showFolders), keyEquivalent: "")
    private weak var folderPanel: NSPanel?

    static func main() {
        let app = NSApplication.shared
        let delegate = AgentOrg()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { app.run() }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        let app = NSMenu(title: "AgentOrg")
        macItem.target = self
        macItem.isHidden = true
        app.addItem(macItem)
        stopItem.target = self
        stopItem.isHidden = true
        app.addItem(stopItem)
        app.addItem(withTitle: "Quit AgentOrg", action: #selector(NSApplication.terminate(_:)),
                    keyEquivalent: "q")
        menu.addItem(withTitle: app.title, action: nil, keyEquivalent: "").submenu = app
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        menu.addItem(withTitle: edit.title, action: nil, keyEquivalent: "").submenu = edit
        NSApp.mainMenu = menu

        let window = Chooser(desktop: desktop, icon: NSApp.applicationIconImage).makeWindow()
        desktop.presenter = self
        window.delegate = self
        chooser = window.contentView
        window.center()
        window.makeKeyAndOrderFront(nil)
        self.window = window
        NSApp.activate()
    }

    @objc private func stop() { desktop.stop() }

    @objc private func showFolders() {
        guard let window, window.attachedSheet == nil,
              let folders = desktop.folders, folders.authenticated else { return }
        folderPanel = WorkFoldersSheet.show(folders, in: window)
    }

    func load(_ page: Dashboard, connected: @escaping @MainActor (Bool) -> Void,
              failed: @escaping @MainActor () -> Void) {
        let dashboard = DashboardView(page, connected: connected, failed: failed)
        self.dashboard = dashboard
        dashboard.start()
    }

    func reveal() {
        guard let window, let dashboard else { return }
        chooserFrame = window.frame
        window.showDashboard(DashboardFrame(dashboard.view))
        window.makeFirstResponder(dashboard.view)
        stopItem.title = desktop.mode == .local ? "Stop and return to setup" : "Disconnect and return to setup"
        stopItem.isHidden = false
        macItem.isHidden = false
    }

    func dismiss() {
        macItem.isHidden = true
        if let folderPanel { folderPanel.sheetParent?.endSheet(folderPanel) }
        folderPanel = nil
        stopItem.isHidden = true
        dashboard?.close()
        dashboard = nil
        guard let window, chooserFrame != nil else { return }
        window.contentView = nil
        if window.styleMask.contains(.fullScreen) {
            window.toggleFullScreen(nil)
        } else {
            restoreChooser()
        }
    }

    func windowDidExitFullScreen(_ notification: Notification) {
        if dashboard == nil { restoreChooser() }
    }

    private func restoreChooser() {
        guard let window, let chooser, let chooserFrame else { return }
        self.chooserFrame = nil
        window.restoreLauncher(chooser, frame: chooserFrame)
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        if window?.isMiniaturized == true { window?.deminiaturize(nil) }
        window?.makeKeyAndOrderFront(nil)
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard desktop.session.child != nil else { return .terminateNow }
        desktop.quit { sender.reply(toApplicationShouldTerminate: true) }
        return .terminateLater
    }
}
