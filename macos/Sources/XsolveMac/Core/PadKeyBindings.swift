import SwiftUI
import AppKit

// MARK: - 数位板按键：可配置绑定表（对齐 Web 端 frontend/js/scratch.js 的 padBindings）
//
// 为什么必须有「录制」这一步：ExpressKey / 笔侧键在应用里只是驱动翻译出来的一条普通
// 键盘快捷键，应用既拿不到「这是第几颗键」，也不知道驱动把它配成了什么 —— 不同驱动
// 版本、不同应用配置档给的组合都不一样（⌘Z / ⌃Z / ⌥⌘Z / ⌃O 都见过）。所以对应关系
// 只能实测：用户点某一行「录制」，按一下板子上那颗键，记下它**实际发来**的组合，
// 再绑到功能上。录下来的绑定优先于内置别名表（它才是权威）。
//
// 存 UserDefaults：重启应用、重新打包安装都还在。键名与 Web 端一致（xsolve.padKeys.v1），
// 但两端各存各的（浏览器 localStorage / 应用 UserDefaults），互不影响。

/// 一颗板子键能绑的功能。取值与 Web 端 PAD_ACTION_LABEL 的 key 完全一致，方便两端对照排查。
enum PadAction: String, CaseIterable, Identifiable {
    case pen, eraser, undo, clear, cycleInk, recognize
    /// 「不映射」= 交回驱动。rawValue 与 Web 端一致（"none"），但 Swift 里叫 none 会跟
    /// Optional.none 撞（`x == .none` 会被推成 Optional），所以改叫 unassigned。
    case unassigned = "none"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .pen: return "画笔"
        case .eraser: return "橡皮"
        case .undo: return "撤销"
        case .clear: return "清空"
        case .cycleInk: return "切换墨色"
        case .recognize: return "识别草稿"
        case .unassigned: return "不映射"
        }
    }

    /// 非法 / 缺失时的兜底：按槽位取默认动作（与 Web 的 normalizePadAction 一致）
    static func normalize(_ raw: String?, slot: Int) -> PadAction {
        if let raw, let a = PadAction(rawValue: raw) { return a }
        guard slot >= 1, slot <= PadKeyBindings.defaultActions.count else { return .unassigned }
        return PadAction(rawValue: PadKeyBindings.defaultActions[slot - 1]) ?? .unassigned
    }
}

/// 一颗键的绑定：录到的组合 + 分到的功能 + 录制时的原始字段（排查驱动映射用）
struct PadKeyBinding: Codable, Equatable {
    var combo: String
    var action: String
    var rawKey: String?
    var rawKeyCode: Int?
}

// MARK: - 绑定表（单例 + 可注入 UserDefaults，探针用独立 suite 不污染用户配置）

final class PadKeyBindings: ObservableObject {
    static let shared = PadKeyBindings()

    /// 板子上的键数（XP-Pen Deco Mini7 是 8 颗；多出来的键驱动里配成别的组合，不在槽位里）
    static let slotCount = 8
    /// 8 个槽位的默认功能；第 7、8 颗默认「不映射」，保持驱动原有功能
    static let defaultActions = ["pen", "eraser", "undo", "clear", "cycleInk", "recognize", "none", "none"]
    static let storageKey = "xsolve.padKeys.v1"

    private let defaults: UserDefaults
    private let storageKey: String

    /// slot → 绑定。**只有录制过（或手动改过功能）的槽位才在里面**，
    /// 没有条目 = 用默认动作 + 内置别名表。
    @Published private(set) var slots: [Int: PadKeyBinding] = [:]

    init(defaults: UserDefaults = .standard, storageKey: String = PadKeyBindings.storageKey) {
        self.defaults = defaults
        self.storageKey = storageKey
        load()
    }

    // MARK: 读写

    func load() {
        guard let data = defaults.data(forKey: storageKey),
              let raw = try? JSONDecoder().decode([String: PadKeyBinding].self, from: data) else {
            slots = [:]
            return
        }
        var out: [Int: PadKeyBinding] = [:]
        for (k, v) in raw {
            guard let slot = Int(k), (1...Self.slotCount).contains(slot) else { continue }
            out[slot] = PadKeyBinding(
                combo: Self.normalizeComboToken(v.combo),
                action: PadAction.normalize(v.action, slot: slot).rawValue,
                rawKey: v.rawKey,
                rawKeyCode: v.rawKeyCode
            )
        }
        slots = out
    }

