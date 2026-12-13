import SwiftUI
import AppKit

// MARK: - 数位板按键面板（对齐 Web 端 #pad-keys-dialog）
//
// 8 颗键各一行：功能下拉 + 录到的组合 + 「录制」。录到的组合是权威 —— 内置别名表
// 只是「没录制时的默认约定」。面板本身不接管按键，录制由 PadKeyRecorder 负责。

struct PadKeysDialog: View {
    @ObservedObject var bindings: PadKeyBindings = .shared
    @StateObject private var recorder = PadKeyRecorder()
    var onClose: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            header
            explanation
            VStack(spacing: 6) {
                ForEach(1...PadKeyBindings.slotCount, id: \.self) { slot in
                    row(slot)
                }
            }
            noteLine
            footer
        }
        .padding(18)
        .frame(width: 560)
        // 高度按内容收：不给固定/可伸缩的 frame 时 sheet 的自适应高度会被拉出一段空白
        .fixedSize(horizontal: false, vertical: true)
        .background(Color.canvasBG)
        // 录制中关窗 / 切 sheet：必须把监听摘掉，否则下一次 Ctrl 会被结算进一个不存在的录制
        .onDisappear { recorder.cancel("", silent: true) }
        .background(
            Button("") {
                // Esc 关窗；录制中 Esc 已被 recorder 先消费（取消录制），到不了这里
                recorder.cancel("", silent: true)
                onClose()
            }
            .keyboardShortcut(.cancelAction)
            .opacity(0)
            .frame(width: 0, height: 0)
            .accessibilityHidden(true)
        )
    }

    // MARK: 头部

    private var header: some View {
        HStack(spacing: 9) {
            Image(systemName: "keyboard")
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(Color.brand)
                .frame(width: 26, height: 26)
                .background(Color.brandSoft, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            VStack(alignment: .leading, spacing: 1) {
                Text("数位板按键")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(Color.inkPrimary)
                Text("板子上的键在应用里只是一条普通快捷键：先录制实测，再决定它做什么")
                    .font(.system(size: 11))
                    .foregroundStyle(Color.textSecondary)
            }
            Spacer(minLength: 0)
        }
    }

    private var explanation: some View {
        Text("点「录制」，再按一下板子上的那颗键，就会记下它实际发来的组合并绑到左边选的功能。"
             + "驱动把键配成裸字母/裸数字也能录 —— 这类键只在笔停在草稿区时响应，不干扰打字；"
             + "把整颗键只配成一个修饰键（比如单独的 ⌃）也能录，松开时触发，⌃C 之类组合键照常。"
             + "想让识别 100% 可靠，就在驱动里把这颗键配成 F13~F20：那些键只有板子发得出来，应用也不会认错。"
             + "第 7、8 颗默认「不映射」，保持驱动原有功能。")
            .font(.system(size: 11.5))
            .foregroundStyle(Color.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
            .lineSpacing(2)
    }

    // MARK: 单行

    private func row(_ slot: Int) -> some View {
        let combo = bindings.combo(forSlot: slot)
        let recording = recorder.slot == slot

        return HStack(spacing: 9) {
            Text("第 \(slot) 键")
                .font(.system(size: 12.5, weight: .medium))
                .monospacedDigit()
                .foregroundStyle(Color.textSecondary)
                .frame(width: 58, alignment: .leading)

            Picker("", selection: actionBinding(slot)) {
                ForEach(PadAction.allCases) { Text($0.label).tag($0) }
            }
            .labelsHidden()
            .frame(width: 108)

            Text(comboLabel(combo, recording: recording))
                // 不用等宽：等宽字体把 ⌃ 画成 "^"，看起来像录了个脱字符
                .font(.system(size: 11.5))
                .foregroundStyle(recording ? Color.brand : (combo.isEmpty ? Color.textTertiary : Color.inkPrimary))
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
                .help(comboTip(slot, combo: combo, recording: recording))

            Button(recording ? "按键中…" : (combo.isEmpty ? "录制" : "重录")) {
                if recording {
                    recorder.cancel("已取消录制")
                } else {
                    recorder.start(slot: slot)
                }
            }
            .buttonStyle(.studioSecondaryCompact)
            .frame(width: 62)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(recording ? Color.brandSoft : Color.surface)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .stroke(recording ? Color.brand : Color.hairline, lineWidth: 1)
        )
    }

    private var noteLine: some View {
        Text(recorder.note.isEmpty ? " " : recorder.note)
            .font(.system(size: 11.5))
            .foregroundStyle(recorder.isRecording ? Color.brand : Color.textSecondary)
            .fixedSize(horizontal: false, vertical: true)
            // 固定高度：给 minHeight 的话 VStack 会把多余高度全分给它，底部被拉出一大片空白
            // 两行足够放下最长的反馈（鼠标侧键 / 单独修饰键），固定住免得录制时面板跳动
            .frame(height: 36, alignment: .topLeading)
            .padding(.horizontal, 2)
    }

    // MARK: 底部

    private var footer: some View {
        HStack(spacing: 8) {
            Button("全部清除") {
                recorder.cancel("已清除全部录制，按键回到内置默认")
                bindings.clearAll()
            }
            .buttonStyle(.studioSecondaryCompact)
            .help("清掉所有录制，回到「⌃⌥1..6 / F13..F18」内置约定")
            Spacer()
            Text("录到的组合优先于内置默认")
                .font(.system(size: 11))
                .foregroundStyle(Color.textTertiary)
            Button("完成") {
                recorder.cancel("", silent: true)
                onClose()
            }
            .buttonStyle(.primaryInk)
            .keyboardShortcut(.defaultAction)
        }
    }

    // MARK: 绑定 / 文案

    private func actionBinding(_ slot: Int) -> Binding<PadAction> {
        Binding(get: { bindings.action(forSlot: slot) },
                set: { bindings.setAction($0, slot: slot) })
    }

    private func comboLabel(_ combo: String, recording: Bool) -> String {
        if recording { return recorder.pendingMods.isEmpty ? "等待按键…" : PadKeyBindings.pretty(recorder.pendingMods) + " + ?" }
        guard !combo.isEmpty else { return "未录制" }
        if PadKeyBindings.isLoneModifier(combo) { return PadKeyBindings.pretty(combo) + " · 松开触发" }
        if PadKeyBindings.isBare(combo) { return PadKeyBindings.pretty(combo) + " · 裸键" }
        return PadKeyBindings.pretty(combo)
    }

    private func comboTip(_ slot: Int, combo: String, recording: Bool) -> String {
        if recording { return "正等着你按板子上的第 \(slot) 键；再点一下「按键中…」= 取消" }
        guard !combo.isEmpty else { return "点「录制」再按一下板子上的这颗键" }
        var tip = combo
        if let raw = bindings.slots[slot]?.rawKeyCode { tip += "\n原始值 keyCode=\(raw)" }
        if PadKeyBindings.isLoneModifier(combo) {
            tip += "\n驱动把这颗键配成了单个修饰键：按下不触发，松开时才触发（组合键照常）"
        }
        if PadKeyBindings.isBare(combo) {
            tip += "\n裸键：只在笔停在草稿区时响应，日常打字不受影响"
        }
        if let risky = PadKeyBindings.riskyLabel(for: combo) {
            tip += "\n注意：键盘上 \(risky) 的原有行为也会跟着改掉"
        }
        return tip
    }
}
