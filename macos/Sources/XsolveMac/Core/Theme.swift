import SwiftUI

// MARK: - Design System v3 · Crisp Studio（对齐 docs/design-system.md 与 Web 端 design-tokens.css）
//
// 原则：
// 1. 浅色护眼（Light Only）：柔和冷灰画布 #F3F4F6 + 纯白悬浮卡片 #FFFFFF + 阅读区 #FAFBFD；
// 2. 克制色彩：主操作按钮墨黑 #111827，仅激活态/高亮/识别入口使用品牌钴蓝 #2563EB；
// 3. 发丝描边 + 多层轻弥散阴影：拒绝重阴影、拒绝多色大渐变、拒绝裸 Emoji；
// 4. 兼容 macOS 13+（不使用 UnevenRoundedRectangle / buttonBorderShape(.circle) / ContentUnavailableView）。

// MARK: - 语义色板

extension Color {
    /// 全局画布底色（轻冷灰，护眼且让白卡自然浮起）
    static let canvasBG = Color(hex: 0xF3F4F6)
    /// 导航槽 / 弱强调底
    static let canvasSubtle = Color(hex: 0xEAECEF)
    /// 侧栏底色（对齐 macOS Sequoia 浅冷灰侧栏）
    static let sidebarBG = Color(hex: 0xF1F2F5)
    /// 纯白卡片 / 面板表面
    static let surface = Color(hex: 0xFFFFFF)
    /// 次级表面（输入框、表头、引用块）
    static let surfaceSubtle = Color(hex: 0xF8F9FB)
    /// 控件槽底 / 悬停底色
    static let surfaceControl = Color(hex: 0xF1F2F6)
    /// AI 对话阅读区底色
    static let chatLogBackground = Color(hex: 0xFAFBFD)
    /// 文档正文区（题目）底色
    static let contentBackground = Color(hex: 0xFFFFFF)
    /// 草稿纸工程网格线
    static let paperGrid = Color(hex: 0x94A3B8, alpha: 0.14)
    /// 全屏专注模式的压暗蒙层（对齐 Web 的 `--veil`）：整屏盖一层半透明暗色，
    /// 题目透过它变暗但仍清晰，笔迹画在蒙层之上。alpha 就是「题目被压暗多少」
    static let veil = Color(hex: 0x0F172A, alpha: 0.34)
    /// 暗蒙层上的网格线：必须用浅色，否则深色网格在暗底上直接消失（对齐 Web `--veil-grid`）
    static let veilGrid = Color(hex: 0xFFFFFF, alpha: 0.09)
    /// 悬浮草稿工具 Dock 深色毛玻璃底
    static let dockBG = Color(hex: 0x111827, alpha: 0.90)

    /// 墨黑主 CTA / 主文字
    static let inkPrimary = Color(hex: 0x111827)
    static let inkHover = Color(hex: 0x1F2937)
    static let textSecondary = Color(hex: 0x525866)
    static let textTertiary = Color(hex: 0x868C98)

    /// 1px 发丝描边阶梯
    static let hairlineSubtle = Color(hex: 0x0F172A, alpha: 0.05)
    static let hairline = Color(hex: 0x0F172A, alpha: 0.075)
    static let hairlineStrong = Color(hex: 0x0F172A, alpha: 0.145)

    /// 品牌辅色
    static let brandSoftHover = Color(hex: 0xDBEAFE)
    static let brandBorder = Color(hex: 0x2563EB, alpha: 0.18)

    /// 语义状态色
    static let semanticOk = Color(hex: 0x0F766E)
    static let semanticOkSoft = Color(hex: 0xF0FDFA)
    static let semanticOkBorder = Color(hex: 0x0F766E, alpha: 0.22)
    static let semanticWarn = Color(hex: 0xB45309)
    static let semanticWarnSoft = Color(hex: 0xFEF9EC)
    static let semanticWarnBorder = Color(hex: 0xB45309, alpha: 0.22)
    static let semanticDanger = Color(hex: 0xDC2626)
    static let semanticDangerSoft = Color(hex: 0xFEF2F2)
    static let semanticDangerBorder = Color(hex: 0xDC2626, alpha: 0.24)
    static let semanticPurple = Color(hex: 0x6D28D9)
    static let semanticPurpleSoft = Color(hex: 0xF5F3FF)
    static let semanticPurpleBorder = Color(hex: 0x6D28D9, alpha: 0.20)
}

