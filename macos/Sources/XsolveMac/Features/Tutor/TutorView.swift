import SwiftUI
import AppKit

// MARK: - 做题主界面（Design System v3 · Crisp Studio 独立悬浮面板布局）

struct TutorView: View {
    @EnvironmentObject var model: AppModel
    @StateObject private var state = TutorState()
    @State private var bootstrapped = false
    @AppStorage("xsolve_work_panel_hidden") private var workPanelHidden = false
    // 两栏宽度：自己存（HSplitView 记不住，拖动还会被 idealWidth 覆盖 → 「拖不动」）
    @AppStorage("xsolve_left_panel_width") private var leftWidthStored: Double = 560
    /// 专注模式：题目铺满整屏当背景层，草稿纸半透明浮在上面（写算式时能看见原题）。
    /// 草稿层仍铺满整屏 —— 无屏数位板的驱动工作区只能映射到固定矩形，
    /// 窗口一挪笔尖就错位；铺满整屏后「笔尖 = 屏幕坐标」永久对齐。
    @State private var workFocus = false

    private var minLeft: CGFloat { workPanelHidden ? 300 : 360 }
    private var defaultLeft: CGFloat { workPanelHidden ? 420 : 560 }

    private var leftWidth: Binding<CGFloat> {
        Binding<CGFloat>(
            get: { CGFloat(leftWidthStored) },
            set: { leftWidthStored = Double($0) }
        )
    }

    var body: some View {
        Group {
            if workFocus {
                // 专注模式：题目铺满当背景层，草稿纸半透明浮在上面（写算式时能看见原题）。
                // 这里用 ZStack 是安全的：ProblemPanel 不含 ScratchCanvasView，
                // 全局只有 WorkPanel 里那一个画布会写 model.canvasSize。
                ZStack(alignment: .top) {
                    ProblemPanel(state: state,
                                 workPanelHidden: .constant(false),
                                 focusBackground: true)

                    WorkPanel(state: state,
                              onHide: { workFocus = false },
                              onExitFocus: { exitWorkFocus() },
                              translucentPaper: true)
                }
                .background(Color.canvasBG)
            } else {
                // 恒定左右两栏：左 = 题目卡片（+ 可收起的草稿作答卡片），右 = AI 助教卡片
                SplitPane(leftWidth: leftWidth,
                          minLeft: minLeft,
                          minRight: 380,
                          defaultWidth: defaultLeft) {
                    VStack(spacing: 10) {
                        ProblemPanel(state: state, workPanelHidden: $workPanelHidden)
                            .background(Color.surface)
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .stroke(Color.hairline, lineWidth: 1)
                            )
                            .shadow(color: Color.black.opacity(0.03), radius: 3, y: 1)

                        if !workPanelHidden {
                            WorkPanel(state: state,
                                      onHide: { workPanelHidden = true },
                                      onEnterFocus: { enterWorkFocus() })
                                .background(Color.surface)
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                                        .stroke(Color.hairline, lineWidth: 1)
                                )
                                .shadow(color: Color.black.opacity(0.03), radius: 3, y: 1)
                        }
                    }
                    .padding(.leading, 10)
                    .padding(.vertical, 10)
                } right: {
                    ChatPanel(state: state)
                        .background(Color.surface)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .stroke(Color.hairline, lineWidth: 1)
                        )
                        .shadow(color: Color.black.opacity(0.03), radius: 3, y: 1)
                        .padding(.trailing, 10)
                        .padding(.vertical, 10)
                }
                .background(Color.canvasBG)
                // ⚠️ minWidth 不能高于 760：保证 NavigationSplitView 在 1080pt 最小窗口下约束有解
                .frame(minWidth: 760, minHeight: 520)
            }
        }
        // 截图后 Cmd+V 直接进（与 Web 端 paste 处理一致）
        .imagePaste(state: state)
        .toolbar { toolbarContent }
        .tutorSheets(state)
        .onAppear {
            guard !bootstrapped else { return }
            bootstrapped = true
            Task { await state.bootstrap(model: model) }
        }
    }

    /// 进入专注模式：窗口进系统全屏（铺满整块屏幕，驱动映射才对齐）；已在全屏则不重复切。
    private func enterWorkFocus() {
        workFocus = true
        if let w = NSApp.keyWindow, !w.styleMask.contains(.fullScreen) {
            w.toggleFullScreen(nil)
        }
    }

    /// 退出专注模式：不强制退出系统全屏（用户可能本来就想全屏用），只恢复左右两栏布局。
    private func exitWorkFocus() {
        workFocus = false
    }

    @ToolbarContentBuilder
    private var toolbarContent: some ToolbarContent {
        ToolbarItemGroup(placement: .primaryAction) {
            Button { state.goPrev() } label: { Label("上一题", systemImage: "chevron.left") }
                .help("上一题")
            Text("\(state.idx + 1) / \(max(state.problems.count, 1))")
                .font(.system(size: 12.5, weight: .medium))
                .monospacedDigit()
                .foregroundStyle(Color.textSecondary)
                .frame(minWidth: 44)
            Button { state.goNext() } label: { Label("下一题", systemImage: "chevron.right") }
                .help("下一题")
            if model.user?.is_admin == true {
                Button {
                    if let p = state.currentProblem, !state.turnInFlight {
                        state.deleteProposal = (ProposedProblem(id: p.id, topic: p.topic, text: p.text, answer: nil, hints: nil, figure: p.figure, figureImage: nil), false)
                    }
                } label: { Label("删除当前题", systemImage: "trash") }
                    .help("删除当前题（管理员）")
            }
            Divider()
            Button { state.showAbout = true } label: { Label("关于", systemImage: "gearshape") }
                .help("关于与服务器地址")
        }
    }
}

