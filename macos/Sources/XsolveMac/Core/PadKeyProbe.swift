import SwiftUI
import AppKit

// MARK: - 数位板按键「可配置性」探针
//
// 用法：XsolveMac --uipadkeys
//
// 验的是「录制 → 绑定 → 生效 → 持久化」这条链，而不是 UI 长相：
// ① 8 个槽位的默认动作（与 Web 端 PAD_SLOT_DEFAULT 逐项对齐）；
// ② NSEvent → 组合字符串的归一化（ANSI keyCode 优先：⇧⌘1 不能变成 "!"、俄语布局不能失效）；
// ③ 录制路径（真实 handle(event:)）：录到组合、绑定落库、事件被消费、Esc 取消；
// ④ 冲突处理（同一组合只能属于一颗键）、「不映射」删除、全部清除；
// ⑤ 持久化（换一个实例从同一 UserDefaults 读回来 —— 重开应用还在）；
// ⑥ 危险组合 / 裸键 / 单独修饰键的判定与提示文案。
//
// ⚠️ 用独立 UserDefaults suite，绝不碰用户真实的 xsolve.padKeys.v1。

@MainActor
enum PadKeyProbe {
    static var active: Bool { CommandLine.arguments.contains("--uipadkeys") }

    private static var failures = 0

    private static func check(_ name: String, _ ok: Bool, _ detail: String = "") {
        if ok { print("  ✓ \(name)") } else { print("  ✗ \(name)  \(detail)"); failures += 1 }
    }