    private func save() {
        var raw: [String: PadKeyBinding] = [:]
        for (slot, b) in slots { raw[String(slot)] = b }
        guard let data = try? JSONEncoder().encode(raw) else { return }
        defaults.set(data, forKey: storageKey)
    }

    // MARK: 查询

    func action(forSlot slot: Int) -> PadAction {
        if let b = slots[slot] { return PadAction(rawValue: b.action) ?? .unassigned }
        return PadAction.normalize(nil, slot: slot)
    }

    func combo(forSlot slot: Int) -> String {
        slots[slot]?.combo ?? ""
    }

    /// 这条组合被录到了哪颗键？没录过 / 录了但设成「不映射」都返回 nil。
    /// 内置别名表由输入层兜底，不在这里。
    func binding(forCombo combo: String) -> (slot: Int, action: PadAction)? {
        guard !combo.isEmpty else { return nil }
        for slot in 1...Self.slotCount {
            guard let b = slots[slot], b.combo == combo else { continue }
            guard let action = PadAction(rawValue: b.action), action != .unassigned else { continue }
            return (slot, action)
        }
        return nil
    }

    // MARK: 修改

    /// 把某条组合绑到某个槽位。
    /// 同一条组合只能属于一颗键：撞了就把别的键退回「未录制」（功能保留，避免用户白配一次）。
    func setCombo(_ combo: String, slot: Int, rawKey: String? = nil, rawKeyCode: Int? = nil) {
        guard !combo.isEmpty, (1...Self.slotCount).contains(slot) else { return }
        for other in 1...Self.slotCount where other != slot {
            guard var b = slots[other], b.combo == combo else { continue }
            b.combo = ""
            slots[other] = b
        }
        let action = slots[slot]?.action ?? PadAction.normalize(nil, slot: slot).rawValue
        slots[slot] = PadKeyBinding(combo: combo, action: action, rawKey: rawKey, rawKeyCode: rawKeyCode)
        save()
    }

    /// 改功能。「不映射」= 交回驱动，本应用不再接管这颗键。
    func setAction(_ action: PadAction, slot: Int) {
        guard (1...Self.slotCount).contains(slot) else { return }
        if action == .unassigned {
            slots[slot] = nil
            save()
            return
        }
        // 改功能不该把录制到的组合弄丢（它还标着「裸键 / 单独修饰键」）
        let combo = slots[slot]?.combo ?? ""
        slots[slot] = PadKeyBinding(combo: combo, action: action.rawValue,
                                    rawKey: slots[slot]?.rawKey, rawKeyCode: slots[slot]?.rawKeyCode)
        save()
    }

    func clearAll() {
        slots = [:]
        save()
    }

    // MARK: 组合字符串的解读（面板展示 / 生效侧的限流判断共用）

