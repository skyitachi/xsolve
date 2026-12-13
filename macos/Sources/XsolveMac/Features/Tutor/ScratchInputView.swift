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
// 除了笔迹，这里还接**数位板按键**：ExpressKey / 笔侧键在系统里就是普通 keyDown，
// 用本地事件监听认（见「数位板快捷键」一节），并且只在笔停在画布上时接管。
//
// 现场自查：`XSOLVE_PEN_DEBUG=1` 启动时会常驻一行诊断（事件类型 / 压力 / 线宽），
// 用来一眼分辨「驱动没给压感」和「给了但映射不对」。默认关闭。

struct ScratchInputView: NSViewRepresentable {
    /// 不观察 model：笔迹变化由 Canvas 负责重绘，这一层只在光标 / 让路区域变化时更新
    let model: ScratchModel
    var cursorTool: String
    /// 不接管事件的区域（画布本地坐标、左上原点）：底部悬浮 Dock
    var blockedRegions: [CGRect] = []
    /// 数位板「识别草稿」键的回调（与 Dock 上的按钮同一个动作）
    var onRecognize: (() -> Void)? = nil

    func makeNSView(context: Context) -> ScratchInputNSView {
        let v = ScratchInputNSView()
        v.model = model
        v.blockedRegions = blockedRegions
        v.cursorTool = cursorTool
        v.onRecognize = onRecognize
        return v
    }

    func updateNSView(_ v: ScratchInputNSView, context: Context) {
        v.model = model
        v.onRecognize = onRecognize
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

    /// 数位板「识别草稿」键 → 与 Dock 上的按钮同一个回调
    var onRecognize: (() -> Void)?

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
        installKeyMonitor() // 窗口没了要顺手把键盘监听摘掉
        guard let win = window else { return }
        NotificationCenter.default.removeObserver(
            self, name: NSWindow.didResignKeyNotification, object: nil)
        NotificationCenter.default.addObserver(
            self, selector: #selector(windowLostFocus),
            name: NSWindow.didResignKeyNotification, object: win)
    }

    deinit {
        // 直接在 deinit 里摘监听（不转发给实例方法）：deinit 是 nonisolated 的，
        // 调用 @MainActor 方法在 Swift 6 模式下会报隔离错误
        if let m = keyMonitor { NSEvent.removeMonitor(m) }
        NotificationCenter.default.removeObserver(self)
    }

    @objc private func windowLostFocus() { end() }

    // MARK: 数位板快捷键（XP-Pen / 绘王 ExpressKeys + 笔侧键）
    //
    // 板子在 App 里同样是「隐形」的：ExpressKey / 笔侧键都由驱动翻译成一条系统
    // 键盘快捷键再送进来，所以「认出板子的按键」= 认出键盘上的快捷键组合。
    // 各家驱动默认档不统一（⌘Z、⌃Z、⌥⌘Z 都见过），下表按「动作 → 若干等价组合」
    // 排列，多收几条别名，用户不必去驱动里改映射。
    //
    // 为什么用「笔悬停在画布上」当开关：这一层刻意不抢第一响应者（不踢掉输入框的
    // 输入法），所以上课时焦点常常还留在聊天输入框里。若是上来就吞 ⌘Z，会把
    // 「撤销刚打的字」抢走；用指针位置判断，正好是「笔在纸上时按得动，在别处打字
    // 时不动」，也不用新增焦点管理。
    private var keyMonitor: Any?
    /// 已按下、还没松开的「单独修饰键」（只在它被录制成绑定时才跟踪）
    private var loneModCombo: String?
    /// 这次按住修饰键期间有没有按过别的键（按过就不能算「孤立按下」）
    private var loneModKeySeen = false

