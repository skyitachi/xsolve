# xsolve UI 设计规范（Design System v3 · Crisp Studio）

本规范是 **xsolve（小学AI做题助手）** Web 端（`frontend/`，桌面 + 移动 PWA）与 macOS 原生客户端（`macos/`，SwiftUI/AppKit）共同遵循的唯一 UI 设计标准。所有新增页面、组件改版与视觉微调均须严格遵守本规范，确保双端一致、长期不跑偏。

---

## 1. 设计理念与美学定位

- **视觉方向**：**Crisp Studio（极简现代工作台，专注浅色护眼模式）**，参考 Linear、Notion、Raycast 与 macOS Sequoia 的现代效率工具美学。
- **四条核心原则**：
  1. **护眼云灰底 + 纯白分层**：页面/窗口底色用柔和云灰 `#F3F4F6` 避免大片刺眼纯白；核心工作面板为纯白 `#FFFFFF`，辅以 `#FAFBFD` 工程纸/阅读区形成克制的层次对比。
  2. **双主色层级（墨黑主行动 + 钴蓝语义强调）**：
     - 高优先级主 CTA（如「提交检查」「拍新题」「登录」「发送」）使用高对比度 **墨黑 `#111827`**（Vercel / Linear 范式，高级耐看）。
     - 选中态、链接、焦点环、AI 识别/提示强调使用克制的 **钴蓝 `#2563EB`** 与淡蓝底 `#EFF6FF`。
  3. **发丝描边 + 轻投影**：面板与卡片靠 `1px` 发丝线 `rgba(15, 23, 42, 0.075)` 划分边界，仅在面板容器、弹窗与悬浮工具坞使用克制投影；严禁重阴影和大面积彩色渐变。
  4. **职责归位、界面减噪**：
     - 导航入口聚合（Web 顶栏居中分段胶囊，macOS 左侧柔和悬浮胶囊侧栏）。
     - 「题目来源（拍照识题 / 上传文档 / 手动输入）」归属题目区，「书写与草稿识别」归属草稿纸底部的**深色毛玻璃悬浮工具坞**。
     - 禁止在界面控件、按钮、弹窗标题中使用裸 Emoji（如 `🧮`、`🧪`、`🎤`、`⚠️`、`👤`）；Web 一律用 SVG 线性图标（stroke `1.7`），macOS 一律用 SF Symbols。

---

## 2. 设计令牌（Design Tokens）

Web 端统一定义在 `frontend/design-tokens.css`（所有页面必须引入）；macOS 端统一定义在 `macos/Sources/XsolveMac/Core/Theme.swift` 与 `Util.swift`。**禁止在业务页面中硬编码色值。**

### 2.1 色彩映射表