// MARK: - 弹窗链（同一处挂载，探针复用的也是这一份）
//
// ⚠️ 挂载顺序有意义：链尾是最后加的那个，改顺序要重跑 `--uisheet`。

struct TutorSheets: ViewModifier {
    @ObservedObject var state: TutorState

    private struct DeletePayload: Identifiable {
        let id = UUID()
        let problem: ProposedProblem
        let fromAI: Bool
    }

    private var proposalBinding: Binding<ProposedProblem?> {
        Binding(get: { state.proposal }, set: { state.proposal = $0 })
    }

    private var deleteBinding: Binding<DeletePayload?> {
        Binding(get: {
            state.deleteProposal.map { DeletePayload(problem: $0.problem, fromAI: $0.fromAI) }
        }, set: { v in
            state.deleteProposal = v.map { ($0.problem, $0.fromAI) }
        })
    }

    private struct BatchPayload: Identifiable {
        let id = UUID()
        let problems: [ProposedProblem]
    }
    private var batchBinding: Binding<BatchPayload?> {
        Binding(get: {
            state.batchDialog.map { BatchPayload(problems: $0) }
        }, set: { v in
            if v == nil { state.batchDialog = nil }
        })
    }

    func body(content: Content) -> some View {
        content
            .sheet(isPresented: $state.showManualInput) {
                ManualInputDialog(state: state)
            }
            .sheet(isPresented: $state.showAbout) {
                AboutDialog { state.showAbout = false }
            }
            .sheet(item: proposalBinding) { p in
                ProposalDialog(state: state, problem: p)
            }
            .sheet(item: batchBinding) { payload in
                BatchProposalDialog(state: state, problems: payload.problems)
            }
            .sheet(item: deleteBinding) { p in
                DeleteConfirmDialog(state: state, problem: p.problem, fromAI: p.fromAI)
            }
            .sheet(isPresented: state.cropPresented) {
                CropDialog(imageDataURL: state.cropSource ?? "") { cropped in
                    state.confirmCrop(cropped)
                } onCancel: {
                    state.cropSource = nil
                }
            }
    }
}

extension View {
    func tutorSheets(_ state: TutorState) -> some View {
        modifier(TutorSheets(state: state))
    }
}