    /// 旧版本可能把空格存成了单个空格字符（" " / "ctrl+ "），读回来统一迁移成 "space"
    static func normalizeComboToken(_ combo: String) -> String {
        guard combo.contains(" ") else { return combo }
        return combo.split(separator: "+", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespaces).isEmpty ? "space" : String($0) }
            .joined(separator: "+")
    }

    static let modifierNames = ["ctrl": "⌃", "meta": "⌘", "alt": "⌥", "shift": "⇧"]

    static let keyNames: [String: String] = [
        "return": "↩", "space": "空格", "tab": "Tab", "escape": "Esc",
        "arrowleft": "←", "arrowright": "→", "arrowup": "↑", "arrowdown": "↓",
        "delete": "⌫", "forwarddelete": "⌦", "insert": "Ins",
        "home": "Home", "end": "End", "pageup": "PgUp", "pagedown": "PgDn",
        "minus": "-", "equal": "=", "comma": ",", "period": ".", "slash": "/",
        "backquote": "`", "bracketleft": "[", "bracketright": "]", "backslash": "\\",
        "semicolon": ";", "quote": "'",
    ]

    /// "ctrl+alt+7" → "⌃⌥7"（macOS 惯例：修饰键连写，不带 +）
    static func pretty(_ combo: String) -> String {
        guard !combo.isEmpty else { return "未录制" }
        // 单独修饰键：整条组合就是一个修饰键，直接给符号（否则会显示成 "CTRL"）
        if let lone = modifierNames[combo] { return lone }
        let parts = combo.split(separator: "+").map(String.init)
        guard let last = parts.last else { return combo }
        let mods = parts.dropLast().map { modifierNames[$0] ?? $0 }
        let key = keyNames[last] ?? last.uppercased()
        return mods.joined() + key
    }

    /// 这颗键单独发的就是一个修饰键（驱动里把它配成了「单个 Ctrl」）。
    /// 这种绑定只在**孤立按下再松开**时触发，Ctrl+C 这类组合键照常。
    static func isLoneModifier(_ combo: String) -> Bool {
        modifierNames[combo] != nil
    }

    /// 裸键：没有 Ctrl/⌘/⌥，也不是 F 键。生效条件更窄（只在笔停在草稿区时响应），
    /// 面板上要标出来，用户得知道自己录到的是这种。
    static func isBare(_ combo: String) -> Bool {
        guard !combo.isEmpty else { return false }
        let parts = combo.split(separator: "+").map(String.init)
        if parts.contains(where: { $0 == "ctrl" || $0 == "meta" || $0 == "alt" }) { return false }
        guard let last = parts.last else { return false }
        return !isFunctionKey(last)
    }

    static func isFunctionKey(_ token: String) -> Bool {
        guard token.hasPrefix("f"), let n = Int(token.dropFirst()) else { return false }
        return n >= 1 && n <= 24
    }

    /// 板子专用组合：F13~F20、或 (⌘|⌃)+⌥+数字。这类键物理上只有板子发得出来（真人按不出来），
    /// 所以不要求「笔停在画布上」也能接管 —— 按「识别草稿」时笔通常已经离开纸面。
    static func isVirtual(_ combo: String) -> Bool {
        let parts = combo.split(separator: "+").map(String.init)
        guard let last = parts.last else { return false }
        if isFunctionKey(last), let n = Int(last.dropFirst()), n >= 13 { return true }
        let hasAlt = parts.contains("alt")
        let hasCmdOrCtrl = parts.contains("meta") || parts.contains("ctrl")
        return hasAlt && hasCmdOrCtrl && Int(last) != nil
    }

    /// 这些组合在键盘上有通用含义。绑到板子键上，键盘上同一个组合也会跟着改
    /// （典型：把 ⌘Z 绑给「识别草稿」，键盘 ⌘Z 就再也撤销不了）。不拦着录 ——
    /// 用户可能就是想要这样；但代价必须写在反馈里，不能悄悄发生。
    static let riskyCombos: [String: String] = [
        "meta+z": "⌘Z（撤销）",
        "meta+shift+z": "⌘⇧Z（重做）",
        "ctrl+z": "⌃Z（撤销）",
        "ctrl+shift+z": "⌃⇧Z（重做）",
        "ctrl+y": "⌃Y（重做）",
        "meta+c": "⌘C（复制）", "meta+x": "⌘X（剪切）", "meta+v": "⌘V（粘贴）",
        "meta+a": "⌘A（全选）", "meta+s": "⌘S（保存）", "meta+p": "⌘P（打印）",
        "meta+f": "⌘F（查找）", "meta+w": "⌘W（关闭窗口）", "meta+q": "⌘Q（退出）",
        "meta+n": "⌘N（新窗口）", "meta+t": "⌘T（新标签页）",
        "ctrl+c": "⌃C（复制）", "ctrl+x": "⌃X（剪切）", "ctrl+v": "⌃V（粘贴）",
    ]

    static func riskyLabel(for combo: String) -> String? { riskyCombos[combo] }
}

// MARK: - NSEvent → 组合字符串
//
// 与 Web 端同样的归一化顺序：ctrl+meta+alt+shift+主键。
// 主键**优先按 keyCode 认**（ANSI 布局）：charactersIgnoringModifiers 会把 Shift 算进去
// （⇧⌘1 给出 "!"）、在俄语/希腊语布局下给出当地字母 —— 两者都会让录制结果和内置表对不上。
enum PadKeyToken {
    /// 主键 token：a…z / 0…9 / f1…f20 / return / space / escape / 方向键…
    static func token(of event: NSEvent) -> String? {
        if let t = ansiToken(event.keyCode) { return t }
        guard let s = event.charactersIgnoringModifiers?.lowercased(), !s.isEmpty else { return nil }
        // 功能键在 charactersIgnoringModifiers 里是私有区字符（U+F700…），不能当 token
        if s.unicodeScalars.contains(where: { (0xF700...0xF8FF).contains($0.value) }) { return nil }
        return s == " " ? "space" : s
    }

