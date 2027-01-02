import SwiftUI

// MARK: - 全局应用状态

@MainActor
final class AppModel: ObservableObject {
    static let shared = AppModel()

    let api = APIClient.shared

    @Published var user: User?
    @Published var bootstrapped = false
    /// 家长当前查看的孩子（与 Web 端 localStorage xsolve_view_student 对齐）
    @Published var viewStudentId: String?
    /// 错题本「重做」跳回做题页的深链
    @Published var deepLink: (problemId: String, review: Bool)?
    /// 侧栏选中页面
    @Published var page: Page = .tutor
    /// 草稿全屏专注模式是否开启（由 TutorView 维护）。
    /// 侧栏与窗口工具栏归 NavigationSplitView 管，detail 里的蒙层盖不到它们，
    /// 所以靠这个标让外层把侧栏收起 + 工具栏隐藏，蒙层才真的铺满整窗。
    @Published var workFocusActive = false

    enum Page: String, CaseIterable, Identifiable {
        case tutor = "做题"
        case wrongBook = "错题本"
        case memory = "学习档案"
        case myChildren = "我的孩子"
        case eval = "评估面板"
        case prompts = "Prompt 管理"
        case modelSettings = "模型配置"
        case accounts = "账号管理"
        var id: String { rawValue }

        var icon: String {
            switch self {
            case .tutor: return "pencil.and.ruler"
            case .wrongBook: return "book.fill"
            case .memory: return "brain"
            case .myChildren: return "person.2.fill"
            case .eval: return "chart.bar.fill"
            case .prompts: return "doc.text.fill"
            case .modelSettings: return "key.fill"
            case .accounts: return "folder.fill"
            }
        }

        var isAdminOnly: Bool {
            switch self {
            case .eval, .prompts, .modelSettings, .accounts: return true
            default: return false
            }
        }

        var isParentOnly: Bool { self == .myChildren }
    }

    init() {
        viewStudentId = UserDefaults.standard.string(forKey: "xsolve_view_student")
    }

    func bootstrap() async {
        // 先读本地缓存的登录态快速显示（Cookie 可能因环境/自签证书没被 URLSession 持久化），
        // 再后台调 me() 校验：校验通过刷新缓存，失败则回退登录页。
        if let data = UserDefaults.standard.data(forKey: "xsolve_cached_user"),
           let cached = try? JSONDecoder().decode(User.self, from: data) {
            user = cached
        }
        do {
            let u = try await api.me()
            user = u
            saveCachedUser(u)
            if u.role == "parent" { normalizeViewStudent() }
        } catch {
            user = nil
            UserDefaults.standard.removeObject(forKey: "xsolve_cached_user")
        }
        bootstrapped = true
    }

    func applyLogin(_ u: User) {
        user = u
        saveCachedUser(u)
        if u.role == "parent" { normalizeViewStudent() }
    }

    private func saveCachedUser(_ u: User) {
        if let data = try? JSONEncoder().encode(u) {
            UserDefaults.standard.set(data, forKey: "xsolve_cached_user")
        }
    }

    private func normalizeViewStudent() {
        let kids = user?.children ?? []
        if let cur = viewStudentId, kids.contains(where: { $0.id == cur }) { return }
        viewStudentId = kids.first?.id
    }

    func switchChild(_ id: String) {
        viewStudentId = id
        UserDefaults.standard.set(id, forKey: "xsolve_view_student")
        deepLink = nil
    }

    func doLogout() async {
        await api.logout()
        user = nil
        viewStudentId = nil
        UserDefaults.standard.removeObject(forKey: "xsolve_view_student")
        UserDefaults.standard.removeObject(forKey: "xsolve_cached_user")
        page = .tutor
    }

    // MARK: 会话 ID 持久化（与 Web 端 localStorage 键语义对齐：按 账号+角色 隔离）

    func savedSessionKey(mode: String) -> String {
        "xsolve_session_\(user?.id ?? "anon")_\(mode)"
    }

    func saveSessionId(_ id: String?, mode: String) {
        let key = savedSessionKey(mode: mode)
        if let id { UserDefaults.standard.set(id, forKey: key) }
        else { UserDefaults.standard.removeObject(forKey: key) }
    }

    func savedSessionId(mode: String) -> String? {
        UserDefaults.standard.string(forKey: savedSessionKey(mode: mode))
    }
}

// MARK: - 入口

@main
struct XsolveApp: App {
    @StateObject private var model = AppModel.shared

