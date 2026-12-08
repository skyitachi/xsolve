import AppKit

/// 专注模式的「窗口最大化」——**不进系统全屏**。
///
/// 早先用的是 `toggleFullScreen`：草稿区确实铺满了，但代价是切到独立空间、菜单栏消失、
/// 切回有动画，而且用户要的只是「草稿区尽量大」。窗口 zoom 到最大（等于点绿点缩放）
/// 已经能让蒙层铺满整窗，数位板工作区映射这块窗口矩形也比映射整块屏好设。
enum WorkFocusWindow {
    static func target() -> NSWindow? { NSApp.keyWindow ?? NSApp.mainWindow }

    /// 放大到最大。返回 true 表示这次是「我们替用户放大的」，退出时该由我们还回去。
    /// - Parameter window: 默认取当前 key/main 窗口；探针可显式指定（避免 key 窗口歧义）
    @discardableResult
    static func zoomIn(_ window: NSWindow? = target()) -> Bool {
        guard let w = window else { return false }
        // 已经在系统全屏里就别动：那是用户自己要的全屏，不该被我们退出或二次缩放；
        // 已经最大化（isZoomed）也别重复 zoom —— 再 zoom 一次会缩回去。
        guard !w.styleMask.contains(.fullScreen), !w.isZoomed else { return false }
        w.zoom(nil)
        return true
    }

    /// 还原。只在「进入专注时是我们放大的」且窗口仍处于放大态时才动 ——
    /// 用户中途自己缩回去了就别再替他放大/缩一次。
    static func zoomOut(ifWeZoomed zoomed: Bool, _ window: NSWindow? = target()) {
        guard zoomed, let w = window, w.isZoomed else { return }
        w.zoom(nil)
    }
}
