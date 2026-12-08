import SwiftUI
import AppKit

// MARK: - 专注模式侧栏收起探针
//
// 用法：XsolveMac --uifocus [--base http://localhost:8765]
//
// 背景：草稿全屏专注模式的蒙层只活在 detail 列里，盖不到 NavigationSplitView 的侧栏和
// 窗口工具栏 —— 用户看到的就是「蒙层只铺满右半边」。修法是把专注态同步到 AppModel，
// 由 MainTabView 收起侧栏（columnVisibility = .detailOnly）并隐藏工具栏。
//
// 这里用真窗口跑真实 MainTabView，量底层 NSSplitView 的分栏宽度：
//   进入专注 → 侧栏格宽度必须变 0（或只剩 detail 一格），工具栏不可见；
//   退出专注 → 侧栏宽度恢复到进入前的值（用户本来收起侧栏时不该被强行展开）。

@MainActor
enum FocusProbe {
    static var active: Bool { CommandLine.arguments.contains("--uifocus") }

    private static let logURL = URL(fileURLWithPath: "/tmp/xsfocus/probe.log")
    private static var failures = 0

    private static func log(_ s: String) {
        let line = s + "\n"
        if let h = try? FileHandle(forWritingTo: logURL) {
            h.seekToEndOfFile(); h.write(Data(line.utf8)); try? h.close()
        } else {
            try? line.write(to: logURL, atomically: true, encoding: .utf8)
        }
    }

    private static func check(_ name: String, _ ok: Bool, _ detail: String = "") {
        if ok { log("✓ \(name)") } else { log("✗ \(name)  \(detail)"); failures += 1 }
    }

    private static func spin(_ s: Double) {
        RunLoop.main.run(until: Date(timeIntervalSinceNow: s))
    }