    init() {
        // 无界面自检模式：验证接口契约后直接退出
        if SelfTest.shouldRun() { SelfTest.runAndExit() }
        // UI 回归探针：模拟输入/流式重算，检查 WKWebView 是否被反复重建
        if UIProbe.active { UIProbe.autorun() }
        // 真实发送链路探针：登录 + 建会话 + 真 SSE 对话
        if SendProbe.active { SendProbe.autorun() }
        // 富文本取色探针：深色/浅色外观下正文、表格、公式的实际颜色
        if ColorProbe.active { ColorProbe.runAndExit() }
        // 多 sheet 挂载探针：同视图挂多个 .sheet 时到底哪个生效
        if SheetProbe.active { SheetProbe.runAndExit() }
        // ui_event 探针：后端 problem_proposed / delete_proposed 能否变成弹窗状态
        if UiEventProbe.active { UiEventProbe.runAndExit() }
        // 富文本高度探针：宽度变化后高度是否重测（题目最后一行被裁的根因）
        if RichTextProbe.active { RichTextProbe.runAndExit() }
        // 草稿画布探针：合成鼠标事件，验证画笔/橡皮/撤销/导出
        if DrawProbe.active { DrawProbe.runAndExit() }
        // 数位笔输入层探针：压力判定 / 线宽 / 采样过滤 / Dock 让路
        if PenProbe.active { PenProbe.runAndExit() }
        // 视觉探针：工具条/画布离屏渲染成 PNG，供人工验收
        if SnapProbe.active { SnapProbe.runAndExit() }
        // 做题区窄栏探针：四种宽度下工具条是否还能完整显示（禁止再被裁）
        if ToolsProbe.active { ToolsProbe.runAndExit() }
        // 拖拽入图探针：文件 / 图片数据 / 非图片 三条路
        if DropProbe.active { DropProbe.runAndExit() }
        // 输入框探针：占位符与光标同基线 + Enter 发送 / Ctrl+Enter 换行
        // 侧栏拉动探针：真拖动 NavigationSplitView 分隔条并逐帧存图
        if BarProbe.active { BarProbe.runAndExit() }
        // 专注模式侧栏收起探针：真窗口里切 workFocusActive，量侧栏宽度与工具栏可见性
        if FocusProbe.active { FocusProbe.runAndExit() }
        // 草稿笔迹重映射探针：进出专注时等比缩放、往返可逆、导出不被裁
        if ScaleProbe.active { ScaleProbe.runAndExit() }
        // 数位板按键可配置性探针：录制 → 绑定 → 生效 → 持久化（独立 UserDefaults suite）
        if PadKeyProbe.active { PadKeyProbe.runAndExit() }

        if ComposerProbe.active { ComposerProbe.runAndExit() }
        // 题目原图尺寸探针：限高 220、小图不放大（扫蓝色位图包围盒）
        if FigureProbe.active { FigureProbe.runAndExit() }
        // 草稿 Dock 对齐探针：离屏渲染 + 逐列量墨迹中心（图标/文字/圆点是否同高）
        if DockProbe.active { DockProbe.runAndExit() }
        // 两栏分隔条探针：真窗口 + 真鼠标事件，验拖动/夹紧/双击复位
        if SplitProbe.active { SplitProbe.runAndExit() }
        // 「识别草稿」链路探针：真 exportImage + 真 SSE，导出图落盘供目视
        if RecogProbe.active { RecogProbe.autorun() }
        // 自动登录：给界面截图/人工验收用，跳过登录页
        if AutoProbe.active { AutoProbe.autorun() }
    }

    var body: some Scene {
        WindowGroup("小学AI做题助手") {
            if SendProbe.active {
                ChatPanel(state: SendProbe.state)
                    .environmentObject(model)
                    .frame(width: 560, height: 780)
            } else if RecogProbe.active {
                WorkPanel(state: RecogProbe.state)
                    .environmentObject(model)
                    .frame(width: 760, height: 900)
            } else if UIProbe.active {
                ProbeRoot(m: UIProbe.model)
            } else {
                RootView()
                    .environmentObject(model)
                    // 全局品牌色 tint：所有 prominent 按钮 / 分段控件 / 链接统一品牌紫，
                    // 不再混用系统蓝（与 Web 端设计令牌 --brand 对齐）
                    .tint(Color.brand)
                    .frame(minWidth: 1080, minHeight: 680)
                    .onAppear {
                        if !model.bootstrapped {
                            Task { await model.bootstrap() }
                        }
                        // 诊断钩子：自动打开拍题相机（崩溃复现用，见 CamProbe 说明）
                        if ProcessInfo.processInfo.environment["XSOLVE_CAM_AUTOTEST"] == "1" {
                            Task { @MainActor in
                                try? await Task.sleep(nanoseconds: 1_500_000_000)
                                CameraWindow.shared.show { _ in
                                    print("[cam-autotest] 已拿到照片")
                                }
                            }
                        }
                    }
            }
        }
        .windowStyle(.automatic)
        // HIG：统一工具栏（标题与工具按钮同一行），内容不再被独立标题栏压一行
        .windowToolbarStyle(.unified)
    }
}

