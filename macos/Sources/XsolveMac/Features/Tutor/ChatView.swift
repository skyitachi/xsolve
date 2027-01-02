import SwiftUI

// MARK: - AI 助教面板（Crisp Studio v3：阅读区 #FAFBFD + 钴蓝柔气泡 + 一体化白色 Composer）

struct ChatPanel: View {
    @ObservedObject var state: TutorState
    @EnvironmentObject var model: AppModel
    private var input: Binding<String> { $state.draftInput }

    /// 工具调用卡片默认隐藏；与 Web 端共用同名偏好键的语义（方向相反，这里是布尔）。
    @AppStorage("xsolve_show_tool_calls") private var showToolCalls = false

    private let quickPrompts: [(label: String, icon: String, prompt: String)] = [
        ("给个提示", "lightbulb", "给我一个提示，但不要直接告诉我答案"),
        ("检查草稿", "text.viewfinder", "请检查我刚才写在草稿区的过程"),
        ("水平测评", "chart.bar", "请评估我的解题水平，并指出我哪里需要加强"),
    ]

    var body: some View {
        VStack(spacing: 0) {
            PanelHeader(title: "AI 助教", icon: "sparkles") {
                HStack(spacing: 8) {
                    if model.user?.role == "admin" {
                        Picker("", selection: Binding(
                            get: { state.mode },
                            set: { newValue in Task { await state.switchMode(newValue) } })) {
                            Text("学生").tag("student")
                            Text("家长").tag("parent")
                        }
                        .pickerStyle(.segmented)
                        .controlSize(.small)
                        .labelsHidden()
                        .frame(width: 112)
                    }

                    AiStatusBadge(status: state.status)

                    Button { showToolCalls.toggle() } label: {
                        Image(systemName: showToolCalls ? "eye" : "eye.slash")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(showToolCalls ? Color.brand : Color.textSecondary)
                            .frame(width: 24, height: 24)
                            .background(Color.surfaceControl, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .help(showToolCalls ? "隐藏工具调用过程" : "显示工具调用过程（默认隐藏）")
                    .accessibilityLabel(showToolCalls ? "隐藏工具调用过程" : "显示工具调用过程")

                    Button { Task { await state.newChatOverride() } } label: {
                        Image(systemName: "plus")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(Color.textSecondary)
                            .frame(width: 24, height: 24)
                            .background(Color.surfaceControl, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .help("新建对话（覆盖当前会话）")

                    Button { Task { await state.clearHistory() } } label: {
                        Image(systemName: "eraser")
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(Color.textSecondary)
                            .frame(width: 24, height: 24)
                            .background(Color.surfaceControl, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .help("清空当前对话历史（保留会话）")
                }
            }

            // 聊天记录（阅读底色 #FAFBFD）
            ScrollViewReader { proxy in
                ScrollView {
                    if state.entries.isEmpty {
                        EmptyHint(icon: "sparkles",
                                  title: "有问题随时问我",
                                  detail: "在左侧草稿纸写下演算过程，或直接拍题发给我一起分析。")
                            .frame(minHeight: 280)
                    } else {
                        LazyVStack(alignment: .leading, spacing: 14) {
                            ForEach(state.entries.filter { entry in
                                if case .tool = entry.kind { return showToolCalls }
                                return true
                            }) { entry in
                                ChatEntryView(entry: entry)
                                    .id(entry.id)
                            }
                        }
                        .padding(.horizontal, 18)
                        .padding(.vertical, 16)
                    }
                }
                .background(Color.chatLogBackground)
                .onChange(of: state.entries.count) { _ in
                    if let last = state.entries.last {
                        proxy.scrollTo(last.id, anchor: .bottom)
                    }
                }
            }

            // 底部 Composer 区域（快捷语胶囊 + 一体化圆角白盒输入框）
            VStack(spacing: 8) {
                HStack(spacing: 6) {
                    ForEach(quickPrompts, id: \.label) { item in
                        Button {
                            state.userMsg(item.prompt)
                            Task { await state.runTurn(item.prompt) }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: item.icon)
                                    .font(.system(size: 11))
                                Text(item.label)
                            }
                        }
                        .buttonStyle(.capsuleChip)
                    }
                    Spacer(minLength: 0)
                }

                // 一体化白色圆角输入卡片（对齐 Web 端 .composer）
                VStack(spacing: 0) {
                    ComposerField(text: input,
                                  placeholder: "问 AI 助教任何问题，或直接粘贴截图…",
                                  height: 56,
                                  bordered: false,
                                  onSend: { send() })

                    HStack(alignment: .center, spacing: 8) {
                        Text("Enter 发送 · ⌃Enter 换行")
                            .font(.system(size: 11))
                            .foregroundStyle(Color.textTertiary)
                        Spacer()
                        if state.turnInFlight {
                            Button {
                                state.cancelTurn()
                            } label: {
                                CircleIconLabel(icon: "stop.fill", size: 11,
                                                tint: .semanticDanger, enabled: true)
                            }
                            .buttonStyle(.plain)
                            .help("停止生成")
                        } else {
                            let canSend = !state.draftInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            Button {
                                send()
                            } label: {
                                CircleIconLabel(icon: "arrow.up", size: 12,
                                                tint: .inkPrimary, enabled: canSend)
                            }
                            .buttonStyle(.plain)
                            .disabled(!canSend)
                            .help("发送（Enter）")
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.bottom, 7)
                }
                .background(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .fill(Color.surface)
                        .shadow(color: Color(hex: 0x0F172A, alpha: 0.045), radius: 6, y: 2)
                        .shadow(color: Color(hex: 0x0F172A, alpha: 0.025), radius: 2, y: 1)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(Color.hairlineStrong, lineWidth: 1)
                )
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(Color.chatLogBackground)
            .overlay(alignment: .top) {
                Rectangle().fill(Color.hairlineSubtle).frame(height: 1)
            }
        }
        .imageDrop(state: state, target: .answer)
    }

    private func send() {
        let text = state.draftInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        state.draftInput = ""
        state.userMsg(text)
        Task { await state.runTurn(text) }
    }
}

// MARK: - 状态徽标

struct AiStatusBadge: View {
    @ObservedObject var status: AiStatus

    private var color: Color {
        switch status.kind {
        case .idle: return .semanticOk
        case .thinking: return .semanticWarn
        case .tool: return .semanticPurple
        case .streaming: return .brand
        case .done: return .semanticOk
        case .error: return .semanticDanger
        case .stalled: return .semanticWarn
        }
    }

    var body: some View {
        HStack(spacing: 5) {
            Circle().fill(color).frame(width: 6, height: 6)
            Text(status.text)
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(color)
            if status.kind == .thinking || status.kind == .tool || status.kind == .streaming {
                Text("\(status.elapsed)s")
                    .font(.system(size: 11, weight: .medium).monospacedDigit())
                    .foregroundStyle(Color.textSecondary)
            }
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 3)
        .background(color.opacity(0.09), in: Capsule())
        .overlay(Capsule().strokeBorder(color.opacity(0.20), lineWidth: 1))
    }
}

// MARK: - 单条消息渲染

struct ChatEntryView: View {
    let entry: ChatEntry

    var body: some View {
        switch entry.kind {
        case .user(let text, let imageData):
            HStack(alignment: .top, spacing: 8) {
                Spacer(minLength: 40)
                VStack(alignment: .trailing, spacing: 6) {
                    if !text.isEmpty {
                        RichText(text: text, isUserInput: true)
                            .padding(.horizontal, 13)
                            .padding(.vertical, 9)
                            .chatBubble(isUser: true)
                    }
                    if let d = imageData, let img = ImageUtil.image(fromDataURL: d) {
                        Image(nsImage: img)
                            .resizable()
                            .scaledToFit()
                            .frame(maxWidth: 220)
                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .stroke(Color.hairline, lineWidth: 1)
                            )
                            .shadow(color: .black.opacity(0.06), radius: 4, y: 2)
                    }
                }
            }
        case .system(let text):
            Text(text)
                .font(.system(size: 11.5))
                .foregroundStyle(Color.textTertiary)
                .padding(.horizontal, 11)
                .padding(.vertical, 4)
                .background(Color.surface, in: Capsule())
                .overlay(Capsule().stroke(Color.hairline, lineWidth: 1))
                .frame(maxWidth: .infinity, alignment: .center)
                .multilineTextAlignment(.center)
        case .error(let text):
            HStack(alignment: .top, spacing: 9) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 14))
                    .foregroundStyle(Color.semanticDanger)
                    .padding(.top, 1)
                VStack(alignment: .leading, spacing: 2) {
                    Text("出错了")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(Color.semanticDanger)
                    Text(text)
                        .font(.system(size: 12.5))
                        .foregroundStyle(Color.inkPrimary)
                        .textSelection(.enabled)
                }
                Spacer()
            }
            .padding(11)
            .background(Color.semanticDangerSoft, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(Color.semanticDanger.opacity(0.22), lineWidth: 1)
            )
        case .ai(let block):
            AiMessageView(block: block)
        case .tool(let card):
            ToolCardView(card: card)
        case .diagram(let url, let title):
            DiagramCard(url: url, title: title)
        }
    }
}

private struct AiMessageView: View {
    @ObservedObject var block: AiTextBlock

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "sparkles")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(Color.brand)
                .frame(width: 24, height: 24)
                .background(Color.brandSoft, in: Circle())
                .overlay(Circle().stroke(Color.brand.opacity(0.18), lineWidth: 1))
                .padding(.top, 1)

            VStack(alignment: .leading, spacing: 6) {
                RichText(text: block.raw)
                    .frame(maxWidth: 720, alignment: .leading)
                    .overlay(alignment: .bottomTrailing) {
                        if block.streaming {
                            Text("▍").foregroundStyle(Color.brand)
                        }
                    }
                if !block.streaming && !block.raw.isEmpty {
                    Button {
                        copyToPasteboard(block.raw)
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "doc.on.doc")
                            Text("复制")
                        }
                        .font(.system(size: 11))
                        .foregroundStyle(Color.textTertiary)
                    }
                    .buttonStyle(.plain)
                    .help("复制这条回答")
                }
            }
            Spacer(minLength: 12)
        }
    }
}

