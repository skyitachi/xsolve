import SwiftUI
import AppKit

// MARK: - 草稿画布（Crisp Studio v3：24pt 工程网格 + destinationOut 橡皮 + 悬浮深色工具 Dock）

struct ScratchCanvasView: View {
    @ObservedObject var model: ScratchModel
    /// 识别草稿回调（传入则在悬浮 Dock 右侧显示钴蓝「识别草稿」按钮）
    var onRecognize: (() -> Void)? = nil
    /// 退出专注模式回调（非 nil 时 Dock 末尾显示「退出」：标题栏已在专注模式下整条隐藏，
    /// 这是除 Esc 之外的唯一退出入口）
    var onExitFocus: (() -> Void)? = nil
    var showDock: Bool = true
    /// 专注模式：纸面与网格半透明，透出下面的题目背景层（墨迹层不受影响，仍不透明）
    var translucentPaper: Bool = false
    /// 悬浮 Dock 的位置（画布坐标）：输入层要让开它，否则 Dock 按钮点不动
    @State private var dockRect: CGRect = .zero

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .topLeading) {
                // 工程网格草稿纸底层
                // 专注模式下换成「压暗蒙层」（对齐 Web 的 --veil）：整屏盖一层半透明暗色，
                // 题目透过它变暗但仍清晰，笔迹画在上层所以对比度不受影响。
                // 只有这两层变化，下面的墨迹层与输入层（笔压/橡皮/掌托）完全不动。
                (translucentPaper ? Color.veil : Color.paperBG)
                EngineeringGridView(gridColor: translucentPaper ? Color.veilGrid : Color.paperGrid)
                    .allowsHitTesting(false)

                // 墨迹层（compositingGroup 确保 destinationOut 只擦墨迹不擦底层网格）
                Canvas { ctx, _ in
                    model.draw(in: ctx)
                }
                .compositingGroup()

                // 输入层：自绘 NSView，读得到数位板笔压（SwiftUI 手势拿不到）
                // onRecognize 透传下去：数位板的「识别草稿」键走同一个动作
                ScratchInputView(model: model, cursorTool: model.tool,
                                 blockedRegions: blockedRegions,
                                 onRecognize: onRecognize)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            // 左上角轻提示（有墨迹后自动淡出，不遮挡演算）
            // 专注模式下让位：纸面半透明，提示语会和透过来的题目文字挤在一起读不清
            //（与 Web 端 html.work-focus .scratch-watermark { display:none } 对齐）
            .overlay(alignment: .topLeading) {
                if model.strokes.isEmpty && !translucentPaper {
                    HStack(spacing: 5) {
                        Image(systemName: model.tool == "eraser" ? "eraser" : "pencil.tip")
                            .font(.system(size: 11))
                        Text(model.tool == "eraser" ? "橡皮模式：拖动擦除笔迹" : "手写草稿纸 · 写完可点「识别草稿」让 AI 看步骤")
                            .font(.system(size: 11.5))
                    }
                    .foregroundStyle(Color.textTertiary)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(Color.surface.opacity(0.76), in: Capsule())
                    .overlay(Capsule().stroke(Color.hairlineSubtle, lineWidth: 1))
                    .padding(.leading, 12)
                    .padding(.top, 10)
                    .allowsHitTesting(false)
                }
            }
            // 底部居中悬浮深色毛玻璃 Dock（与 Web 端 .work-tools 胶囊对齐）
            .overlay(alignment: .bottom) {
                if showDock {
                    ScratchFloatingDock(
                        model: model,
                        // 撤销/清空带上文字后 Dock 更宽（约 440pt），所以紧凑阈值
                        // 从 400 提到 480：否则 400…440 这段会「不是紧凑态但放不下」。
                        // 专注模式多一个「退出」约 60pt，再抬到 560，免得挤出画布边缘。
                        compact: geo.size.width < (onExitFocus == nil ? 480 : 560),
                        onRecognize: onRecognize,
                        onExitFocus: onExitFocus
                    )
                    .padding(.bottom, 12)
                    .padding(.horizontal, 12)
                    .background(
                        GeometryReader { g in
                            Color.clear.preference(
                                key: DockFrameKey.self,
                                value: g.frame(in: .named(Self.canvasSpace)))
                        }
                    )
                }
            }
            // ⚠️ 必须挂在所有 overlay 之后：preference 只能向祖先传递，
            // 挂在 overlay 之前就收不到 Dock 上报的位置（输入层会让不开，Dock 点不动）
            .coordinateSpace(name: Self.canvasSpace)
            .onPreferenceChange(DockFrameKey.self) { dockRect = $0 }
            .onAppear { model.canvasSize = geo.size }
            .onChange(of: geo.size) { model.canvasSize = $0 }
        }
    }

    static let canvasSpace = "xsolve-scratch-canvas"

    /// Dock 区域（外扩 6pt）：笔尖擦到胶囊边缘时不要落在画布上
    private var blockedRegions: [CGRect] {
        guard showDock, dockRect.width > 1, dockRect.height > 1 else { return [] }
        return [dockRect.insetBy(dx: -6, dy: -6)]
    }
}

