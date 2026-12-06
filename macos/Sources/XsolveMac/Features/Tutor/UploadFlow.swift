import AppKit
import AVFoundation
import SwiftUI
import UniformTypeIdentifiers

// MARK: - 图片选择（NSOpenPanel，等价「相册选题」）

func pickImage(_ onPick: @escaping (URL) -> Void) {
    let panel = NSOpenPanel()
    panel.allowedContentTypes = [.image]
    panel.allowsMultipleSelection = false
    panel.canChooseDirectories = false
    panel.message = "选择一张题目 / 解答图片"
    if panel.runModal() == .OK, let url = panel.url {
        onPick(url)
    }
}

/// 选题文件选择：图片 + PDF + Word + PPT（文档会走 DeepSeek 文件解析，图片走裁剪识别）
func pickProblemSource(_ onPick: @escaping (URL) -> Void) {
    let panel = NSOpenPanel()
    // 图片 + 文档类（PDF / Word / PPT）
    var types: [UTType] = [.image, .pdf]
    types.append(contentsOf: [
        UTType(filenameExtension: "doc") ?? .data,
        UTType(filenameExtension: "docx") ?? .data,
        UTType(filenameExtension: "ppt") ?? .data,
        UTType(filenameExtension: "pptx") ?? .data,
    ])
    panel.allowedContentTypes = types
    panel.allowsMultipleSelection = false
    panel.canChooseDirectories = false
    panel.message = "选择题目：图片、PDF、Word 或 PPT"
    if panel.runModal() == .OK, let url = panel.url {
        onPick(url)
    }
}

// MARK: - 从本地图片文件进入上传流转（选择图片 / 拖拽共用）

/// 读文件 → 压成 JPEG dataURL → 交给 TutorState 按目标分流
/// （题目：进裁剪弹窗后立即识别；解答：进预览条等确认）
///
/// ⚠️ 题目**不在裁剪前缩放**：Web 端是拿原图裁剪、只把裁剪结果限到 1600（crop.js 的
/// CROP_MAX_EDGE）。先整体缩到 2000 再裁，作业本上的小字裁出来连 1600 都不到，
/// 识别质量明显掉一档 —— 这正是「手机拍的题看不清」的来源之一。
@MainActor
func ingestImageFile(_ url: URL, state: TutorState, target: TutorState.UploadTarget) {
    guard let img = NSImage(contentsOf: url) else {
        reportBadImage(url, state: state)
        return
    }
    let maxEdge = imageMaxEdge(for: target)
    guard let dataURL = ImageUtil.jpegDataURL(from: img, maxEdge: maxEdge) else {
        state.systemMsg("⚠️ 图片处理失败：\(url.lastPathComponent)")
        return
    }
    state.ingest(image: dataURL, target: target)
}

/// 题目：原图直通（4096 覆盖 iPhone 48MP 的 4032 长边，实际不缩）；
/// 解答：1280（纸面解答不需要高分辨率，与 Web 端 ANSWER_MAX_EDGE 一致）
func imageMaxEdge(for target: TutorState.UploadTarget) -> CGFloat {
    target == .problem ? 4096 : 1280
}

/// 读不出图时给**能照做**的提示。Web 端对 HEIC 单独一段说明，
/// 否则 iPhone 用户只会看到「图片处理失败」而无从下手。
@MainActor
func reportBadImage(_ url: URL, state: TutorState) {
    let ext = url.pathExtension.lowercased()
    let imageExts: Set<String> = ["png", "jpg", "jpeg", "heic", "heif", "gif", "bmp",
                                  "tif", "tiff", "webp", "avif"]
    if ext == "heic" || ext == "heif" {
        state.systemMsg("⚠️ 这张 HEIC 图读不出来。iPhone 默认存 HEIC，可在 设置 → 相机 → 格式 改成「兼容性最佳」，或先在相册里截图再上传。")
    } else if imageExts.contains(ext) {
        state.systemMsg("⚠️ 图片解码失败：\(url.lastPathComponent)")
    } else {
        // 与 Web 端 setupDropZone 的「⚠️ 请拖入图片文件」一致
        state.systemMsg("⚠️ 请拖入图片文件")
    }
}