    private func installKeyMonitor() {
        removeKeyMonitor()
        guard window != nil else { return }
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .flagsChanged]) { [weak self] event in
            guard let self else { return event }
            // 修饰键只会走 flagsChanged（没有 keyDown）：单独按一下就松开的那颗键要在这儿认
            if event.type == .flagsChanged {
                self.handleFlagsChanged(event)
                return event
            }
            return self.handleTabletKey(event) ? nil : event
        }
    }

    private func removeKeyMonitor() {
        if let m = keyMonitor { NSEvent.removeMonitor(m) }
        keyMonitor = nil
        loneModCombo = nil
        loneModKeySeen = false
    }

    /// 「驱动把这颗键配成了单个修饰键」的判定：按下不触发，**松开**时才触发。
    /// 只在确实录过这条绑定时才跟踪，免得为日常的 Ctrl/Shift 平添状态。
    private func handleFlagsChanged(_ event: NSEvent) {
        guard let win = window, win.isKeyWindow, event.window === win else { return }
        let mods = PadKeyToken.modifiers(of: event)
        if mods.count == 1, let combo = mods.first,
           PadKeyBindings.shared.binding(forCombo: combo) != nil {
            if loneModCombo != combo {
                loneModCombo = combo
                loneModKeySeen = false
            }
            return
        }
        guard mods.isEmpty, let combo = loneModCombo else { return }
        loneModCombo = nil
        let usedWithKey = loneModKeySeen
        loneModKeySeen = false
        guard !usedWithKey else { return }
        guard let bound = PadKeyBindings.shared.binding(forCombo: combo), penOverCanvas(),
              let action = Self.tabletAction(for: bound.action) else { return }
        run(action)
    }

    /// 笔是否正停在草稿区（这一层刻意不抢第一响应者，所以不能靠焦点判断）
    private func penOverCanvas() -> Bool {
        guard let win = window else { return false }
        let p = convert(win.mouseLocationOutsideOfEventStream, from: nil)
        return bounds.contains(p)
    }

    /// 枚举与下面是 internal（非 private）只为让 `--uipadkeys` 断言「组合 → 动作」这一层
    enum TabletAction: Equatable {
        case undo, redo, pen, eraser, clear, recognize
        /// 依次切换三色墨水（Dock 上三个色点是一组，只占一颗键）
        case cycleInk
        /// 不该发生任何事、但必须被吞掉：浏览器 / 系统的原生快捷键（如 ⌘O 打开文件）。
        /// 数位板驱动里这是高频默认映射，按到就会弹系统面板，纯属意外伤害。
        case silenced
    }

    /// 返回 true = 已消费（不再传给第一响应者）
    private func handleTabletKey(_ event: NSEvent) -> Bool {
        guard let win = window, win.isKeyWindow, event.window === win else { return false }
        // 按住修饰键期间按了别的键 → 这一下不是「孤立按下单个修饰键」，不能触发松手动作
        loneModKeySeen = true
        guard let combo = PadKeyToken.combo(of: event) else { return false }
        guard let action = Self.tabletAction(forCombo: combo) else { return false }
        // 静音类只要「本窗口是前台窗口」就吞，不看笔停在哪儿 —— 它本来就不做动作，
        // 拦的只是系统/浏览器的原生反应（⌘O 打开文件）。作用范围仅限本应用窗口，
        // 别的应用里按同一个键照旧。
        if case .silenced = action { return true }
        // 板子专用组合（F13~F20 / (⌘|⌃)⌥+数字）物理上只有板子发得出来，不要求笔停在画布上 ——
        // 按「识别草稿」时笔往往已经离开纸面。其余动作仍只在笔位于画布范围内时接管，
        // 免得把对话输入框里的 ⌘Z 抢走。
        guard PadKeyBindings.isVirtual(combo) || penOverCanvas() else { return false }
        run(action)
        return true
    }

    private func run(_ action: TabletAction) {
        guard let model else { return }
        switch action {
        case .undo: model.undo()
        case .redo: model.redo()
        case .pen: model.tool = "pen"
        case .eraser: model.tool = "eraser"
        case .clear: model.clear()
        case .recognize: onRecognize?()
        case .cycleInk: model.cycleInk()
        case .silenced: break // 只吞事件，不做动作
        }
    }

    private static func tabletAction(for action: PadAction) -> TabletAction? {
        switch action {
        case .pen: return .pen
        case .eraser: return .eraser
        case .undo: return .undo
        case .clear: return .clear
        case .cycleInk: return .cycleInk
        case .recognize: return .recognize
        case .unassigned: return nil
        }
    }

    /// 数位板按键 → 动作。**用户录制过的绑定优先**（实测出来的组合才是权威），
    /// 没录过才落回内置别名表。`bindings` 可注入，只为让探针用独立配置验这条接缝。
    static func tabletAction(forCombo combo: String,
                             bindings: PadKeyBindings = .shared) -> TabletAction? {
        if let bound = bindings.binding(forCombo: combo) {
            return tabletAction(for: bound.action)
        }
        return builtinAction(forCombo: combo)
    }

    /// 内置别名表：没录制过时的默认约定。
    /// ⌘Z / ⌃Z 撤销，⌘⇧Z / ⌘Y 重做，⌘1/⌘2 画笔橡皮，⇧⌘K 清空，⌘↩ 识别草稿；
    /// 裸字母 B / E 只在笔停在画布上时生效（绘图软件的老习惯）。
    /// 另有一组「板子顺序位」：前 6 颗键依次 = 画笔、橡皮、撤销、清空、切换墨色、
    /// 识别草稿（与 Dock 从左到右一致，三个色点算一个动作），用 ⌃⌥1..6 或 F13..F18 表达。
    private static func builtinAction(forCombo combo: String) -> TabletAction? {
        let parts = combo.split(separator: "+").map(String.init)
        guard let key = parts.last else { return nil }
        let hasCmd = parts.contains("meta")
        let hasCtrl = parts.contains("ctrl")
        let shift = parts.contains("shift")
        let alt = parts.contains("alt")

        // 板子顺序位（必须放在「⌥+字母走输入法」那条之前：⌃⌥数字 不是输入法路径）
        if alt, hasCmd || hasCtrl, let n = Int(key), (1...6).contains(n) {
            let seq: [TabletAction] = [.pen, .eraser, .undo, .clear, .cycleInk, .recognize]
            return seq[n - 1]
        }

        if hasCmd || hasCtrl {
            if alt && !hasCmd { return nil } // ⌥+字母走输入法，别抢
            switch key {
            case "z": return shift ? .redo : .undo
            case "y": return shift ? nil : .redo
            case "1": return .pen
            case "2": return .eraser
            case "k": return shift ? .clear : nil // 不接裸 ⌘K / Delete，误触代价太大
            case "return": return .recognize
            // ⌘O / ⌃O：驱动里的「打开」默认档。这个 App 没有「打开文件」这件事可做，
            // 吞掉它，别让系统去弹 NSOpenPanel。
            case "o": return .silenced
            default: return nil
            }
        }
        if shift || alt { return nil }
        switch key {
        case "b": return .pen
        case "e": return .eraser
        // F13..F18：驱动把 ExpressKey 映射成功能键的写法（与 ⌃⌥1..6 等价）
        case "f13": return .pen
        case "f14": return .eraser
        case "f15": return .undo
        case "f16": return .clear
        case "f17": return .cycleInk
        case "f18": return .recognize
        default: return nil
        }
    }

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