private struct ToolCardView: View {
    @ObservedObject var card: ToolCardState
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                Image(systemName: "wrench.and.screwdriver")
                    .font(.system(size: 11))
                    .foregroundStyle(Color.brand)
                Text(card.label)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(Color.inkPrimary)
                Spacer()
                if card.running {
                    HStack(spacing: 4) {
                        ProgressView().controlSize(.mini)
                        Text("运行中…").font(.caption).foregroundStyle(Color.textSecondary)
                    }
                } else {
                    Text(card.isError ? "失败" : "完成")
                        .font(.system(size: 11, weight: .semibold))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .foregroundStyle(card.isError ? Color.semanticDanger : Color.semanticOk)
                        .background(
                            (card.isError ? Color.semanticDangerSoft : Color.semanticOkSoft),
                            in: Capsule()
                        )
                }
            }
            if !card.args.isEmpty {
                Text(card.args)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(Color.textSecondary)
                    .lineLimit(expanded ? nil : 2)
            }
            if let r = card.result {
                Text(r)
                    .font(.system(size: 11, design: .monospaced))
                    .lineLimit(expanded ? 200 : 4)
                    .foregroundStyle(card.isError ? Color.semanticDanger : Color.inkPrimary)
                    .textSelection(.enabled)
            }
            Button(expanded ? "收起详情" : "展开详情") { expanded.toggle() }
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(Color.brand)
                .buttonStyle(.plain)
        }
        .padding(11)
        .background(Color.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(Color.hairline, lineWidth: 1)
        )
    }
}