// MARK: - 题目面板

struct ProblemPanel: View {
    @ObservedObject var state: TutorState
    @Binding var workPanelHidden: Bool
    /// 专注模式的背景层：铺满整屏只显示题目正文，隐藏自己的标题栏与来源按钮条
    var focusBackground: Bool = false

    var body: some View {
        VStack(spacing: 0) {
            // 背景层只留题目正文：标题栏与「显示草稿与作答区」让位给浮在上面的草稿层
            if !focusBackground {
                PanelHeader(title: "当前题目", icon: "book.closed",
                            subtitle: "\(state.idx + 1) / \(max(state.problems.count, 1))") {
                    if let topic = state.currentProblem?.topic, !topic.isEmpty {
                        SoftTag(text: topic)
                    }
                }
            }

            // 做题区收起后这里是唯一的恢复入口 —— 单独占一行，300pt 窄栏也能完整展示
            if !focusBackground, workPanelHidden {
                HStack {
                    Button {
                        workPanelHidden = false
                    } label: {
                        Label("显示草稿与作答区", systemImage: "square.split.1x2")
                    }
                    .buttonStyle(.studioSecondaryCompact)
                    Spacer(minLength: 8)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(Color.brandSoft)
                .overlay(alignment: .bottom) {
                    Rectangle().fill(Color.hairline).frame(height: 1)
                }
            }

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let p = state.currentProblem {
                        RichText(text: p.text, fontSize: focusBackground ? 17 : 15)
                        if let fig = p.figureImage, let img = ImageUtil.image(fromDataURL: fig) {
                            ProblemFigureImage(image: img)
                        } else if let fig = p.figure {
                            FigureView(figure: fig)
                        }
                    } else {
                        EmptyHint(icon: "doc.text.magnifyingglass",
                                  title: "还没有题目",
                                  detail: "可点下方「拍照识题 / 上传试卷 / 手动输入」，或直接把题目图片拖到这里。")
                            .frame(minHeight: 160)
                    }
                }
                // 背景层顶部要让开草稿层不透明的头部（标题栏 + 答案行 ≈ 92pt）
                .padding(.horizontal, focusBackground ? 40 : 20)
                .padding(.top, focusBackground ? 92 : 16)
                .padding(.bottom, 16)
                .frame(maxWidth: focusBackground ? 900 : 720, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(Color.contentBackground)

            // 题目来源动作条（对齐 Web 端 .problem-subbar；FlowLayout 保证 300pt 不裁边）
            if !focusBackground {
                FlowLayout(spacing: 6, rowSpacing: 6) {
                    Button {
                        CameraWindow.shared.show { img in
                            if let d = ImageUtil.jpegDataURL(from: img, maxEdge: 1600) {
                                state.ingest(image: d, target: .problem)
                            }
                        }
                    } label: {
                        Label("拍照识题", systemImage: "camera")
                    }
                    .buttonStyle(.studioSecondaryCompact)
                    .help("调用 Continuity Camera 拍摄题目")

                    Button {
                        pickProblemSource { url in ingestProblemSource(url) }
                    } label: {
                        Label("上传试卷", systemImage: "doc.badge.plus")
                    }
                    .buttonStyle(.studioSecondaryCompact)
                    .help("选择题目图片 / PDF / Word / PPT")

                    Button {
                        state.showManualInput = true
                    } label: {
                        Label("手动输入", systemImage: "square.and.pencil")
                    }
                    .buttonStyle(.studioSecondaryCompact)
                    .help("手动录入题目文本")
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.surfaceSubtle)
                .overlay(alignment: .top) {
                    Rectangle().fill(Color.hairline).frame(height: 1)
                }
            }
        }
        // 整块题目区都能接图
        .imageDrop(state: state, target: .problem)
    }

    private func ingestProblemSource(_ url: URL) {
        let ext = url.pathExtension.lowercased()
        if ImageUtil.isDocument(ext) {
            guard let pack = ImageUtil.dataURL(fromFileAt: url) else {
                state.errorMsg("文件读取失败：\(url.lastPathComponent)")
                return
            }
            Task { await state.ingest(document: pack.dataURL, filename: url.lastPathComponent) }
        } else {
            ingestImageFile(url, state: state, target: .problem)
        }
    }
}

// MARK: - 题目几何图（problem.js 的 SVG rect / 直角三角形）

struct FigureView: View {
    let figure: ProblemFigure

