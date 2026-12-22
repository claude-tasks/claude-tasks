import Network
import UIKit
import WebKit

/// The board: the Mac's page in a web view. The page talks to the Mac itself, over the
/// network (ui/app.js, REMOTE); it calls this app only for what the phone does on its
/// own, through the `ctPhone` handler: the microphone, Settings, links, pairing again.
///
/// The Mac may be reachable several ways (Pairing.origins: Tailscale, the .local name, the
/// home Wi-Fi address). The app asks them all at once, opens the board at the first one
/// in its order that answers, and remembers it for next time. When the network drops or
/// the Mac stops answering, "Can't reach the Mac" covers the board, and the app keeps
/// looking by itself until the Mac answers again.
final class BoardController: UIViewController, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    private let pairing: Pairing
    private var web: WKWebView!
    private let cover = CoverView()
    private var current: Origin?     // where the page is, or is being loaded from
    private var loaded = false
    private var loading = false
    private var voiceBox: AnyObject?
    private var listening = false
    private var keepAwake = false    // Settings, "Keep the screen on" (the page says, phoneSettings)
    private var pendingGo: String?   // a quick action from the icon, until the page is there

    // staying connected
    private var probe: Probe?        // looking for the Mac at every address
    private var checking: Probe?     // is the Mac still where the page is?
    private var confirming: Probe?   // after a 403: is it the Mac, with another key?
    private var misses = 0           // checks in a row that it was not
    private let monitor = NWPathMonitor()
    private var network: String?     // the phone's network as last seen ("none" without one)
    private var timer: Timer?
    private var ticks = 0
    private var offlineSince: Date?

    init(pairing: Pairing) {
        self.pairing = pairing
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Theme.bg

        let cfg = WKWebViewConfiguration()
        let ucc = WKUserContentController()
        ucc.add(WeakHandler(self), name: "ctPhone")
        cfg.userContentController = ucc
        cfg.websiteDataStore = .default()
        cfg.suppressesIncrementalRendering = true
        web = WKWebView(frame: view.bounds, configuration: cfg)
        web.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        web.isOpaque = false
        web.backgroundColor = Theme.bg
        web.scrollView.backgroundColor = Theme.bg
        web.scrollView.contentInsetAdjustmentBehavior = .never   // the page places itself around the notch
        web.scrollView.bounces = false
        web.allowsLinkPreview = false
        web.allowsBackForwardNavigationGestures = false
        web.navigationDelegate = self
        web.uiDelegate = self
        if #available(iOS 16.4, *) { web.isInspectable = true }   // Safari on the Mac can look inside
        view.addSubview(web)

        cover.frame = view.bounds
        cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        cover.onRetry = { [weak self] in self?.retry() }
        cover.onScan = { [weak self] in self?.rootController?.scanAgain() }
        view.addSubview(cover)

        monitor.pathUpdateHandler = { [weak self] p in self?.networkChanged(p) }
        monitor.start(queue: .main)
        if UIApplication.shared.applicationState != .background { startTimer() }
        connect()
    }

    /// Leaving for the scanner: nothing of this board keeps running.
    override func willMove(toParent parent: UIViewController?) {
        super.willMove(toParent: parent)
        guard parent == nil else { return }
        stopTimer()
        UIApplication.shared.isIdleTimerDisabled = false
        monitor.cancel()
        probe?.cancel()
        probe = nil
        checking?.cancel()
        checking = nil
        confirming?.cancel()
        confirming = nil
        voiceStop()
    }

    // ----- finding the Mac -----

    /// Asks every paired address at once who it is (Identify: no key leaves the phone),
    /// then opens the board at the best one that proved to be the paired Mac; when the board
    /// is already open there, only wakes the page. Quiet: no spinner over the board or over
    /// a message while it looks.
    private func connect(quiet: Bool = false) {
        guard probe == nil, !loading else { return }
        if !quiet { cover.show(.loading) }
        let list = pairing.ordered(first: current ?? Pairing.lastWorking)
        let trusted = Pairing.trusted
        let p = Probe(key: pairing.key)
        probe = p
        p.run(list.map { $0.base }, kinds: list.map { $0.kind }, trusted: list.map { trusted.contains($0) }) { [weak self] i, said in
            guard let self = self else { return }
            self.probe = nil
            let names = Reach.confirmed(said, kinds: list.map { $0.kind }).map { list[$0] }
            if !names.isEmpty { Pairing.trusted = trusted.union(names) }
            if let i = i {
                if self.loaded, list[i] == self.current, self.cover.state != .badKey { self.reachable() } else { self.load(list[i]) }
                return
            }
            // the Mac answered, with a proof for another key: the key was renewed on the Mac
            if zip(list, said).contains(where: { $0.kind != .tailnetName && $1 == .otherKey }) { self.badKey(); return }
            self.unreachable()
        }
    }

    private func load(_ o: Origin) {
        guard let url = o.page(key: pairing.key) else { return }
        current = o
        loading = true
        loaded = false
        misses = 0
        cover.show(.loading)
        web.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8))
    }

    private func retry() {
        probe?.cancel()
        probe = nil
        connect()
    }

    private func reachable() {
        offlineSince = nil
        misses = 0
        if cover.state == .offline { cover.hide() }
        web.evaluateJavaScript("window.ctWake && window.ctWake()")
    }

    /// Over the board if it is open: the page stays underneath and comes back as it was.
    private func unreachable() {
        if offlineSince == nil { offlineSince = Date() }
        if cover.state != .badKey { cover.show(.offline) }
    }

    /// The Mac itself said that this phone's key is not its key.
    private func badKey() {
        loading = false
        loaded = false
        cover.show(.badKey)
    }

    /// The page answered 403 with the Mac's own header: ask that address who it is. Only
    /// when it proves to be Claude Tasks with another key is the key bad; anything else
    /// (no answer, a proxy) is "Can't reach the Mac", and the app keeps looking.
    private func confirmBadKey(_ o: Origin) {
        confirming?.cancel()
        let p = Probe(key: pairing.key)
        confirming = p
        p.run([o.base], kinds: [o.kind], trusted: [true]) { [weak self] _, said in
            guard let self = self else { return }
            self.confirming = nil
            if said.first == .otherKey { self.badKey() } else { self.unreachable() }
        }
    }

    /// While the board is open: does the Mac still answer where the page is? Two misses in
    /// a row and the app looks at every address again.
    private func check() {
        guard loaded, let c = current, checking == nil, probe == nil else { return }
        let p = Probe(key: pairing.key)
        checking = p
        p.run([c.base], kinds: [c.kind], trusted: [true]) { [weak self] i, _ in
            guard let self = self else { return }
            self.checking = nil
            if i != nil {
                self.misses = 0
                if self.cover.state == .offline { self.reachable() }
                return
            }
            self.misses += 1
            if self.misses >= 2 { self.misses = 0; self.connect(quiet: true) }
        }
    }

    /// The phone joined or left a network (Wi-Fi, cellular, Tailscale's VPN).
    private func networkChanged(_ p: NWPath) {
        let now = p.status == .satisfied ? p.availableInterfaces.map { $0.name }.sorted().joined(separator: ",") : "none"
        let before = network
        network = now
        guard let was = before, was != now, UIApplication.shared.applicationState == .active else { return }
        if now == "none" {
            // a handover between two networks takes a moment; no network for 2 seconds is news
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
                guard let self = self, self.network == "none" else { return }
                self.unreachable()
            }
        } else {
            // the new network may lead to the Mac another way
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in self?.connect(quiet: true) }
        }
    }

    private func startTimer() {
        guard timer == nil else { return }
        let t = Timer(timeInterval: 5, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(t, forMode: .common)
        timer = t
    }

    private func stopTimer() {
        timer?.invalidate()
        timer = nil
    }

    private func tick() {
        ticks += 1
        switch cover.state {
        case .offline:
            // keep looking by itself: every 5 seconds for a minute, then every 20
            let long = Date().timeIntervalSince(offlineSince ?? Date()) > 60
            if !long || ticks % 4 == 0 { connect(quiet: true) }
        case .hidden:
            if ticks % 3 == 0 { check() }   // every 15 seconds
        case .badKey:
            // asking costs nothing and sends no key: if it was another Mac at an old address,
            // the board comes back by itself (every 20 seconds)
            if ticks % 4 == 0 { connect(quiet: true) }
        default: break
        }
    }

    // ----- the app comes and goes -----

    func becameActive() {
        startTimer()
        applyAwake()
        // WebKit may have stopped the page while the app was away and left a blank view
        if loaded && web.url == nil { loaded = false }
        // the network may have changed meanwhile (e.g. left home): ask every address again;
        // when the page's own still answers, this only wakes the page
        connect(quiet: loaded || cover.state == .offline || cover.state == .badKey)
    }

    func willResignActive() {
        stopTimer()
        UIApplication.shared.isIdleTimerDisabled = false
        // a press cannot outlast the app: keep the words in the box, unsent
        web.evaluateJavaScript("window.ctVoiceOff && window.ctVoiceOff()")
    }

    // ----- navigation -----

    /// The board is only what the Mac answers with 2xx. Anything else in the main frame
    /// (Tailscale serve's 502 while the Mac app is off, a captive portal, an error page) is
    /// "Can't reach the Mac", and the app keeps looking; the Mac's own 403 (it carries the
    /// X-CT-App header) may mean a new key, which a fresh question to that address decides.
    func webView(_ w: WKWebView, decidePolicyFor r: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard r.isForMainFrame, let h = r.response as? HTTPURLResponse, let verdict = BoardRules.mainFrame(h) else {
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
        loading = false
        loaded = false
        switch verdict {
        case .askAgain: if let c = current { confirmBadKey(c) } else { unreachable() }
        case .unreachable: unreachable()
        }
    }

    // the Mac's page stays here, links to the web open in Safari, nothing else loads
    func webView(_ w: WKWebView, decidePolicyFor a: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let main = a.targetFrame?.isMainFrame ?? true
        switch pairing.navigation(to: a.request.url, mainFrame: main) {
        case .allow: decisionHandler(.allow)
        case .cancel: decisionHandler(.cancel)
        case .openOutside where main && loading:
            // while the board loads, a way out of the Mac is a redirect (a captive portal's):
            // not the board, and not for Safari either
            decisionHandler(.cancel)
            loading = false
            loaded = false
            unreachable()
        case .openOutside:
            decisionHandler(.cancel)
            if let u = a.request.url { UIApplication.shared.open(u) }
        }
    }

    func webView(_ w: WKWebView, createWebViewWith c: WKWebViewConfiguration, for a: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let u = a.request.url, pairing.navigation(to: u, mainFrame: true) == .openOutside { UIApplication.shared.open(u) }
        return nil
    }

    func webView(_ w: WKWebView, didFinish n: WKNavigation!) {
        loading = false
        loaded = true
        offlineSince = nil
        misses = 0
        cover.hide()
        if let c = current { Pairing.lastWorking = c }
        if let v = pendingGo { pendingGo = nil; go(v) }
    }

    // ----- what the phone adds to the page -----

    /// A quick action from the app's icon: the archive or the work log. The page draws its
    /// header only when the Mac's first answer is in, so the page is asked a few times.
    func go(_ v: String) {
        guard ["archive", "timeline"].contains(v) else { return }
        guard loaded else { pendingGo = v; return }
        web.evaluateJavaScript("(function g(n){if(window.ct&&window.ct.go&&document.getElementById('head'))window.ct.go('\(v)');" +
                               "else if(n>0)setTimeout(function(){g(n-1)},250)})(40)")
    }

    private func applyAwake() {
        UIApplication.shared.isIdleTimerDisabled = keepAwake && UIApplication.shared.applicationState == .active
    }

    func webView(_ w: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError e: Error) { failed(e) }
    func webView(_ w: WKWebView, didFail n: WKNavigation!, withError e: Error) { failed(e) }

    private func failed(_ e: Error) {
        let ns = e as NSError
        if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled { return }
        if ns.domain == "WebKitErrorDomain" && ns.code == 102 { return }   // our own cancel (403, a link)
        loading = false
        loaded = false
        unreachable()   // the timer keeps looking
    }

    /// WebKit's page process ended (memory, a crash): the view is blank, load the board again.
    func webViewWebContentProcessDidTerminate(_ w: WKWebView) {
        voiceStop()
        listening = false
        loaded = false
        loading = false
        if let c = current { load(c) } else { connect() }
    }

    // ----- what the page asks of the phone -----

    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        // only the Mac's own page, never a frame inside it or a page from anywhere else
        let o = m.frameInfo.securityOrigin
        guard m.frameInfo.isMainFrame, pairing.isMac(scheme: o.protocol, host: o.host, webKitPort: o.port),
              let d = m.body as? [String: Any], let action = d["action"] as? String else { return }
        switch action {
        case "voiceStart": voiceStart()
        case "voiceStop": voiceStop()
        case "micSettings":
            if let u = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(u) }
        case "openURL":
            if let s = d["url"] as? String, let u = URL(string: s), ["http", "https", "mailto"].contains(u.scheme?.lowercased() ?? "") {
                UIApplication.shared.open(u)
            }
        case "scanAgain": rootController?.scanAgain()
        case "haptic":
            // a session started waiting, failed or finished: the page decides, the phone buzzes
            let g = UINotificationFeedbackGenerator()
            switch d["kind"] as? String {
            case "wait": g.notificationOccurred(.warning)
            case "error": g.notificationOccurred(.error)
            case "done": g.notificationOccurred(.success)
            default: break
            }
        case "phoneSettings":
            keepAwake = d["awake"] as? Bool ?? false
            applyAwake()
            // the text size, as Safari's own: the page lays itself out again at this zoom
            if let z = (d["zoom"] as? NSNumber)?.doubleValue { web.pageZoom = CGFloat(min(1.3, max(0.8, z))) }
        default: break
        }
    }

    private func voiceStart() {
        guard #available(iOS 26.0, *) else {
            sendVoice(["phase": "error", "error": "phoneOs"])
            return
        }
        let v: Voice
        if let x = voiceBox as? Voice { v = x } else {
            v = Voice()
            v.emit = { [weak self] m in self?.sendVoice(m) }
            voiceBox = v
        }
        listening = false
        v.start()
    }

    private func voiceStop() {
        if #available(iOS 26.0, *), let v = voiceBox as? Voice { v.stop() }
    }

    private func sendVoice(_ m: [String: Any]) {
        let phase = m["phase"] as? String
        if phase == "listening", !listening {
            listening = true
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()   // the phone is listening
        }
        if phase == "done" || phase == "error" {
            if listening { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
            listening = false
        }
        // the words go only to the Mac's page
        guard let u = web.url, pairing.isMac(u),
              let data = try? JSONSerialization.data(withJSONObject: m),
              let json = String(data: data, encoding: .utf8) else { return }
        web.evaluateJavaScript("window.ct && window.ct.voice(\(json))")
    }
}

