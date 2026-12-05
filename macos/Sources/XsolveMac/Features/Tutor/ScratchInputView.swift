import SwiftUI
import AppKit

// MARK: - 草稿输入层（AppKit / NSEvent）
//
// 为什么不用 SwiftUI 的 DragGesture：它只给「位置」，**拿不到笔压**。
// 压力值挂在 NSEvent 上（subtype == .tabletPoint、pressure 0…1），只有落到 AppKit 这一层才读得到。
//
// ⚠️ 前提：**必须安装厂商驱动**。XP-Pen / 绘王在 macOS 不装驱动时只是普通 HID 鼠标，
// 系统根本不会产生 tablet 事件（压感级数为 0）；装上驱动并在「隐私与安全性」里授权后，
// 画笔事件才会带 .tabletPoint 子类型与 pressure。所以线上没压感先查驱动，不是查这里。
//
// 这一层是**透明的**，只负责收事件；墨迹仍然由 SwiftUI Canvas 画（见 ScratchModel.draw）。
// 它盖在 Canvas 之上，所以底部悬浮 Dock 的区域必须 hitTest 放行，否则 Dock 按钮点不动。
//
// 现场自查：`XSOLVE_PEN_DEBUG=1` 启动时会常驻一行诊断（事件类型 / 压力 / 线宽），
// 用来一眼分辨「驱动没给压感」和「给了但映射不对」。默认关闭。

struct ScratchInputView: NSViewRepresentable {
    /// 不观察 model：笔迹变化由 Canvas 负责重绘，这一层只在光标 / 让路区域变化时更新
    let model: ScratchModel
    var cursorTool: String
    /// 不接管事件的区域（画布本地坐标、左上原点）：底部悬浮 Dock
    var blockedRegions: [CGRect] = []

    func makeNSView(context: Context) -> ScratchInputNSView {
        let v = ScratchInputNSView()
        v.model = model
        v.blockedRegions = blockedRegions
        v.cursorTool = cursorTool
        return v
    }

    func updateNSView(_ v: ScratchInputNSView, context: Context) {
        v.model = model
        if v.blockedRegions != blockedRegions {
            v.blockedRegions = blockedRegions
            v.window?.invalidateCursorRects(for: v)
        }
        if v.cursorTool != cursorTool {
            v.cursorTool = cursorTool
            v.window?.invalidateCursorRects(for: v)
        }
    }
}

final class ScratchInputNSView: NSView {
    weak var model: ScratchModel?

    /// 这块区域内的事件原样交给下层（SwiftUI 的 Dock 按钮），本视图不接管
    var blockedRegions: [CGRect] = []

    var cursorTool: String = "pen" {
        didSet { if oldValue != cursorTool { window?.invalidateCursorRects(for: self) } }
    }

    private var drawing = false
    private var strokeTool: String = "pen"
    private var lastPoint: CGPoint = .zero

    /// 现场自查开关：`XSOLVE_PEN_DEBUG=1` 启动后常驻显示最近一次事件的笔压与线宽。
    /// 默认关闭时连视图都不建，对正常路径零开销。
    private let diagEnabled = ProcessInfo.processInfo.environment["XSOLVE_PEN_DEBUG"] == "1"
    private let diagLabel = NSTextField(labelWithString: "")
    private var lastDiagUpdate: TimeInterval = 0

