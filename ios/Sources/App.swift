// Claude Tasks for the iPhone. The board itself is the page that the Mac app serves
// (app/remote.swift), so every change to the board on the Mac reaches the phone at once.
// This app pairs with the Mac by the QR code in the Mac's Settings, shows that page full
// screen, and adds what a web page on the home Wi-Fi cannot do: hold-to-talk with the
// iPhone's own dictation (the same engine as the Mac, app/voice.swift), a clear screen
// when the Mac cannot be reached, a buzz when Claude waits, the screen kept on, its own
// text size, and quick actions on the icon (Board.swift).

import UIKit

enum Theme {
    static let bg = UIColor(red: 0x17 / 255.0, green: 0x18 / 255.0, blue: 0x1c / 255.0, alpha: 1)
    static let text = UIColor(white: 0.91, alpha: 1)
    static let dim = UIColor(white: 0.62, alpha: 1)
    static let orange = UIColor(red: 0xf0 / 255.0, green: 0x8a / 255.0, blue: 0x3f / 255.0, alpha: 1)
}

/// The app's own few screens follow the phone's language; the board follows the Mac's setting.
func L(_ en: String, _ uk: String) -> String {
    (Locale.preferredLanguages.first ?? "en").hasPrefix("uk") ? uk : en
}

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        true
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private let root = RootController()

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let ws = scene as? UIWindowScene else { return }
        let w = UIWindow(windowScene: ws)
        w.overrideUserInterfaceStyle = .dark
        w.backgroundColor = Theme.bg
        w.rootViewController = root
        w.makeKeyAndVisible()
        window = w
        // a long press on the icon: straight to the archive or the work log
        UIApplication.shared.shortcutItems = [
            UIApplicationShortcutItem(type: "archive", localizedTitle: L("Archive", "Архів"), localizedSubtitle: nil,
                                      icon: UIApplicationShortcutIcon(systemImageName: "archivebox")),
            UIApplicationShortcutItem(type: "timeline", localizedTitle: L("Work log", "Хід роботи"), localizedSubtitle: nil,
                                      icon: UIApplicationShortcutIcon(systemImageName: "chevron.left.forwardslash.chevron.right")),
        ]
        if let item = options.shortcutItem { root.quick(item.type) }
    }

    func windowScene(_ windowScene: UIWindowScene, performActionFor item: UIApplicationShortcutItem,
                     completionHandler: @escaping (Bool) -> Void) {
        root.quick(item.type)
        completionHandler(true)
    }

    func sceneDidBecomeActive(_ scene: UIScene) { root.becameActive() }
    func sceneWillResignActive(_ scene: UIScene) { root.willResignActive() }
}

/// The scanner until the phone is paired with the Mac, then the board.
final class RootController: UIViewController {
    private var child: UIViewController?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Theme.bg
        if let p = Pairing.saved() { show(BoardController(pairing: p)) } else { show(ScanController()) }
    }

    func paired(_ p: Pairing) {
        p.save()
        show(BoardController(pairing: p))
    }

    func scanAgain() { show(ScanController(canCancel: Pairing.saved() != nil)) }

    func cancelScan() {
        if let p = Pairing.saved() { show(BoardController(pairing: p)) }
    }

    private func show(_ vc: UIViewController) {
        if let old = child {
            old.willMove(toParent: nil)
            old.view.removeFromSuperview()
            old.removeFromParent()
        }
        addChild(vc)
        vc.view.frame = view.bounds
        vc.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(vc.view)
        vc.didMove(toParent: self)
        child = vc
    }

    func becameActive() { (child as? BoardController)?.becameActive() }
    /// A quick action from the icon; before pairing there is no board to open it in.
    func quick(_ type: String) {
        loadViewIfNeeded()
        (child as? BoardController)?.go(type)
    }
    func willResignActive() { (child as? BoardController)?.willResignActive() }

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }
}

extension UIViewController {
    var rootController: RootController? { parent as? RootController }
}

/// A button in the app's style: filled orange, or plain text.
func styledButton(_ title: String, filled: Bool, _ action: @escaping () -> Void) -> UIButton {
    var c: UIButton.Configuration = filled ? .filled() : .plain()
    c.title = title
    c.cornerStyle = .large
    c.buttonSize = .large
    c.baseBackgroundColor = Theme.orange
    c.baseForegroundColor = filled ? UIColor(white: 0.08, alpha: 1) : Theme.orange
    c.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { a in
        var a = a
        a.font = UIFont.systemFont(ofSize: 17, weight: .semibold)
        return a
    }
    return UIButton(configuration: c, primaryAction: UIAction { _ in action() })
}

func styledLabel(_ text: String, size: CGFloat, weight: UIFont.Weight, color: UIColor) -> UILabel {
    let l = UILabel()
    l.text = text
    l.font = UIFont.systemFont(ofSize: size, weight: weight)
    l.textColor = color
    l.numberOfLines = 0
    l.textAlignment = .center
    return l
}
