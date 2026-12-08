import SwiftUI

// MARK: - Design System v3 · Crisp Studio（对齐 docs/design-system.md 与 Web 端 design-tokens.css）
//
// 原则：
// 1. 浅色护眼（Light Only）：柔和冷灰画布 #F3F4F6 + 纯白悬浮卡片 #FFFFFF + 阅读区 #FAFBFD；
// 2. 克制色彩：主操作按钮墨黑 #111827，仅激活态/高亮/识别入口使用品牌钴蓝 #2563EB；
// 3. 发丝描边 + 轻弥散阴影：拒绝重阴影、拒绝多色大渐变、拒绝裸 Emoji；
// 4. 兼容 macOS 13+（不使用 UnevenRoundedRectangle / buttonBorderShape(.circle) / ContentUnavailableView）。

// MARK: - 语义色板

extension Color {
    /// 全局画布底色（轻冷灰，护眼且让白卡自然浮起）
    static let canvasBG = Color(hex: 0xF3F4F6)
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
    static let dockBG = Color(hex: 0x111827, alpha: 0.92)

    /// 墨黑主 CTA / 主文字
    static let inkPrimary = Color(hex: 0x111827)
    static let inkHover = Color(hex: 0x1F2937)
    static let textSecondary = Color(hex: 0x525866)
    static let textTertiary = Color(hex: 0x868C98)

    /// 1px 发丝描边
    static let hairline = Color(hex: 0x0F172A, alpha: 0.08)
    static let hairlineStrong = Color(hex: 0x0F172A, alpha: 0.15)

    /// 语义状态色
    static let semanticOk = Color(hex: 0x0F766E)
    static let semanticOkSoft = Color(hex: 0xF0FDFA)
    static let semanticWarn = Color(hex: 0xB45309)
    static let semanticWarnSoft = Color(hex: 0xFEF9EC)
    static let semanticDanger = Color(hex: 0xDC2626)
    static let semanticDangerSoft = Color(hex: 0xFEF2F2)
}

// MARK: - 聊天气泡（用户 = 极淡钴蓝 + 发丝描边 + 5pt 尾角；AI = 无气泡正文式）

struct BubbleCorner: Shape {
    var isUser: Bool
    var radius: CGFloat = 14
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
                        BubbleCorner(isUser: true).stroke(Color.brand.opacity(0.18), lineWidth: 1)
                    }
                    .clipShape(BubbleCorner(isUser: true))
                )
        } else {
            content
        }
    }
}

extension View {
    func chatBubble(isUser: Bool) -> some View { modifier(BubbleBackground(isUser: isUser)) }
}

// MARK: - 卡片表面（Crisp Studio：纯白 + 1px 发丝描边 + 轻柔弥散阴影）

struct CardSurface: ViewModifier {
    var padding: CGFloat = 16
    var radius: CGFloat = 12
    func body(content: Content) -> some View {
        content
            .padding(padding)
            .background(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .fill(Color.surface)
                    .shadow(color: Color.black.opacity(0.035), radius: 3, x: 0, y: 1)
            )
            .overlay(
                RoundedRectangle(cornerRadius: radius, style: .continuous)
                    .stroke(Color.hairline, lineWidth: 1)
            )
    }
}

extension View {
    func cardSurface(padding: CGFloat = 16, radius: CGFloat = 12) -> some View {
        modifier(CardSurface(padding: padding, radius: radius))
    }
}

// MARK: - 面板标题（Crisp Studio：纯白底 + 钴蓝柔标 + 1px 发丝底线）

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
            Text(title)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(Color.inkPrimary)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
            if let subtitle {
                Text(subtitle)
                    .font(.system(size: 11, weight: .medium))
                    .monospacedDigit()
                    .foregroundStyle(Color.textTertiary)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            Spacer(minLength: 6)
            trailing()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity)
        .background(Color.surface)
        .overlay(alignment: .bottom) {
            Rectangle().fill(Color.hairline).frame(height: 1)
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
                .font(.system(size: 24, weight: .regular))
                .foregroundStyle(Color.textTertiary)
                .frame(width: 48, height: 48)
                .background(Color.surfaceControl, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            Text(title)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(Color.inkPrimary)
            if let detail {
                Text(detail)
                    .font(.system(size: 12.5))
                    .foregroundStyle(Color.textSecondary)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: 320)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
    }
}