// MARK: - 聊天气泡（用户 = 极淡钴蓝 + 发丝描边 + 轻阴影 + 5pt 尾角；AI = 无气泡正文式）

struct BubbleCorner: Shape {
    var isUser: Bool
    var radius: CGFloat = 15
    var tail: CGFloat = 5

    func path(in rect: CGRect) -> Path {
        var p = Path()
        let r = min(radius, rect.width / 2, rect.height / 2)
        let t = min(tail, r)
        p.move(to: CGPoint(x: rect.minX + r, y: rect.minY))
        p.addLine(to: CGPoint(x: rect.maxX - r, y: rect.minY))
        p.addArc(center: CGPoint(x: rect.maxX - r, y: rect.minY + r), radius: r,
                 startAngle: .degrees(-90), endAngle: .degrees(0), clockwise: false)
        let br = isUser ? t : r
        p.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY - br))
        p.addArc(center: CGPoint(x: rect.maxX - br, y: rect.maxY - br), radius: br,
                 startAngle: .degrees(0), endAngle: .degrees(90), clockwise: false)
        let bl = isUser ? r : t
        p.addLine(to: CGPoint(x: rect.minX + bl, y: rect.maxY))
        p.addArc(center: CGPoint(x: rect.minX + bl, y: rect.maxY - bl), radius: bl,
                 startAngle: .degrees(90), endAngle: .degrees(180), clockwise: false)
        p.addLine(to: CGPoint(x: rect.minX, y: rect.minY + r))
        p.addArc(center: CGPoint(x: rect.minX + r, y: rect.minY + r), radius: r,
                 startAngle: .degrees(180), endAngle: .degrees(270), clockwise: false)
        p.closeSubpath()
        return p
    }
}

struct BubbleBackground: ViewModifier {
    var isUser: Bool

    func body(content: Content) -> some View {
        if isUser {
            content
                .background(
                    ZStack {
                        Color.brandSoft
                        BubbleCorner(isUser: true).stroke(Color.brandBorder, lineWidth: 1)
                    }
                    .clipShape(BubbleCorner(isUser: true))
                    .shadow(color: Color(hex: 0x0F172A, alpha: 0.035), radius: 2, x: 0, y: 1)
                )
        } else {
            content
        }
    }
}

extension View {
    func chatBubble(isUser: Bool) -> some View { modifier(BubbleBackground(isUser: isUser)) }
}

// MARK: - 卡片与主面板表面（Crisp Studio：纯白 + 1px 发丝描边 + 双层轻弥散阴影）

struct CardSurface: ViewModifier {
    var padding: CGFloat = 16
    var radius: CGFloat = 14
    func body(content: Content) -> some View {
        content
            .padding(padding)
            .background(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .fill(Color.surface)
                    .shadow(color: Color(hex: 0x0F172A, alpha: 0.035), radius: 2, x: 0, y: 1)
                    .shadow(color: Color(hex: 0x0F172A, alpha: 0.045), radius: 10, x: 0, y: 4)
            )
            .overlay(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .stroke(Color.hairline, lineWidth: 1)
            )
    }
}

struct StudioPanelModifier: ViewModifier {
    var radius: CGFloat = 14
    func body(content: Content) -> some View {
        content
            .background(Color.surface)
            .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .stroke(Color.hairline, lineWidth: 1)
            )
            .shadow(color: Color(hex: 0x0F172A, alpha: 0.035), radius: 2, x: 0, y: 1)
            .shadow(color: Color(hex: 0x0F172A, alpha: 0.045), radius: 10, x: 0, y: 4)
    }
}

extension View {
    func cardSurface(padding: CGFloat = 16, radius: CGFloat = 14) -> some View {
        modifier(CardSurface(padding: padding, radius: radius))
    }

    func studioPanel(radius: CGFloat = 14) -> some View {
        modifier(StudioPanelModifier(radius: radius))
    }
}

// MARK: - 面板标题（Crisp Studio：纯白底 + 钴蓝柔标细边 + 极淡底线）

