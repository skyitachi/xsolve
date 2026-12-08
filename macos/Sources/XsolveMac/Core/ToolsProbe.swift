import AppKit
import SwiftUI

// MARK: - 视觉探针：左栏被压窄时，做题区按钮是否还完整可见
//
// 用法：`swift run XsolveMac --uitools [--out /tmp/xsolve-tools]`（跑完自动退出）
//
// 背景：工具条曾用 ScrollView(.horizontal) + showsIndicators:false，左栏一收窄，
// 右侧的「识别草稿 / 拍解答 / 输入题目」就被推到可视区外，看起来像被对话栏遮住。
// 「显示做题区」按钮也曾和题号、主题挤在一个 HStack 里，窄栏下被顶出边界。
// 这里把做题区/题目区按几种真实宽度离屏渲染成 PNG，并对右边界做像素检查，
// 避免这类「静默裁掉」再回归。

enum ToolsProbe {
    static var active: Bool { CommandLine.arguments.contains("--uitools") }

    private static var outDir: String {
        if let i = CommandLine.arguments.firstIndex(of: "--out"),
           i + 1 < CommandLine.arguments.count {
            return CommandLine.arguments[i + 1]
        }
        return "/tmp/xsolve-tools"
    }

    @MainActor
    private static let state = TutorState()

    private static var failures = 0

    /// 预览条缩略图用的小图（白底 + 黑框，能看出方向）
    private static var previewThumb: String {
        let img = NSImage(size: NSSize(width: 200, height: 140))
        img.lockFocus()
        NSColor.white.setFill()
        NSRect(x: 0, y: 0, width: 200, height: 140).fill()
        NSColor.black.setFill()
        NSRect(x: 20, y: 70, width: 90, height: 40).fill()
        img.unlockFocus()
        return ImageUtil.jpegDataURL(from: img, maxEdge: 400) ?? ""
    }

    @MainActor
    static func runAndExit() -> Never {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        try? FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)

        print("==> 左栏窄宽度渲染（输出目录 \(outDir)）")

        for w in [320.0, 420.0, 560.0, 760.0] {
            snap("work-\(Int(w))", WorkPanel(state: state), width: w, height: 300)
        }
        // 收起做题区：题目区标题行是唯一的恢复入口，300pt 也不能被裁
        for w in [300.0, 380.0, 520.0] {
            snap("problem-hidden-\(Int(w))",
                 ProblemPanel(state: state, workPanelHidden: .constant(true)),
                 width: w, height: 220)
        }
        snap("problem-shown-420",
             ProblemPanel(state: state, workPanelHidden: .constant(false)),
             width: 420, height: 220)

        // 专注模式（标注层）：底下的题目面板照常在，草稿变成一整层压暗蒙层盖在上面；
        // 草稿标题栏与最终答案行整条不渲染，只剩画布 + 悬浮 Dock，Dock 末尾多一个「退出」。
        // 整块铺满，不做右边界断言。
        snap("focus-1200",
             ZStack(alignment: .top) {
                 ProblemPanel(state: state, workPanelHidden: .constant(false))
                     .background(Color.surface)
                 WorkPanel(state: state, onExitFocus: {}, translucentPaper: true)
                     .frame(maxWidth: .infinity, maxHeight: .infinity)
             },
             width: 1200, height: 700, fullBleed: true)

        // 解答图预览条：缩略图 + 附言框 + 「发给 AI 检查」+「取消」。
        // 320pt 也要求右侧按钮不被裁（窄栏是常态，左栏收起后更窄）。
        for w in [320.0, 420.0, 560.0] {
            snap("preview-\(Int(w))",
                 UploadPreviewBar(state: state, dataURL: previewThumb),
                 width: w, height: 84)
        }

        // 拖拽悬停提示层：这段只能靠看，别让它糊成一团或者文字被裁。
        // 注意遮罩是**整块铺满**（与 Web 端 .drop-overlay 的 inset:0 一致），
        // 所以不能套「右边界留白」那条断言 —— 它本来就该压到边上。
        snap("drophint-420",
             ZStack {
                 Color(nsColor: .textBackgroundColor)
                 DropHintOverlay(hint: "松开鼠标：作为「题目图片（按住 Shift 改为解答）」上传")
             },
             width: 420, height: 220, fullBleed: true)

        verifyDropZone()

        print(failures == 0 ? "\n全部通过" : "\n\(failures) 项失败")
        exit(failures == 0 ? 0 : 1)
    }

    /// ⚠️ 别用 registeredDraggedTypes 验 SwiftUI 的 onDrop：宿主视图只注册
    /// 通用的 public.data / public.item，具体类型是 SwiftUI 内部自己筛的，
    /// 断言必然假失败。所以这里只确认「拖拽提示层长什么样」（见 drophint-420），
    /// 真正的落点行为交给 --uidrop 的 provider 级探针。
    @MainActor
    static func verifyDropZone() {
        print("  （SwiftUI onDrop 不暴露具体拖拽类型，落点行为见 --uidrop）")
    }

    @MainActor
    private static func snap(_ name: String, _ view: some View, width: Double, height: Double,
                             fullBleed: Bool = false) {
        let host = NSHostingView(rootView: AnyView(
            view
                .frame(width: width, height: height)
                .background(Color(nsColor: .windowBackgroundColor))
                .environment(\.colorScheme, .light)
        ))
        host.frame = NSRect(x: 0, y: 0, width: width, height: height)
        host.appearance = NSAppearance(named: .aqua)
        host.layoutSubtreeIfNeeded()
        spin(0.3)
        host.layoutSubtreeIfNeeded()

        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else {
            print("  ✗ \(name)：拿不到位图"); failures += 1; return
        }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else {
            print("  ✗ \(name)：PNG 编码失败"); failures += 1; return
        }
        let url = URL(fileURLWithPath: outDir).appendingPathComponent("\(name).png")
        try? png.write(to: url)

        let clipped = hasContentNearRightEdge(rep)
        if fullBleed {
            print("  ·（整块铺满，不做右边界断言）  \(name) → \(url.path)")
            return
        }
        if clipped { failures += 1 }
        print("  \(clipped ? "✗ 右边界仍有内容（被裁）" : "✓ 右边界留白")  \(name) → \(url.path)")
    }

    /// 采样上半部分每行最右侧 6 个像素：出现明显不是窗口底色的像素，说明内容压到了边界
    private static func hasContentNearRightEdge(_ rep: NSBitmapImageRep) -> Bool {
        let w = rep.pixelsWide, h = rep.pixelsHigh
        guard w > 12, h > 12 else { return false }
        var hits = 0
        for y in stride(from: 0, to: min(h, 260), by: 2) {
            for x in stride(from: w - 6, to: w, by: 1) {
                guard let c = rep.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) else { continue }
                // 窗口底色（浅色）≈ 0.93~1.0；按钮描边/文字/胶囊明显更暗或带色
                if c.redComponent < 0.86 || c.greenComponent < 0.86 || c.blueComponent < 0.86 {
                    hits += 1
                }
            }
        }
        return hits > 3
    }

    @MainActor
    private static func spin(_ seconds: TimeInterval) {
        let until = Date().addingTimeInterval(seconds)
        while Date() < until { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
    }
}
