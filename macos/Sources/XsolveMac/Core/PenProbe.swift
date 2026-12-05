import AppKit
import SwiftUI

// MARK: - 回归探针：数位笔输入层（--uipen）
//
// 背景：macOS 草稿区原先用 SwiftUI 的 DragGesture，**拿不到笔压**（手势只给位置）。
// 改成 AppKit 自绘 NSView 后，有三件事必须钉住，否则坏了没人发现：
//   1. 压力判定：只有数位笔事件才读 pressure。普通鼠标按下时 pressure 恒为 1，
//      不区分就会让鼠标画出来的线一直是 4pt 粗。
//   2. 笔画数据里真的带上了 w（线宽），渲染 / 导出都按 w 分段出现粗细。
//   3. 输入层盖在 Canvas 之上，底部悬浮 Dock 的区域必须放行，否则工具按钮点不动。
//
// 用法：`swift run --disable-sandbox XsolveMac --uipen`（结果写 /tmp/xsolve-uipen.log）
//
// ⚠️ 合成事件造不出真正的 tablet 事件（NSEvent.mouseEvent 的 subtype 只能是 mouse），
// 所以笔压走「纯函数 + 直接构造带 w 的笔画」，事件层用鼠标事件验通道。

enum PenProbe {
    static var active: Bool { CommandLine.arguments.contains("--uipen") }

    private static let logURL = URL(fileURLWithPath: "/tmp/xsolve-uipen.log")
    private static var failures = 0

    private static func log(_ s: String) {
        let line = s + "\n"
        if let h = try? FileHandle(forWritingTo: logURL) {
            h.seekToEndOfFile()
            h.write(Data(line.utf8))
            try? h.close()
        } else {
            try? line.write(to: logURL, atomically: true, encoding: .utf8)
        }
    }

    private static func check(_ name: String, _ ok: Bool, _ detail: String) {
        if ok { log("  ✓ \(name) — \(detail)") }
        else { failures += 1; log("  ✗ \(name) — \(detail)") }
    }