    static func runAndExit() {
        try? FileManager.default.removeItem(at: logURL)
        try? FileManager.default.createDirectory(atPath: "/tmp/xsfocus", withIntermediateDirectories: true)
        log("==> 专注模式侧栏收起探针")

        Task { @MainActor in
            let m = AppModel.shared
            if let i = CommandLine.arguments.firstIndex(of: "--base"), i + 1 < CommandLine.arguments.count {
                APIClient.shared.baseURL = CommandLine.arguments[i + 1]
            }
            log("base=\(APIClient.shared.baseURL)")
            do {
                let u = try await APIClient.shared.login(username: "demo", password: "demo123")
                m.applyLogin(u)
                log("login ok \(u.username)")
            } catch {
                log("login FAILED \(error.localizedDescription)")
            }
            m.bootstrapped = true

            let width: CGFloat = 1080, height: CGFloat = 732
            let root = RootView()
                .environmentObject(AppModel.shared)
                .frame(width: width, height: height)
            let win = NSWindow(contentRect: NSRect(x: 100, y: 100, width: width, height: height),
                               styleMask: [.titled, .closable, .resizable],
                               backing: .buffered, defer: false)
            win.title = "uifocus"
            win.contentView = NSHostingView(rootView: root)
            NSApp.setActivationPolicy(.regular)
            NSApp.activate(ignoringOtherApps: true)
            win.makeKeyAndOrderFront(nil)
            spin(1.5)

            guard let host = win.contentView else { log("✗ 无 contentView"); exit(1) }
            guard let sv = findAllSplitViews(host).first else {
                log("✗ 找不到 NavigationSplitView 底层 NSSplitView"); exit(1)
            }

            // ⚠️ 不能用「侧栏格 frame.width」判收起：item 被折叠后 NSSplitView 仍保留
            // 它上一次的 frame（实测折叠后仍是 224），必须看 splitViewItem.isCollapsed
            // 或视图的 isHidden。这里两条都取，取不到 isCollapsed 就退回 isHidden。
            let splitVC = findSplitViewController(win.contentViewController)
            log("NSSplitViewController = \(splitVC == nil ? "未找到" : "找到，items=\(splitVC!.splitViewItems.count)")")

            func sidebarCollapsed() -> Bool {
                if let items = splitVC?.splitViewItems, items.count > 1 {
                    return items[0].isCollapsed
                }
                return sv.arrangedSubviews.first?.isHidden ?? true
            }
            func toolbarVisible() -> Bool { win.toolbar?.isVisible ?? false }
            func toolbarInfo() -> String {
                guard let tb = win.toolbar else { return "nil" }
                return "visible=\(tb.isVisible) items=\(tb.items.count)"
            }

            // ---- 基线 ----
            spin(0.4)
            let c0 = sidebarCollapsed()
            let t0 = toolbarVisible()
            // ⚠️ 探针自建 NSWindow 挂不上 SwiftUI 的 toolbar（win.toolbar 恒 nil），
            // 工具栏的用例改由 `--uiauto --focus` 在真场景里验（那里 toolbar 有 9 个 item）。
            let canCheckToolbar = win.toolbar != nil
            log("基线：分栏=\(sv.arrangedSubviews.map { "\(Int($0.frame.width))\($0.isHidden ? "h" : "")" })"
                + " 收起=\(c0) 工具栏=\(toolbarInfo())")
            check("基线侧栏展开", !c0)
            if canCheckToolbar { check("基线工具栏可见", t0, toolbarInfo()) }
            else { log("·（自建窗口无 toolbar，工具栏用例见 --uiauto --focus）") }
            let rep0 = capture(host, "step0-baseline")
            let darkBaseline = rep0.map(rightHalfDarkRatio) ?? -1
            let composerBefore = firstTextView(host).map(ObjectIdentifier.init)
            let chatW0 = textViewWidth(host)
            log("基线 composer NSTextView = \(composerBefore.map(String.init(describing:)) ?? "未找到")"
                + " 宽=\(chatW0.map { String(format: "%.1f", $0) } ?? "-")")

            // ---- 进入专注 ----
            m.workFocusActive = true
            spin(1.0)
            let c1 = sidebarCollapsed()
            log("专注：分栏=\(sv.arrangedSubviews.map { "\(Int($0.frame.width))\($0.isHidden ? "h" : "")" })"
                + " 收起=\(c1) 工具栏=\(toolbarInfo())")
            check("专注时侧栏收起", c1)
            if canCheckToolbar { check("专注时工具栏隐藏", !toolbarVisible()) }
            capture(host, "step1-focus")
            // 右栏折叠 → 题目吃满整宽。用 composer（右栏底部输入框）在宿主坐标下的宽度判断：
            // 它塌成 0 才说明右栏真的不占布局（只看 opacity 看不出来）。
            let chatW1 = textViewWidth(host)
            log("专注时 composer 宽度 = \(chatW1.map { String(format: "%.1f", $0) } ?? "-")"
                + "（基线 \(chatW0.map { String(format: "%.1f", $0) } ?? "-")，右半深色占比 \(String(format: "%.4f", darkBaseline)) → 略）")
            if let w1 = chatW1 {
                check("专注时右栏塌陷（题目吃满整宽）", w1 < 5, String(format: "宽 %.1f", w1))
            } else {
                log("·（拿不到 NSTextView，跳过右栏塌陷用例）")
            }

            // ---- 视图身份：收起侧栏不能把 detail 重建，否则草稿笔迹和对话会没 ----
            // 用 chat composer 的底层 NSTextView 当探针：SwiftUI 若重建 TutorView，
            // NSViewRepresentable 会 makeNSView 出一个新对象，地址就会变。
            let composerAfter = firstTextView(host).map(ObjectIdentifier.init)
            if let a = composerBefore, let b = composerAfter {
                check("专注进入/退出未重建 detail 视图", a == b, "\(a) → \(b)")
            } else {
                log("·（拿不到 NSTextView，跳过视图身份用例）")
            }

            // ---- 退出专注 ----
            m.workFocusActive = false
            spin(1.0)
            let c2 = sidebarCollapsed()
            log("退出：分栏=\(sv.arrangedSubviews.map { "\(Int($0.frame.width))\($0.isHidden ? "h" : "")" })"
                + " 收起=\(c2) 工具栏=\(toolbarInfo())")
            check("退出后侧栏恢复", !c2)
            if canCheckToolbar { check("退出后工具栏恢复", toolbarVisible()) }
            let chatW2 = textViewWidth(host)
            if let w2 = chatW2 {
                check("退出后右栏恢复宽度（对话能正常看）", w2 > 200, String(format: "宽 %.1f", w2))
            }
            capture(host, "step2-restored")

            // ---- 草稿区「最大化」而不是系统全屏 ----
            // 用户要求「放大草稿区做到最大化就行，不需要全屏」：窗口 zoom 到最大即可，
            // styleMask 里不能出现 .fullScreen（那会切独立空间、菜单栏消失、切回要动画）。
            // ⚠️ 探针主窗口挂着固定 frame 的 SwiftUI 根视图，尺寸被约束死（setFrame 会被弹回），
            //    量不出「放大」；这里另起一个空的小窗口专测窗口操作这一层。
            let zoomWin = NSWindow(contentRect: NSRect(x: 80, y: 80, width: 620, height: 420),
                                   styleMask: [.titled, .closable, .resizable],
                                   backing: .buffered, defer: false)
            zoomWin.title = "zoom-probe"
            zoomWin.contentView = NSView()
            zoomWin.makeKeyAndOrderFront(nil)
            spin(0.4)
            let smallFrame = zoomWin.frame
            check("窗口不是系统全屏", !zoomWin.styleMask.contains(.fullScreen),
                  "styleMask=\(zoomWin.styleMask.rawValue)")
            let didZoom = WorkFocusWindow.zoomIn(zoomWin)
            spin(0.6)
            log("放大后：zoomed=\(zoomWin.isZoomed) styleMask=\(zoomWin.styleMask.rawValue)"
                + " frame=\(zoomWin.frame)（原 \(smallFrame)）")
            check("进入专注时窗口被放大", didZoom && zoomWin.isZoomed)
            check("放大后仍不是系统全屏", !zoomWin.styleMask.contains(.fullScreen))
            check("放大后窗口确实变大",
                  zoomWin.frame.width > smallFrame.width + 1 || zoomWin.frame.height > smallFrame.height + 1,
                  "\(smallFrame.size) → \(zoomWin.frame.size)")
            check("已在放大态时不重复 zoom（否则会缩回去）", WorkFocusWindow.zoomIn(zoomWin) == false)
            WorkFocusWindow.zoomOut(ifWeZoomed: didZoom, zoomWin)
            spin(0.6)
            check("退出专注后窗口还原",
                  abs(zoomWin.frame.width - smallFrame.width) < 2
                  && abs(zoomWin.frame.height - smallFrame.height) < 2,
                  "\(zoomWin.frame.size) 应为 \(smallFrame.size)")
            // 收尾：key 还给主窗口，别影响后面的用例
            zoomWin.orderOut(nil)
            win.makeKeyAndOrderFront(nil)
            spin(0.3)
            capture(host, "step3-zoomed-back")

            // ---- 用户本来就把侧栏收起：退出专注不该强行展开 ----
            if let item = splitVC?.splitViewItems.first {
                item.isCollapsed = true
                spin(0.8)
                log("手动收起后：收起=\(item.isCollapsed)")
                m.workFocusActive = true
                spin(0.8)
                m.workFocusActive = false
                spin(0.8)
                check("进入前侧栏收起 → 退出后仍收起", item.isCollapsed)
                // 复位，别影响后续人工观察
                item.isCollapsed = false
                spin(0.4)
            } else {
                log("·（拿不到 splitViewItem，跳过「进入前已收起」用例）")
            }

            log(failures == 0 ? "==> 全部通过" : "==> 失败 \(failures) 项")
            exit(failures == 0 ? 0 : 1)
        }
        while true { spin(0.2) }
    }