| 语义用途 | 色值 | Web CSS 变量 | macOS Swift Token |
| :--- | :--- | :--- | :--- |
| 页面 / 窗口画布底 | `#F3F4F6` | `--bg` | `Color.canvasBG` |
| 导航槽 / 弱强调底 | `#EAECEF` | `--bg-subtle` | `Color.canvasSubtle` |
| 核心面板 / 卡片白 | `#FFFFFF` | `--surface` | `Color.surface` |
| 次级表面 / 表单底 / 表头 | `#F8F9FB` | `--surface-2` | `Color.surfaceSubtle` |
| 控件槽 / 分段底 / 徽章底 | `#F1F2F6` | `--surface-3` | `Color.surfaceControl` |
| macOS 侧栏底色 | `#F1F2F5` | `--sidebar-bg` | `Color.sidebarBG` |
| AI 聊天阅读区底 | `#FAFBFD` | `--chat-bg` | `Color.chatLogBackground` |
| 常规发丝描边 | `rgba(15, 23, 42, 0.075)` | `--line` | `Color.hairline` |
| 强化描边 / hover 边 | `rgba(15, 23, 42, 0.15)` | `--line-strong` | `Color.hairlineStrong` |
| 主文字（标题 / 正文） | `#111827` | `--text` | `Color.textPrimary` |
| 次文字（说明 / 控件标签） | `#525866` | `--text-2` | `Color.textSecondary` |
| 弱文字（元信息 / 占位符） | `#868C98` | `--text-3` | `Color.textTertiary` |
| 主 CTA 按钮底（墨黑） | `#111827` | `--cta` | `Color.inkPrimary` |
| 主 CTA Hover | `#1F2937` | `--cta-hover` | `Color.inkHover` |
| 品牌强调色（钴蓝） | `#2563EB` | `--accent` | `Color.brand` |
| 品牌强调强色 | `#1D4ED8` | `--accent-strong` | `Color.brandStrong` |
| 品牌淡底（用户气泡/徽章） | `#EFF6FF` | `--accent-soft` | `Color.brandSoft` |
| 品牌焦点环 | `rgba(37, 99, 235, 0.16)` | `--accent-ring` | `Color.brand.opacity(0.18)` |
| 成功 / 在线 / 掌握 | `#0F766E` / `#F0FDFA` | `--ok` / `--ok-soft` | `Color.semanticOk` |
| 警示 / 提示 / 待复习 | `#B45309` / `#FEF9EC` | `--warn` / `--warn-soft` | `Color.semanticWarn` |
| 危险 / 错误 / 删除 | `#DC2626` / `#FEF2F2` | `--danger` / `--danger-soft` | `Color.semanticDanger` |
| 草稿工程纸底 | `#FAFBFD` | `--paper` | `Color.paperBG` |
| 草稿网格线（24px） | `rgba(148, 163, 184, 0.13)` | `--paper-grid` | `Color.paperGrid` |
| 悬浮草稿工具坞底 | `rgba(17, 24, 39, 0.90)` | `--dock-bg` | `Color.dockBG` |
| 护眼墨水三色 | `#111827` / `#2563EB` / `#DC2626` | `--ink-black` / `--ink-blue` / `--ink-red` | `ScratchInk` |

### 2.2 形状、间距与层级

- **圆角阶梯**：
  - 主工作区面板：`14px`（`--r-panel`）
  - 弹窗 / 浮层：`16px`（`--r-xl`）
  - 内容卡片 / 输入 Composer：`12px`（`--r-lg`）
  - 常规按钮 / 输入框 / 侧栏行：`8px`（`--r-sm`）
  - 标签 / 快捷语 / 悬浮工具坞 / 头像：`999px`（胶囊）
- **投影阶梯**：
  - `--shadow-panel`：`0 1px 3px rgba(15, 23, 42, 0.04), 0 0 0 1px rgba(15, 23, 42, 0.075)`
  - `--shadow-sm`：`0 1px 2px rgba(15, 23, 42, 0.05)`
  - `--shadow-dock`：`0 12px 30px rgba(15, 23, 42, 0.22)`
  - `--shadow-lg`：`0 20px 50px rgba(15, 23, 42, 0.16)`
- **字体与字号阶梯**：
  - 字体栈：`-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", sans-serif`；数字与题号统一 `font-variant-numeric: tabular-nums`（SwiftUI `.monospacedDigit()`）；代码/参数用 `SF Mono` / `.monospaced`。
  - 元信息/徽章：`11.5–12px`；面板标题/控件：`13–13.5px`；聊天正文：`14.5px`（行高 `1.72`）；题目正文：`16.5–17px`（行高 `1.8`）。
- **动效规范**：
  - 统一曲线 `cubic-bezier(.32, .72, .28, 1)`，时长 `140–180ms`；按钮按下轻缩 `scale(0.97)`；尊重 `prefers-reduced-motion`。

---

## 3. 布局与信息架构规范