/// Dock 在画布坐标系里的位置（用于让输入层放行点击）
private struct DockFrameKey: PreferenceKey {
    static var defaultValue: CGRect = .zero
    static func reduce(value: inout CGRect, nextValue: () -> CGRect) {
        let next = nextValue()
        if next != .zero { value = next }
    }
}

/// 24pt 工程网格底纹（Crisp Studio 标志性草稿纸质感）
private struct EngineeringGridView: View {
    var spacing: CGFloat = 24
    /// 网格线颜色：普通模式用深色 paperGrid，专注模式的压暗蒙层上必须换成浅色
    var gridColor: Color = Color.paperGrid

    var body: some View {
        Canvas { ctx, size in
            var path = Path()
            var x: CGFloat = spacing
            while x < size.width {
                path.move(to: CGPoint(x: x, y: 0))
                path.addLine(to: CGPoint(x: x, y: size.height))
                x += spacing
            }
            var y: CGFloat = spacing
            while y < size.height {
                path.move(to: CGPoint(x: 0, y: y))
                path.addLine(to: CGPoint(x: size.width, y: y))
                y += spacing
            }
            ctx.stroke(path, with: .color(gridColor), lineWidth: 1)
        }
    }
}

/// 底部居中悬浮深色毛玻璃工具 Dock（画笔 / 橡皮 / 三色墨水 / 撤销 / 清空 / 识别草稿）
struct ScratchFloatingDock: View {
    @ObservedObject var model: ScratchModel
    var compact: Bool = false
    var onRecognize: (() -> Void)? = nil
    /// 退出专注模式（非 nil 时末尾多一个「退出」按钮）
    var onExitFocus: (() -> Void)? = nil

