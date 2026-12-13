import SwiftUI
import AppKit

// MARK: - 数位板按键「录制」
//
// 面板上点「录制」后，这里挂一个应用级本地监听，把用户按下的**真实按键**抓下来，
// 写进绑定表。为什么必须实测：驱动只把 ExpressKey 翻译成一条普通快捷键，
// 应用拿不到「这是第几颗键」，不同驱动版本/配置档给的组合也不一样。
//
// 三个细节都来自 Web 端同一套实现（frontend/js/scratch.js）：
// ① 修饰键单独按下只产生 flagsChanged（没有 keyDown）→ 要等 0.9s 或松开时结算，
//    否则「驱动把那颗键配成单个 Ctrl」的档位永远录不上；
// ② 录制中按 Esc = 取消，不能把 Esc 录进去（板子键不会映射成 Esc）；
// ③ 驱动把键配成鼠标侧键时压根没有键盘事件 → 当场说明白，别让人以为录制坏了。

@MainActor
final class PadKeyRecorder: ObservableObject {
    /// 单独修饰键的结算延迟（秒），与 Web 端 PAD_LONE_MOD_DELAY_MS 一致
    static let loneDelay: TimeInterval = 0.9

    let bindings: PadKeyBindings

    /// 正在录第几颗键；nil = 没在录制
    @Published private(set) var slot: Int?
    /// 面板底部的反馈行（录到了什么 / 为什么没认出来）
    @Published private(set) var note: String = ""
    /// 已收到、还没等到主键的修饰键（"ctrl+alt"）
    @Published private(set) var pendingMods: String = ""

    private var monitors: [Any] = []
    private var lastFlags: NSEvent.ModifierFlags = []
    private var keySeen = false
    private var loneTimer: DispatchWorkItem?

    var isRecording: Bool { slot != nil }

    init(bindings: PadKeyBindings = .shared) {
        self.bindings = bindings
    }

    deinit {
        for m in monitors { NSEvent.removeMonitor(m) }
        loneTimer?.cancel()
    }

    // MARK: 开始 / 结束

    func start(slot: Int) {
        cancel(silent: true)
        self.slot = slot
        lastFlags = []
        keySeen = false
        pendingMods = ""
        note = "按一下板子上的第 \(slot) 键（Esc 取消）"
        installMonitors()
    }

    /// 取消录制。silent = 只清状态，不改反馈行（开始下一次录制时用）。
    func cancel(_ message: String = "已取消录制", silent: Bool = false) {
        let wasRecording = slot != nil
        stop()
        if !silent, wasRecording || !message.isEmpty { note = message }
    }

    private func stop() {
        removeMonitors()
        slot = nil
        pendingMods = ""
        lastFlags = []
        keySeen = false
        loneTimer?.cancel()
        loneTimer = nil
    }

    // MARK: 监听

    private func installMonitors() {
        removeMonitors()
        let kd = NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { [weak self] e in
            guard let self else { return e }
            return self.handle(event: e) ? nil : e
        }
        // flagsChanged 不消费：修饰键的系统状态还得照常传下去（我们只是旁听）
        let fc = NSEvent.addLocalMonitorForEvents(matching: [.flagsChanged]) { [weak self] e in
            self?.handleFlags(e.modifierFlags)
            return e
        }
        // 驱动把 ExpressKey 配成鼠标侧键时不会有 keydown —— 收到就说清楚
        let mo = NSEvent.addLocalMonitorForEvents(matching: [.otherMouseDown, .rightMouseDown]) { [weak self] e in
            guard let self else { return e }
            return self.handleMouse(button: Int(e.buttonNumber)) ? nil : e
        }
        monitors = [kd, fc, mo]
    }

    private func removeMonitors() {
        for m in monitors { NSEvent.removeMonitor(m) }
        monitors = []
    }

    // MARK: 事件处理（探针直接调这三个方法，走的是与真实监听完全相同的路径）