struct RootView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        Group {
            if !model.bootstrapped {
                VStack(spacing: 12) {
                    ProgressView()
                    Text("连接 \(APIClient.shared.baseURL) …").font(.footnote).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if model.user == nil {
                LoginView()
            } else {
                MainTabView()
            }
        }
        // 应用整体固定浅色外观，不跟随系统深色模式（家长/学生使用场景以纸张质感为主）
        .preferredColorScheme(.light)
    }
}

// MARK: - 主框架（侧栏导航，对应 Web 端顶栏各页面入口）

struct MainTabView: View {
    @EnvironmentObject var model: AppModel
    @State private var showAccount = false
    /// 侧栏显隐。专注模式下强制 `.detailOnly`（蒙层要独占整窗），
    /// 退出时恢复「进入前」的状态 —— 用户本来就把侧栏收起的话不该被强行展开。
    @State private var columnVisibility: NavigationSplitViewVisibility = .all
    @State private var visibilityBeforeFocus: NavigationSplitViewVisibility = .all

    private var visiblePages: [AppModel.Page] {
        AppModel.Page.allCases.filter { p in
            if p.isAdminOnly { return model.user?.is_admin == true }
            if p.isParentOnly { return model.user?.role == "parent" || model.user?.is_admin == true }
            return true
        }
    }

    var body: some View {
        NavigationSplitView(columnVisibility: $columnVisibility) {
            // ⚠️ 侧栏内容自绘，不用系统 List(.sidebar)：
            // macOS 27 上拖动分隔条会把系统侧栏 List 切进「紧凑呈现」——行首图标和
            // 分组标题被整体藏掉、选中高亮贴死左缘，松手也不恢复（用户截图即此状态）。
            // 自绘后布局只由我们控制，拖动只改列宽，不再有呈现切换。
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    sidebarSection("学习", pages: visiblePages.filter { !$0.isAdminOnly && !$0.isParentOnly })
                    let parentPages = visiblePages.filter(\.isParentOnly)
                    if !parentPages.isEmpty {
                        sidebarSection("家庭", pages: parentPages)
                    }
                    if model.user?.is_admin == true {
                        sidebarSection("管理", pages: visiblePages.filter(\.isAdminOnly))
                    }
                }
                .padding(.horizontal, 10)
                .padding(.top, 6)
                .padding(.bottom, 14)
            }
            .background(Color.sidebarBG)
            // 侧栏顶部品牌行（Crisp Studio：墨黑徽标 + 极简标题）
            .safeAreaInset(edge: .top, spacing: 0) {
                HStack(spacing: 9) {
                    Image(systemName: "sparkles")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.white)
                        .frame(width: 28, height: 28)
                        .background(
                            LinearGradient(colors: [Color(hex: 0x1E293B), Color(hex: 0x0F172A)],
                                           startPoint: .topLeading, endPoint: .bottomTrailing),
                            in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .strokeBorder(Color.white.opacity(0.18), lineWidth: 1)
                        )
                        .shadow(color: Color(hex: 0x0F172A, alpha: 0.18), radius: 3, y: 1)
                    VStack(alignment: .leading, spacing: 1) {
                        Text("小学AI做题助手")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(Color.inkPrimary)
                        Text("题目 · 草稿 · 助教")
                            .font(.system(size: 10.5))
                            .foregroundStyle(Color.textTertiary)
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 12)
                .background(Color.sidebarBG)
            }
            // 侧栏底部常驻账户卡片（对齐 Crisp Studio 规范）
            .safeAreaInset(edge: .bottom, spacing: 0) {
                Button {
                    showAccount = true
                } label: {
                    HStack(spacing: 9) {
                        let initial = String((model.user?.label ?? "账").prefix(1)).uppercased()
                        Text(initial)
                            .font(.system(size: 11.5, weight: .bold))
                            .foregroundStyle(Color.brand)
                            .frame(width: 26, height: 26)
                            .background(Color.brandSoft, in: Circle())
                            .overlay(Circle().stroke(Color.brandBorder, lineWidth: 1))
                        VStack(alignment: .leading, spacing: 1) {
                            Text(model.user?.label ?? "账户")
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(Color.inkPrimary)
                                .lineLimit(1)
                            Text(roleLabel(model.user))
                                .font(.system(size: 10.5))
                                .foregroundStyle(Color.textTertiary)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.up.chevron.down")
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(Color.textTertiary)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .background(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .fill(Color.surface)
                            .shadow(color: Color(hex: 0x0F172A, alpha: 0.04), radius: 3, y: 1)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .stroke(Color.hairline, lineWidth: 1)
                    )
                }
                .buttonStyle(.plain)
                .padding(.horizontal, 10)
                .padding(.vertical, 10)
                .background(Color.sidebarBG)
                .overlay(alignment: .top) {
                    Rectangle().fill(Color.hairline).frame(height: 1)
                }
                .help("账户与家长设置")
            }
            .navigationSplitViewColumnWidth(min: 196, ideal: 224, max: 280)
        } detail: {
            switch model.page {
            case .tutor: TutorView()
            case .wrongBook: WrongBookView()
            case .memory: MemoryView()
            case .myChildren: MyChildrenView()
            case .eval: EvalView()
            case .prompts: PromptsView()
            case .modelSettings: ModelSettingsView()
            case .accounts: AccountsView()
            }
        }
        .navigationSplitViewStyle(.balanced)
        .navigationTitle(model.page.rawValue)
        // 专注模式进/出：侧栏收起/恢复 + 工具栏隐藏。
        // 工具栏也必须收：系统在侧栏收起时会往工具栏塞一个「显示侧栏」按钮，
        // 全屏蒙层里点它又把侧栏拉回来，笔尖映射立刻错位。隐藏工具栏后
        // 蒙层从窗口顶边画到底边，就是截图工具那种整屏观感。
        .onChange(of: model.workFocusActive) { active in
            if active {
                visibilityBeforeFocus = columnVisibility
                columnVisibility = .detailOnly
            } else {
                columnVisibility = visibilityBeforeFocus
            }
        }
        .toolbar(model.workFocusActive ? .hidden : .visible, for: .windowToolbar)
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                if model.user?.is_guest == true { GuestBadge() }
                Button {
                    showAccount = true
                } label: {
                    Label(model.user?.label ?? "账户", systemImage: "person.crop.circle")
                }
                .help("账户与家长设置")
            }
        }
        .sheet(isPresented: $showAccount) {
            AccountDialog()
                .environmentObject(model)
        }
    }

    private func roleLabel(_ user: User?) -> String {
        guard let user else { return "未登录" }
        if user.is_guest == true { return "游客体验" }
        if user.is_admin { return "管理员" }
        switch user.role {
        case "parent": return "家长账号"
        case "student": return "学生账号"
        default: return user.role
        }
    }

    // MARK: 自绘侧栏组件

    private func sidebarSection(_ title: String, pages: [AppModel.Page]) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title)
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(Color.textTertiary)
                .padding(.horizontal, 10)
                .padding(.bottom, 2)
            ForEach(pages) { p in
                SidebarRow(page: p, selected: model.page == p) {
                    model.page = p
                }
            }
        }
    }
}