private struct DiagramCard: View {
    let url: String
    let title: String
    @State private var height: CGFloat = 360

    private var fullURL: URL? {
        var s = APIClient.shared.baseURL
        while s.hasSuffix("/") { s.removeLast() }
        return URL(string: s + (url.hasPrefix("/") ? url : "/" + url))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Label(title, systemImage: "ruler")
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(Color.inkPrimary)
                Spacer()
                if let u = fullURL {
                    Button("在新窗口打开 ↗") { openInBrowser(u) }
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(Color.brand)
                        .buttonStyle(.plain)
                }
            }
            if let u = fullURL {
                WebViewRep(url: u)
                    .frame(height: height)
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .stroke(Color.hairline, lineWidth: 1)
                    )
                HStack(spacing: 12) {
                    Slider(value: $height, in: 240...900)
                    Text("\(Int(height))px")
                        .font(.system(size: 11).monospacedDigit())
                        .foregroundStyle(Color.textTertiary)
                }
            }
        }
        .padding(12)
        .background(Color.surface, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .stroke(Color.hairline, lineWidth: 1)
        )
    }
}

// MARK: - 圆形图标按钮（发送 / 停止）

struct CircleIconLabel: View {
    let icon: String
    var size: CGFloat = 12
    var tint: Color = .inkPrimary
    var enabled: Bool = true

    var body: some View {
        Image(systemName: icon)
            .font(.system(size: size, weight: .bold))
            .foregroundStyle(.white)
            .frame(width: 30, height: 30)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(enabled ? tint : Color.textTertiary.opacity(0.32))
            )
            .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }
}