    var body: some View {
        let dotSize: CGFloat = compact ? 13 : 15
        HStack(spacing: compact ? 2 : 5) {
            dockButton(
                title: compact ? nil : "画笔",
                icon: "pencil.tip",
                active: model.tool == "pen",
                help: "画笔（数位板 B 键 / ⌘1）"
            ) { model.tool = "pen" }

            dockButton(
                title: compact ? nil : "橡皮",
                icon: "eraser",
                active: model.tool == "eraser",
                help: "橡皮（数位板 E 键 / ⌘2）"
            ) { model.tool = "eraser" }

            dockDivider

            // 三色墨水圆点
            //
            // ⚠️ 三个点的**外接尺寸必须完全一致**：选中态以前是 scaleEffect(1.12) + 把描边
            // 画在圆外，选中点就成了 19px、另外两个 15px。HStack 按等间距排布，于是
            // 「边到边」的间隙变成 3px / 5px（实测），肉眼就是这一组永远不齐。
            // 选中只看描边粗细与亮度，几何一律不动。
            HStack(spacing: compact ? 4 : 5) {
                ForEach(ScratchModel.inkPresets, id: \.hex) { preset in
                    let isSelected = model.tool == "pen" && model.inkHex.uppercased() == preset.hex
                    Button {
                        model.inkHex = preset.hex
                        model.tool = "pen"
                    } label: {
                        Circle()
                            .fill(preset.color)
                            .frame(width: dotSize, height: dotSize)
                            // strokeBorder 把描边画在圆内侧：选中点外接仍是 dotSize，
                            // 不会挤压邻居；深色墨点也靠这圈描边在深色 Dock 上显出轮廓。
                            .overlay(
                                Circle()
                                    .strokeBorder(isSelected ? Color.white : Color.white.opacity(0.4),
                                                  lineWidth: isSelected ? 1.5 : 1)
                            )
                    }
                    .buttonStyle(.plain)
                    .help(preset.label)
                }
            }
            .padding(.horizontal, 2)

            dockDivider

            // 撤销 / 清空：都给「图标 + 文字」，不要只放一个垃圾桶。
            // 裸图标辨认不出是「清空」，用户会以为草稿区没有这个功能。
            // 紧凑态也**保留文字**：画笔/橡皮有图标就够（语义明确），而「清空」是
            // 会毁掉整张草稿的操作，必须让人一眼看清点的是它。加两个双字按钮
            // 只多约 60pt，480pt 的窄面板依然放得下。
            dockButton(title: "撤销", icon: "arrow.uturn.backward",
                       active: false, help: "撤销上一笔（数位板撤销键 / ⌘Z / ⌥⌘Z · 清空后也可撤销回来）") {
                model.undo()
            }
            .disabled(!model.canUndo)

            dockButton(title: "清空", icon: "trash",
                       active: false, help: "清空草稿纸（数位板清空键 / ⇧⌘K · 误点可按「撤销」恢复）") {
                model.clear()
            }
            .disabled(model.strokes.isEmpty)

            if let onRecognize {
                dockDivider
                Button(action: onRecognize) {
                    HStack(spacing: 4) {
                        Image(systemName: "text.viewfinder")
                            .font(.system(size: 12, weight: .semibold))
                        Text(compact ? "识别" : "识别草稿")
                            .font(.system(size: 12, weight: .semibold))
                            .lineLimit(1)
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, compact ? 7.5 : 11)
                    .padding(.vertical, 5)
                    .background(
                        Capsule()
                            .fill(Color.brand)
                            .shadow(color: Color.brand.opacity(0.26), radius: 3, x: 0, y: 1)
                    )
                    .overlay(
                        Capsule()
                            .strokeBorder(Color.white.opacity(0.20), lineWidth: 1)
                    )
                }
                .buttonStyle(.plain)
                .fixedSize()
                .help("识别草稿板上的手写内容，让 AI 检查步骤（⌘↩）")
            }

            // 专注模式下草稿标题栏整条隐藏，这里是除 Esc 之外的唯一退出入口，
            // 所以放在 Dock 最右侧、用与「放大」按钮一致的图标，不与识别草稿抢视觉
            if let onExitFocus {
                dockDivider
                dockButton(
                    title: compact ? nil : "退出",
                    icon: "arrow.down.right.and.arrow.up.left",
                    active: false,
                    help: "退出专注模式，回到题目与 AI 对话（Esc）",
                    action: onExitFocus
                )
            }
        }
        .padding(.horizontal, compact ? 5.5 : 9)
        .padding(.vertical, 5)
        .background(
            Capsule()
                .fill(Color.dockBG)
                .shadow(color: Color(hex: 0x0F172A, alpha: 0.24), radius: 10, x: 0, y: 4)
        )
        .overlay(
            Capsule()
                .strokeBorder(Color.white.opacity(0.14), lineWidth: 1)
        )
        // 快捷键保持与原 ScratchToolPicker 一致（⌘1/⌘2/⌥⌘Z/⇧⌘K，不抢裸字母）
        .background {
            ZStack {
                Button("") { model.tool = "pen" }
                    .keyboardShortcut("1", modifiers: .command)
                Button("") { model.tool = "eraser" }
                    .keyboardShortcut("2", modifiers: .command)
                Button("") { model.undo() }
                    .keyboardShortcut("z", modifiers: [.command, .option])
                Button("") { model.clear() }
                    .keyboardShortcut("k", modifiers: [.command, .shift])
            }
            .opacity(0)
            .frame(width: 0, height: 0)
            .accessibilityHidden(true)
        }
    }

