import AppKit
import SwiftUI

// MARK: - 视觉探针：草稿 Dock 里图标与文字的垂直对齐
//
// 用法：`swift run XsolveMac --uidock [--out /tmp/xsolve-dock.png]`（跑完自动退出）
//
// 背景：SF Symbol 与汉字的墨迹在行框里的位置本来就不一样。96 处 offset 校正之前，
// 同一个按钮里「图标墨迹 13–23 / 汉字墨迹 13–22」—— 顶部齐、底部差 1px，
// 肉眼就是「图标沉下去一点，怎么都不齐」。这种 0.5pt 级别的偏差靠肉眼调不准，
// 只能离屏渲染 + 逐列分组量墨迹中心。
//
// 断言：胶囊内每一块内容（图标 / 圆点 / 文字）的墨迹垂直中心，与胶囊中心的
// 偏差都在 1 物理像素（2x 下 = 0.5pt）以内。改字号、改 padding、加减 offset
// 都会被这条直接抓住。

enum DockProbe {
    static var active: Bool { CommandLine.arguments.contains("--uidock") }

    private static var outPath: String {
        if let i = CommandLine.arguments.firstIndex(of: "--out"),
           i + 1 < CommandLine.arguments.count {
            return CommandLine.arguments[i + 1]
        }
        return "/tmp/xsolve-dock.png"
    }

    private static var failures = 0

    @MainActor
    private static var model: ScratchModel?

    static func runAndExit() -> Never {
        MainActor.assumeIsolated {
            print("== Dock 对齐探针 ==")
            checkClearIsUndoable()

            let m = ScratchModel()
            m.tool = "pen"
            // 造一笔墨迹：撤销/垃圾桶在空草稿时是 disabled（50% 透明度），
            // 不造笔画就量不到它们的图标中心
            m.strokes = [ScratchStroke(t: "pen", p: [StrokePoint(x: 10, y: 10), StrokePoint(x: 30, y: 20)])]
            model = m

            // 撤销/清空改成「图标 + 文字」后整条 Dock 约 440pt，渲染宽度必须留够，
            // 否则最右边的「识别草稿」会被画布边缘裁掉，量到的是一堆假缺陷。
            let dock = ScratchFloatingDock(model: m, onRecognize: {})
            render(dock, width: 560, height: 60, out: outPath,
                   label: "完整", minDockWidth: 420, maxDockWidth: 9999)

            // 第二种选中态：描边是「画在圆内侧」的，若圆点本身很亮（钴蓝/批注红），
            // 环会不会把填充吃成一个小芯、甚至溢出圆外，只有换色渲染才看得出。
            print("\n== 选中钴蓝 ==")
            m.inkHex = "#2563EB"
            render(dock, width: 560, height: 60,
                   out: outPath.replacingOccurrences(of: ".png", with: "-blue.png"),
                   label: "选中钴蓝", minDockWidth: 420, maxDockWidth: 9999)

            // 紧凑态（草稿面板 < 480pt）：只留图标，必须真的放得进窄窗口
            print("\n== 紧凑态（窄面板）==")
            m.inkHex = "#111827"
            let compactDock = ScratchFloatingDock(model: m, compact: true, onRecognize: {})
            render(compactDock, width: 420, height: 60,
                   out: outPath.replacingOccurrences(of: ".png", with: "-compact.png"),
                   label: "紧凑", minDockWidth: 300, maxDockWidth: 400)

            print(failures == 0 ? "\n全部通过" : "\n\(failures) 项未通过")
            exit(failures == 0 ? 0 : 1)
        }
    }