/// WKUserContentController keeps its message handlers alive, and the web view keeps the
/// controller: added directly, the board would keep itself alive through its own web view
/// and never go away (checked on the Mac with the same shape: directly it leaks, through
/// this it is freed). This one holds the board weakly.
private final class WeakHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ t: WKScriptMessageHandler) { target = t }
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        target?.userContentController(c, didReceive: m)
    }
}

/// Over the board while it loads, when the Mac does not answer, or when the key is old.
final class CoverView: UIView {
    enum State { case hidden, loading, offline, badKey }
    private(set) var state: State = .hidden
    var onRetry: () -> Void = {}
    var onScan: () -> Void = {}

    private let spinner = UIActivityIndicatorView(style: .large)
    private let icon = UIImageView()
    private let title = styledLabel("", size: 22, weight: .bold, color: Theme.text)
    private let body = styledLabel("", size: 16, weight: .regular, color: Theme.dim)
    private var retry: UIButton!
    private var scan: UIButton!
    private var scanFilled: UIButton!

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = Theme.bg
        spinner.color = Theme.dim
        icon.tintColor = Theme.orange
        icon.contentMode = .scaleAspectFit
        icon.preferredSymbolConfiguration = UIImage.SymbolConfiguration(pointSize: 44, weight: .regular)
        retry = styledButton(L("Try again", "Спробувати ще"), filled: true) { [weak self] in self?.onRetry() }
        scan = styledButton(L("Scan the QR code again", "Знову сканувати QR-код"), filled: false) { [weak self] in self?.onScan() }
        scanFilled = styledButton(L("Scan the new QR code", "Сканувати новий QR-код"), filled: true) { [weak self] in self?.onScan() }
        let stack = UIStackView(arrangedSubviews: [spinner, icon, title, body, retry, scanFilled, scan])
        stack.axis = .vertical
        stack.spacing = 12
        stack.setCustomSpacing(20, after: icon)
        stack.setCustomSpacing(28, after: body)
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerYAnchor.constraint(equalTo: centerYAnchor),
            stack.leadingAnchor.constraint(equalTo: safeAreaLayoutGuide.leadingAnchor, constant: 32),
            stack.trailingAnchor.constraint(equalTo: safeAreaLayoutGuide.trailingAnchor, constant: -32),
        ])
        isHidden = true
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func show(_ s: State) {
        state = s
        isHidden = false
        alpha = 1
        let loading = s == .loading
        spinner.isHidden = !loading
        if loading { spinner.startAnimating() } else { spinner.stopAnimating() }
        [icon, title, body].forEach { $0.isHidden = loading }
        retry.isHidden = s != .offline
        scan.isHidden = s != .offline
        scanFilled.isHidden = s != .badKey
        switch s {
        case .offline:
            icon.image = UIImage(systemName: "wifi.exclamationmark")
            title.text = L("Can't reach the Mac", "Немає зв'язку з Mac")
            body.text = L("Check that the Mac is awake, Claude Tasks is open with iPhone turned on in its Settings, and both are on the same Wi-Fi or both have Tailscale on. This screen goes away by itself when the Mac answers.",
                          "Перевірте, що Mac не спить, Claude Tasks відкритий і в його Налаштуваннях увімкнено iPhone, а обидва в тій самій Wi-Fi або на обох увімкнено Tailscale. Цей екран зникне сам, щойно Mac відповість.")
        case .badKey:
            icon.image = UIImage(systemName: "qrcode.viewfinder")
            title.text = L("This key no longer works", "Цей ключ більше не діє")
            body.text = L("A new key was made on the Mac. Scan the new QR code in Settings on the Mac.",
                          "На Mac створено новий ключ. Відскануйте новий QR-код у Налаштуваннях на Mac.")
        default: break
        }
    }

    func hide() {
        state = .hidden
        UIView.animate(withDuration: 0.2, animations: { self.alpha = 0 }) { _ in
            if self.state == .hidden { self.isHidden = true }
        }
    }
}