// MARK: - 拖拽入图（与 Web 端 upload.js 的 setupDropZone 一致）
//
// Web 版给三块面板各挂了一个投放区：题目区默认「题目」、做题区与 AI 区默认「解答」，
// **按住 Shift 反转**；原生版沿用同一套语义，别自己发明。

extension TutorState.UploadTarget {
    /// 按住 Shift 时的目标（题目 ↔ 解答）
    var flipped: TutorState.UploadTarget { self == .problem ? .answer : .problem }

    /// Web 端 upload.js 的 label 文案
    var dropLabel: String {
        self == .problem ? "题目图片（按住 Shift 改为解答）" : "我的解答（按住 Shift 改为题目）"
    }
}

/// 当前鼠标停在哪个投放区 —— 粘贴图片时按它决定目标（Web 端按焦点判断）
@MainActor
final class DropZoneHover: ObservableObject {
    static let shared = DropZoneHover()
    @Published var target: TutorState.UploadTarget?
}

/// 把拖进来/粘贴进来的东西变成 `TutorState.ingest` 的输入。
///
/// 分两条路走：Finder 拖文件给的是 `public.file-url`，从浏览器拖图片常常只给
/// `public.tiff` / `public.png` 的原始数据 —— 只认其中一种的话，
/// 「拖文件能进、拖截图不能进」这种半残体验很容易被当成坏了。
enum ImageDropHandler {
    static let supported: [UTType] = [.fileURL, .image, .png, .jpeg, .tiff, .heic]

    /// 返回值只表示「我接下了这个拖拽」；真正的读取是异步的
    @MainActor
    static func accept(_ providers: [NSItemProvider],
                       state: TutorState,
                       target: TutorState.UploadTarget) -> Bool {
        guard let p = providers.first else { return false }

        if p.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
            p.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
                let url: URL? = {
                    if let u = item as? URL { return u }
                    if let d = item as? Data { return URL(dataRepresentation: d, relativeTo: nil) }
                    if let s = item as? String { return URL(string: s) }
                    return nil
                }()
                guard let url else { return }
                Task { @MainActor in ingestImageFile(url, state: state, target: target) }
            }
            return true
        }

        for type in [UTType.png, .jpeg, .tiff, .heic, .image]
        where p.hasItemConformingToTypeIdentifier(type.identifier) {
            p.loadDataRepresentation(forTypeIdentifier: type.identifier) { data, _ in
                guard let data, let img = NSImage(data: data) else {
                    // 别静默 return：Web 端拖坏图会给「⚠️ 请拖入图片文件」，原生也得有反馈
                    Task { @MainActor in state.systemMsg("⚠️ 图片解码失败，请换一张试试") }
                    return
                }
                let maxEdge = imageMaxEdge(for: target)
                guard let dataURL = ImageUtil.jpegDataURL(from: img, maxEdge: maxEdge) else {
                    Task { @MainActor in state.systemMsg("⚠️ 图片处理失败") }
                    return
                }
                Task { @MainActor in state.ingest(image: dataURL, target: target) }
            }
            return true
        }
        return false
    }
}

/// 拖拽悬停时的提示层（与 Web 端 .drop-overlay 同款：整块淡紫底 + 2px 虚线 + 居中加粗文字）
struct DropHintOverlay: View {
    let hint: String

    var body: some View {
        ZStack {
            Color.brand.opacity(0.10)
            RoundedRectangle(cornerRadius: 12)
                .strokeBorder(Color.brand, style: StrokeStyle(lineWidth: 2, dash: [6, 4]))
            Text(hint)
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(Color.brand)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 16)
        }
        .allowsHitTesting(false)
    }
}