// MARK: - Crisp Studio 按钮样式

/// 墨黑主按钮（#111827，对齐 Web 端 --cta）
struct PrimaryInkButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    var compact: Bool = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: compact ? 12 : 13, weight: .semibold))
            .padding(.horizontal, compact ? 10 : 14)
            .padding(.vertical, compact ? 5 : 7)
            .foregroundStyle(Color.white)
            .background(
                RoundedRectangle(cornerRadius: compact ? 7 : 8, style: .continuous)
                    .fill(configuration.isPressed ? Color.inkHover : Color.inkPrimary)
            )
            .opacity(enabled ? 1 : 0.42)
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// 钴蓝高亮按钮（用于「识别草稿 / 发给 AI 检查」等核心 AI 动作）
struct AccentFilledButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    var compact: Bool = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: compact ? 12 : 13, weight: .semibold))
            .padding(.horizontal, compact ? 10 : 14)
            .padding(.vertical, compact ? 5 : 7)
            .foregroundStyle(Color.white)
            .background(
                RoundedRectangle(cornerRadius: compact ? 7 : 8, style: .continuous)
                    .fill(configuration.isPressed ? Color.brandStrong : Color.brand)
            )
            .opacity(enabled ? 1 : 0.45)
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// 柔和次级描边按钮（纯白表面 + 1px 发丝描边）
struct StudioSecondaryButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled
    var compact: Bool = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: compact ? 11.5 : 12.5, weight: .medium))
            .padding(.horizontal, compact ? 9 : 12)
            .padding(.vertical, compact ? 4.5 : 6)
            .foregroundStyle(Color.inkPrimary)
            .background(
                RoundedRectangle(cornerRadius: compact ? 7 : 8, style: .continuous)
                    .fill(configuration.isPressed ? Color.surfaceControl : Color.surface)
            )
            .overlay(
                RoundedRectangle(cornerRadius: compact ? 7 : 8, style: .continuous)
                    .stroke(Color.hairlineStrong, lineWidth: 1)
            )
            .opacity(enabled ? 1 : 0.45)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// 胶囊快捷语按钮（纯白轻描边胶囊，对齐 Web 端 .quick）
struct CapsuleChipButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 12, weight: .medium))
            .padding(.horizontal, 11)
            .padding(.vertical, 5)
            .foregroundStyle(configuration.isPressed ? Color.inkPrimary : Color.textSecondary)
            .background(
                Capsule().fill(configuration.isPressed ? Color.surfaceControl : Color.surface)
            )
            .overlay(Capsule().strokeBorder(Color.hairlineStrong, lineWidth: 1))
            .opacity(enabled ? 1 : 0.45)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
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

extension ButtonStyle where Self == StudioSecondaryButtonStyle {
    static var studioSecondary: StudioSecondaryButtonStyle { StudioSecondaryButtonStyle() }
    static var studioSecondaryCompact: StudioSecondaryButtonStyle { StudioSecondaryButtonStyle(compact: true) }
}

extension ButtonStyle where Self == CapsuleChipButtonStyle {
    static var capsuleChip: CapsuleChipButtonStyle { CapsuleChipButtonStyle() }
}

// MARK: - 轻量标签（主题、错误类型等）

struct SoftTag: View {
    let text: String
    var color: Color = .brand

    var body: some View {
        Text(text)
            .font(.system(size: 11, weight: .semibold))
            .lineLimit(1)
            .padding(.horizontal, 8)
            .padding(.vertical, 2.5)
            .foregroundStyle(color)
            .background(color.opacity(0.11), in: Capsule())
    }
}