    /// 采样最小间距（pt）。数位板会按 200Hz+ 抛事件，逐点入库既拖慢 Canvas
    /// 又让笔画抖动；0.7pt 在屏幕上远小于一个像素的可见差别。
    private let minStep: CGFloat = 0.7

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        guard diagEnabled else { return }
        diagLabel.font = .monospacedSystemFont(ofSize: 10, weight: .regular)
        diagLabel.textColor = .secondaryLabelColor
        diagLabel.alignment = .right
        addSubview(diagLabel)
    }

    required init?(coder: NSCoder) { fatalError("不支持") }

    override func layout() {
        super.layout()
        placeDiagLabel()
    }

    private func placeDiagLabel() {
        guard diagEnabled else { return }
        diagLabel.sizeToFit()
        diagLabel.setFrameOrigin(NSPoint(x: max(8, bounds.width - diagLabel.frame.width - 12),
                                         y: bounds.height - diagLabel.frame.height - 8))
    }

    // MARK: 基本属性

    /// 左上原点，坐标与 StrokePoint / SwiftUI 完全一致（省掉到处翻 y）
    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func resetCursorRects() {
        addCursorRect(bounds, cursor: ScratchCursor.cursor(for: cursorTool))
    }

    /// Dock 区域放行：返回 nil → 事件落到下面的 SwiftUI 视图上。
    /// 命中本视图时**固定返回 self**（而不是 super.hitTest）——诊断标签是子视图，
    /// 交给 super 会让那一小块区域的落笔被标签吃掉。
    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let sv = superview else { return nil }
        let local = convert(point, from: sv)
        guard bounds.contains(local) else { return nil }
        if blockedRegions.contains(where: { $0.contains(local) }) { return nil }
        return self
    }

    // MARK: 事件

    override func mouseDown(with event: NSEvent) { begin(event, tool: model?.tool ?? "pen") }
    override func mouseDragged(with event: NSEvent) { extend(event) }
    override func mouseUp(with event: NSEvent) { end() }

    /// 笔尾橡皮：免驱时板子多把它映射成右键；装了驱动后常是 button 5
    /// （AppKit 归到 otherMouse，buttonNumber 4）。两条都接，不改用户选的画笔。
    override func rightMouseDown(with event: NSEvent) { begin(event, tool: "eraser") }
    override func rightMouseDragged(with event: NSEvent) { extend(event) }
    override func rightMouseUp(with event: NSEvent) { end() }

    override func otherMouseDown(with event: NSEvent) { begin(event, tool: "eraser") }
    override func otherMouseDragged(with event: NSEvent) { extend(event) }
    override func otherMouseUp(with event: NSEvent) { end() }

    /// 避免拖动时弹出系统右键菜单
    override func menu(for event: NSEvent) -> NSMenu? { nil }

    /// 窗口失焦 / 视图移除时收笔，否则下一次落笔会被当成「续写上一笔」
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard let win = window else { return }
        NotificationCenter.default.removeObserver(
            self, name: NSWindow.didResignKeyNotification, object: nil)
        NotificationCenter.default.addObserver(
            self, selector: #selector(windowLostFocus),
            name: NSWindow.didResignKeyNotification, object: win)
    }

    deinit { NotificationCenter.default.removeObserver(self) }

    @objc private func windowLostFocus() { end() }

    // MARK: 落笔 / 走笔 / 收笔

    private func begin(_ event: NSEvent, tool: String) {
        guard let model else { return }
        // 上一笔没收到 mouseUp（拖到别的窗口上去松手）：先收掉，别把两笔连成一条
        if drawing { end() }
        let p = convert(event.locationInWindow, from: nil)
        guard bounds.contains(p) else { return }

        // 不抢第一响应者：落笔不需要焦点，抢了会把输入框的光标/输入法踢掉

        let isEraser = tool == "eraser"
        let width = ScratchModel.width(forPressure: pressure(of: event), isEraser: isEraser)
        let pt = StrokePoint(x: Double(p.x), y: Double(p.y), w: Double(width))

        strokeTool = tool
        drawing = true
        lastPoint = p
        model.append(point: pt, toolKind: tool)
        updateDiag(event, width: width)
    }

    private func extend(_ event: NSEvent) {
        guard drawing, let model else { return }
        // 笔画可能被撤销 / 清空掉了（另一个入口触发），别往空数组上续
        guard let last = model.strokes.last, last.t == strokeTool else { end(); return }

        let p = convert(event.locationInWindow, from: nil)
        let dx = p.x - lastPoint.x, dy = p.y - lastPoint.y
        guard dx * dx + dy * dy >= minStep * minStep else { return }

        let isEraser = strokeTool == "eraser"
        let width = ScratchModel.width(forPressure: pressure(of: event), isEraser: isEraser)
        model.extendLast(point: StrokePoint(x: Double(p.x), y: Double(p.y), w: Double(width)))
        lastPoint = p
        updateDiag(event, width: width)
    }

    private func end() {
        drawing = false
        strokeTool = "pen"
    }

    /// 笔压。只有真正的数位笔事件才读 —— 普通鼠标在按下时 pressure 恒为 1，
    /// 不做区分会让鼠标画出来的线一直是 4pt。
    ///
    /// 判据两条（免驱驱动不一定标 tablet）：事件子类型是 tabletPoint，或指向设备是笔。
    nonisolated static func penPressure(subtype: NSEvent.EventSubtype,
                                        deviceType: NSEvent.PointingDeviceType,
                                        pressure: Float) -> Double? {
        guard subtype == .tabletPoint || deviceType == .pen else { return nil }
        return Double(pressure)
    }

    private func pressure(of event: NSEvent) -> Double? {
        Self.penPressure(subtype: event.subtype,
                         deviceType: event.pointingDeviceType,
                         pressure: event.pressure)
    }

    /// 现场诊断（仅 XSOLVE_PEN_DEBUG=1，10Hz 节流）。
    /// 一眼分辨两种失败：显示 `tabletPoint · pen · p=0.31`（有压感）／
    /// 一直显示 `mouse · device? · p=—`（驱动没装，系统只当鼠标）。
    private func updateDiag(_ event: NSEvent, width: CGFloat) {
        guard diagEnabled else { return }
        if lastDiagUpdate > 0, event.timestamp - lastDiagUpdate < 0.1 { return }
        lastDiagUpdate = max(event.timestamp, 0.0001)

        let subtype: String
        switch event.subtype {
        case .tabletPoint: subtype = "tabletPoint"
        case .tabletProximity: subtype = "tabletProximity"
        default: subtype = "mouse"
        }
        let device = event.pointingDeviceType == .pen ? "pen" : "device?"
        let pText = pressure(of: event).map { String(format: "%.2f", $0) } ?? "—"
        let tool = strokeTool == "eraser" ? "eraser" : "pen"
        diagLabel.stringValue = "\(subtype) · \(device) · p=\(pText) · \(tool) "
            + String(format: "%.1f", width) + "pt"
        placeDiagLabel()
    }
}