    private static func findAllSplitViews(_ v: NSView) -> [NSSplitView] {
        var out: [NSSplitView] = []
        if let sv = v as? NSSplitView { out.append(sv) }
        for s in v.subviews { out += findAllSplitViews(s) }
        return out
    }

    /// composer 输入框在宿主坐标下的宽度：专注时右栏折叠为 0，这里应随之塌成 0
    private static func textViewWidth(_ host: NSView) -> CGFloat? {
        guard let tv = firstTextView(host) else { return nil }
        return tv.convert(tv.bounds, to: host).width
    }

    /// 找 chat composer 底层的 NSTextView（视图身份探针：用它判断 detail 是否被重建）
    private static func firstTextView(_ v: NSView) -> NSTextView? {
        if let tv = v as? NSTextView { return tv }
        for s in v.subviews {
            if let found = firstTextView(s) { return found }
        }
        return nil
    }

    /// NSSplitViewController 在 SwiftUI 里是 hosting controller 的子控制器（层级不固定），
    /// 递归子控制器找，别指望它是某个 view 的子类。
    private static func findSplitViewController(_ vc: NSViewController?) -> NSSplitViewController? {
        guard let vc else { return nil }
        if let svc = vc as? NSSplitViewController { return svc }
        for child in vc.children {
            if let found = findSplitViewController(child) { return found }
        }
        return nil
    }

    @discardableResult
    private static func capture(_ host: NSView, _ tag: String) -> NSBitmapImageRep? {
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return nil }
        host.cacheDisplay(in: host.bounds, to: rep)
        if let d = rep.representation(using: .png, properties: [:]) {
            try? d.write(to: URL(fileURLWithPath: "/tmp/xsfocus/\(tag).png"))
        }
        return rep
    }

    /// 右半区域「深色像素」占比：有对话文字时明显高于纯背景。
    /// 用来断言「专注时 AI 助教真的隐藏了」—— opacity 0 之后那里只剩浅色网格线，
    /// 深色像素占比会掉到接近 0；纯看视图树判断不出 opacity。
    private static func rightHalfDarkRatio(_ rep: NSBitmapImageRep) -> Double {
        let w = rep.pixelsWide, h = rep.pixelsHigh
        guard w > 40, h > 40 else { return -1 }
        var dark = 0, total = 0
        // 避开边界：起于右半再内缩 5%（躲开题目卡片右沿的 hairline），上下各留 1/6 与 1/8
        for y in stride(from: h / 6, to: h - h / 8, by: 3) {
            for x in stride(from: w / 2 + w / 20, to: w - w / 20, by: 3) {
                guard let c = rep.colorAt(x: x, y: y) else { continue }
                total += 1
                let lum = 0.299 * c.redComponent + 0.587 * c.greenComponent + 0.114 * c.blueComponent
                if lum < 0.45 { dark += 1 }
            }
        }
        return total > 0 ? Double(dark) / Double(total) : -1
    }
}
