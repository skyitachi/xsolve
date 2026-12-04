import SwiftUI

// MARK: - 做题主界面（index.html 三栏布局的原生版）

struct TutorView: View {
    @EnvironmentObject var model: AppModel
    @StateObject private var state = TutorState()
    @State private var bootstrapped = false
    @AppStorage("xsolve_work_panel_hidden") private var workPanelHidden = false
    // 两栏宽度：自己存（HSplitView 记不住，拖动还会被 idealWidth 覆盖 → 「拖不动」）
    @AppStorage("xsolve_left_panel_width") private var leftWidthStored: Double = 560

    private var minLeft: CGFloat { workPanelHidden ? 300 : 360 }
    private var defaultLeft: CGFloat { workPanelHidden ? 420 : 560 }

    /// @AppStorage 存 Double，SplitPane 要 CGFloat；转换单独放一个计算属性，
    /// 免得写进 body 里加重类型推断
    private var leftWidth: Binding<CGFloat> {
        Binding<CGFloat>(
            get: { CGFloat(leftWidthStored) },
            set: { leftWidthStored = Double($0) }
        )
    }

    var body: some View {
        // 恒定左右两栏：左 = 题目（+ 可收起的做题区），右 = AI 助教。
        // 收起做题区后左栏只剩题目，自然成为「题目 | 对话」两栏；聊天视图不重建。
        SplitPane(leftWidth: leftWidth,
                  minLeft: minLeft,
                  minRight: 380,
                  defaultWidth: defaultLeft) {
            VStack(spacing: 0) {
                ProblemPanel(state: state, workPanelHidden: $workPanelHidden)
                if !workPanelHidden {
                    Divider()
                    WorkPanel(state: state, onHide: { workPanelHidden = true })
                }
            }
        } right: {
            ChatPanel(state: state)
        }
        // ⚠️ minWidth 不能高于 760：窗口 minWidth 1080 − 侧栏(196..280) 后，
        // 详情区最多剩 884；写 900 时「1080 − 216 + 900 = 1116 > 1080」约束无解，
        // 拖动侧栏分隔条强迫重排会把 NavigationSplitView 逼进坏的呈现态
        // （侧栏图标/分组头消失、内容贴左裁切）。
        .frame(minWidth: 760, minHeight: 520)
        // 截图后 Cmd+V 直接进（与 Web 端 paste 处理一致），目标按鼠标所在面板决定
        .imagePaste(state: state)
        .toolbar { toolbarContent }
        .tutorSheets(state)
        .onAppear {
            guard !bootstrapped else { return }
            bootstrapped = true
            Task { await state.bootstrap(model: model) }
        }
    }

    private var proposalBinding: Binding<ProposedProblem?> {
        Binding(get: { state.proposal }, set: { state.proposal = $0 })
    }

    private struct DeletePayload: Identifiable {
        let id = UUID()
        let problem: ProposedProblem
        let fromAI: Bool
    }
    private var deleteBinding: Binding<DeletePayload?> {
        Binding(get: {
            state.deleteProposal.map { DeletePayload(problem: $0.problem, fromAI: $0.fromAI) }
        }, set: { v in
            state.deleteProposal = v.map { ($0.problem, $0.fromAI) }
        })
    }

    @ToolbarContentBuilder
    private var toolbarContent: some ToolbarContent {
        ToolbarItemGroup(placement: .primaryAction) {
            Button { state.goPrev() } label: { Label("上一题", systemImage: "chevron.left") }
                .help("上一题")
            Text("\(state.idx + 1) / \(max(state.problems.count, 1))")
                .monospacedDigit()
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
        }
    }
}