    private static func keyEvent(_ keyCode: UInt16, flags: NSEvent.ModifierFlags,
                                 chars: String = "") -> NSEvent {
        NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags,
                         timestamp: ProcessInfo.processInfo.systemUptime,
                         windowNumber: 0, context: nil,
                         characters: chars.isEmpty ? "\u{F700}" : chars,
                         charactersIgnoringModifiers: chars.isEmpty ? "\u{F700}" : chars,
                         isARepeat: false, keyCode: keyCode)!
    }

    static func runAndExit() {
        print("=== 数位板按键（可配置性）探针 ===")

        let suite = "xsolve.padkeys.probe"
        guard let defaults = UserDefaults(suiteName: suite) else {
            print("✗ 建不出 UserDefaults suite"); exit(1)
        }
        defaults.removePersistentDomain(forName: suite)
        let store = PadKeyBindings(defaults: defaults)

        // ---- ① 默认槽位 ----
        print("· 默认动作：\((1...PadKeyBindings.slotCount).map { store.action(forSlot: $0).label })")
        let wantDefaults: [PadAction] = [.pen, .eraser, .undo, .clear, .cycleInk, .recognize, .unassigned, .unassigned]
        check("8 个槽位默认动作与 Web 端一致",
              (1...8).allSatisfy { store.action(forSlot: $0) == wantDefaults[$0 - 1] },
              "\((1...8).map { store.action(forSlot: $0).rawValue })")

        // ---- ② NSEvent → 组合归一化 ----
        // keyCode 26 = 7，18 = 1，40 = k，6 = z，80 = F19
        let ctrlAlt7 = keyEvent(26, flags: [.control, .option], chars: "7")
        check("⌃⌥7 → ctrl+alt+7", PadKeyToken.combo(of: ctrlAlt7) == "ctrl+alt+7",
              PadKeyToken.combo(of: ctrlAlt7) ?? "nil")

        // ⇧⌘1：charactersIgnoringModifiers 会给 "!"，必须仍认成 1
        let shiftCmd1 = keyEvent(18, flags: [.shift, .command], chars: "!")
        // 修饰键顺序与 Web 端 comboOf 一致：ctrl → meta → alt → shift
        check("⇧⌘1 → meta+shift+1（不认成 !）", PadKeyToken.combo(of: shiftCmd1) == "meta+shift+1",
              PadKeyToken.combo(of: shiftCmd1) ?? "nil")

        // 俄语布局：keyCode 6 是 z，字符给的是 "я"
        let ruZ = keyEvent(6, flags: [.command], chars: "я")
        check("非拉丁布局按 keyCode 认键（⌘Z）", PadKeyToken.combo(of: ruZ) == "meta+z",
              PadKeyToken.combo(of: ruZ) ?? "nil")

        let f19 = keyEvent(80, flags: [], chars: "")
        check("F19（keyCode 80）→ f19", PadKeyToken.combo(of: f19) == "f19",
              PadKeyToken.combo(of: f19) ?? "nil")

        check("板子专用判定：f19 / ⌃⌥7 算虚拟键，裸 7 不算",
              PadKeyBindings.isVirtual("f19") && PadKeyBindings.isVirtual("ctrl+alt+7")
              && !PadKeyBindings.isVirtual("7"))

        // ---- ③ 录制路径（真实的 handle(event:)，与本地监听同一条代码）----
        let recorder = PadKeyRecorder(bindings: store)
        recorder.start(slot: 7)
        check("开始录制后处于录制态", recorder.slot == 7 && recorder.isRecording)
        let consumed = recorder.handle(event: ctrlAlt7)
        check("录制消费了这次按键", consumed)
        check("录制结束（槽位清空）", recorder.slot == nil)
        check("第 7 键录到 ctrl+alt+7", store.combo(forSlot: 7) == "ctrl+alt+7",
              store.combo(forSlot: 7))
        check("录制反馈里有槽位与组合", recorder.note.contains("第 7 键") && recorder.note.contains("⌃⌥7"),
              recorder.note)

        // 录到了但功能还是「不映射」→ 不该生效，提示里要说明
        check("默认不映射的键录完仍不生效", store.binding(forCombo: "ctrl+alt+7") == nil)
        check("提示里说明了还没选功能", recorder.note.contains("还没选功能"), recorder.note)

        store.setAction(.recognize, slot: 7)
        check("选了「识别草稿」后该组合生效",
              store.binding(forCombo: "ctrl+alt+7")?.action == .recognize)
        check("生效时报告是第 7 键", store.binding(forCombo: "ctrl+alt+7")?.slot == 7)

        // Esc 取消：不能把 Esc 录进去
        recorder.start(slot: 8)
        let esc = keyEvent(53, flags: [], chars: "\u{1B}")
        _ = recorder.handle(event: esc)
        check("录制中 Esc = 取消（没被录进绑定）",
              store.combo(forSlot: 8).isEmpty && recorder.slot == nil, store.combo(forSlot: 8))

        // ---- ④ 冲突 / 不映射 / 全部清除 ----
        store.setAction(.pen, slot: 8)
        store.setCombo("ctrl+alt+7", slot: 8)
        check("同一组合撞车：后来者拿走，前一颗退回未录制",
              store.combo(forSlot: 8) == "ctrl+alt+7" && store.combo(forSlot: 7).isEmpty,
              "7=\(store.combo(forSlot: 7)) 8=\(store.combo(forSlot: 8))")
        check("撞车时前一颗粒的功能保留", store.action(forSlot: 7) == .recognize)
        check("组合现在只映射到第 8 键", store.binding(forCombo: "ctrl+alt+7")?.slot == 8)

        store.setCombo("f19", slot: 8)
        store.setAction(.unassigned, slot: 8)
        check("设成「不映射」= 条目删除", store.slots[8] == nil && store.combo(forSlot: 8).isEmpty)
        check("删除后该组合不再生效", store.binding(forCombo: "f19") == nil)

        // ---- ⑤ 持久化 ----
        // 上一步的撞车把第 7 键的组合清掉了（功能还在），另录一条干净的再验读回
        store.setCombo("f19", slot: 3)
        let reloaded = PadKeyBindings(defaults: UserDefaults(suiteName: suite)!, storageKey: PadKeyBindings.storageKey)
        check("换实例能从 UserDefaults 读回绑定（重开应用还在）",
              reloaded.combo(forSlot: 3) == "f19" && reloaded.action(forSlot: 3) == .undo
              && reloaded.action(forSlot: 7) == .recognize,
              "3=\(reloaded.combo(forSlot: 3))/\(reloaded.action(forSlot: 3).label) 7=\(reloaded.action(forSlot: 7).label)")
        check("未配置的槽位读回仍是默认", reloaded.action(forSlot: 8) == .unassigned
              && reloaded.combo(forSlot: 8).isEmpty)

        reloaded.clearAll()
        let cleared = PadKeyBindings(defaults: UserDefaults(suiteName: suite)!)
        check("全部清除后回到默认（持久化也清了）",
              cleared.combo(forSlot: 3).isEmpty && cleared.action(forSlot: 3) == .undo
              && cleared.combo(forSlot: 7).isEmpty)

        // ---- ⑥ 提示文案 ----
        check("⌘Z 标为危险组合", PadKeyBindings.riskyLabel(for: "meta+z") != nil,
              PadKeyBindings.riskyLabel(for: "meta+z") ?? "nil")
        check("⌃⌥7 不算危险", PadKeyBindings.riskyLabel(for: "ctrl+alt+7") == nil)
        check("裸键判定：7 是裸键，f19 / ⌃7 不是",
              PadKeyBindings.isBare("7") && !PadKeyBindings.isBare("f19")
              && !PadKeyBindings.isBare("ctrl+7"))
        check("单独修饰键判定", PadKeyBindings.isLoneModifier("ctrl")
              && !PadKeyBindings.isLoneModifier("ctrl+7"))
        check("组合可读化：ctrl+alt+7 → ⌃⌥7", PadKeyBindings.pretty("ctrl+alt+7") == "⌃⌥7",
              PadKeyBindings.pretty("ctrl+alt+7"))
        check("空格迁移：\"ctrl+ \" → ctrl+space",
              PadKeyBindings.normalizeComboToken("ctrl+ ") == "ctrl+space")

        // 单独修饰键：只按修饰键时要靠 flagsChanged 结算，不能丢
        let lone = PadKeyRecorder(bindings: store)
        store.setCombo("ctrl", slot: 5)
        store.setAction(.cycleInk, slot: 5)
        lone.start(slot: 6)
        lone.handleFlags([.control])
        check("单独按修饰键：进入等待状态", lone.pendingMods == "ctrl", lone.pendingMods)
        lone.handleFlags([])
        check("松开后结算为 ctrl 并写入绑定", store.combo(forSlot: 6) == "ctrl",
              store.combo(forSlot: 6))
        check("单独修饰键的提示说明了「孤立按下」", lone.note.contains("孤立按下"), lone.note)

        // 鼠标侧键：驱动把键配成鼠标键时要说清楚（否则用户以为录制坏了）
        let mouse = PadKeyRecorder(bindings: store)
        mouse.start(slot: 4)
        _ = mouse.handleMouse(button: 3)
        check("鼠标侧键给出可执行的提示", mouse.note.contains("鼠标键"), mouse.note)
        check("鼠标侧键不会污染绑定", store.combo(forSlot: 4).isEmpty)

        // ---- ⑦ 输入层解析：组合 → 动作（录制的优先，没录过落回内置表）----
        store.clearAll()
        store.setCombo("meta+z", slot: 2)
        store.setAction(.clear, slot: 2)
        check("输入的 ⌘Z 改绑「清空」后不再撤销",
              ScratchInputNSView.tabletAction(forCombo: "meta+z", bindings: store) == .clear)
        check("没录过的组合仍走内置别名表（⌃⌥6 = 识别草稿）",
              ScratchInputNSView.tabletAction(forCombo: "ctrl+alt+6", bindings: store) == .recognize)
        store.clearAll()
        check("清掉录制后 ⌘Z 回到内置的撤销",
              ScratchInputNSView.tabletAction(forCombo: "meta+z", bindings: store) == .undo)
        check("设成「不映射」的组合解析为 nil（交回系统）",
              ScratchInputNSView.tabletAction(forCombo: "f19", bindings: store) == nil)

        // ---- ⑦ 面板离屏渲染：8 行排版、录制态文案不撑破 ----
        store.clearAll()
        store.setCombo("f13", slot: 1)
        store.setAction(.pen, slot: 1)
        store.setCombo("ctrl+alt+7", slot: 3)
        store.setAction(.undo, slot: 3)
        store.setCombo("ctrl", slot: 5)
        store.setAction(.cycleInk, slot: 5)
        if let path = renderDialog(bindings: store) {
            check("面板离屏渲染出图（目视检查见 \(path)）", true, path)
        } else {
            check("面板离屏渲染出图", false, "没拿到 PNG")
        }

        defaults.removePersistentDomain(forName: suite)

        print(failures == 0 ? "\n结果：全部通过" : "\n结果：\(failures) 项失败")
        exit(failures == 0 ? 0 : 1)
    }

    // MARK: 面板离屏渲染

    private static func spin(_ seconds: TimeInterval) {
        let until = Date().addingTimeInterval(seconds)
        while Date() < until { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
    }

    /// 把面板挂到离屏 NSHostingView 上渲染成 PNG —— 空间够不够、文案会不会被裁，
    /// 只能看出来的东西就让它出图。
    private static func renderDialog(bindings: PadKeyBindings) -> String? {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let host = NSHostingView(rootView: AnyView(
            PadKeysDialog(bindings: bindings, onClose: {})
                .environment(\.colorScheme, .light)
        ))
        host.appearance = NSAppearance(named: .aqua)
        host.frame = NSRect(x: 0, y: 0, width: 560, height: 600)
        host.layoutSubtreeIfNeeded()
        let fitting = host.fittingSize
        print("  · 面板自适应尺寸 \(Int(fitting.width))×\(Int(fitting.height))")
        host.frame = NSRect(x: 0, y: 0, width: 560, height: max(fitting.height, 260))
        spin(0.35)
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return nil }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { return nil }
        let dir = "/tmp/xsolve-tools"
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        let path = dir + "/padkeys.png"
        try? png.write(to: URL(fileURLWithPath: path))
        return path
    }
}
