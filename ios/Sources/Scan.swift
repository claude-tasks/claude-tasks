import UIKit
import AVFoundation

/// Pairing: the camera looks for the QR code in Settings of Claude Tasks on the Mac.
/// Without the camera, the address shown under the QR code can be pasted instead.
final class ScanController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    private let canCancel: Bool
    private let session = AVCaptureSession()
    private let queue = DispatchQueue(label: "claude-tasks.scan")
    private var preview: AVCaptureVideoPreviewLayer?
    private var done = false
    private let note = styledLabel("", size: 15, weight: .regular, color: Theme.orange)
    private let frameView = UIView()
    private var settingsButton: UIButton!

    init(canCancel: Bool = false) {
        self.canCancel = canCancel
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    deinit {
        let s = session
        queue.async { s.stopRunning() }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Theme.bg
        layout()
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized: startCamera()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { [weak self] ok in
                DispatchQueue.main.async { ok ? self?.startCamera() : self?.noCamera(nil) }
            }
        default: noCamera(nil)
        }
    }

    private func layout() {
        let title = styledLabel(L("Pair with your Mac", "Під'єднайте Mac"), size: 26, weight: .bold, color: Theme.text)
        let body = styledLabel(L("On the Mac, open Claude Tasks, then Settings, and turn on iPhone. Point the camera at the QR code there.",
                                 "На Mac відкрийте Claude Tasks, далі Налаштування, і ввімкніть iPhone. Наведіть камеру на QR-код там."),
                               size: 16, weight: .regular, color: Theme.dim)
        frameView.backgroundColor = .black
        frameView.layer.cornerRadius = 22
        frameView.layer.cornerCurve = .continuous
        frameView.layer.borderColor = Theme.orange.cgColor
        frameView.layer.borderWidth = 3
        frameView.clipsToBounds = true

        settingsButton = styledButton(L("Allow the camera in Settings", "Дозволити камеру в Параметрах"), filled: true) {
            if let u = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(u) }
        }
        settingsButton.isHidden = true
        let paste = styledButton(L("Paste the address instead", "Вставити адресу вручну"), filled: false) { [weak self] in
            self?.typeAddress()
        }
        var items: [UIView] = [title, body, frameView, note, settingsButton, paste]
        if canCancel {
            items.append(styledButton(L("Cancel", "Скасувати"), filled: false) { [weak self] in
                self?.rootController?.cancelScan()
            })
        }
        let stack = UIStackView(arrangedSubviews: items)
        stack.axis = .vertical
        stack.spacing = 12
        stack.setCustomSpacing(8, after: title)
        stack.setCustomSpacing(24, after: body)
        stack.setCustomSpacing(16, after: frameView)
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        let g = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: g.topAnchor, constant: 24),
            stack.leadingAnchor.constraint(equalTo: g.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: g.trailingAnchor, constant: -24),
            stack.bottomAnchor.constraint(lessThanOrEqualTo: g.bottomAnchor, constant: -12),
            frameView.heightAnchor.constraint(equalTo: frameView.widthAnchor),
        ])
    }

    private func startCamera() {
        guard let dev = AVCaptureDevice.default(for: .video), let input = try? AVCaptureDeviceInput(device: dev),
              session.canAddInput(input) else { noCamera(L("This iPhone has no camera to use.", "На цьому iPhone немає камери.")); return }
        session.addInput(input)
        let out = AVCaptureMetadataOutput()
        guard session.canAddOutput(out) else { return }
        session.addOutput(out)
        out.setMetadataObjectsDelegate(self, queue: .main)
        out.metadataObjectTypes = [.qr]
        let p = AVCaptureVideoPreviewLayer(session: session)
        p.videoGravity = .resizeAspectFill
        frameView.layer.insertSublayer(p, at: 0)
        preview = p
        view.setNeedsLayout()
        let s = session
        queue.async { s.startRunning() }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        preview?.frame = frameView.bounds
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject],
                        from connection: AVCaptureConnection) {
        guard !done, let text = (objects.first as? AVMetadataMachineReadableCodeObject)?.stringValue else { return }
        switch Pairing.parse(text) {
        case .success(let p): finish(p)
        case .failure(let why): note.text = ScanController.explain(why, pasted: false)
        }
    }

    /// Why a code or an address was not used.
    static func explain(_ why: Pairing.Problem, pasted: Bool) -> String {
        switch why {
        case .notOurs where pasted:
            return L("That address has no key in it.", "У цій адресі немає ключа.")
        case .notOurs:
            return L("That is not the Claude Tasks code. Use the one in Settings on the Mac.",
                     "Це не код Claude Tasks. Скануйте той, що в Налаштуваннях на Mac.")
        case .notAllowed where pasted:
            return L("That address leads outside your home network and Tailscale, so it was not used.",
                     "Ця адреса веде за межі домашньої мережі й Tailscale, тому її не використано.")
        case .notAllowed:
            return L("This code leads outside your home network and Tailscale, so it was not used. Use the one in Settings on the Mac.",
                     "Цей код веде за межі домашньої мережі й Tailscale, тому його не використано. Скануйте той, що в Налаштуваннях на Mac.")
        case .nameOnly:
            return L("A ts.net address works only together with the Mac's own address. Scan the QR code, or paste the address that starts with http://",
                     "Адреса ts.net працює лише разом із власною адресою Mac. Відскануйте QR-код або вставте адресу, що починається з http://")
        }
    }

    private func finish(_ p: Pairing) {
        done = true
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        let s = session
        queue.async { s.stopRunning() }
        rootController?.paired(p)
    }

    private func noCamera(_ why: String?) {
        frameView.isHidden = true
        settingsButton.isHidden = why != nil
        note.text = why ?? L("Claude Tasks may not use the camera. Allow it in Settings, or paste the address shown under the QR code on the Mac.",
                             "Claude Tasks не має доступу до камери. Дозвольте його в Параметрах або вставте адресу, що під QR-кодом на Mac.")
    }

    private func typeAddress() {
        let a = UIAlertController(title: L("The Mac's address", "Адреса Mac"),
                                  message: L("Copy it from Settings on the Mac. It starts with http:// and has ?k= in it.",
                                             "Скопіюйте її з Налаштувань на Mac. Вона починається з http:// і має ?k=."),
                                  preferredStyle: .alert)
        a.addTextField { f in
            f.placeholder = "http://…:8787/?k=…"
            f.keyboardType = .URL
            f.autocapitalizationType = .none
            f.autocorrectionType = .no
        }
        a.addAction(UIAlertAction(title: L("Cancel", "Скасувати"), style: .cancel))
        a.addAction(UIAlertAction(title: L("Connect", "Під'єднати"), style: .default) { [weak self, weak a] _ in
            guard let self = self, let t = a?.textFields?.first?.text else { return }
            switch Pairing.parse(t) {
            case .success(let p): self.finish(p)
            case .failure(let why): self.note.text = ScanController.explain(why, pasted: true)
            }
        })
        present(a, animated: true)
    }
}