    var body: some View {
        if figure.type == "rect" {
            rectFigure
        } else if figure.type == "right-triangle" {
            TriangleFigure(figure: figure)
        } else {
            EmptyView()
        }
    }

    private var rectFigure: some View {
        let w = figure.width ?? 4, h = figure.height ?? 3
        let scale = min(180 / w, 130 / h)
        return VStack {
            ZStack(alignment: .topLeading) {
                RoundedRectangle(cornerRadius: 3)
                    .fill(Color.brandSoft)
                    .frame(width: w * scale, height: h * scale)
                    .overlay(RoundedRectangle(cornerRadius: 3).stroke(Color.brand, lineWidth: 2))
            }
            .frame(width: (w * scale) + 90, height: (h * scale) + 50)
            .overlay(alignment: .top) {
                Text("长 \(Int(w)) \(figure.unit ?? "")").font(.caption).foregroundStyle(Color.textSecondary)
            }
            .overlay(alignment: .leading) {
                Text("宽 \(Int(h))\(figure.unit ?? "")").font(.caption).foregroundStyle(Color.textSecondary)
                    .fixedSize()
            }
        }
        .frame(maxWidth: .infinity)
    }
}

/// 可拖动的直角三角形（a、b 边可拖）
private struct TriangleFigure: View {
    let figure: ProblemFigure
    @State private var a: Double
    @State private var b: Double

    init(figure: ProblemFigure) {
        self.figure = figure
        _a = State(initialValue: figure.a ?? 3)
        _b = State(initialValue: figure.b ?? 4)
    }

    private let scale: Double = 28
    private let origin = CGPoint(x: 80, y: 180)
    private var canvasH: Double { 220 }

    var body: some View {
        let aPt = CGPoint(x: origin.x, y: origin.y - a * scale)
        let bPt = CGPoint(x: origin.x + b * scale, y: origin.y)
        let c = (a * a + b * b).squareRoot()

        return ZStack {
            Path { p in
                p.move(to: origin)
                p.addLine(to: bPt)
                p.addLine(to: aPt)
                p.closeSubpath()
            }
            .fill(Color.semanticWarnSoft)
            .overlay(Path { p in
                p.move(to: origin)
                p.addLine(to: bPt)
                p.addLine(to: aPt)
                p.closeSubpath()
            }.stroke(Color.semanticWarn, lineWidth: 2))

            Path { p in
                p.move(to: CGPoint(x: origin.x, y: origin.y - 12))
                p.addLine(to: CGPoint(x: origin.x + 12, y: origin.y - 12))
                p.addLine(to: CGPoint(x: origin.x + 12, y: origin.y))
            }
            .stroke(Color.semanticWarn, lineWidth: 1.5)

            Text("a = \(Int(a))")
                .position(x: origin.x - 26, y: (origin.y + aPt.y) / 2)
            Text("b = \(Int(b))")
                .position(x: (origin.x + bPt.x) / 2, y: origin.y + 14)
            Text("c = \(String(format: "%.2f", c))")
                .foregroundColor(Color.brand)
                .position(x: (aPt.x + bPt.x) / 2 + 34, y: (aPt.y + bPt.y) / 2 - 10)

            Text("拖动蓝点改变三角形")
                .font(.caption)
                .foregroundColor(Color.textTertiary)
                .position(x: 160, y: 14)

            Circle()
                .fill(Color.brand)
                .frame(width: 14, height: 14)
                .overlay(Circle().stroke(.white, lineWidth: 2))
                .position(aPt)
                .gesture(
                    DragGesture(minimumDistance: 1).onChanged { g in
                        let newA = (origin.y - (aPt.y + g.translation.height)) / scale
                        a = min(10, max(1, newA.rounded()))
                    }
                )
            Circle()
                .fill(Color.brand)
                .frame(width: 14, height: 14)
                .overlay(Circle().stroke(.white, lineWidth: 2))
                .position(bPt)
                .gesture(
                    DragGesture(minimumDistance: 1).onChanged { g in
                        let newB = (bPt.x + g.translation.width - origin.x) / scale
                        b = min(10, max(1, newB.rounded()))
                    }
                )
        }
        .frame(width: 320, height: canvasH)
        .frame(maxWidth: .infinity)
    }
}

// MARK: - 做题区（整合答案条 + 工程网格草稿纸 + 悬浮深色工具 Dock）

/// 标题行动作按钮的标签样式：窄栏自动退化成纯图标
///（320pt 下三个带字按钮会顶到右边界，「绝不裁切右边界」是设计系统硬约束）
private struct WorkPanelActionLabelStyle: LabelStyle {
    var compact: Bool