/// 给任意区域挂「把图片拖进来」。拖拽悬停时铺一层品牌色虚线框 + 文字，
/// 否则用户不知道这块能接图（尤其题目区大片空白处）。
struct ImageDropModifier: ViewModifier {
    @ObservedObject var state: TutorState
    let target: TutorState.UploadTarget
    @State private var isTargeted = false

    /// 松手那一刻读修饰键：SwiftUI 的 onDrop 不告诉我们按了什么键
    private var effectiveTarget: TutorState.UploadTarget {
        NSEvent.modifierFlags.contains(.shift) ? target.flipped : target
    }

    func body(content: Content) -> some View {
        content
            .onDrop(of: ImageDropHandler.supported, isTargeted: $isTargeted) { providers in
                ImageDropHandler.accept(providers, state: state, target: effectiveTarget)
            }
            .onHover { inside in
                if inside { DropZoneHover.shared.target = target }
                else if DropZoneHover.shared.target == target { DropZoneHover.shared.target = nil }
            }
            .overlay {
                if isTargeted {
                    DropHintOverlay(hint: "松开鼠标：作为「\(target.dropLabel)」上传")
                }
            }
            .animation(.easeOut(duration: 0.12), value: isTargeted)
    }
}

extension View {
    func imageDrop(state: TutorState, target: TutorState.UploadTarget) -> some View {
        modifier(ImageDropModifier(state: state, target: target))
    }
}

// MARK: - 粘贴图片（与 Web 端 paste 处理一致）
//
// 截图后 Cmd+V 直接进；目标按「鼠标停在哪块面板」决定（Web 用焦点判断，
// 原生没有等价的焦点概念，用悬停既直观又不会误伤输入框里的文本粘贴）。
struct ImagePasteModifier: ViewModifier {
    @ObservedObject var state: TutorState
    @State private var monitor: Any?

    func body(content: Content) -> some View {
        content
            .onAppear {
                guard monitor == nil else { return }
                monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
                    handle(event) ? nil : event
                }
            }
            .onDisappear {
                if let m = monitor { NSEvent.removeMonitor(m) }
                monitor = nil
            }
    }

    /// 返回 true = 已消费（不再传给文本框等第一响应者）
    private func handle(_ event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        guard flags == .command,
              event.charactersIgnoringModifiers?.lowercased() == "v" else { return false }
        // 剪贴板里没有图片就放行：别抢掉普通文本的 Cmd+V
        guard let img = NSImage(pasteboard: .general) else { return false }

        let target = DropZoneHover.shared.target ?? .answer
        let maxEdge: CGFloat = target == .problem ? 2000 : 1280
        guard let dataURL = ImageUtil.jpegDataURL(from: img, maxEdge: maxEdge) else {
            state.errorMsg("图片处理失败：剪贴板内容读不出来")
            return true
        }
        state.ingest(image: dataURL, target: target)
        return true
    }
}

extension View {
    /// 挂在 TutorView 根视图上一次即可（Cmd+V 是全局的）
    func imagePaste(state: TutorState) -> some View {
        modifier(ImagePasteModifier(state: state))
    }
}


// MARK: - 相机窗口（「拍题」：macOS 上以 Continuity Camera / 内置摄像头实现）

final class CameraWindow: NSObject, AVCapturePhotoCaptureDelegate {
    static let shared = CameraWindow()

    private let session = AVCaptureSession()
    private let output = AVCapturePhotoOutput()

    /// ⚠️ AVCaptureSession 的**全部**配置与 start/stop 只允许在这个串行队列上做。
    ///
    /// 原实现是「主线程 beginConfiguration/addInput/commitConfiguration」+
    /// 「全局并发队列 startRunning」，两条线程同时进 CMIO，会踩到 session 内部对象
    /// 的释放 —— 崩溃表现为 objc_release 收到坏指针（EXC_BAD_ACCESS at
    /// AutoreleasePoolPage::releaseUntil，栈里没有我方任何帧，极难倒查）。
    /// 这类竞态在「刚授予相机权限、session 第一次真正起来」时最容易命中。
    private let sessionQueue = DispatchQueue(label: "cn.xsolve.mac.camera.session")
    private var configured = false

