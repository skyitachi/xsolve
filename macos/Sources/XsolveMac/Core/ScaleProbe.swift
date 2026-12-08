import SwiftUI
import AppKit

// MARK: - 草稿笔迹重映射探针（专注模式进出）
//
// 用法：XsolveMac --uiscale
//
// 背景：草稿区在专注模式里会从「窗口内一块」变成「整屏」，退出再变回来。
// 笔迹存的是画布点坐标，不跟着搬就——
//   ① 屏幕上笔迹留在原地（跑到新画布外，看不见）；
//   ② 识别时导出的图被 `region ∩ canvas` 裁掉大半，AI 只看到左上角一小块 → 识别错。
// 这里不依赖界面，直接量 ScratchModel：尺度、纵横比（不许拉伸）、往返可逆、导出不空白。

@MainActor
enum ScaleProbe {
    static var active: Bool { CommandLine.arguments.contains("--uiscale") }

    private static var failures = 0

    private static func check(_ name: String, _ ok: Bool, _ detail: String = "") {
        if ok { print("  ✓ \(name)") } else { print("  ✗ \(name)  \(detail)"); failures += 1 }
    }

    /// 造一张「正方形」笔迹：四角 + 四边中点，便于量纵横比有没有被拉伸
    private static func squareStrokes(in size: CGSize) -> [ScratchStroke] {
        let inset = min(size.width, size.height) * 0.2
        let x0 = inset, y0 = inset
        let x1 = size.width - inset, y1 = size.height - inset
        let side = min(x1 - x0, y1 - y0)   // 真·正方形，避免测试数据本身不方
        let pts = [
            CGPoint(x: x0, y: y0), CGPoint(x: x0 + side, y: y0),
            CGPoint(x: x0 + side, y: y0 + side), CGPoint(x: x0, y: y0 + side),
            CGPoint(x: x0, y: y0),
        ]
        return [
            ScratchStroke(t: "pen", c: "#111827",
                          p: pts.map { StrokePoint(x: $0.x, y: $0.y, w: 3) }),
        ]
    }

    private static func bounds(_ s: ScratchStroke) -> CGRect {
        var minX = CGFloat.greatestFiniteMagnitude, minY = CGFloat.greatestFiniteMagnitude
        var maxX = -CGFloat.greatestFiniteMagnitude, maxY = -CGFloat.greatestFiniteMagnitude
        for p in s.p {
            minX = min(minX, p.x); maxX = max(maxX, p.x)
            minY = min(minY, p.y); maxY = max(maxY, p.y)
        }
        if minX > maxX { return .zero }
        return CGRect(x: minX, y: minY, width: maxX - minX, height: maxY - minY)
    }

    /// 导出图里的墨迹像素数（判断「导出的是不是一张几乎空白的图」）
    private static func inkPixels(_ dataURL: String) -> Int {
        guard let comma = dataURL.firstIndex(of: ","),
              let data = Data(base64Encoded: String(dataURL[dataURL.index(after: comma)...])),
              let img = NSImage(data: data),
              let tiff = img.tiffRepresentation,
              let rep = NSBitmapImageRep(data: tiff) else { return -1 }
        var ink = 0
        for y in stride(from: 0, to: rep.pixelsHigh, by: 2) {
            for x in stride(from: 0, to: rep.pixelsWide, by: 2) {
                guard let c = rep.colorAt(x: x, y: y)?.usingColorSpace(.sRGB) else { continue }
                if c.redComponent < 0.5 { ink += 1 }
            }
        }
        return ink
    }