    func makeBody(configuration: Configuration) -> some View {
        if compact {
            configuration.icon
        } else {
            HStack(spacing: 4) {
                configuration.icon
                configuration.title
            }
        }
    }
}

struct WorkPanel: View {
    @ObservedObject var state: TutorState
    var onHide: () -> Void = {}
    /// 进入全屏专注模式
    var onEnterFocus: () -> Void = {}
    /// 非 nil 表示当前正处于专注模式（标题栏显示「退出全屏」，隐藏「收起」）
    var onExitFocus: (() -> Void)? = nil
    /// 专注模式下草稿纸半透明（透出下面的题目背景层）；标题栏与答案行仍不透明
    var translucentPaper: Bool = false

    private func submitCurrentAnswer() async {
        let answer = state.answerDraft
        state.answerDraft = ""
        await state.submitAnswer(answer)
    }

    /// 标题行右侧动作（compact = 纯图标，供 320pt 窄栏降级）
    /// 只用于普通模式：专注模式下整条标题栏都不渲染（见 body）
    private func headerActions(compact: Bool) -> some View {
        HStack(spacing: 6) {
            Menu {
                Button("从文件选择解答图片") {
                    pickImage { url in ingestImageFile(url, state: state, target: .answer) }
                }
                Button("打开相机拍摄纸面解答") {
                    CameraWindow.shared.show { img in
                        if let d = ImageUtil.jpegDataURL(from: img, maxEdge: 1280) {
                            state.ingest(image: d, target: .answer)
                        }
                    }
                }
            } label: {
                Label("拍解答", systemImage: "camera.viewfinder")
                    .font(.system(size: 11.5, weight: .medium))
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(Color.surface)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .stroke(Color.hairlineStrong, lineWidth: 1)
            )
            .help("上传纸面解答过程让 AI 检查")

            Button(action: onEnterFocus) {
                Label("全屏", systemImage: "arrow.up.left.and.arrow.down.right")
                    .labelStyle(WorkPanelActionLabelStyle(compact: compact))
            }
            .buttonStyle(.studioSecondaryCompact)
            .fixedSize()
            .help("全屏专注草稿（进入后窗口会全屏，按 Esc 退出）")

            Button(action: onHide) {
                Label("收起", systemImage: "chevron.down")
                    .labelStyle(WorkPanelActionLabelStyle(compact: compact))
            }
            .buttonStyle(.studioSecondaryCompact)
            .fixedSize()
            .help("收起草稿与作答区，题目与 AI 对话保留")
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            // 专注模式（onExitFocus != nil）：草稿标题栏与最终答案行整条收起，
            // 屏幕上只剩草稿纸 + 底部悬浮 Dock（退出靠 Dock 的「退出」按钮与 Esc）。
            // 普通模式结构完全不变：标题行 + 答案条 + 画布。
            if onExitFocus == nil {
                // 标题行：右置「拍解答」菜单、全屏与「收起」按钮，消除中间多余的工具栏层级
                // 320pt 窄栏放不下三个带字按钮 → ViewThatFits 自动退化为纯图标（不许裁右边界）
                PanelHeader(title: "草稿与作答", icon: "pencil.and.outline") {
                    ViewThatFits(in: .horizontal) {
                        headerActions(compact: false)
                        headerActions(compact: true)
                    }
                }

                // 整合式答案输入条（对齐 Web 端 .answer-row，320pt 窄栏无右裁切）
                HStack(spacing: 8) {
                    Text("答案")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Color.textSecondary)
                        .fixedSize()

                    TextField("在这里输入最终答案…", text: $state.answerDraft)
                        .textFieldStyle(.plain)
                        .font(.system(size: 13))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(Color.surfaceSubtle)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .stroke(Color.hairlineStrong, lineWidth: 1)
                        )
                        .onSubmit { Task { await submitCurrentAnswer() } }

                    Button {
                        Task { await submitCurrentAnswer() }
                    } label: {
                        Label("提交", systemImage: "checkmark")
                    }
                    .buttonStyle(.primaryInkCompact)
                    .fixedSize()
                    .disabled(state.answerDraft.trimmingCharacters(in: .whitespaces).isEmpty || state.turnInFlight)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .background(Color.surface)
                .overlay(alignment: .bottom) {
                    Rectangle().fill(Color.hairline).frame(height: 1)
                }
            }

            // 上传预览（解答图确认后发给 AI）
            if let up = state.pendingUpload {
                UploadPreviewBar(state: state, dataURL: up.dataURL)
                    .overlay(alignment: .bottom) {
                        Rectangle().fill(Color.hairline).frame(height: 1)
                    }
            }

            // 工程网格草稿板 + 悬浮深色工具 Dock
            // 专注模式下纸面与网格半透明，笔迹仍画在不透明墨迹层上
            // 专注模式下点「识别草稿」先退出全屏：识别结果与 AI 讲解都在题目/对话区，
            // 留在全屏里只会看到纸背，等于识别完什么都没发生（与 Web 端行为一致）
            ScratchCanvasView(model: state.scratch,
                              onRecognize: {
                                  onExitFocus?()
                                  Task { await state.recognizeScratch() }
                              },
                              onExitFocus: onExitFocus,
                              translucentPaper: translucentPaper)
        }
        // 整块做题区都能接图，默认按「解答」处理
        .imageDrop(state: state, target: .answer)
        // Esc 退出专注模式：用 SwiftUI 的 macOS 退出命令 onExitCommand
        //（焦点无关、沿响应链冒泡，比「隐藏 Button + keyboardShortcut(.cancelAction)」更稳；
        //  非专注模式时 onExitFocus == nil，这里自动退化为空操作）
        .onExitCommand { onExitFocus?() }
    }
}

// MARK: - 上传预览条

struct UploadPreviewBar: View {
    @ObservedObject var state: TutorState
    let dataURL: String

    var body: some View {
        HStack(spacing: 8) {
            if let img = ImageUtil.image(fromDataURL: dataURL) {
                Image(nsImage: img)
                    .resizable()
                    .scaledToFill()
                    .frame(width: 64, height: 48)
                    .clipped()
                    .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .stroke(Color.hairline, lineWidth: 1)
                    )
            }
            TextField("附言（可选）", text: $state.draftInput)
                .textFieldStyle(.plain)
                .font(.system(size: 12.5))
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(RoundedRectangle(cornerRadius: 7, style: .continuous).fill(Color.surface))
                .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).stroke(Color.hairlineStrong, lineWidth: 1))
                .lineLimit(1)
                .frame(minWidth: 40)

            Button("发给 AI") {
                Task { await state.sendPendingUpload() }
            }
            .buttonStyle(.accentFilledCompact)
            .fixedSize()

            Button("取消") { state.pendingUpload = nil }
                .buttonStyle(.studioSecondaryCompact)
                .fixedSize()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Color.brandSoft)
    }
}
