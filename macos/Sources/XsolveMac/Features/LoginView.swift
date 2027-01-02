import SwiftUI
import AppKit

// MARK: - 登录页（login.html 对应，Design System v3 · Crisp Studio 精修版）
// 登录 / 注册（学生须邀请码）/ 游客试用；服务器地址与自签证书开关也在这里配。

struct LoginView: View {
    @EnvironmentObject var model: AppModel
    @State private var mode: Mode = .login
    @State private var username = ""
    @State private var password = ""
    @State private var password2 = ""
    @State private var showPassword = false
    @State private var showPassword2 = false
    @State private var role = "student"
    @State private var displayName = ""
    @State private var inviteCode = ""
    @State private var busy = false
    @State private var errorText: String?

    @State private var showServer = false
    @State private var serverURL = APIClient.shared.baseURL
    @State private var allowSelfSigned = APIClient.shared.allowSelfSigned

    enum Mode: String, CaseIterable { case login = "登录", register = "注册账号" }

    var body: some View {
        HStack(spacing: 0) {
            // 左侧品牌氛围区（Crisp Studio：柔和云灰 + 工程网格底纹 + 淡钴蓝顶光）
            ZStack(alignment: .topLeading) {
                Color.canvasBG
                RadialGradient(
                    colors: [Color.brand.opacity(0.08), Color.clear],
                    center: .topLeading,
                    startRadius: 10,
                    endRadius: 420
                )
                LoginGridBackdrop()
                    .allowsHitTesting(false)

                VStack(alignment: .leading, spacing: 0) {
                    HStack(spacing: 12) {
                        Image(systemName: "sparkles")
                            .font(.system(size: 18, weight: .semibold))
                            .foregroundStyle(.white)
                            .frame(width: 44, height: 44)
                            .background(
                                LinearGradient(colors: [Color(hex: 0x1E293B), Color(hex: 0x0F172A)],
                                               startPoint: .topLeading, endPoint: .bottomTrailing),
                                in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .strokeBorder(Color.white.opacity(0.18), lineWidth: 1)
                            )
                            .shadow(color: Color(hex: 0x0F172A, alpha: 0.22), radius: 10, y: 4)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("小学AI做题助手")
                                .font(.system(size: 16, weight: .semibold))
                                .foregroundStyle(Color.inkPrimary)
                            Text("题目 · 手写草稿 · AI 助教")
                                .font(.system(size: 12))
                                .foregroundStyle(Color.textSecondary)
                        }
                    }

                    Spacer(minLength: 24)

                    Text("把题拍下来，\n让 AI 陪你想明白。")
                        .font(.system(size: 27, weight: .semibold))
                        .foregroundStyle(Color.inkPrimary)
                        .lineSpacing(6)
                        .fixedSize(horizontal: false, vertical: true)

                    Text("支持工程网格手写演算、苏格拉底式引导和自动错题复习，家长随时查看完整学习档案。")
                        .font(.system(size: 13.5))
                        .foregroundStyle(Color.textSecondary)
                        .lineSpacing(3.5)
                        .padding(.top, 11)
                        .fixedSize(horizontal: false, vertical: true)

                    HStack(spacing: 8) {
                        featurePill("工程纸手写", icon: "pencil.and.outline")
                        featurePill("启发式引导", icon: "sparkles")
                        featurePill("智能错题本", icon: "book.closed")
                    }
                    .padding(.top, 18)

                    Spacer(minLength: 24)

                    HStack(spacing: 7) {
                        Circle().fill(Color.semanticOk).frame(width: 6.5, height: 6.5)
                        Text(APIClient.shared.baseURL)
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(Color.textSecondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(Color.surface.opacity(0.86), in: Capsule())
                    .overlay(Capsule().stroke(Color.hairline, lineWidth: 1))
                }
                .padding(42)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)

            Rectangle().fill(Color.hairline).frame(width: 1)

            // 右侧纯白表单区
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(mode == .login ? "登录账号" : "创建账号")
                            .font(.system(size: 21, weight: .semibold))
                            .foregroundStyle(Color.inkPrimary)
                        Text(mode == .login ? "登录后同步你的题库、草稿与学习档案" : "选择身份并完成注册，学习记录长期保存")
                            .font(.system(size: 12.5))
                            .foregroundStyle(Color.textSecondary)
                    }
                    .padding(.bottom, 2)

                    // 现代分段胶囊切换（对齐 Web .tabs）
                    HStack(spacing: 3) {
                        ForEach(Mode.allCases, id: \.self) { m in
                            let active = mode == m
                            Button {
                                withAnimation(.easeOut(duration: 0.16)) { mode = m }
                            } label: {
                                Text(m.rawValue)
                                    .font(.system(size: 13, weight: active ? .semibold : .medium))
                                    .foregroundStyle(active ? Color.inkPrimary : Color.textSecondary)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 7)
                                    .background(
                                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                                            .fill(active ? Color.surface : Color.clear)
                                            .shadow(color: active ? Color(hex: 0x0F172A, alpha: 0.08) : .clear, radius: 2, y: 1)
                                    )
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                                            .stroke(active ? Color.hairline : Color.clear, lineWidth: 1)
                                    )
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(3)
                    .background(Color(hex: 0x0F172A, alpha: 0.045), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(Color.hairlineSubtle, lineWidth: 1))

                    if mode == .register {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("选择身份").font(.system(size: 12, weight: .medium)).foregroundStyle(Color.textSecondary)
                            HStack(spacing: 8) {
                                roleCard("student", title: "学生", subtitle: "需填写家长邀请码")
                                roleCard("parent", title: "家长", subtitle: "可生成邀请码绑定孩子")
                            }
                        }
                    }

                    studioField("用户名", text: $username, placeholder: "3-32 位字母、数字或下划线")
                    passwordField("密码", text: $password, visible: $showPassword, placeholder: "至少 6 位")

                    if mode == .register {
                        passwordField("确认密码", text: $password2, visible: $showPassword2, placeholder: "再输一次密码")
                        studioField("昵称（可选）", text: $displayName, placeholder: "如：小明")
                        if role == "student" {
                            studioField("家长邀请码", text: $inviteCode, placeholder: "如：AB12CD34", mono: true)
                        } else {
                            Text("注册后可在左下角「我的账户」里生成邀请码绑定孩子。家长登录后默认进入家长模式，可直接获得解题思路与辅导话术。")
                                .font(.system(size: 12))
                                .foregroundStyle(Color.textSecondary)
                                .lineSpacing(2.5)
                                .padding(11)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(Color.brandSoft, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(Color.brandBorder, lineWidth: 1))
                        }
                    }

                    if let e = errorText {
                        HStack(alignment: .top, spacing: 7) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.system(size: 12))
                                .foregroundStyle(Color.semanticDanger)
                                .padding(.top, 1)
                            VStack(alignment: .leading, spacing: 4) {
                                Text(e)
                                    .font(.system(size: 12))
                                    .foregroundStyle(Color.semanticDanger)
                                    .fixedSize(horizontal: false, vertical: true)
                                // 局域网连不上时给一键直达，省得用户翻三层设置
                                if e.contains("本地网络") {
                                    Button("打开「本地网络」设置") {
                                        if let u = URL(string: "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_LocalNetwork") {
                                            NSWorkspace.shared.open(u)
                                        }
                                    }
                                    .buttonStyle(.link)
                                    .font(.caption)
                                }
                            }
                        }
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.semanticDangerSoft, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(Color.semanticDangerBorder, lineWidth: 1))
                    }

                    Button {
                        Task { await submit() }
                    } label: {
                        if busy {
                            ProgressView().controlSize(.small)
                                .frame(maxWidth: .infinity)
                        } else {
                            Text(mode == .login ? "登录" : "注册并登录")
                                .frame(maxWidth: .infinity)
                        }
                    }
                    .buttonStyle(.primaryInk)
                    .keyboardShortcut(.defaultAction)
                    .disabled(busy || username.isEmpty || password.isEmpty)
                    .padding(.top, 2)

                    HStack(spacing: 10) {
                        Rectangle().fill(Color.hairline).frame(height: 1)
                        Text("或").font(.system(size: 11)).foregroundStyle(Color.textTertiary)
                        Rectangle().fill(Color.hairline).frame(height: 1)
                    }
                    .padding(.vertical, 2)

                    Button {
                        Task { await guest() }
                    } label: {
                        Label("先试用一下（游客模式）", systemImage: "sparkles")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.studioSecondary)
                    .disabled(busy)

                    Rectangle().fill(Color.hairlineSubtle).frame(height: 1).padding(.top, 4)

                    Button {
                        withAnimation(.easeOut(duration: 0.16)) { showServer.toggle() }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: showServer ? "chevron.up" : "server.rack")
                                .font(.system(size: 11))
                            Text(showServer ? "隐藏服务器设置" : "服务器设置")
                                .font(.system(size: 12, weight: .medium))
                        }
                        .foregroundStyle(Color.textSecondary)
                    }
                    .buttonStyle(.plain)

                    if showServer {
                        VStack(alignment: .leading, spacing: 9) {
                            TextField("服务器地址", text: $serverURL)
                                .textFieldStyle(.plain)
                                .font(.system(size: 11.5, design: .monospaced))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 7)
                                .background(Color.surfaceSubtle, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(Color.hairlineStrong, lineWidth: 1))
                            Toggle("允许自签名证书（局域网 HTTPS）", isOn: $allowSelfSigned)
                                .font(.system(size: 12))
                                .foregroundStyle(Color.textSecondary)
                            Button("保存并测试连接") {
                                Task { await testServer() }
                            }
                            .buttonStyle(.studioSecondaryCompact)
                        }
                        .cardSurface(padding: 13, radius: 11)
                    }
                }
                .padding(34)
            }
            .frame(width: 430)
            .frame(maxHeight: .infinity)
            .background(Color.surface)
        }
        .frame(minWidth: 880, minHeight: 580)
        .onAppear {
            serverURL = APIClient.shared.baseURL
            allowSelfSigned = APIClient.shared.allowSelfSigned
        }
    }

    private func featurePill(_ title: String, icon: String) -> some View {
        HStack(spacing: 5) {
            Image(systemName: icon)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(Color.brand)
            Text(title)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(Color.textSecondary)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(Color.surface.opacity(0.9), in: Capsule())
        .overlay(Capsule().stroke(Color.hairline, lineWidth: 1))
    }

    private func roleCard(_ value: String, title: String, subtitle: String) -> some View {
        let active = role == value
        return Button {
            role = value
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(active ? Color.brand : Color.inkPrimary)
                Text(subtitle)
                    .font(.system(size: 11))
                    .foregroundStyle(Color.textTertiary)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 11)
            .padding(.vertical, 9)
            .background(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .fill(active ? Color.brandSoft : Color.surfaceSubtle)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 9, style: .continuous)
                    .stroke(active ? Color.brand : Color.hairlineStrong, lineWidth: active ? 1.4 : 1)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func studioField(_ label: String, text: Binding<String>, placeholder: String, mono: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(label)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(Color.textSecondary)
            TextField(placeholder, text: text)
                .textFieldStyle(.plain)
                .font(mono ? .system(size: 13, design: .monospaced) : .system(size: 13.5))
                .padding(.horizontal, 11)
                .padding(.vertical, 8.5)
                .background(Color.surfaceSubtle, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(Color.hairlineStrong, lineWidth: 1))
        }
    }

    private func passwordField(_ label: String, text: Binding<String>, visible: Binding<Bool>, placeholder: String) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(label)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(Color.textSecondary)
            HStack(spacing: 6) {
                Group {
                    if visible.wrappedValue {
                        TextField(placeholder, text: text)
                    } else {
                        SecureField(placeholder, text: text)
                    }
                }
                .textFieldStyle(.plain)
                .font(.system(size: 13.5))

                Button {
                    visible.wrappedValue.toggle()
                } label: {
                    Image(systemName: visible.wrappedValue ? "eye.slash" : "eye")
                        .font(.system(size: 12.5))
                        .foregroundStyle(visible.wrappedValue ? Color.brand : Color.textTertiary)
                        .frame(width: 24, height: 24)
                }
                .buttonStyle(.plain)
                .help(visible.wrappedValue ? "隐藏密码" : "显示密码")
            }
            .padding(.leading, 11)
            .padding(.trailing, 6)
            .padding(.vertical, 7)
            .background(Color.surfaceSubtle, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(Color.hairlineStrong, lineWidth: 1))
        }
    }

    private func submit() async {
        errorText = nil
        guard !busy else { return }
        if mode == .register && password != password2 {
            errorText = "两次输入的密码不一致"
            return
        }
        busy = true
        defer { busy = false }
        do {
            // 登录前先把「服务器设置」里的地址同步进 APIClient，否则改了地址
            // 不点「保存并测试连接」就直接登录，请求仍会打到旧的 baseURL。
            APIClient.shared.baseURL = serverURL.trimmingCharacters(in: .whitespaces)
            APIClient.shared.allowSelfSigned = allowSelfSigned
            let u: User
            if mode == .login {
                u = try await model.api.login(username: username, password: password)
            } else {
                u = try await model.api.register(
                    username: username, password: password, role: role,
                    displayName: displayName.isEmpty ? nil : displayName,
                    inviteCode: inviteCode.isEmpty ? nil : inviteCode)
            }
            model.applyLogin(u)
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func guest() async {
        errorText = nil
        busy = true
        defer { busy = false }
        do {
            APIClient.shared.baseURL = serverURL.trimmingCharacters(in: .whitespaces)
            APIClient.shared.allowSelfSigned = allowSelfSigned
            let u = try await model.api.guestLogin()
            model.applyLogin(u)
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func testServer() async {
        APIClient.shared.baseURL = serverURL.trimmingCharacters(in: .whitespaces)
        APIClient.shared.allowSelfSigned = allowSelfSigned
        do {
            if try await model.api.health() {
                errorText = nil
                model.objectWillChange.send()
            } else {
                errorText = "服务返回异常"
            }
        } catch {
            errorText = "连不上：\(error.localizedDescription)"
        }
    }
}

/// 登录左侧轻微 28pt 工程网格底纹（对齐 Web login.html）
private struct LoginGridBackdrop: View {
    var body: some View {
        Canvas { ctx, size in
            var path = Path()
            let spacing: CGFloat = 28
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
