import SwiftUI

// MARK: - 账户弹窗（auth.js 账户对话框：改密 / 邀请码 / 绑定码 / 切换孩子 / 页面入口）

struct AccountDialog: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    let api = APIClient.shared

    @State private var oldPw = ""
    @State private var newPw = ""
    @State private var pwMsg: String?
    @State private var codeMsg: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Label("我的账户", systemImage: "person.crop.circle").font(.headline)

            if let u = model.user {
                Text("\(u.label)（\(u.roleText)\(u.username.isEmpty ? "" : " · \(u.username)")）")
                    .font(.callout)

                if u.is_guest == true {
                    HStack(spacing: 6) {
                        Image(systemName: "clock.badge.exclamationmark")
                            .foregroundStyle(Color.semanticWarn)
                        Text("游客试用中，到期后数据会自动清理 · 注册正式账号可长期保存学习记录")
                            .font(.footnote)
                            .foregroundStyle(Color.semanticWarn)
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.semanticWarnSoft, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).stroke(Color.semanticWarnBorder, lineWidth: 1))
                }

                // 家长：切换查看的孩子 + 邀请码 / 绑定码
                if u.role == "parent" {
                    Divider()
                    VStack(alignment: .leading, spacing: 8) {
                        Text("查看的孩子").font(.caption.bold()).foregroundStyle(Color.textSecondary)
                        let kids = u.children ?? []
                        if kids.isEmpty {
                            Text("尚未绑定孩子，去「我的孩子」页用绑定码绑定")
                                .font(.footnote).foregroundStyle(Color.textSecondary)
                        } else {
                            Picker("", selection: Binding(
                                get: { model.viewStudentId ?? kids.first?.id },
                                set: { model.switchChild($0 ?? "") })) {
                                ForEach(kids) { k in
                                    Text((k.display_name ?? k.username) + (k.relation.map { "（\($0)）" } ?? ""))
                                        .tag(k.id as String?)
                                }
                            }
                            .pickerStyle(.radioGroup)
                        }
                        HStack(spacing: 8) {
                            Button { Task { await genInvite() } } label: {
                                Label("邀请码（孩子注册）", systemImage: "plus.circle")
                            }
                            .buttonStyle(.studioSecondaryCompact)

                            Button { Task { await genBindCode() } } label: {
                                Label("绑定码（另一家长）", systemImage: "link")
                            }
                            .buttonStyle(.studioSecondaryCompact)
                            .disabled(kids.isEmpty)
                        }
                        if let c = codeMsg { Text(c).font(.caption).textSelection(.enabled).foregroundStyle(Color.textSecondary) }
                    }
                }

                // 修改密码（游客隐藏）
                if u.is_guest != true {
                    Divider()
                    DisclosureGroup {
                        VStack(alignment: .leading, spacing: 6) {
                            SecureField("原密码", text: $oldPw).textFieldStyle(.roundedBorder)
                            SecureField("新密码（至少 6 位）", text: $newPw).textFieldStyle(.roundedBorder)
                            HStack {
                                Button("提交修改") { Task { await changePw() } }
                                    .buttonStyle(.primaryInkCompact)
                                    .disabled(oldPw.isEmpty || newPw.count < 6)
                                if let m = pwMsg { Text(m).font(.caption).foregroundStyle(Color.textSecondary) }
                            }
                        }
                        .padding(.top, 6)
                    } label: {
                        Label("修改密码", systemImage: "lock")
                            .font(.callout.weight(.medium))
                    }
                }
            }

            Divider()

            // 页面快捷入口（SF Symbols，零裸 Emoji）
            VStack(alignment: .leading, spacing: 6) {
                navLink("学习档案", icon: "brain", .memory)
                if model.user?.role == "parent" {
                    navLink("我的孩子", icon: "person.2", .myChildren)
                }
                if model.user?.is_admin == true {
                    navLink("评估面板", icon: "chart.bar", .eval)
                    navLink("Prompt 管理", icon: "doc.text", .prompts)
                    navLink("模型配置", icon: "key", .modelSettings)
                    navLink("账号管理", icon: "person.3", .accounts)
                }
            }

            Spacer()

            HStack {
                Button("退出登录", role: .destructive) {
                    Task {
                        await model.doLogout()
                        dismiss()
                    }
                }
                Spacer()
                Button("关闭") { dismiss() }
                    .buttonStyle(.primaryInkCompact)
                    .keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .background(Color.surface)
        .frame(width: 420, height: 520)
    }

    private func navLink(_ label: String, icon: String, _ page: AppModel.Page) -> some View {
        Button {
            model.page = page
            dismiss()
        } label: {
            HStack(spacing: 8) {
                Image(systemName: icon)
                    .font(.system(size: 12))
                    .frame(width: 16)
                Text(label)
                    .font(.system(size: 13, weight: .medium))
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.system(size: 10))
                    .foregroundStyle(Color.textTertiary)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6.5)
            .background(Color.surfaceSubtle, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(Color.hairlineSubtle, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .foregroundStyle(Color.inkPrimary)
    }

    private func genInvite() async {
        do {
            let r: InviteResp = try await api.request("POST", "api/auth/invite", body: Empty())
            codeMsg = "邀请码：\(r.code)（7 天内有效，让孩子注册时填写）"
        } catch {
            codeMsg = "失败：\(error.localizedDescription)"
        }
    }

    private func genBindCode() async {
        do {
            let r: InviteResp = try await api.request("POST", "api/family/bind-codes",
                                                      body: ["studentId": model.viewStudentId as String?])
            codeMsg = "绑定码：\(r.code)（7 天内有效，让另一位家长在「我的孩子」页填码绑定）"
        } catch {
            codeMsg = "失败：\(error.localizedDescription)"
        }
    }

    private func changePw() async {
        do {
            let note = try await api.changePassword(old: oldPw, new: newPw)
            pwMsg = "已修改：\(note)"
            oldPw = ""; newPw = ""
        } catch {
            pwMsg = "失败：\(error.localizedDescription)"
        }
    }
}
