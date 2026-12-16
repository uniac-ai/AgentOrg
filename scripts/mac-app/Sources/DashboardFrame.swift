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
        let requested = frameRect(forContentRect: content.frame).size
        setFrame(DashboardFrame.fitted(requested, in: visible, minimum: minSize), display: true)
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

    // Rounding the whole rect outwards adds a point when the centered origin is a half point.
    static func fitted(_ requested: NSSize, in visible: NSRect, minimum: NSSize) -> NSRect {
        let area = NSIntegralRectWithOptions(visible, .alignAllEdgesInward)
        let width = max(minimum.width, min(requested.width, area.width))
        let height = max(minimum.height, min(requested.height, area.height))
        // Keep the window controls reachable even when the desktop is smaller than the minimum.
        let x = max(area.minX, (area.midX - width / 2).rounded())
        let y = min(area.maxY - height, (area.midY - height / 2).rounded())
        return NSRect(x: x, y: y, width: width, height: height)
    }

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