    static func runAndExit() -> Never {
        print("==> 草稿笔迹重映射探针")

        let panel = CGSize(width: 520, height: 300)     // 普通模式草稿区
        let full = CGSize(width: 1512, height: 900)     // 专注模式（整屏逻辑尺寸）

        // ---- ① 进入专注：等比放大 ----
        let m = ScratchModel()
        m.canvasSize = panel
        m.strokes = squareStrokes(in: panel)
        let before = bounds(m.strokes[0])
        print("  普通画布 \(Int(panel.width))×\(Int(panel.height))，笔迹 \(Int(before.width))×\(Int(before.height))")

        m.beginFocusTransition()
        m.canvasSize = full
        let afterFull = bounds(m.strokes[0])
        print("  进入专注后 笔迹 \(Int(afterFull.width))×\(Int(afterFull.height))")

        let expectedK = min(full.width / panel.width, full.height / panel.height)
        let kFull = afterFull.width / before.width
        check("进入专注：等比例放大", abs(kFull - expectedK) < 0.02,
              "实际 \(String(format: "%.3f", kFull)) 期望 \(String(format: "%.3f", expectedK))")
        check("进入专注：纵横比不变（没被拉伸）",
              abs(afterFull.width / afterFull.height - before.width / before.height) < 0.02,
              "\(String(format: "%.3f", afterFull.width / afterFull.height))")
        check("进入专注：落在新画布内",
              afterFull.minX >= -1 && afterFull.minY >= -1
              && afterFull.maxX <= full.width + 1 && afterFull.maxY <= full.height + 1,
              "\(afterFull)")

        // 全屏坐标下导出：必须是一张有墨的白底图（这正是提交给 AI 的那一张）
        let fullShot = m.exportImage()
        check("全屏导出有图", fullShot != nil)
        if let shot = fullShot {
            let ink = inkPixels(shot)
            check("全屏导出不是空白", ink > 200, "墨迹像素 \(ink)")
        }

        // ---- ② 退出专注：精确逆变换回原位（往返必须可逆）----
        m.endFocusTransition()
        m.canvasSize = panel
        let back = bounds(m.strokes[0])
        check("退出专注：往返回到原位",
              abs(back.minX - before.minX) < 0.5 && abs(back.minY - before.minY) < 0.5
              && abs(back.width - before.width) < 0.5,
              "\(back) 原 \(before)")
        let wBack = m.strokes[0].p[0].w ?? 0
        check("退出专注：笔宽也跟着缩回", abs(wBack - 3) < 0.05, "宽 \(wBack)")

        // ---- ②b 反复进出不能漂（等比 + 居中本身不可逆，靠记录正向映射的逆变换对齐）----
        for round in 1...5 {
            m.beginFocusTransition()
            m.canvasSize = full
            m.endFocusTransition()
            m.canvasSize = panel
            let b = bounds(m.strokes[0])
            if abs(b.minX - before.minX) > 0.5 || abs(b.width - before.width) > 0.5 {
                check("第 \(round) 次往返后仍原位", false, "\(b) 原 \(before)")
                break
            }
            if round == 5 { check("反复进出 5 次不漂移", true) }
        }

        // ---- ③ 非专注场景（拖窗口/拖分隔条）不许动笔迹 ----
        let m2 = ScratchModel()
        m2.canvasSize = panel
        m2.strokes = squareStrokes(in: panel)
        let b2 = bounds(m2.strokes[0])
        m2.canvasSize = CGSize(width: 700, height: 300)   // 没调 beginFocusTransition
        check("普通 resize 不缩放笔迹（只改窗口，不动草稿）",
              abs(bounds(m2.strokes[0]).width - b2.width) < 0.01)

        // ---- ④ 旧行为对照：不重映射就退出，导出会被画布裁掉大半 ----
        let m3 = ScratchModel()
        m3.canvasSize = full
        m3.strokes = squareStrokes(in: full)
        m3.canvasSize = panel                      // 模拟「先退出全屏，再导出」
        let clippedShot = m3.exportImage()
        let clippedInk = clippedShot.map(inkPixels) ?? -1
        let fullInk = fullShot.map(inkPixels) ?? 0
        print("  （对照）先退出再导出的墨迹像素 = \(clippedInk)，正常全屏导出 = \(fullInk)")
        check("对照：先退出再导出确实丢了大半内容", clippedInk >= 0 && clippedInk < fullInk / 2,
              "墨迹像素 \(clippedInk) vs \(fullInk)")

        print(failures == 0 ? "\n全部通过" : "\n\(failures) 项失败")
        exit(failures == 0 ? 0 : 1)
    }
}