    private var onShot: ((NSImage) -> Void)?
    private var window: NSWindow?
    private weak var previewLayer: AVCaptureVideoPreviewLayer?

    private static var traceOn: Bool {
        ProcessInfo.processInfo.environment["XSOLVE_CAM_DEBUG"] == "1"
            || UserDefaults.standard.bool(forKey: "XsolveCamDebug")
    }
    private static func trace(_ msg: @autoclosure () -> String) {
        guard traceOn else { return }
        NSLog("[cam] %@", msg())
    }

    func show(_ onShot: @escaping (NSImage) -> Void) {
        let status = AVCaptureDevice.authorizationStatus(for: .video)
        Self.trace("show() auth=\(status.rawValue)")
        self.onShot = onShot
        switch status {
        case .authorized:
            present()
        case .notDetermined:
            // 权限弹窗是系统模态：这里只登记回调，拿到结果再回主线程开窗，
            // 绝不在回调里直接弹我们自己的 alert（嵌套模态很容易出事）。
            AVCaptureDevice.requestAccess(for: .video) { [weak self] ok in
                DispatchQueue.main.async {
                    guard let self else { return }
                    if ok { self.present() } else { self.abort("相机权限被拒绝，请在 系统设置 → 隐私与安全性 → 相机 中允许本应用。") }
                }
            }
        default:
            abort("相机权限被拒绝，请在 系统设置 → 隐私与安全性 → 相机 中允许本应用。")
        }
    }