struct PanelHeader<Trailing: View>: View {
    let title: String
    let icon: String
    var subtitle: String? = nil
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: icon)
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(Color.brand)
                .frame(width: 24, height: 24)
                .background(Color.brandSoft, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .stroke(Color.brandBorder, lineWidth: 1)
                )
            Text(title)
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(Color.inkPrimary)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
            if let subtitle {
                Text(subtitle)
                    .font(.system(size: 11.5, weight: .medium))
                    .monospacedDigit()
                    .foregroundStyle(Color.textTertiary)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            Spacer(minLength: 6)
            trailing()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9.5)
        .frame(maxWidth: .infinity)
        .background(Color.surface)
        .overlay(alignment: .bottom) {
            Rectangle().fill(Color.hairlineSubtle).frame(height: 1)
        }
    }
}

extension PanelHeader where Trailing == EmptyView {
    init(title: String, icon: String, subtitle: String? = nil) {
        self.init(title: title, icon: icon, subtitle: subtitle) { EmptyView() }
    }
}

// MARK: - 空状态（macOS 13 兼容）

struct EmptyHint: View {
    let icon: String
    let title: String
    var detail: String? = nil

    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: icon)
                .font(.system(size: 22, weight: .regular))
                .foregroundStyle(Color.brand)
                .frame(width: 48, height: 48)
                .background(
                    RoundedRectangle(cornerRadius: 13, style: .continuous)
                        .fill(Color.surface)
                        .shadow(color: Color(hex: 0x0F172A, alpha: 0.04), radius: 4, y: 2)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 13, style: .continuous)
                        .stroke(Color.hairline, lineWidth: 1)
                )
            Text(title)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(Color.inkPrimary)
            if let detail {
                Text(detail)
                    .font(.system(size: 12.5))
                    .foregroundStyle(Color.textSecondary)
                    .multilineTextAlignment(.center)
                    .lineSpacing(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: 320)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
    }
}

// MARK: - Crisp Studio 按钮样式

