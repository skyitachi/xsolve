import SwiftUI
import AppKit

// MARK: - 草稿画布（Crisp Studio v3：24pt 工程网格 + destinationOut 橡皮 + 悬浮深色工具 Dock）

struct ScratchCanvasView: View {
    @ObservedObject var model: ScratchModel
    /// 识别草稿回调（传入则在悬浮 Dock 右侧显示钴蓝「识别草稿」按钮）
    var onRecognize: (() -> Void)? = nil
    var showDock: Bool = true
    @State private var drawingStroke: Int = -1   // 正在写的笔画下标（-1 = 未在写）

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .topLeading) {
                // 工程网格草稿纸底层
                Color.paperBG
                EngineeringGridView()
                    .allowsHitTesting(false)

                // 墨迹层（compositingGroup 确保 destinationOut 只擦墨迹不擦底层网格）
                Canvas { ctx, _ in
                    model.draw(in: ctx)
                }
                .compositingGroup()
            }
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { g in
                        let p = StrokePoint(x: Double(g.location.x), y: Double(g.location.y))
                        if drawingStroke < 0 {
                            model.append(point: p)
                            drawingStroke = model.strokes.count - 1
                        } else {
                            model.extendLast(point: p)
                        }
                    }
                    .onEnded { _ in
                        drawingStroke = -1
                    }
            )
            // 光标跟着工具走
            .overlay(CursorArea(cursor: ScratchCursor.cursor(for: model.tool)))
            // 左上角轻提示（有墨迹后自动淡出，不遮挡演算）
            .overlay(alignment: .topLeading) {
                if model.strokes.isEmpty {
                    HStack(spacing: 5) {
                        Image(systemName: model.tool == "eraser" ? "eraser" : "pencil.tip")
                            .font(.system(size: 11))
                        Text(model.tool == "eraser" ? "橡皮模式：拖动擦除笔迹" : "手写草稿纸 · 写完可点「识别草稿」让 AI 看步骤")
                            .font(.system(size: 11.5))
                    }
                    .foregroundStyle(Color.textTertiary)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .allowsHitTesting(false)
                }
            }
            // 底部居中悬浮深色毛玻璃 Dock（与 Web 端 .work-tools 胶囊对齐）
            .overlay(alignment: .bottom) {
                if showDock {
                    ScratchFloatingDock(
                        model: model,
                        compact: geo.size.width < 400,
                        onRecognize: onRecognize
                    )
                    .padding(.bottom, 12)
                    .padding(.horizontal, 12)
                }
            }
            .onAppear { model.canvasSize = geo.size }
            .onChange(of: geo.size) { model.canvasSize = $0 }
        }
    }
}

/// 24pt 工程网格底纹（Crisp Studio 标志性草稿纸质感）
private struct EngineeringGridView: View {
    var spacing: CGFloat = 24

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
            ctx.stroke(path, with: .color(Color.paperGrid), lineWidth: 1)
        }
    }
}

/// 底部居中悬浮深色毛玻璃工具 Dock（画笔 / 橡皮 / 三色墨水 / 撤销 / 清空 / 识别草稿）
struct ScratchFloatingDock: View {
    @ObservedObject var model: ScratchModel
    var compact: Bool = false
    var onRecognize: (() -> Void)? = nil

    var body: some View {
        HStack(spacing: compact ? 3 : 5) {
            dockButton(
                title: compact ? nil : "画笔",
                icon: "pencil.tip",
                active: model.tool == "pen",
                help: "画笔（⌘1）"
            ) { model.tool = "pen" }

            dockButton(
                title: compact ? nil : "橡皮",
                icon: "eraser",
                active: model.tool == "eraser",
                help: "橡皮（⌘2）"
            ) { model.tool = "eraser" }

            dockDivider

            // 三色墨水圆点
            HStack(spacing: compact ? 4 : 5) {
                ForEach(ScratchModel.inkPresets, id: \.hex) { preset in
                    let isSelected = model.tool == "pen" && model.inkHex.uppercased() == preset.hex
                    Button {
                        model.inkHex = preset.hex
                        model.tool = "pen"
                    } label: {
                        Circle()
                            .fill(preset.color)
                            .frame(width: compact ? 13 : 15, height: compact ? 13 : 15)
                            .overlay(
                                Circle()
                                    .stroke(isSelected ? Color.white : Color.white.opacity(0.32),
                                            lineWidth: isSelected ? 2 : 1)
                            )
                            .scaleEffect(isSelected ? 1.12 : 1.0)
                    }
                    .buttonStyle(.plain)
                    .help(preset.label)
                }
            }
            .padding(.horizontal, 2)

            dockDivider

            dockButton(title: nil, icon: "arrow.uturn.backward", active: false, help: "撤销（⌥⌘Z）") {
                model.undo()
            }
            .disabled(model.strokes.isEmpty)

            dockButton(title: nil, icon: "trash", active: false, help: "清空草稿（⇧⌘K）") {
                model.clear()
            }
            .disabled(model.strokes.isEmpty)

            if let onRecognize {
                dockDivider
                Button(action: onRecognize) {
                    HStack(spacing: 4) {
                        Image(systemName: "text.viewfinder")
                            .font(.system(size: 11.5, weight: .semibold))
                        Text(compact ? "识别" : "识别草稿")
                            .font(.system(size: 11.5, weight: .semibold))
                            .lineLimit(1)
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, compact ? 9 : 11)
                    .padding(.vertical, 5)
                    .background(Capsule().fill(Color.brand))
                }
                .buttonStyle(.plain)
                .fixedSize()
                .help("识别草稿板上的手写内容，让 AI 检查步骤")
            }
        }
        .padding(.horizontal, compact ? 7 : 9)
        .padding(.vertical, 5)
        .background(
            Capsule()
                .fill(Color.dockBG)
                .shadow(color: Color.black.opacity(0.22), radius: 10, x: 0, y: 4)
        )
        .overlay(
            Capsule()
                .stroke(Color.white.opacity(0.14), lineWidth: 1)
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
                        .font(.system(size: 11.5, weight: active ? .semibold : .medium))
                        .lineLimit(1)
                }
            }
            .foregroundStyle(active ? Color.white : Color.white.opacity(0.82))
            .padding(.horizontal, title == nil ? 7 : 9)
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

/// 只负责挂光标矩形，不参与事件（hitTest 返回 nil，不会挡住下面的手势）
struct CursorArea: NSViewRepresentable {
    let cursor: NSCursor

    func makeNSView(context: Context) -> CursorView { CursorView(cursor: cursor) }
    func updateNSView(_ v: CursorView, context: Context) { v.cursor = cursor }

    final class CursorView: NSView {
        var cursor: NSCursor {
            didSet { window?.invalidateCursorRects(for: self) }
        }

        init(cursor: NSCursor) {
            self.cursor = cursor
            super.init(frame: .zero)
        }

        required init?(coder: NSCoder) { fatalError("不支持") }

        override func resetCursorRects() {
            addCursorRect(bounds, cursor: cursor)
        }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }
}