/// 侧栏导航行（Crisp Studio：选中用纯白悬浮胶囊 + 钴蓝图标 + 轻阴影，悬停极轻底色）
private struct SidebarRow: View {
    let page: AppModel.Page
    let selected: Bool
    let onSelect: () -> Void
    @State private var hovered = false

    var body: some View {
        Button(action: onSelect) {
            HStack(spacing: 8) {
                Image(systemName: page.icon)
                    .font(.system(size: 12.5, weight: selected ? .semibold : .regular))
                    .foregroundStyle(selected ? Color.brand : Color.textSecondary)
                    .frame(width: 18)
                Text(page.rawValue)
                    .font(.system(size: 13, weight: selected ? .semibold : .regular))
                    .foregroundStyle(selected ? Color.inkPrimary : Color.textSecondary)
                    .lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6.5)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(selected ? Color.surface : (hovered ? Color.black.opacity(0.04) : Color.clear))
                    .shadow(color: selected ? Color.black.opacity(0.045) : .clear, radius: 2, y: 1)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(selected ? Color.hairline : Color.clear, lineWidth: 1)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovered = $0 }
    }
}

private struct GuestBadge: View {
    @EnvironmentObject var model: AppModel
    var body: some View {
        let remaining: String = {
            guard let exp = model.user?.guest_expires_at else { return "" }
            let ms = exp - Date().timeIntervalSince1970
            if ms <= 0 { return "已到期" }
            let h = Int(ms) / 3600
            return h > 0 ? "剩余约 \(h) 小时" : "剩余约 \(Int(ms) / 60) 分钟"
        }()
        Label("游客试用中\(remaining.isEmpty ? "" : "（\(remaining)）")", systemImage: "person.crop.circle.badge.clock")
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(Color.semanticWarn)
            .padding(.horizontal, 9)
            .padding(.vertical, 3.5)
            .background(Color.semanticWarnSoft, in: Capsule())
            .overlay(Capsule().stroke(Color.semanticWarnBorder, lineWidth: 1))
    }
}