    /// 「清空」必须可撤销：误点一次就把整张演算抹掉，代价太大。
    /// 这段不需要渲染，纯模型断言（Web 端在 check-mobile.mjs 里有对应一条）。
    @MainActor
    private static func checkClearIsUndoable() {
        print("\n== 清空可撤销 ==")
        let m = ScratchModel()
        m.strokes = [
            ScratchStroke(t: "pen", p: [StrokePoint(x: 5, y: 5), StrokePoint(x: 40, y: 12)]),
            ScratchStroke(t: "pen", p: [StrokePoint(x: 8, y: 60), StrokePoint(x: 90, y: 70)]),
        ]
        check(m.canUndo, "有笔画时撤销可用")
        m.clear()
        check(m.strokes.isEmpty, "清空后画布为空")
        check(m.canUndo, "清空后撤销仍然可用（否则误点就无法挽回）")
        m.undo()
        check(m.strokes.count == 2, "撤销整张恢复了清空前的 \(m.strokes.count) 笔（期望 2）")
        check(!m.canUndo || !m.strokes.isEmpty, "恢复后状态一致")

        // 撤完最后一笔之后，还能再撤一步回到清空前 —— 时间倒流的语义要连贯
        let m2 = ScratchModel()
        m2.strokes = [ScratchStroke(t: "pen", p: [StrokePoint(x: 0, y: 0), StrokePoint(x: 9, y: 9)])]
        m2.clear()
        m2.strokes = [ScratchStroke(t: "pen", p: [StrokePoint(x: 20, y: 20), StrokePoint(x: 30, y: 30)])]
        m2.undo()                                   // 撤掉清空后新画的那一笔
        check(m2.strokes.isEmpty, "清空后新画的笔被撤掉")
        m2.undo()                                   // 再撤一步 → 回到清空前
        check(m2.strokes.count == 1, "再撤一步恢复清空前的草稿（得到 \(m2.strokes.count) 笔，期望 1）")

        // 换题场景：remember=false 不允许把上一题的草稿撤销回来
        let m3 = ScratchModel()
        m3.strokes = [ScratchStroke(t: "pen", p: [StrokePoint(x: 0, y: 0), StrokePoint(x: 5, y: 5)])]
        m3.clear(remember: false)
        m3.undo()
        check(m3.strokes.isEmpty, "换题清空后撤销不会拉回上一题草稿")
    }

    private static func check(_ ok: Bool, _ msg: String) {
        if !ok { failures += 1 }
        print("  \(ok ? "✓" : "✗") \(msg)")
    }

    // MARK: 渲染 + 分析

    @MainActor
    private static func render(_ view: some View, width: Double, height: Double, out: String,
                               label: String, minDockWidth: Double, maxDockWidth: Double) {
        // ⚠️ 必须 2x 渲染。0.5pt 的 offset 在 1x 下落在半物理像素上，只会得到
        // 抗锯齿灰边 —— 探针读到的是量化噪声，「修没修好」根本分不出来。
        // cacheDisplay 走的是 view 的 contentsScale（1x），所以这里用 ImageRenderer。
        let renderer = ImageRenderer(content: ZStack {
            // 必须用亮色底：胶囊本身就是深色，背景再用 .windowBackgroundColor
            // 在 dark scheme 下也是暗的，「整行暗像素」会把整张图当成胶囊
            Color.white
            view
        }
        .frame(width: width, height: height)
        .environment(\.colorScheme, .dark))
        renderer.scale = 2

        guard let cg = renderer.cgImage else {
            print("  ✗ 渲染失败"); failures += 1; return
        }
        let rep = NSBitmapImageRep(cgImage: cg)
        if let png = rep.representation(using: .png, properties: [:]) {
            try? png.write(to: URL(fileURLWithPath: out))
            print("  渲染 → \(out)  (\(rep.pixelsWide)×\(rep.pixelsHigh))")
        }
        analyze(rep, logicalWidth: width, label: label,
                minDockWidth: minDockWidth, maxDockWidth: maxDockWidth)
    }

    /// 采样亮度（0…255）
    private static func lum(_ rep: NSBitmapImageRep, _ x: Int, _ y: Int) -> Double {
        guard let c = rep.colorAt(x: x, y: y) else { return 0 }
        return (c.redComponent + c.greenComponent + c.blueComponent) / 3 * 255
    }

