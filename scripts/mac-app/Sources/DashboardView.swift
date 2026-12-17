import WebKit

// One ephemeral web view per launcher. All application traffic stays on the
// matched local gateway, including when it fronts a remote coordinator.
@MainActor
final class DashboardView: NSObject, WKNavigationDelegate, WKUIDelegate {
    let view: WKWebView
    private let dashboard: Dashboard
    private var connected: (@MainActor (Bool) -> Void)?
    private var authenticated = false
    private var failed: (@MainActor () -> Void)?
    private var response: Dashboard.Page?
    private var committed: WKNavigation?
    private var picker: NSOpenPanel?

    init(_ dashboard: Dashboard, connected: @escaping @MainActor (Bool) -> Void,
         failed: @escaping @MainActor () -> Void) {
        self.dashboard = dashboard
        self.connected = connected
        self.failed = failed
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        view = WKWebView(frame: CGRect(x: 0, y: 0, width: 1120, height: 760), configuration: config)
        super.init()
        view.allowsLinkPreview = false
        view.navigationDelegate = self
        view.uiDelegate = self
    }

    func start() {
        let request = URLRequest(url: dashboard.bootstrap, cachePolicy: .reloadIgnoringLocalCacheData)
        if view.load(request) == nil { failed?() }
    }

    func close() {
        connected = nil
        authenticated = false
        failed = nil
        committed = nil
        picker?.cancel(nil)
        picker = nil
        view.navigationDelegate = nil
        view.uiDelegate = nil
        view.stopLoading()
    }

    private func fromShell(_ frame: WKFrameInfo) -> Bool {
        let origin = frame.securityOrigin
        return authenticated && failed != nil && committed != nil && response == .shell &&
            dashboard.page(at: view.url) == .shell && frame.isMainFrame && frame.webView === view &&
            origin.protocol == "http" && origin.host == "127.0.0.1" && origin.port == dashboard.port
    }

    func webView(_ webView: WKWebView,
                 decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        let request = action.request
        if let url = request.url, !action.shouldPerformDownload, request.httpMethod == "GET",
           action.targetFrame?.isMainFrame != false, fromShell(action.sourceFrame),
           dashboard.permitsLink(url, activated: action.navigationType == .linkActivated) {
            NSWorkspace.shared.open(url)
            return .cancel
        }
        return dashboard.allows(request.url, main: action.targetFrame?.isMainFrame == true,
                                method: request.httpMethod, download: action.shouldPerformDownload)
            ? .allow : .cancel
    }

    func webView(_ webView: WKWebView,
                 decidePolicyFor reply: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        guard reply.isForMainFrame else { return .cancel }
        guard reply.canShowMIMEType, let http = reply.response as? HTTPURLResponse,
              http.value(forHTTPHeaderField: "Content-Disposition") == nil,
              let page = dashboard.html(http.url, status: http.statusCode, mime: http.mimeType)
        else {
            failed?()
            return .cancel
        }
        response = page
        return .allow
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        if authenticated {
            authenticated = false
            connected?(false)
        }
        picker?.cancel(nil)
        committed = nil
        response = nil
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        guard let response, response == dashboard.page(at: webView.url) else {
            failed?()
            return
        }
        committed = navigation
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let navigation, committed === navigation, let response,
              response == dashboard.page(at: webView.url) else {
            failed?()
            return
        }
        switch response {
        case .signIn:
            guard let ticket = dashboard.takeTicket(at: webView.url) else {
                failed?()
                return
            }
            // The root navigation may invalidate this call before it returns.
            // Only the authenticated root can complete the pending start.
            webView.callAsyncJavaScript("return await window.agentorgSignIn(ticket)",
                                        arguments: ["ticket": ticket], in: nil, in: .page) {
                [weak self] result in
                guard let self, self.committed === navigation else { return }
                if case .success(let value) = result, value as? Bool != true { self.failed?() }
            }
        case .shell:
            waitForShell(navigation)
        }
    }

    // An isolated observer waits for the next marker transition, including
    // removal and replacement in one turn. No page-to-native API is installed.
    private static let transition = #"""
    document.documentElement.style.setProperty("--corner", corner);
    // data-window-controls indicates that the embedded window supplies native buttons.
    document.documentElement.dataset.windowControls ??= "";
    const find = () => document.querySelector('[data-shell][data-shell-ready="true"]');
    const shell = find();
    if (Boolean(shell) !== connected) return Boolean(shell);
    return await new Promise(resolve => {
        const observer = new MutationObserver(records => {
            const changed = connected && records.some(record =>
                (record.target === shell && record.type === "attributes" && record.oldValue === "true") ||
                Array.from(record.removedNodes).some(node => node.contains(shell)));
            if (!changed && find() === shell) return;
            observer.disconnect();
            resolve(!connected);
        });
        observer.observe(document, {subtree: true, childList: true,
            attributeFilter: ["data-shell-ready"], attributeOldValue: true});
    });
    """#

    private func waitForShell(_ navigation: WKNavigation) {
        guard committed === navigation, dashboard.page(at: view.url) == .shell else { return }
        let state: [String: Any] = ["connected": authenticated, "corner": "\(Int(DashboardFrame.corner))px"]
        view.callAsyncJavaScript(Self.transition, arguments: state,
                                 in: nil, in: .defaultClient) { [weak self] result in
            guard let self, self.committed === navigation,
                  self.dashboard.page(at: self.view.url) == .shell else { return }
            guard case .success(let value) = result, let current = value as? Bool,
                  current != self.authenticated else {
                self.failed?()
                return
            }
            self.authenticated = current
            if !current { self.picker?.cancel(nil) }
            self.connected?(current)
            self.waitForShell(navigation)
        }
    }

    func webView(_ webView: WKWebView, didReceiveServerRedirectForProvisionalNavigation navigation: WKNavigation!) {
        failed?()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
                 withError error: Error) {
        failed?()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        failed?()
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { failed?() }

    func webView(_ webView: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin,
                 initiatedBy frame: WKFrameInfo, type: WKMediaCaptureType) async -> WKPermissionDecision {
        .deny
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo) async -> [URL]? {
        guard fromShell(frame), !parameters.allowsDirectories,
              picker == nil, let window = view.window,
              let document = committed else { return nil }
        let panel = NSOpenPanel()
        picker = panel
        defer { picker = nil }
        // Files and Browser accept ordinary uploads. Chat filters its own pictures.
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.canCreateDirectories = false
        panel.treatsFilePackagesAsDirectories = true
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        guard await panel.beginSheetModal(for: window) == .OK,
              document === committed, fromShell(frame) else { return nil }
        return panel.urls
    }
}