    /// 主线程：建窗口、挂预览层、然后交给 sessionQueue 起 session
    private func present() {
        guard window == nil else { return }      // 连点两下不要开两个窗
        // 先配置好再挂预览层（Apple 示例的顺序：configure → preview.session → start）。
        // 反过来的话预览层会观察一个「正在被另一线程加输入」的 session。
        sessionQueue.sync { [weak self] in self?.configureIfNeeded() }
        let layer = AVCaptureVideoPreviewLayer(session: session)
        layer.videoGravity = .resizeAspectFill
        previewLayer = layer

        let host = CameraPreviewHost(layer: layer,
                                     onShot: { [weak self] in self?.capture() },
                                     onCancel: { [weak self] in self?.dismiss() })
        let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 640, height: 520),
                         styleMask: [.titled, .closable], backing: .buffered, defer: false)
        w.title = "📷 拍题（连续互通相机 / 内置摄像头）"
        w.contentView = host
        w.delegate = self
        w.center()
        w.makeKeyAndOrderFront(nil)
        window = w
        Self.trace("窗口已显示")

        sessionQueue.async { [weak self] in self?.startRunning() }
    }

    /// sessionQueue：配置（只做一次）
    private func configureIfNeeded() {
        guard !configured else { return }
        session.beginConfiguration()
        session.sessionPreset = .photo
        if let device = Self.videoDevice(),
           let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input) {
            session.addInput(input)
        }
        if session.canAddOutput(output) { session.addOutput(output) }
        session.commitConfiguration()
        configured = true
        Self.trace("configured: inputs=\(session.inputs.count) outputs=\(session.outputs.count)")
    }

    /// sessionQueue：启动
    private func startRunning() {
        configureIfNeeded()
        let noInput = session.inputs.isEmpty
        if !noInput && !session.isRunning { session.startRunning() }
        Self.trace("startRunning: inputs=\(session.inputs.count) outputs=\(session.outputs.count) running=\(session.isRunning)")

        if noInput {
            DispatchQueue.main.async { [weak self] in
                self?.abort("未检测到摄像头。iPhone 靠近 Mac 时可使用「连续互通相机」，或在手机上拍好后用「选择图片」上传。")
            }
        }
    }

    private func capture() {
        Self.trace("capture()")
        sessionQueue.async { [weak self] in
            guard let self else { return }
            // 拿到照片输出之前按快门，AVFoundation 会直接抛 ObjC 异常（进程崩），必须先挡
            guard self.session.isRunning, !self.output.connections.isEmpty else {
                DispatchQueue.main.async { Self.alert("相机还没就绪，稍等一下再按快门。") }
                return
            }
            self.output.capturePhoto(with: AVCapturePhotoSettings(), delegate: self)
        }
    }

    func photoOutput(_ output: AVCapturePhotoOutput, didFinishProcessingPhoto photo: AVCapturePhoto, error: Error?) {
        Self.trace("didFinishProcessingPhoto error=\(error.map { String(describing: $0) } ?? "nil")")
        guard error == nil, let data = photo.fileDataRepresentation(), let img = NSImage(data: data) else {
            DispatchQueue.main.async { [weak self] in
                self?.dismiss()
                Self.alert("拍照失败：\(error?.localizedDescription ?? "照片数据无效")")
            }
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let cb = self.onShot
            self.dismiss()
            cb?(img)
        }
    }

    /// 主线程：摘预览层 → 关窗 → 停 session（停走 sessionQueue）
    private func dismiss() { teardown(closeWindow: true) }

    private func teardown(closeWindow: Bool) {
        Self.trace("teardown(close=\(closeWindow))")
        onShot = nil
        // 先把预览层和 session 解绑：否则 stopRunning 时预览层还在取帧，会在 CMIO 里
        // 释放一个已经被拆掉的对象（同样是 use-after-free）。
        previewLayer?.session = nil
        previewLayer = nil
        if closeWindow {
            window?.delegate = nil          // 防止 close() 再回调 windowWillClose，形成递归
            window?.close()
        }
        window = nil
        sessionQueue.async { [session] in
            if session.isRunning { session.stopRunning() }
        }
    }

    /// 设备候选：内置广角 → 外接（含 Continuity Camera / iPhone）→ 任意默认
    private static func videoDevice() -> AVCaptureDevice? {
        if let d = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .unspecified) {
            return d
        }
        var types: [AVCaptureDevice.DeviceType] = [.builtInWideAngleCamera]
        if #available(macOS 14.0, *) { types.append(.external) }
        let ds = AVCaptureDevice.DiscoverySession(deviceTypes: types, mediaType: .video, position: .unspecified)
        return ds.devices.first ?? AVCaptureDevice.default(for: .video)
    }

    /// 失败收尾：关窗 + 主线程提示
    private func abort(_ msg: String) {
        dismiss()
        Self.alert(msg)
    }

    private static func alert(_ msg: String) {
        let a = NSAlert()
        a.messageText = "无法使用相机"
        a.informativeText = msg
        a.runModal()
    }
}

extension CameraWindow: NSWindowDelegate {
    /// 用户点红叉关窗：不处理的话 session 会一直跑，相机指示灯常亮
    func windowWillClose(_ notification: Notification) {
        teardown(closeWindow: false)
    }
}

/// 相机预览 + 快门
final class CameraPreviewHost: NSView {
    private let preview: AVCaptureVideoPreviewLayer
    private let onShot: () -> Void
    private let onCancel: () -> Void

    init(layer: AVCaptureVideoPreviewLayer,
         onShot: @escaping () -> Void,
         onCancel: @escaping () -> Void) {
        self.preview = layer
        self.onShot = onShot
        self.onCancel = onCancel
        super.init(frame: .zero)
        wantsLayer = true
        preview.frame = bounds
        self.layer?.addSublayer(preview)

        let shutter = ClosureButton(title: "📷 拍照", onClick: onShot)
        shutter.bezelStyle = .regularSquare
        shutter.keyEquivalent = "\r"
        shutter.translatesAutoresizingMaskIntoConstraints = false
        addSubview(shutter)

        let cancel = ClosureButton(title: "取消", onClick: onCancel)
        cancel.bezelStyle = .regularSquare
        cancel.translatesAutoresizingMaskIntoConstraints = false
        cancel.keyEquivalent = "\u{1b}"
        addSubview(cancel)

        NSLayoutConstraint.activate([
            shutter.centerXAnchor.constraint(equalTo: centerXAnchor),
            shutter.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -16),
            cancel.leftAnchor.constraint(equalTo: shutter.rightAnchor, constant: 16),
            cancel.centerYAnchor.constraint(equalTo: shutter.centerYAnchor),
        ])
    }

    required init?(coder: NSCoder) { fatalError() }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        preview.frame = bounds
        CATransaction.commit()
    }
}