    @MainActor
    private static func spin(_ seconds: TimeInterval) {
        let until = Date().addingTimeInterval(seconds)
        while Date() < until { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
    }

    @MainActor
    static func runAndExit() -> Never {
        let app = NSApplication.shared
        app.setActivationPolicy(.regular)

        log("==> 数位笔输入层探针（ScratchInputView）")

        // A. 压力判定（纯函数，任何环境都必须通过）
        log("-- 压力判定（哪些事件算笔）")
        let penHit = ScratchInputNSView.penPressure(
            subtype: .tabletPoint, deviceType: .pen, pressure: 0.42)
        check("数位板 tablet 事件读到压力",
              (penHit ?? -1) > 0.41 && (penHit ?? -1) < 0.43,
              "→ \(String(describing: penHit))")

        let penByDevice = ScratchInputNSView.penPressure(
            subtype: .mouseEvent, deviceType: .pen, pressure: 0.8)
        check("点设备类型为笔时也读（免驱驱动可能不标 tablet）",
              (penByDevice ?? -1) > 0.79 && (penByDevice ?? -1) < 0.81,
              "→ \(String(describing: penByDevice))")

        let mouse = ScratchInputNSView.penPressure(
            subtype: .mouseEvent, deviceType: .unknown, pressure: 1.0)
        check("普通鼠标不当作笔（pressure 恒 1 会误判成重压）",
              mouse == nil, "→ \(String(describing: mouse))")

        // B. 压力 → 线宽（与 Web 端同一套参数）
        log("-- 压力 → 线宽")
        let wLight = ScratchModel.width(forPressure: 0.1, isEraser: false)
        let wMid = ScratchModel.width(forPressure: 0.5, isEraser: false)
        let wHeavy = ScratchModel.width(forPressure: 1.0, isEraser: false)
        let wMouse = ScratchModel.width(forPressure: nil, isEraser: false)
        check("轻写更细", wLight < ScratchModel.penWidth - 0.5 && wLight >= ScratchModel.penMinWidth,
              String(format: "0.1 → %.2fpt（默认 %.2f）", wLight, ScratchModel.penWidth))
        check("重写更粗", abs(wHeavy - 4.0) < 0.01 && wHeavy > ScratchModel.penWidth,
              String(format: "1.0 → %.2fpt", wHeavy))
        check("压力单调递增", wLight < wMid && wMid < wHeavy,
              String(format: "%.2f < %.2f < %.2f", wLight, wMid, wHeavy))
        check("无压感设备用默认笔宽", wMouse == ScratchModel.penWidth,
              String(format: "nil → %.2fpt（默认 %.2f）", wMouse, ScratchModel.penWidth))
        check("橡皮不受压力影响",
              ScratchModel.width(forPressure: 1.0, isEraser: true) == ScratchModel.eraserWidth,
              "\(ScratchModel.eraserWidth)pt")

        // C. 数据模型：点上的 w 会带进渲染分段
        log("-- 笔画数据与分段")
        let model = ScratchModel()
        model.canvasSize = CGSize(width: 600, height: 300)
        model.append(point: StrokePoint(x: 40, y: 60, w: 1.1))
        for i in 1...40 {
            let t = Double(i) / 40
            model.extendLast(point: StrokePoint(x: 40 + Double(i) * 12, y: 60,
                                               w: Double(1.1 + (4.0 - 1.1) * t)))
        }
        let runs = ScratchModel.widthRuns(of: model.strokes[0])
        let runWidths = runs.map { $0.width }
        check("变宽笔画被切成多段", runs.count >= 3, "\(runs.count) 段")
        check("分段宽度从细到粗", (runWidths.first ?? 0) < (runWidths.last ?? 0)
              && abs((runWidths.first ?? 0) - 1.1) < 0.4 && abs((runWidths.last ?? 0) - 4.0) < 0.4,
              String(format: "%.2f → %.2f", runWidths.first ?? 0, runWidths.last ?? 0))
        let mergedRun = ScratchModel.widthRuns(of: ScratchStroke(t: "pen", c: "#111827",
                                                                 p: [StrokePoint(x: 0, y: 0),
                                                                     StrokePoint(x: 10, y: 0)]))
        check("等宽笔画不拆段（省 Canvas stroke 次数）", mergedRun.count == 1, "\(mergedRun.count) 段")

        // D. 渲染真的按 w 变粗（导出一张 1:1 位图，量两侧厚度）
        log("-- 渲染粗细")
        func thickness(_ data: UnsafeMutablePointer<UInt8>, _ rep: NSBitmapImageRep,
                       x: Int, y0: Int, y1: Int) -> Int {
            let spp = rep.samplesPerPixel, bpr = rep.bytesPerRow
            var n = 0
            for y in max(0, y0)...min(rep.pixelsHigh - 1, y1) {
                let o = y * bpr + x * spp
                if o + 2 < bpr * rep.pixelsHigh {
                    let lum = (Int(data[o]) + Int(data[o + 1]) + Int(data[o + 2])) / 3
                    // 1.1pt 的细线在 1x 下只有一像素且被抗锯齿摊薄，阈值放到 200 才数得到
                    if lum < 200 { n += 1 }
                }
            }
            return n
        }
        if let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 600, pixelsHigh: 300,
                                      bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true,
                                      isPlanar: false, colorSpaceName: .deviceRGB,
                                      bytesPerRow: 0, bitsPerPixel: 0),
           let gctx = NSGraphicsContext(bitmapImageRep: rep) {
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = gctx
            let cg = gctx.cgContext
            cg.setFillColor(NSColor.white.cgColor)
            cg.fill(CGRect(x: 0, y: 0, width: 600, height: 300))
            cg.translateBy(x: 0, y: 300)
            cg.scaleBy(x: 1, y: -1)
            model.render(in: CGRect(x: 0, y: 0, width: 600, height: 300))
            NSGraphicsContext.restoreGraphicsState()
            if let data = rep.bitmapData {
                let thin = thickness(data, rep, x: 46, y0: 30, y1: 90)
                let thick = thickness(data, rep, x: 510, y0: 30, y1: 90)
                // 1.1pt 细线抗锯齿后仍占 2 行，所以比较「明显更粗」而不是倍数
                check("轻写处画得细、重写处画得粗", thick >= thin + 1 && thick >= 3,
                      "左 \(thin)px / 右 \(thick)px")
            } else {
                check("轻写处画得细、重写处画得粗", false, "读不到位图")
            }
        } else {
            check("轻写处画得细、重写处画得粗", false, "建不了位图上下文")
        }

        // E. 事件层：真窗口 + 直接调用 NSView 方法（不依赖窗口 key）
        log("-- 事件层（NSView）")
        let penModel = ScratchModel()
        let host = NSHostingView(rootView: AnyView(ScratchCanvasView(model: penModel)))
        host.frame = NSRect(x: 0, y: 0, width: 600, height: 400)
        let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 600, height: 400),
                           styleMask: [.titled], backing: .buffered, defer: false)
        win.contentView = host
        win.orderFrontRegardless()
        host.layoutSubtreeIfNeeded()
        spin(0.8)

        guard let inputView = firstInputView(in: host) else {
            log("  ✗ 找不到输入层（ScratchInputNSView）—— 界面结构变了？")
            log("\n\(failures + 1) 项失败")
            exit(1)
        }
        log("    输入层尺寸 \(Int(inputView.bounds.width))×\(Int(inputView.bounds.height))")

        func event(_ type: NSEvent.EventType, at local: CGPoint, pressure: Float = 0) -> NSEvent {
            // 把「画布本地坐标」反算成窗口坐标，这样 view 内部 convert 回来正好原文
            let winPoint = inputView.convert(local, to: nil)
            return NSEvent.mouseEvent(with: type, location: winPoint, modifierFlags: [],
                                      timestamp: ProcessInfo.processInfo.systemUptime,
                                      windowNumber: win.windowNumber, context: nil,
                                      eventNumber: 0, clickCount: 1, pressure: pressure)!
        }

        // E1. 鼠标起笔（无压感）→ 固定 2.6pt
        penModel.clear()
        inputView.mouseDown(with: event(.leftMouseDown, at: CGPoint(x: 80, y: 200)))
        spin(0.05)
        check("鼠标落笔建立笔画", penModel.strokes.count == 1, "笔画数 \(penModel.strokes.count)")
        check("鼠标笔画宽度为默认值（没被 pressure=1 带粗）",
              abs((penModel.strokes.first?.p.first?.w ?? 0) - Double(ScratchModel.penWidth)) < 0.01,
              "w = \(penModel.strokes.first?.p.first?.w ?? -1)")

        // E2. 拖动：正常间距累加点，过密间距被过滤
        for i in 1...20 {
            inputView.mouseDragged(with: event(.leftMouseDragged,
                                               at: CGPoint(x: 80 + CGFloat(i) * 6, y: 200)))
        }
        spin(0.05)
        let normalPts = penModel.strokes.last?.p.count ?? 0
        check("拖动累加点", normalPts > 10, "点数 \(normalPts)")

        // 同一位置反复抖动 30 次，应该几乎不增长（否则点数暴涨拖慢 Canvas）
        let base = normalPts
        for _ in 0..<30 {
            inputView.mouseDragged(with: event(.leftMouseDragged,
                                               at: CGPoint(x: 200.2, y: 200.1)))
        }
        spin(0.05)
        let afterJitter = penModel.strokes.last?.p.count ?? 0
        check("过密采样被过滤（0.7pt 内不入库）", afterJitter - base <= 2,
              "\(base) → \(afterJitter)")

        inputView.mouseUp(with: event(.leftMouseUp, at: CGPoint(x: 200, y: 200)))
        spin(0.05)

        // E3. 收笔后再落笔 = 新的一笔（不会续写到上一笔）
        inputView.mouseDown(with: event(.leftMouseDown, at: CGPoint(x: 100, y: 260)))
        inputView.mouseDragged(with: event(.leftMouseDragged, at: CGPoint(x: 140, y: 260)))
        inputView.mouseUp(with: event(.leftMouseUp, at: CGPoint(x: 140, y: 260)))
        spin(0.05)
        check("第二次落笔是新笔画", penModel.strokes.count == 2, "笔画数 \(penModel.strokes.count)")

        // E4. 笔尾橡皮（右键）→ 记为 eraser，但不改用户选的画笔
        penModel.tool = "pen"
        inputView.rightMouseDown(with: event(.rightMouseDown, at: CGPoint(x: 120, y: 300)))
        inputView.rightMouseDragged(with: event(.rightMouseDragged, at: CGPoint(x: 260, y: 300)))
        inputView.rightMouseUp(with: event(.rightMouseUp, at: CGPoint(x: 260, y: 300)))
        spin(0.05)
        check("右键擦出一笔 eraser", penModel.strokes.last?.t == "eraser",
              "t = \(penModel.strokes.last?.t ?? "-")")
        check("右键擦除不改用户选的画笔", penModel.tool == "pen", "tool = \(penModel.tool)")

        // E5. Dock 让路：底部胶囊区域内的点必须放行给 SwiftUI
        //     先验「真实测量」——如果 preference 回路没生效，真机上 Dock 就点不动了
        let autoBlocked = inputView.blockedRegions
        let autoRect = autoBlocked.first ?? .zero
        check("Dock 位置被自动测量到（输入层真的让路了）",
              autoBlocked.count == 1 && autoRect.width > 80 && autoRect.minY > inputView.bounds.height - 140,
              "区域 \(Int(autoRect.width))×\(Int(autoRect.height)) @ y=\(Int(autoRect.minY)) / 画布高 \(Int(inputView.bounds.height))")

        let inDock = CGPoint(x: inputView.bounds.midX,
                             y: autoRect.isEmpty ? inputView.bounds.height - 26 : autoRect.midY)
        let outside = CGPoint(x: inputView.bounds.midX, y: 200)
        let nearTop = CGPoint(x: 40, y: 40)
        func hit(_ local: CGPoint) -> NSView? {
            guard let sv = inputView.superview else { return nil }
            return inputView.hitTest(inputView.convert(local, to: sv))
        }
        check("Dock 区域内不接管事件（否则按钮点不动）", hit(inDock) == nil,
              hit(inDock) == nil ? "→ nil" : "→ \(type(of: hit(inDock)!))")
        check("画布其它区域正常接管事件", hit(outside) === inputView,
              hit(outside) === inputView ? "→ ScratchInputNSView" : "→ nil")
        check("画布左上角能落笔（不被 Dock 区域误伤）", hit(nearTop) === inputView,
              hit(nearTop) === inputView ? "→ ScratchInputNSView" : "→ nil")

        // 手工再设一次：验证纯区域判定本身（不依赖自动测量是否成功）
        inputView.blockedRegions = [CGRect(x: inputView.bounds.midX - 160,
                                           y: inputView.bounds.height - 60,
                                           width: 320, height: 60)]
        let manualIn = CGPoint(x: inputView.bounds.midX, y: inputView.bounds.height - 26)
        check("区域判定本身正确（手工区域同样放行）", hit(manualIn) == nil,
              hit(manualIn) == nil ? "→ nil" : "→ \(type(of: hit(manualIn)!))")

        // F. 真实设备上的糟心情况：压力恒 0 / 越界 / 笔尾橡皮走 otherMouse / 抢焦点
        log("-- 真实设备兜底")
        let wZero = ScratchModel.width(forPressure: 0, isEraser: false)
        check("驱动落笔首帧报压力 0 时退回中值（不会画成 1.1pt 细丝）",
              abs(wZero - wMid) < 0.01 && wZero > ScratchModel.penMinWidth + 0.5,
              String(format: "p=0 → %.2fpt（中值 %.2f）", wZero, wMid))
        let wOver = ScratchModel.width(forPressure: 1.7, isEraser: false)
        check("压力越界（>1）也退回中值，不会超出最大笔宽",
              abs(wOver - wMid) < 0.01 && wOver <= ScratchModel.penMaxWidth,
              String(format: "p=1.7 → %.2fpt", wOver))

        penModel.tool = "pen"
        inputView.otherMouseDown(with: event(.otherMouseDown, at: CGPoint(x: 300, y: 180)))
        inputView.otherMouseDragged(with: event(.otherMouseDragged, at: CGPoint(x: 340, y: 180)))
        inputView.otherMouseUp(with: event(.otherMouseUp, at: CGPoint(x: 340, y: 180)))
        spin(0.05)
        check("笔尾橡皮走 otherMouse（button 5）也能擦", penModel.strokes.last?.t == "eraser",
              "t = \(penModel.strokes.last?.t ?? "-")")

        let responderBefore = win.firstResponder
        inputView.mouseDown(with: event(.leftMouseDown, at: CGPoint(x: 150, y: 150)))
        inputView.mouseUp(with: event(.leftMouseUp, at: CGPoint(x: 150, y: 150)))
        spin(0.05)
        check("落笔不抢第一响应者（不踢掉输入框光标/输入法）",
              win.firstResponder === responderBefore,
              "firstResponder = \(type(of: win.firstResponder))")

        let diagOn = ProcessInfo.processInfo.environment["XSOLVE_PEN_DEBUG"] == "1"
        let diagLabels = inputView.subviews.compactMap { $0 as? NSTextField }
        if diagOn {
            check("调试模式下诊断标签已建出", diagLabels.count == 1,
                  "子视图 \(inputView.subviews.count) 个")
            let text = diagLabels.first?.stringValue ?? ""
            check("诊断标签有内容（事件类型 / 压力 / 线宽）",
                  text.contains("p=") && text.contains("pt") && !text.isEmpty,
                  "「\(text)」")
            check("诊断标签不拦截落笔（hitTest 固定返回输入层）",
                  diagLabels.first.map { $0.isHidden == false } ?? false
                  && hit(CGPoint(x: inputView.bounds.width - 30,
                                 y: inputView.bounds.height - 14)) === inputView,
                  "右上角仍可落笔")
        } else {
            check("诊断标签默认不建（XSOLVE_PEN_DEBUG 未开）", diagLabels.isEmpty,
                  "子视图 \(inputView.subviews.count) 个")
        }

        log(failures == 0 ? "\n全部通过" : "\n\(failures) 项失败")
        log("日志：\(logURL.path)")
        exit(failures == 0 ? 0 : 1)
    }

    /// 在 SwiftUI 的视图树里把输入层揪出来（层级随设计变动，用递归找）
    @MainActor
    private static func firstInputView(in view: NSView) -> ScratchInputNSView? {
        if let v = view as? ScratchInputNSView { return v }
        for sub in view.subviews {
            if let hit = firstInputView(in: sub) { return hit }
        }
        return nil
    }
}