// MARK: - 弹窗链（同一处挂载，探针复用的也是这一份）
//
// 五个弹窗挂在一起，谁都不能少：手动输入题目 / 关于 / AI 出题确认 / 删除确认 / 裁剪。
// 抽成 modifier 是为了让 `--uisheet` 探针验**真实挂载点**，而不是复制一份链。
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

    var body: some View {
        VStack(spacing: 0) {
            PanelHeader(title: "题目", icon: "book.closed",
                        subtitle: "\(state.idx + 1) / \(max(state.problems.count, 1))") {
                if let topic = state.currentProblem?.topic, !topic.isEmpty {
                    SoftTag(text: topic)
                }
            }

            // 做题区收起后这里是唯一的恢复入口 —— 必须有文字、单独占一行，不能被标题栏挤掉
            if workPanelHidden {
                HStack {
                    Button {
                        workPanelHidden = false
                    } label: {
                        Label("显示做题区（答案输入 / 草稿板）", systemImage: "square.split.1x2")
                            .font(.caption)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    Spacer()
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(Color.brand.opacity(0.06))
                .overlay(alignment: .bottom) {
                    Rectangle().fill(Color.primary.opacity(0.07)).frame(height: 1)
                }
            }

            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let p = state.currentProblem {
                        RichText(text: p.text)
                        if let fig = p.figureImage, let img = ImageUtil.image(fromDataURL: fig) {
                            // 原图按 Web 端规则限高 220pt，点击可看大图（见 FigureImage.swift）
                            ProblemFigureImage(image: img)
                        } else if let fig = p.figure {
                            FigureView(figure: fig)
                        }
                    } else {
                        EmptyHint(icon: "tray",
                                  title: "题库为空",
                                  detail: "可以点「输入题目」或让 AI 出一道新题，也可以把题目图片直接拖到这里。")
                            .frame(minHeight: 220)
                    }
                }
                .padding(.horizontal, 22)
                .padding(.vertical, 20)
                .frame(maxWidth: 720, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(Color.contentBackground)
        }
        // 整块题目区都能接图（与 Web 端 .panel-problem 一致：从 Finder 拖文件、从浏览器拖图片都行）
        .imageDrop(state: state, target: .problem)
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
                RoundedRectangle(cornerRadius: 2)
                    .fill(Color(hex: 0xDBEAFE))
                    .frame(width: w * scale, height: h * scale)
                    .overlay(RoundedRectangle(cornerRadius: 2).stroke(Color(hex: 0x1D4ED8), lineWidth: 2))
            }
            .frame(width: (w * scale) + 90, height: (h * scale) + 50)
            .overlay(alignment: .top) {
                Text("长 \(Int(w)) \(figure.unit ?? "")").font(.caption).foregroundStyle(Color(hex: 0x374151))
            }
            .overlay(alignment: .leading) {
                Text("宽 \(Int(h))\(figure.unit ?? "")").font(.caption).foregroundStyle(Color(hex: 0x374151))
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
    private let origin = CGPoint(x: 80, y: 180)   // 直角顶点（视图坐标，上左原点）
    private var canvasH: Double { 220 }

    var body: some View {
        let aPt = CGPoint(x: origin.x, y: origin.y - a * scale)
        let bPt = CGPoint(x: origin.x + b * scale, y: origin.y)
        let c = (a * a + b * b).squareRoot()

        return ZStack {
            // 三角形
            Path { p in
                p.move(to: origin)
                p.addLine(to: bPt)
                p.addLine(to: aPt)
                p.closeSubpath()
            }
            .fill(Color(hex: 0xFDE68A))
            .overlay(Path { p in
                p.move(to: origin)
                p.addLine(to: bPt)
                p.addLine(to: aPt)
                p.closeSubpath()
            }.stroke(Color(hex: 0xB45309), lineWidth: 2))

            // 直角标记
            Path { p in
                p.move(to: CGPoint(x: origin.x, y: origin.y - 12))
                p.addLine(to: CGPoint(x: origin.x + 12, y: origin.y - 12))
                p.addLine(to: CGPoint(x: origin.x + 12, y: origin.y))
            }
            .stroke(Color(hex: 0xB45309), lineWidth: 1.5)

            // 标签
            Text("a = \(Int(a))")
                .position(x: origin.x - 26, y: (origin.y + aPt.y) / 2)
            Text("b = \(Int(b))")
                .position(x: (origin.x + bPt.x) / 2, y: origin.y + 14)
            Text("c = \(String(format: "%.2f", c))")
                .foregroundColor(Color(hex: 0x6D28D9))
                .position(x: (aPt.x + bPt.x) / 2 + 34, y: (aPt.y + bPt.y) / 2 - 10)

            Text("👆 拖动蓝点改变三角形")
                .font(.caption)
                .foregroundColor(.secondary)
                .position(x: 160, y: 14)

            // 拖动把手
            Circle()
                .fill(Color.brand)
                .frame(width: 14, height: 14)
                .overlay(Circle().stroke(.white, lineWidth: 2))
                .position(aPt)
                .gesture(
                    DragGesture(minimumDistance: 1).onChanged { g in
                        let newA = (origin.y - (aPt.y + g.translation.height)) / scale
                        a = min(10, max(1, (newA).rounded()))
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

// MARK: - 做题区（答案输入 + 工具条 + 草稿板）

struct WorkPanel: View {
    @ObservedObject var state: TutorState
    /// 收起做题区（由 TutorView 传，直接翻 AppStorage 状态位）
    var onHide: () -> Void = {}
    @State private var showProblemPicker = false   // 拍题/选题入口
    @State private var showAnswerPicker = false

    // 答案草稿存在 TutorState 里：做题区隐藏会销毁本视图，@State 会跟着丢
    private func submitCurrentAnswer() async {
        let answer = state.answerDraft
        state.answerDraft = ""
        await state.submitAnswer(answer)
    }

    var body: some View {
        VStack(spacing: 0) {
            // 标题行：做题区自己的折叠开关就放在这里（用户在做题区里，不用去标题栏找）
            PanelHeader(title: "做题区", icon: "square.and.pencil") {
                Button(action: onHide) {
                    Label("隐藏", systemImage: "chevron.down")
                        .font(.caption)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .help("隐藏做题区，题目与 AI 对话保留")
            }

            // 答案输入
            HStack(spacing: 10) {
                Text("最终答案")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(.secondary)
                TextField("在这里输入你的答案", text: $state.answerDraft)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit { Task { await submitCurrentAnswer() } }
                Button("提交答案") {
                    Task { await submitCurrentAnswer() }
                }
                .controlSize(.regular)
                .buttonStyle(.borderedProminent)
                .disabled(state.answerDraft.trimmingCharacters(in: .whitespaces).isEmpty || state.turnInFlight)
            }
            .padding(.horizontal, 14).padding(.vertical, 10)

            Divider()

            // 工具条（对应 work-tools）：按宽度自动换行，窄栏下也不会把按钮推出可视区。
            // 注意别用 ScrollView(.horizontal) —— 桌面滚轮不拨它，右边界外的按钮等于消失。
            FlowLayout(spacing: 6, rowSpacing: 6) {
                Button {
                    showProblemPicker = true
                } label: { Label("拍题", systemImage: "camera.fill") }
                    .buttonStyle(.borderedProminent)

                Menu {
                    Button("选择题目文件（图片 / PDF / Word / PPT）") { pickProblemSource { url in ingestProblemSource(url) } }
                    Button("打开相机（Continuity Camera）") { CameraWindow.shared.show { img in
                        if let d = ImageUtil.jpegDataURL(from: img, maxEdge: 1600) { state.ingest(image: d, target: .problem) }
                    } }
                } label: { Label("选题", systemImage: "photo.on.rectangle") }
                    .buttonStyle(.bordered)

                Button { state.showManualInput = true } label: {
                    Label("输入题目", systemImage: "square.and.pencil")
                }
                .buttonStyle(.bordered)

                Menu {
                    Button("选择图片（我的解答）") { pickImage { url in ingest(url, .answer) } }
                    Button("打开相机（Continuity Camera）") { CameraWindow.shared.show { img in
                        if let d = ImageUtil.jpegDataURL(from: img, maxEdge: 1280) { state.ingest(image: d, target: .answer) }
                    } }
                } label: { Label("拍解答", systemImage: "camera.viewfinder") }
                    .buttonStyle(.bordered)

                // 草稿工具成组：画笔/橡皮 + 撤销 + 清空 + 识别
                ScratchToolPicker(model: state.scratch)
                toolButton("撤销", icon: "arrow.uturn.backward") { state.scratch.undo() }
                toolButton("清空", icon: "trash") { state.scratch.clear() }
                Button {
                    Task { await state.recognizeScratch() }
                } label: { Label("识别草稿", systemImage: "text.viewfinder") }
                    .buttonStyle(.bordered)
            }
            .padding(.horizontal, 14).padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            // 小号控件：同样的按钮在 560~760pt 宽度下能挤回一行，不用第二行只挂一个按钮
            .controlSize(.small)

            // 上传预览（解答图确认后发给 AI）
            if let up = state.pendingUpload {
                UploadPreviewBar(state: state, dataURL: up.dataURL)
            }

            Divider()

            // 草稿板
            ScratchCanvasView(model: state.scratch)
        }
        // 与 Web 端 .panel-work 一致：整块做题区都能接图，默认按「解答」处理
        .imageDrop(state: state, target: .answer)
    }

    private func toolButton(_ title: String, icon: String,
                           action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: icon)
        }
        .buttonStyle(.bordered)
    }

    private func ingest(_ url: URL, _ target: TutorState.UploadTarget) {
        ingestImageFile(url, state: state, target: target)
    }

    /// 选题入口分流：文档（PDF/Word/PPT）→ 上传拿 file_id 走文件识别；图片 → 走裁剪识别
    private func ingestProblemSource(_ url: URL) {
        let ext = url.pathExtension.lowercased()
        if ImageUtil.isDocument(ext) {
            guard let pack = ImageUtil.dataURL(fromFileAt: url) else {
                state.errorMsg("⚠️ 文件读取失败：\(url.lastPathComponent)")
                return
            }
            Task { await state.ingest(document: pack.dataURL, filename: url.lastPathComponent) }
        } else {
            ingest(url, .problem)
        }
    }
}

// MARK: - 上传预览条

struct UploadPreviewBar: View {
    @ObservedObject var state: TutorState
    let dataURL: String

    var body: some View {
        HStack(spacing: 10) {
            if let img = ImageUtil.image(fromDataURL: dataURL) {
                Image(nsImage: img)
                    .resizable()
                    .scaledToFill()
                    // 固定方框：横图不能把整条挤爆
                    .frame(width: 72, height: 56)
                    .clipped()
                    .cornerRadius(6)
            }
            // 附言与右侧输入框是同一个正文：Web 端就是拿 textarea 的值当 caption
            TextField("附言（可选）", text: $state.draftInput)
                .textFieldStyle(.roundedBorder)
                .lineLimit(1)
                .frame(minWidth: 40)
            // 按钮不许被挤压（窄栏下曾把「发给 AI 检查」压成「发给 AI…」）
            Button("发给 AI 检查") {
                Task { await state.sendPendingUpload() }
            }
            .buttonStyle(.borderedProminent)
            .fixedSize()
            Button("取消") { state.pendingUpload = nil }
                .fixedSize()
        }
        .padding(.horizontal, 12).padding(.vertical, 6)
        .background(Color.brand.opacity(0.05))
    }
}