    private var dockDivider: some View {
        Rectangle()
            .fill(Color.white.opacity(0.18))
            .frame(width: 1, height: 15)
            .padding(.horizontal, 1)
    }

    private func dockButton(title: String?, icon: String, active: Bool, help: String,
                            action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Image(systemName: icon)
                    .font(.system(size: 12, weight: .medium))
                if let title {
                    Text(title)
                        // 与图标同字号：11.5 时行高比 12pt 图标矮 1px，
                        // 居中后文字整体比图标高半像素，「怎么调都不齐」。
                        .font(.system(size: 12, weight: active ? .semibold : .medium))
                        .lineLimit(1)
                }
            }
            .foregroundStyle(active ? Color.white : Color.white.opacity(0.82))
            .padding(.horizontal, title == nil ? (compact ? 5.5 : 7) : (compact ? 6.5 : 9))
            .padding(.vertical, 5)
            .background(
                Capsule().fill(active ? Color.white.opacity(0.20) : Color.clear)
            )
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .fixedSize()
        .help(help)
    }
}

// MARK: - 工具选择（兼容 SnapProbe 等独立调用点）

struct ScratchToolPicker: View {
    @ObservedObject var model: ScratchModel

    private var selection: Binding<String> {
        Binding(get: { model.tool }, set: { model.tool = $0 })
    }

    var body: some View {
        Picker("工具", selection: selection) {
            Text("画笔").tag("pen")
            Text("橡皮").tag("eraser")
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .frame(width: 132)
        .background {
            ZStack {
                Button("") { model.tool = "pen" }
                    .keyboardShortcut("1", modifiers: .command)
                Button("") { model.tool = "eraser" }
                    .keyboardShortcut("2", modifiers: .command)
                Button("") { model.undo() }
                    .keyboardShortcut("z", modifiers: [.command, .option])
                Button("") { model.clear() }
                    .keyboardShortcut("k", modifiers: [.command, .shift])
            }
            .opacity(0)
            .frame(width: 0, height: 0)
            .accessibilityHidden(true)
        }
    }
}

// MARK: - 画布光标

enum ScratchCursor {
    static func cursor(for tool: String) -> NSCursor {
        tool == "eraser" ? ring(diameter: ScratchModel.eraserWidth) : .crosshair
    }

    /// 橡皮用空心圆，直径与笔迹宽度一致，能看出会擦多宽
    private static func ring(diameter: CGFloat) -> NSCursor {
        let d = max(diameter, 8)
        let size = NSSize(width: d + 2, height: d + 2)
        let img = NSImage(size: size)
        img.lockFocus()
        let path = NSBezierPath(ovalIn: NSRect(x: 1, y: 1, width: d, height: d))
        path.lineWidth = 1.5
        NSColor.black.withAlphaComponent(0.85).setStroke()
        path.stroke()
        NSColor.white.withAlphaComponent(0.85).setStroke()
        path.lineWidth = 0.5
        path.stroke()
        img.unlockFocus()
        return NSCursor(image: img, hotSpot: NSPoint(x: size.width / 2, y: size.height / 2))
    }
}

/// 光标由输入层（ScratchInputNSView）的 cursorRect 负责，这里只保留生成逻辑