    private static func analyze(_ rep: NSBitmapImageRep, logicalWidth: Double,
                                label: String, minDockWidth: Double, maxDockWidth: Double) {
        let w = rep.pixelsWide, h = rep.pixelsHigh
        let scale = Double(w) / logicalWidth       // 每 pt 的物理像素数

        // ① 找深色胶囊：整行连续暗像素 > 220
        var y0 = -1, y1 = -1
        for y in 0..<h {
            var run = 0, best = 0
            for x in 0..<w {
                if lum(rep, x, y) < 95 { run += 1; best = max(best, run) } else { run = 0 }
            }
            if best > Int(220 * scale) {
                if y0 < 0 { y0 = y }
                y1 = y
            }
        }
        guard y0 >= 0, y1 > y0 else { print("  ✗ 找不到胶囊"); failures += 1; return }

        // ② 胶囊左右边界（取中线那一行）
        let midRow = (y0 + y1) / 2
        var xL = -1, xR = -1
        for x in 0..<w where lum(rep, x, midRow) < 95 {
            if xL < 0 { xL = x }
            xR = x
        }
        guard xL >= 0 else { print("  ✗ 胶囊边界异常"); failures += 1; return }

        let capCenter = Double(y0 + y1) / 2
        print(String(format: "  胶囊 y=%d…%d（高 %.1fpt）中心 %.1f", y0, y1, Double(y1-y0+1)/scale, capCenter))

        // 胶囊宽度 = 「撤销/清空是不是真的带上了文字」的代理指标：
        // 纯图标版约 384pt，加了两个双字按钮后约 440pt。有人把 title 摘掉，这里立刻掉下限。
        let capWpt = Double(xR - xL + 1) / scale
        let wOK = capWpt >= minDockWidth && capWpt <= maxDockWidth
        if !wOK { failures += 1 }
        print(String(format: "  %@ %@胶囊宽 %.1fpt（要求 %.0f…%.0f）",
                     wOK ? "✓" : "✗", label, capWpt, minDockWidth, maxDockWidth))

        // 左右留白：贴边说明内容被画布裁掉了，后面所有测量都不可信
        let marginL = Double(xL) / scale
        let marginR = Double(w - 1 - xR) / scale
        let notClipped = marginL >= 3 && marginR >= 3
        if !notClipped { failures += 1 }
        print(String(format: "  %@ 未被画布裁切（左 %.1fpt / 右 %.1fpt 留白）",
                     notClipped ? "✓" : "✗", marginL, marginR))

        // ③ 胶囊内按列分组找内容块（亮度 > 150 = 白字/白图标/圆点）
        var colHas = [Bool](repeating: false, count: w)
        for x in xL...xR {
            for y in y0...y1 where lum(rep, x, y) > 150 {
                colHas[x] = true
                break
            }
        }
        var blocks: [(Int, Int)] = []
        var start = -1, gap = 0
        for x in xL...xR {
            if colHas[x] {
                if start < 0 { start = x }
                gap = 0
            } else if start >= 0 {
                gap += 1
                if gap >= Int(3 * scale) { blocks.append((start, x - gap)); start = -1 }
            }
        }
        if start >= 0 { blocks.append((start, xR)) }

        var bad = 0
        var centers: [Double] = []
        for (bs, be) in blocks {
            // 跳过贴胶囊边缘的块（圆角抗锯齿的亮边，高度接近整条胶囊）
            var top = -1, bot = -1
            for y in y0...y1 {
                for x in bs...be where lum(rep, x, y) > 150 {
                    if top < 0 { top = y }
                    bot = y
                    break
                }
            }
            guard top >= 0 else { continue }
            let bh = bot - top + 1
            if bh > Int(Double(y1 - y0) * 0.9) { continue }   // 圆角亮边
            let center = Double(top + bot) / 2
            centers.append(center)
            let d = center - capCenter
            let inBand = abs(d) <= 1.2 * scale                // 相对胶囊：宽松（边界有抗锯齿误差）
            if !inBand { bad += 1; failures += 1 }
            print(String(format: "  %@ x=%d…%d(w=%.1fpt) y=%d…%d(h=%.1fpt) 胶囊偏移 %+.2fpt",
                         inBand ? "✓" : "✗", bs, be, Double(be-bs+1)/scale,
                         top, bot, Double(bh)/scale, d / scale))
        }

        // 真正的判定：这些块**彼此**齐不齐。用户看到的就是「图标和文字有没有错位」，
        // 胶囊边界本身的抗锯齿有 ±1px 不确定度，拿它当基准反而会掩盖问题。
        //
        // 阈值取 0.6 物理像素：
        //   · 统一字号后实测 0.5px（半个像素的量化噪声）→ 通过
        //   · 字号差 0.5pt（图标 12 / 文字 11.5）实测 1.0px → 抓住
        // 用 pt 做阈值会失效：0.5pt 在 2x 下是 1px，正好被「<=0.5pt」放过。
        guard !centers.isEmpty else { print("  ✗ 没量到内容块"); failures += 1; return }
        let sorted = centers.sorted()
        let median = sorted[sorted.count / 2]
        let worstPx = centers.map { abs($0 - median) }.max() ?? 0
        let ok = worstPx <= 0.6
        if !ok { failures += 1 }
        print(String(format: "  %@ 块间最大错位 %.1f 物理像素 / %.2fpt（阈值 0.6px，基准=中位数 %.1fpx）",
                     ok ? "✓" : "✗", worstPx, worstPx / scale, median))

        analyzeSwatches(rep, scale: scale, y0: y0, y1: y1, capCenter: capCenter, xL: xL, xR: xR)
    }