    /// 完整组合："ctrl+alt+7"。只按了修饰键时返回单个修饰键（"ctrl"）。
    static func combo(of event: NSEvent) -> String? {
        let mods = modifiers(of: event)
        guard let t = token(of: event) else { return mods.count == 1 ? mods[0] : nil }
        return (mods + [t]).joined(separator: "+")
    }

    /// 当前按住的修饰键（顺序固定 ctrl→meta→alt→shift，与 Web 端 comboOf 一致）
    static func modifiers(of event: NSEvent) -> [String] {
        modifiers(flags: event.modifierFlags)
    }

    static func modifiers(flags: NSEvent.ModifierFlags) -> [String] {
        let f = flags.intersection(.deviceIndependentFlagsMask)
        var out: [String] = []
        if f.contains(.control) { out.append("ctrl") }
        if f.contains(.command) { out.append("meta") }
        if f.contains(.option) { out.append("alt") }
        if f.contains(.shift) { out.append("shift") }
        return out
    }

    /// 这个 keyCode 是不是修饰键本身（修饰键只会走 flagsChanged，不会有 keyDown）
    static func isModifierKeyCode(_ code: UInt16) -> Bool {
        switch code {
        case 54, 55, 56, 57, 58, 59, 60, 61, 62, 63: return true // ⌘⌥⌃⇧ 左右 + fn
        default: return false
        }
    }

    /// ANSI 虚拟键码表（US 布局）。数字/字母/F 键/编辑键都在这里，不依赖输入法。
    static func ansiToken(_ code: UInt16) -> String? {
        switch code {
        case 0: return "a"
        case 1: return "s"
        case 2: return "d"
        case 3: return "f"
        case 4: return "h"
        case 5: return "g"
        case 6: return "z"
        case 7: return "x"
        case 8: return "c"
        case 9: return "v"
        case 11: return "b"
        case 12: return "q"
        case 13: return "w"
        case 14: return "e"
        case 15: return "r"
        case 16: return "y"
        case 17: return "t"
        case 18: return "1"
        case 19: return "2"
        case 20: return "3"
        case 21: return "4"
        case 22: return "6"
        case 23: return "5"
        case 24: return "equal"
        case 25: return "9"
        case 26: return "7"
        case 27: return "minus"
        case 28: return "8"
        case 29: return "0"
        case 30: return "bracketright"
        case 31: return "o"
        case 32: return "u"
        case 33: return "bracketleft"
        case 34: return "i"
        case 35: return "p"
        case 36: return "return"
        case 37: return "l"
        case 38: return "j"
        case 39: return "quote"
        case 40: return "k"
        case 41: return "semicolon"
        case 42: return "backslash"
        case 43: return "comma"
        case 44: return "slash"
        case 45: return "n"
        case 46: return "m"
        case 47: return "period"
        case 48: return "tab"
        case 49: return "space"
        case 50: return "backquote"
        case 51: return "delete"
        case 53: return "escape"
        case 64: return "f17"
        case 65: return "period"   // 小键盘 .
        case 67: return "minus"    // 小键盘 -
        case 69: return "plus"
        case 75: return "slash"    // 小键盘 /
        case 76: return "return"   // 小键盘 Enter
        case 78: return "minus"
        case 79: return "f18"
        case 80: return "f19"
        case 81: return "equal"    // 小键盘 =
        case 82: return "0"
        case 83: return "1"
        case 84: return "2"
        case 85: return "3"
        case 86: return "4"
        case 87: return "5"
        case 88: return "6"
        case 89: return "7"
        case 90: return "f20"
        case 91: return "8"
        case 92: return "9"
        case 96: return "f5"
        case 97: return "f6"
        case 98: return "f7"
        case 99: return "f3"
        case 100: return "f8"
        case 101: return "f9"
        case 103: return "f11"
        case 105: return "f13"
        case 106: return "f16"
        case 107: return "f14"
        case 109: return "f10"
        case 111: return "f12"
        case 113: return "f15"
        case 114: return "help"
        case 115: return "home"
        case 116: return "pageup"
        case 117: return "forwarddelete"
        case 118: return "f4"
        case 119: return "end"
        case 120: return "f2"
        case 121: return "pagedown"
        case 122: return "f1"
        case 123: return "arrowleft"
        case 124: return "arrowright"
        case 125: return "arrowdown"
        case 126: return "arrowup"
        default: return nil
        }
    }
}
