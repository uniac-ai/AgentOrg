import AppKit

// No display, browser, network or helper. Exercise the same window and native
// controls used by the app with a plain content view in place of WebKit.
@MainActor
func checkDashboardFrame() {
    NSApplication.shared.setActivationPolicy(.prohibited)
    let chooser = NSView(frame: NSRect(x: 0, y: 0, width: 498, height: 472))
    let window = NSWindow.launcher(chooser)
    defer { window.close() }
    let initial = window.frame
    let page = NSView(frame: NSRect(x: 0, y: 0, width: 800, height: 400))
    let content = DashboardFrame(page)
    window.showDashboard(content)
    let buttons: [NSWindow.ButtonType] = [.closeButton, .miniaturizeButton, .zoomButton]
    precondition(window.contentMinSize == NSSize(width: 896, height: 540))
    precondition(window.frame.size == window.contentMinSize && page.frame.size == window.frame.size)
    for width in [1120, 896, 1120] {
        let size = NSSize(width: width, height: 560)
        window.setContentSize(size)
        content.layoutSubtreeIfNeeded()
        precondition(!window.isVisible && window.styleMask.contains(.resizable))
        precondition(window.titleVisibility == .hidden && window.titlebarAppearsTransparent)
        precondition(window.titlebarSeparatorStyle == .none && window.frame.size == size)
        precondition(content.frame.size == size && page.window === window)

        guard let frame = content.superview else { preconditionFailure("Missing window frame") }
        let top = content.safeAreaInsets.top
        precondition(top > 0)
        var previous: CGFloat = 0
        for kind in buttons {
            guard let button = window.standardWindowButton(kind) else {
                preconditionFailure("Missing native window control")
            }
            let rect = button.convert(button.bounds, to: nil)
            precondition(button.isEnabled && !button.isHiddenOrHasHiddenAncestor)
            precondition(rect.minX >= previous && rect.maxX <= DashboardFrame.corner)
            precondition(rect.minY >= size.height - top && rect.maxY <= size.height)
            // Start at the common ancestor so an overlapping title bar or
            // content view cannot intercept clicks on an enabled button.
            let center = NSPoint(x: rect.midX, y: rect.midY)
            precondition(frame.hitTest(center) === button)
            previous = rect.maxX
        }
        precondition(page.frame == content.bounds)
        // A drag at the corner must not take the list toggle or the page below it.
        let left = NSPoint(x: 6, y: size.height - top / 2)
        let toggle = NSPoint(x: DashboardFrame.corner + 26, y: left.y)
        precondition(frame.hitTest(left) === content)
        precondition(frame.hitTest(toggle) === page)
        precondition(frame.hitTest(NSPoint(x: 6, y: 80)) === page)
    }
    window.restoreLauncher(chooser, frame: initial)
    precondition(window.contentView === chooser && window.frame.size == initial.size)
    precondition(!window.isVisible && !window.styleMask.contains(.resizable) && window.toolbar == nil)
    print("PASS integrated window controls, desktop minimum, drag region and restoration")
}