/// 闭包式 NSButton（AppKit 没有 onAction）
final class ClosureButton: NSButton {
    private let onClick: () -> Void

    init(title: String, onClick: @escaping () -> Void) {
        self.onClick = onClick
        super.init(frame: .zero)
        self.title = title
        self.target = self
        self.action = #selector(fire)
    }

    required init?(coder: NSCoder) { fatalError() }

    @objc private func fire() { onClick() }
}

// MARK: - 裁剪对话框（crop.js：拖出裁剪框 → 输出 JPEG dataURL）

struct CropDialog: View {
    let imageDataURL: String
    let onDone: (String) -> Void
    let onCancel: () -> Void

    @State private var rect = CropRect()
    @State private var draggingCorner: Corner? = nil

    enum Corner: String, CaseIterable {
        case tl = "↖", tr = "↗", bl = "↙", br = "↘"
    }

    var body: some View {
        VStack(spacing: 12) {
            // 与 Web 端 crop.js 的头部文案一致
            VStack(spacing: 4) {
                Text("框出这一道题").font(.headline)
                Text("拖动方框可移动，拖四角可缩放；整页就点「用全图」")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            if let img = ImageUtil.image(fromDataURL: imageDataURL) {
                GeometryReader { geo in
                    // ⚠️ 图片在容器里是等比缩放（scaledToFit）的，容器比例和图片比例不一致时四周会留边。
                    // 裁剪框必须只铺在「图片真正占的那块矩形」上，否则框看着在图里、
                    // 截出来却是另一个位置（800×400 这种宽图在 620×560 弹窗里能偏 30pt+）。
                    let box = Self.fittedRect(img.size, in: geo.size)
                    ZStack(alignment: .topLeading) {
                        Image(nsImage: img)
                            .resizable()
                            .interpolation(.high)
                            .frame(width: box.width, height: box.height)
                        // 裁剪框（归一化坐标，相对图片）。
                        // ⚠️ 描边必须也是上面的 Shape：`.fill(...)` 返回的是 View，再 `.border(...)`
                        // 画出来的是**整个视图边界**（= 整张图），框看起来就成了图片外框。
                        CropOverlay(rect: rect).fill(Color.brand.opacity(0.10))
                        CropOverlay(rect: rect).stroke(Color.brand, lineWidth: 1.5)
                        ForEach(Corner.allCases, id: \.self) { c in
                            Circle()
                                .fill(Color.brand)
                                .frame(width: 14, height: 14)
                                .overlay(Circle().stroke(.white, lineWidth: 2))
                                .position(cornerPos(c, in: box.size))
                                .gesture(
                                    DragGesture(minimumDistance: 1).onChanged { g in
                                        moveCorner(c, to: g.location, in: box.size)
                                    }
                                )
                        }
                        // 整体拖动
                        RoundedRectangle(cornerRadius: 0)
                            .fill(Color.clear)
                            .frame(width: box.width * rect.w, height: box.height * rect.h)
                            .position(x: box.width * (rect.x + rect.w / 2),
                                      y: box.height * (rect.y + rect.h / 2))
                            .gesture(
                                DragGesture(minimumDistance: 1).onChanged { g in
                                    rect.x = clamp(rect.x + Double(g.translation.width / max(box.width, 1)), 0, 1 - rect.w)
                                    rect.y = clamp(rect.y + Double(g.translation.height / max(box.height, 1)), 0, 1 - rect.h)
                                }
                            )
                    }
                    .frame(width: box.width, height: box.height, alignment: .topLeading)
                    .position(x: box.midX, y: box.midY)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                Text("图片读取失败").foregroundStyle(.red)
            }

            HStack {
                Button("取消") { onCancel() }
                Spacer()
                // 裁不出来也要回调（传空串）：静默不响应 = 模态弹窗关不掉 = 整窗点不动。
                // confirmCrop 收到空串会关窗 + 给一句可照做的提示。
                Button("用全图") {
                    onDone(Self.cropped(imageDataURL, rect: CropRect(x: 0, y: 0, w: 1, h: 1)))
                }
                Button("确认裁剪") {
                    onDone(Self.cropped(imageDataURL, rect: rect))
                }
                .keyboardShortcut(.defaultAction)
                .buttonStyle(.borderedProminent)
            }
        }
        .padding(16)
        .frame(width: 620, height: 560)
    }

    /// 裁剪输出（「确认裁剪」与「用全图」共用）。
    /// 抽成静态函数是为了让探针能直接断言「按钮点下去一定有值」——
    /// 模拟点击在这台机器上要辅助功能授权，靠不住。
    static func cropped(_ imageDataURL: String, rect: CropRect) -> String {
        guard let img = ImageUtil.image(fromDataURL: imageDataURL) else { return "" }
        return Cropper.crop(image: img, rect: rect) ?? ""
    }

    /// 图片按 `scaledToFit` 放进容器后**实际占的矩形**（居中，四周可能留边）。
    /// 裁剪框、四角拖柄、拖动判定全部以它为坐标系 —— 归一化坐标本来就相对图片，
    /// 一旦错用容器尺寸，框与图就会错位（截出来的区域和框住的不一样）。
    static func fittedRect(_ natural: NSSize, in container: CGSize) -> CGRect {
        guard natural.width > 1, natural.height > 1,
              container.width > 1, container.height > 1 else {
            return CGRect(origin: .zero, size: container)
        }
        let scale = min(container.width / natural.width, container.height / natural.height)
        let size = CGSize(width: (natural.width * scale).rounded(.down),
                          height: (natural.height * scale).rounded(.down))
        return CGRect(x: ((container.width - size.width) / 2).rounded(.down),
                      y: ((container.height - size.height) / 2).rounded(.down),
                      width: size.width, height: size.height)
    }

    private func clamp(_ v: Double, _ lo: Double, _ hi: Double) -> Double { min(max(v, lo), max(hi, lo)) }

    private func cornerPos(_ c: Corner, in size: CGSize) -> CGPoint {
        let x = c == .tl || c == .bl ? rect.x : rect.x + rect.w
        let y = c == .tl || c == .tr ? rect.y : rect.y + rect.h
        return CGPoint(x: size.width * x, y: size.height * y)
    }

    private func moveCorner(_ c: Corner, to p: CGPoint, in size: CGSize) {
        let nx = clamp(Double(p.x / max(size.width, 1)), 0, 1)
        let ny = clamp(Double(p.y / max(size.height, 1)), 0, 1)
        switch c {
        case .tl: rect.x = min(nx, rect.x + rect.w - 0.05); rect.y = min(ny, rect.y + rect.h - 0.05)
        case .tr: rect.w = max(0.05, nx - rect.x); rect.y = min(ny, rect.y + rect.h - 0.05)
        case .bl: rect.x = min(nx, rect.x + rect.w - 0.05); rect.h = max(0.05, ny - rect.y)
        case .br: rect.w = max(0.05, nx - rect.x); rect.h = max(0.05, ny - rect.y)
        }
    }
}

struct CropOverlay: Shape {
    let rect: CropRect
    func path(in bounds: CGRect) -> Path {
        Path(CGRect(x: bounds.width * rect.x, y: bounds.height * rect.y,
                    width: bounds.width * rect.w, height: bounds.height * rect.h))
    }
}
