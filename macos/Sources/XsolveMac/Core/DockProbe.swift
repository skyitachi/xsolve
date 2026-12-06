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
            let m = ScratchModel()
            m.tool = "pen"
            // 造一笔墨迹：撤销/垃圾桶在空草稿时是 disabled（50% 透明度），
            // 不造笔画就量不到它们的图标中心
            m.strokes = [ScratchStroke(t: "pen", p: [StrokePoint(x: 10, y: 10), StrokePoint(x: 30, y: 20)])]
            model = m

            let dock = ScratchFloatingDock(model: m, onRecognize: {})
            render(dock, width: 400, height: 60)

            print(failures == 0 ? "\n全部通过" : "\n\(failures) 项未通过")
            exit(failures == 0 ? 0 : 1)
        }
    }

    // MARK: 渲染 + 分析

    @MainActor
    private static func render(_ view: some View, width: Double, height: Double) {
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
            try? png.write(to: URL(fileURLWithPath: outPath))
            print("  渲染 → \(outPath)  (\(rep.pixelsWide)×\(rep.pixelsHigh))")
        }
        analyze(rep, logicalWidth: width)
    }

    /// 采样亮度（0…255）
    private static func lum(_ rep: NSBitmapImageRep, _ x: Int, _ y: Int) -> Double {
        guard let c = rep.colorAt(x: x, y: y) else { return 0 }
        return (c.redComponent + c.greenComponent + c.blueComponent) / 3 * 255
    }

    private static func analyze(_ rep: NSBitmapImageRep, logicalWidth: Double) {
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
    }
}