    // MARK: - 三色墨点

    /// 三个墨点组单独量：**尺寸必须一致、圆心必须等距、垂直中心必须同高**。
    ///
    /// 这一组出问题的典型形态是「选中点被放大」—— 选中点 19px、未选中 15px，
    /// HStack 等距排布后「边到边」间隙变成 3px / 5px，看上去永远差一点。
    /// 只量垂直中心是抓不到的（三个圆心其实同高），必须连**外接尺寸 + 间距**一起断言。
    private static func analyzeSwatches(_ rep: NSBitmapImageRep,
                                        scale: Double, y0: Int, y1: Int,
                                        capCenter: Double, xL: Int, xR: Int) {
        print("  — 三色墨点 —")
        // 胶囊底色：取胶囊顶部内边距那一行（内容从 y≈45 才开始，上面整行都是纯底色）。
        // ⚠️ 别取边缘里的某个点：圆角/抗锯齿会让那一点偏暗，阈值一错就整条胶囊都算「有内容」。
        guard y0 + Int(6 * scale) < y1 else { print("  ✗ 胶囊太矮"); failures += 1; return }
        let bgRow = y0 + Int(6 * scale)
        var rs: [Double] = [], gs: [Double] = [], bs: [Double] = []
        for x in (xL + Int(4 * scale))...(xR - Int(4 * scale)) {
            guard let c = rep.colorAt(x: x, y: bgRow) else { continue }
            rs.append(c.redComponent); gs.append(c.greenComponent); bs.append(c.blueComponent)
        }
        guard !rs.isEmpty else { print("  ✗ 取不到胶囊底色"); failures += 1; return }
        let bg = (rs.sorted()[rs.count/2], gs.sorted()[gs.count/2], bs.sorted()[bs.count/2])
        func diff(_ x: Int, _ y: Int) -> Double {
            guard let c = rep.colorAt(x: x, y: y) else { return 0 }
            let d = max(max(abs(c.redComponent - bg.0),
                            abs(c.greenComponent - bg.1)),
                        abs(c.blueComponent - bg.2))
            return d * 255
        }

        // ⚠️ 只能在「内容行带」里扫：胶囊上下缘是深色→浅背景的抗锯齿过渡，
        // 每一列都有这类像素，拿它判「有内容」会让整条胶囊连成一块。
        let inset = Int(Double(y1 - y0) * 0.22)
        let yA = y0 + inset, yB = y1 - inset

        // 逐列判断「有内容」（与底色差异 > 18/255）
        var colHas = [Bool](repeating: false, count: rep.pixelsWide)
        for x in xL...xR {
            for y in yA...yB where diff(x, y) > 18 { colHas[x] = true; break }
        }
        var blocks: [(Int, Int)] = []
        var start = -1, gap = 0
        for x in xL...xR {
            if colHas[x] {
                if start < 0 { start = x }
                gap = 0
            } else if start >= 0 {
                gap += 1
                if gap >= Int(3 * scale) { blocks.append((start, x - gap)); start = -1 }
            }
        }
        if start >= 0 { blocks.append((start, xR)) }
        guard blocks.count >= 6 else {
            print("  ✗ 内容块太少（\(blocks.count)），无法定位墨点"); failures += 1; return
        }

        // 按「块内存在强蓝/强红像素」判定，而不是取中线的平均色：
        // 选中点被放大 + 圆外描白时，中线会被白环占据，平均色偏中性，就认不出来了。
        func hasHue(_ b: (Int, Int), blue: Bool) -> Bool {
            for x in b.0...b.1 {
                for y in yA...yB {
                    guard let c = rep.colorAt(x: x, y: y) else { continue }
                    if blue, c.blueComponent - c.redComponent > 0.30, c.blueComponent > 0.35 { return true }
                    if !blue, c.redComponent - c.blueComponent > 0.30, c.redComponent > 0.35 { return true }
                }
            }
            return false
        }

        let blueIdx = blocks.firstIndex { hasHue($0, blue: true) }
        let redIdx  = blocks.firstIndex { hasHue($0, blue: false) }
        guard let bi = blueIdx, let ri = redIdx, ri == bi + 1 else {
            print("  ✗ 定位不到蓝/红墨点（blue=\(blueIdx.map(String.init) ?? "-") red=\(redIdx.map(String.init) ?? "-")）")
            failures += 1; return
        }
        // 深色墨点在蓝点左侧（中间只可能是分隔线，宽度远小于圆点）
        let blueW = blocks[bi].1 - blocks[bi].0 + 1
        guard bi >= 1 else { print("  ✗ 蓝点左侧没有内容块"); failures += 1; return }
        var darkIdx = bi - 1
        if blocks[darkIdx].1 - blocks[darkIdx].0 + 1 < blueW / 2 { darkIdx = bi - 2 }
        guard darkIdx >= 0 else { print("  ✗ 找不到深色墨点"); failures += 1; return }

        func bbox(_ b: (Int, Int)) -> (w: Int, h: Int, cx: Double, cy: Double) {
            var top = -1, bot = -1, l = b.1, r = b.0
            for x in b.0...b.1 {
                for y in yA...yB where diff(x, y) > 18 {
                    if top < 0 || y < top { top = y }
                    if y > bot { bot = y }
                    if x < l { l = x }
                    if x > r { r = x }
                }
            }
            return (r - l + 1, bot - top + 1, Double(l + r) / 2, Double(top + bot) / 2)
        }

        let names = ["墨黑", "钴蓝", "批注红"]
        let idxs = [darkIdx, bi, ri]
        var boxes: [(w: Int, h: Int, cx: Double, cy: Double)] = []
        for (k, i) in idxs.enumerated() {
            let bb = bbox(blocks[i])
            boxes.append(bb)
            let d = bb.cy - capCenter
            print(String(format: "  %@ %@ x=%d…%d 宽 %.2fpt 高 %.2fpt 中心 x=%.1f y=%.1f（胶囊偏移 %+.2fpt）",
                         abs(d) <= 1.2 * scale ? "✓" : "✗", names[k],
                         blocks[i].0, blocks[i].1, Double(bb.w) / scale, Double(bb.h) / scale,
                         bb.cx, bb.cy, d / scale))
            if abs(d) > 1.2 * scale { failures += 1 }
        }

        let maxW = boxes.map(\.w).max()!, minW = boxes.map(\.w).min()!
        let maxH = boxes.map(\.h).max()!, minH = boxes.map(\.h).min()!
        let sizeOK = (maxW - minW) <= 1 && (maxH - minH) <= 1
        if !sizeOK { failures += 1 }
        print(String(format: "  %@ 三点外接尺寸一致：宽 %d…%d px、高 %d…%d px（容差 1px）",
                     sizeOK ? "✓" : "✗", minW, maxW, minH, maxH))

        let p1 = boxes[1].cx - boxes[0].cx
        let p2 = boxes[2].cx - boxes[1].cx
        let pitchOK = abs(p1 - p2) <= 0.6
        if !pitchOK { failures += 1 }
        print(String(format: "  %@ 圆心等距：%.1fpx / %.1fpx（差 %.1fpx，阈值 0.6px）",
                     pitchOK ? "✓" : "✗", p1, p2, abs(p1 - p2)))
    }
}