    /// 返回 true = 已被录制流程消费
    func handle(event: NSEvent) -> Bool {
        guard let slot else { return false }
        // Esc 取消：板子键不会映射成 Esc，用它当出口是安全的
        if event.keyCode == 53 {
            cancel("已取消录制")
            return true
        }
        // 修饰键本身只走 flagsChanged，这里忽略（否则会记成 "ctrl+ctrl" 这种废组合）
        if PadKeyToken.isModifierKeyCode(event.keyCode) { return true }

        keySeen = true
        loneTimer?.cancel()
        loneTimer = nil
        pendingMods = ""

        guard let combo = PadKeyToken.combo(of: event) else {
            // 认不出别假装成功：把原始字段摊出来，照着回一句就能把映射补进内置表
            note = "没认出这个键：keyCode=\(event.keyCode) key=\(event.charactersIgnoringModifiers ?? "-")，"
                + "再按一次或换一颗键（Esc 取消）"
            return true
        }
        apply(combo: combo,
              key: event.charactersIgnoringModifiers,
              keyCode: Int(event.keyCode),
              slot: slot,
              suffix: Self.suffix(for: combo))
        return true
    }

    /// 修饰键状态变化。收的是 flags 而不是 NSEvent —— `.flagsChanged` 没法用
    /// `NSEvent.otherEvent` 合成，探针要能走同一条路径就必须把输入收窄到 flags 本身。
    func handleFlags(_ modifierFlags: NSEvent.ModifierFlags) {
        guard slot != nil else { return }
        let flags = modifierFlags.intersection(.deviceIndependentFlagsMask)
        let pressed = flags.rawValue & ~lastFlags.rawValue != 0
        lastFlags = flags
        let mods = PadKeyToken.modifiers(flags: flags)

        if pressed, !mods.isEmpty {
            keySeen = false
            pendingMods = mods.joined(separator: "+")
            loneTimer?.cancel()
            let work = DispatchWorkItem { [weak self] in self?.settleLoneModifier() }
            loneTimer = work
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.loneDelay, execute: work)
            note = "收到 \(PadKeyBindings.pretty(pendingMods))，再按板子上的那颗键"
                + "（若这颗键只发修饰键，\(Int(Self.loneDelay)) 秒后自动采用；Esc 取消）"
            return
        }
        // 全部松开且期间没有主键 → 这颗键本身就是一个修饰键
        if mods.isEmpty, !pendingMods.isEmpty, !keySeen {
            settleLoneModifier()
        }
    }

    func handleMouse(button: Int) -> Bool {
        guard slot != nil else { return false }
        note = "这颗键发的是鼠标键 \(button)（不是键盘事件）。"
            + "要在驱动里把它改成键盘快捷键（推荐 F13~F20），才能绑功能。"
        return true
    }

    // MARK: 结算

    private func settleLoneModifier() {
        loneTimer?.cancel()
        loneTimer = nil
        guard let slot, !pendingMods.isEmpty, !keySeen else { return }
        let combo = pendingMods
        pendingMods = ""
        apply(combo: combo, key: nil, keyCode: nil, slot: slot,
              suffix: "（这颗键单独发的是 \(PadKeyBindings.pretty(combo))：只在孤立按下时触发，组合键照常）")
    }

    private func apply(combo: String, key: String?, keyCode: Int?, slot: Int, suffix: String) {
        bindings.setCombo(combo, slot: slot, rawKey: key, rawKeyCode: keyCode)
        let action = bindings.action(forSlot: slot)
        note = "第 \(slot) 键 = \(PadKeyBindings.pretty(combo)) → \(action.label)" + suffix
            + (action == .unassigned ? "（这颗键还没选功能，先在左边选一个才会生效）" : "")
        stop()
    }

    /// 录到这个组合时要追加的提示（危险组合 / 裸键）
    static func suffix(for combo: String) -> String {
        if let risky = PadKeyBindings.riskyLabel(for: combo) {
            return "（注意：键盘上 \(risky) 的原有行为也会跟着改掉）"
        }
        if PadKeyBindings.isBare(combo) {
            return "（驱动没给修饰键：只在笔停在草稿区时响应，日常打字不受影响）"
        }
        return ""
    }
}
