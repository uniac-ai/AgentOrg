import AppKit

// No display, browser, network or helper. Exercise the same window and native
// controls used by the app with a plain content view in place of WebKit.
@MainActor
func checkDashboardFrame() {
    let minimum = NSSize(width: 896, height: 540)
    let standard = NSSize(width: 1120, height: 760)
    func checkFit(_ request: NSSize, _ visible: NSRect, _ expected: NSRect) {
        let actual = DashboardFrame.fitted(request, in: visible, minimum: minimum)
        precondition(actual == expected, "Dashboard fit \(actual), expected \(expected) in \(visible)")
    }
    checkFit(NSSize(width: 800, height: 400), NSRect(x: -1471, y: -989, width: 1441, height: 901),
             NSRect(x: -1199, y: -809, width: 896, height: 540))
    checkFit(standard, NSRect(x: 0, y: 0, width: 1441, height: 901),
             NSRect(x: 161, y: 71, width: 1120, height: 760))
    let smaller = NSRect(x: -1001, y: -651, width: 1001, height: 651)
    checkFit(standard, smaller, smaller)
    checkFit(standard, NSRect(x: 0.25, y: 0.5, width: 1001.5, height: 640.75),
             NSRect(x: 1, y: 1, width: 1000, height: 640))
    checkFit(standard, NSRect(x: -801, y: -501, width: 801, height: 501),
             NSRect(x: -801, y: -540, width: 896, height: 540))

    NSApplication.shared.setActivationPolicy(.prohibited)
    let chooser = NSView(frame: NSRect(x: 0, y: 0, width: 498, height: 472))
    let window = NSWindow.launcher(chooser)
    defer { window.close() }
    let initial = window.frame
    let page = NSView(frame: NSRect(x: 0, y: 0, width: 800, height: 400))
    let content = DashboardFrame(page)
    window.showDashboard(content)
    let buttons: [NSWindow.ButtonType] = [.closeButton, .miniaturizeButton, .zoomButton]
    precondition(window.contentMinSize == minimum,
                 "Content minimum \(window.contentMinSize), expected \(minimum)")
    precondition(window.frame.size == window.contentMinSize,
                 "Window \(window.frame.size), content minimum \(window.contentMinSize), frame minimum \(window.minSize)")
    precondition(page.frame.size == window.frame.size,
                 "Page \(page.frame.size), content \(content.frame.size), window \(window.frame.size)")
    var missedHits: [String] = []
    for width in [1120, 896, 1120] {
        let size = NSSize(width: width, height: 560)
        window.setContentSize(size)
        content.layoutSubtreeIfNeeded()
        precondition(!window.isVisible && window.styleMask.contains(.resizable),
                     "Expected an unshown resizable dashboard at \(size)")
        precondition(window.titleVisibility == .hidden && window.titlebarAppearsTransparent,
                     "Expected a hidden title and transparent title bar at \(size)")
        precondition(window.toolbar == nil, "A toolbar would cover the page")
        precondition(window.titlebarSeparatorStyle == .none, "Unexpected title bar separator at \(size)")
        precondition(window.frame.size == size, "Window \(window.frame.size), expected \(size)")
        precondition(content.frame.size == size && page.window === window,
                     "Dashboard \(content.frame.size), expected \(size) in the same window")

        guard let frame = content.superview else { preconditionFailure("Missing window frame") }
        let top = content.safeAreaInsets.top
        precondition(top > 0, "Expected a top inset at \(size), got \(top)")
        func checkHit(_ root: NSView, _ point: NSPoint, _ expected: NSView, _ label: String) {
            let hit = root.hitTest(point)
            if hit === expected { return }
            let kind = hit.map { String(describing: type(of: $0)) } ?? "none"
            let target = expected.convert(expected.bounds, to: nil)
            missedHits.append("\(label) at \(point) hit \(kind), target \(target), window \(size), top \(top)")
        }
        var previous: CGFloat = 0
        for kind in buttons {
            guard let button = window.standardWindowButton(kind) else {
                preconditionFailure("Missing native window control \(kind) at \(size)")
            }
            let rect = button.convert(button.bounds, to: nil)
            precondition(button.isEnabled && !button.isHiddenOrHasHiddenAncestor,
                         "Inactive window control \(kind) at \(rect) in \(size)")
            precondition(rect.minX >= previous && rect.maxX <= DashboardFrame.corner,
                         "Control \(rect) outside \(previous)...\(DashboardFrame.corner) at \(size)")
            precondition(rect.minY >= size.height - top && rect.maxY <= size.height,
                         "Control \(rect) outside the top \(top) points at \(size)")
            // Start at the common ancestor so an overlapping title bar or
            // content view cannot intercept clicks on an enabled button.
            checkHit(frame, NSPoint(x: rect.midX, y: rect.midY), button, "Window control \(kind)")
            previous = rect.maxX
        }
        precondition(page.frame == content.bounds, "Page \(page.frame), expected \(content.bounds)")
        // AppKit may reserve the outer edge for resizing. Check our routing there
        // directly, then test the actual gap between the controls and the page.
        let y = size.height - top / 2
        checkHit(content, NSPoint(x: 6, y: y), content, "Left drag region")
        precondition(previous < DashboardFrame.corner,
                     "No drag space after \(previous) within \(DashboardFrame.corner) points")
        let gap = NSPoint(x: (previous + DashboardFrame.corner) / 2, y: y)
        checkHit(frame, gap, content, "Drag region after controls")
        // The 32-point list and Search buttons start ten points below the top.
        for inset: CGFloat in [11, 26, 41] {
            let y = size.height - inset
            checkHit(frame, NSPoint(x: DashboardFrame.corner + 26, y: y), page, "List toggle")
            checkHit(frame, NSPoint(x: 300 - 26, y: y), page, "Search")
        }
        checkHit(frame, NSPoint(x: 20, y: 80), page, "Page below controls")
    }
    precondition(missedHits.isEmpty, missedHits.joined(separator: "\n"))
    window.restoreLauncher(chooser, frame: initial)
    precondition(window.contentView === chooser, "Missing restored chooser")
    precondition(window.frame.size == initial.size, "Chooser \(window.frame.size), expected \(initial.size)")
    precondition(!window.isVisible && !window.styleMask.contains(.resizable) && window.toolbar == nil,
                 "Expected an unshown fixed-size chooser without a dashboard toolbar")
    print("PASS integrated window controls, desktop minimum, drag region and restoration")
}