### 3.1 Web 桌面端（`> 768px`）
- **顶栏（`52px`）**：半透明磨砂白底 + 1px 底线。左侧品牌标识；中间居中分段导航胶囊（做题台 / 错题本 / 学习档案 / 我的孩子，管理员可见管理入口或收纳进设置）；右侧主操作按钮 + 设置 + 头像胶囊。
- **做题工作区**：`#F3F4F6` 云灰底 + `12px` 内边距，三块纯白圆角面板通过 `10px` 隐藏式拖拽分割条隔开（hover 呈现 `2px` 钴蓝高亮线）。
- **子页面统一外壳**：所有子页面（错题本、学习档案、我的孩子、模型配置、Prompt、账号、评估）引入 `design-tokens.css`，使用统一的顶部导航栏（`.sub-topbar`）、内容容器（`.page-container`）、统计卡片（`.stat-card`）、纯白表格卡片（`.table-card`）与按钮体系。

### 3.2 Web 移动端 PWA（`≤ 768px`，兼容 360px / 390px 视口）
- 视口允许双指缩放（数学小字/图形需放大）且保留 `interactive-widget=resizes-content` + `--kb` 软键盘高度补偿 + 安全区 `env(safe-area-inset-*)`。
- 顶栏 `48px`，窄屏账户按钮只显示头像圆，超窄屏（`≤ 340px`）隐去品牌文字，严禁出现整页横向滚动条。
- 底部固定磨砂 Tab 栏（题目 / 做题 / AI），激活项使用淡钴蓝胶囊底高亮。
- 移动端做题区工具栏采用单行横滑（`flex-wrap: nowrap; overflow-x: auto`），**「拍题」必须排第一位且无需横滑即可完整可见**；草稿画布支持切 Tab 后按笔画重放、隐藏状态下可正常导出。

### 3.3 macOS 原生客户端（target macOS 13+）
- **固定浅色护眼外观**（`.preferredColorScheme(.light)`）；`RichText` 的 `WKWebView` 保留动态深浅色 CSS 兼容探针。
- **自绘侧栏（禁止用 `List(.sidebar)`）**：底色 `Color.sidebarBG`，宽度 `196..280pt`（默认 `224pt`）；选中项采用纯白微浮胶囊（`Color.surface` + 轻影 + `Color.brand` 图标），底部固定账户卡片。
- **去冗余顶栏**：做题页合并为单一 Unified Toolbar（题号步进器 + 题型胶囊 + 拍题/导入 + 手动输入 + 删除），左右两栏用 `SplitPane`（`@AppStorage` 记忆宽度，detail `minWidth ≤ 760`）。
- **做题区**：顶部一体化答案条 + 工程网格 `ScratchCanvasView` + 底部深色悬浮胶囊工具坞（含画笔、橡皮、墨水三色、撤销、清空、钴蓝识别草稿按钮；窄栏 `320pt` 下自动紧凑排布，绝不裁切右边界）。

---

## 4. 组件与交互规范

1. **按钮层级**：
   - **主行动（Primary CTA）**：墨黑底白字（`--cta` / `.studioPrimary`），每个视图区域最多 1 个主 CTA。
   - **强调行动（Accent / Soft Accent）**：钴蓝实底（悬浮坞「识别草稿」等）或淡蓝底钴蓝字（`--accent-soft` / `.studioAccentSoft`）。
   - **次级按钮（Secondary）**：纯白底 + `1px` `--line` 描边，hover 变 `--surface-3`。
   - **危险按钮（Danger）**：红底白字（确认删除）或白底红字红边（次级删除）。
2. **聊天气泡与 AI 回答**：
   - 用户消息：右对齐，淡钴蓝底 `#EFF6FF` + `1px` 细蓝描边，右下小尾角 `5px`。
   - AI 消息：左对齐正文式（无外框气泡），配墨黑小星徽标；公式块用 `#F8F9FB` 圆角框居中呈现；技巧/引用块用左 `3px` 钴蓝边 + 淡底突出；底部快捷指令胶囊 + 一体化白底圆角 Composer。
3. **表单与弹窗**：
   - 移动端表单输入字号 `≥ 16px` 防止 iOS 聚焦自动放大。
   - 焦点态统一 `border-color: var(--accent)` + `3px` `--accent-ring` 光环。
4. **PWA 缓存纪律**：
   - 只要修改 `frontend/` 下任意 HTML/CSS/JS，必须同步递增 `frontend/sw.js` 的 `CACHE` 版本号。