/// 墨黑主按钮（#111827，对齐 Web 端 --cta + 顶部微高光）
struct PrimaryInkButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    var compact: Bool = false

    func makeBody(configuration: Configuration) -> some View {
        let radius: CGFloat = compact ? 7 : 9
        configuration.label
            .font(.system(size: compact ? 12 : 13, weight: .semibold))
            .padding(.horizontal, compact ? 11 : 15)
            .padding(.vertical, compact ? 5.5 : 8)
            .foregroundStyle(Color.white)
            .background(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .fill(configuration.isPressed ? Color.inkHover : Color.inkPrimary)
                    .shadow(color: Color(hex: 0x0F172A, alpha: enabled ? 0.16 : 0), radius: 3, x: 0, y: 1.5)
            )
            .overlay(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .strokeBorder(Color.white.opacity(0.14), lineWidth: 1)
            )
            .opacity(enabled ? 1 : 0.44)
            .scaleEffect(configuration.isPressed ? 0.975 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// 钴蓝高亮按钮（用于「识别草稿 / 发给 AI 检查」等核心 AI 动作）
struct AccentFilledButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    var compact: Bool = false

    func makeBody(configuration: Configuration) -> some View {
        let radius: CGFloat = compact ? 7 : 9
        configuration.label
            .font(.system(size: compact ? 12 : 13, weight: .semibold))
            .padding(.horizontal, compact ? 11 : 15)
            .padding(.vertical, compact ? 5.5 : 8)
            .foregroundStyle(Color.white)
            .background(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .fill(configuration.isPressed ? Color.brandStrong : Color.brand)
                    .shadow(color: Color.brand.opacity(enabled ? 0.28 : 0), radius: 5, x: 0, y: 2)
            )
            .overlay(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .strokeBorder(Color.white.opacity(0.18), lineWidth: 1)
            )
            .opacity(enabled ? 1 : 0.45)
            .scaleEffect(configuration.isPressed ? 0.975 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// 淡钴蓝柔高亮按钮（用于「拍照识题 / 刷新画像」等次主动作，对齐 Web .studio-btn-soft）
struct SoftAccentButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    var compact: Bool = false

    func makeBody(configuration: Configuration) -> some View {
        let radius: CGFloat = compact ? 7 : 8
        configuration.label
            .font(.system(size: compact ? 11.5 : 12.5, weight: .semibold))
            .padding(.horizontal, compact ? 10 : 12)
            .padding(.vertical, compact ? 5 : 6.5)
            .foregroundStyle(Color.brand)
            .background(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .fill(configuration.isPressed ? Color.brandSoftHover : Color.brandSoft)
            )
            .overlay(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .stroke(Color.brandBorder, lineWidth: 1)
            )
            .opacity(enabled ? 1 : 0.45)
            .scaleEffect(configuration.isPressed ? 0.975 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// 柔和次级描边按钮（纯白表面 + 1px 发丝描边 + 轻阴影）
struct StudioSecondaryButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    var compact: Bool = false

    func makeBody(configuration: Configuration) -> some View {
        let radius: CGFloat = compact ? 7 : 8
        configuration.label
            .font(.system(size: compact ? 11.5 : 12.5, weight: .medium))
            .padding(.horizontal, compact ? 9 : 12)
            .padding(.vertical, compact ? 4.5 : 6.5)
            .foregroundStyle(Color.inkPrimary)
            .background(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .fill(configuration.isPressed ? Color.surfaceControl : Color.surface)
                    .shadow(color: Color(hex: 0x0F172A, alpha: 0.035), radius: 1.5, x: 0, y: 1)
            )
            .overlay(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .stroke(Color.hairlineStrong, lineWidth: 1)
            )
            .opacity(enabled ? 1 : 0.45)
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// 胶囊快捷语按钮（纯白轻描边胶囊，对齐 Web 端 .quick + 悬停钴蓝高亮）
struct CapsuleChipButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        CapsuleChipBody(configuration: configuration, enabled: enabled)
    }

    private struct CapsuleChipBody: View {
        let configuration: Configuration
        let enabled: Bool
        @State private var hovered = false

        var body: some View {
            configuration.label
                .font(.system(size: 12, weight: .medium))
                .padding(.horizontal, 11)
                .padding(.vertical, 5.5)
                .foregroundStyle(hovered || configuration.isPressed ? Color.brand : Color.textSecondary)
                .background(
                    Capsule()
                        .fill(hovered || configuration.isPressed ? Color.brandSoft : Color.surface)
                        .shadow(color: Color(hex: 0x0F172A, alpha: hovered ? 0.05 : 0.03), radius: 2, x: 0, y: 1)
                )
                .overlay(
                    Capsule()
                        .strokeBorder(hovered || configuration.isPressed ? Color.brandBorder : Color.hairline, lineWidth: 1)
                )
                .opacity(enabled ? 1 : 0.45)
                .scaleEffect(configuration.isPressed ? 0.96 : 1)
                .animation(.easeOut(duration: 0.14), value: hovered)
                .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
                .onHover { hovered = $0 }
        }
    }
}

extension ButtonStyle where Self == PrimaryInkButtonStyle {
    static var primaryInk: PrimaryInkButtonStyle { PrimaryInkButtonStyle() }
    static var primaryInkCompact: PrimaryInkButtonStyle { PrimaryInkButtonStyle(compact: true) }
}

extension ButtonStyle where Self == AccentFilledButtonStyle {
    static var accentFilled: AccentFilledButtonStyle { AccentFilledButtonStyle() }
    static var accentFilledCompact: AccentFilledButtonStyle { AccentFilledButtonStyle(compact: true) }
}

extension ButtonStyle where Self == SoftAccentButtonStyle {
    static var softAccent: SoftAccentButtonStyle { SoftAccentButtonStyle() }
    static var softAccentCompact: SoftAccentButtonStyle { SoftAccentButtonStyle(compact: true) }
}

extension ButtonStyle where Self == StudioSecondaryButtonStyle {
    static var studioSecondary: StudioSecondaryButtonStyle { StudioSecondaryButtonStyle() }
    static var studioSecondaryCompact: StudioSecondaryButtonStyle { StudioSecondaryButtonStyle(compact: true) }
}

extension ButtonStyle where Self == CapsuleChipButtonStyle {
    static var capsuleChip: CapsuleChipButtonStyle { CapsuleChipButtonStyle() }
}

// MARK: - 轻量标签（主题、错误类型等，对齐 Web .tag 细边框胶囊）

struct SoftTag: View {
    let text: String
    var color: Color = .brand

    var body: some View {
        Text(text)
            .font(.system(size: 11, weight: .semibold))
            .lineLimit(1)
            .padding(.horizontal, 9)
            .padding(.vertical, 3)
            .foregroundStyle(color)
            .background(color.opacity(0.09), in: Capsule())
            .overlay(Capsule().strokeBorder(color.opacity(0.20), lineWidth: 1))
    }
}
