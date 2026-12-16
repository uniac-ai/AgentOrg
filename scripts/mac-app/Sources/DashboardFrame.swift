import AppKit

// Keep the same full-size window throughout setup, Local and Connect. A titled
// window supplies native buttons, keyboard shortcuts and full screen behavior.
extension NSWindow {
    static func launcher(_ chooser: NSView) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: chooser.frame.size),
                              styleMask: [.titled, .closable, .miniaturizable, .fullSizeContentView],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.title = "AgentOrg"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.titlebarSeparatorStyle = .none
        window.isMovableByWindowBackground = true
        window.contentView = chooser
        return window
    }

    func showDashboard(_ content: DashboardFrame) {
        let visible = screen?.visibleFrame ?? frame
        contentView = nil
        styleMask.insert(.resizable)
        // Let AppKit align its buttons with the sidebar controls.
        let row = NSToolbar(identifier: "Dashboard")
        row.showsBaselineSeparator = false
        toolbarStyle = .unified
        toolbar = row
        isMovableByWindowBackground = false
        contentMinSize = DashboardFrame.minimum
        var target = frameRect(forContentRect: content.frame)
        target.size.width = max(minSize.width, min(target.width, visible.width))
        target.size.height = max(minSize.height, min(target.height, visible.height))
        target.origin = NSPoint(x: visible.midX - target.width / 2, y: visible.midY - target.height / 2)
        setFrame(target.integral, display: true)
        contentView = content
    }

    func restoreLauncher(_ chooser: NSView, frame: NSRect) {
        contentView = nil
        contentMinSize = .zero
        toolbar = nil
        styleMask.remove(.resizable)
        isMovableByWindowBackground = true
        setFrame(constrainFrameRect(frame, to: screen), display: true)
        contentView = chooser
    }
}

// Keep the dashboard at the shell's two-pane minimum (SPLIT in fixed/split.ts).
// Its existing --corner inset reserves just the native buttons in the first row.
@MainActor
final class DashboardFrame: NSView {
    static let minimum = NSSize(width: 896, height: 540)
    static let corner: CGFloat = 88

    init(_ page: NSView) {
        super.init(frame: page.frame)
        page.autoresizingMask = [.width, .height]
        addSubview(page)
    }

    required init?(coder: NSCoder) { nil }

    // Only the space reserved for the window can drag it. Clicks and text
    // selection elsewhere belong to WebKit, including the sidebar switch.
    override func hitTest(_ point: NSPoint) -> NSView? {
        let local = convert(point, from: superview)
        if bounds.contains(local), local.x < Self.corner,
           local.y >= bounds.maxY - safeAreaInsets.top { return self }
        return super.hitTest(point)
    }

    override func mouseDown(with event: NSEvent) {
        window?.performDrag(with: event)
    }
}
