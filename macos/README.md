# xsolve macOS 原生客户端

Web 前端（`frontend/`）的 macOS 原生版本，技术栈 **SwiftUI + AppKit + WebKit（KaTeX 渲染）+ AVFoundation（语音/相机）+ Speech（实时转写）**，零第三方依赖。后端不做任何改动 —— 客户端通过 HTTP + SSE 对接现有 Node 服务。

## 功能对照（与 Web 端一一对齐）

| Web 页面 | 原生实现 |
| --- | --- |
| `index.html` 做题主界面 | `TutorView`：三栏（题目 / 做题区+草稿板 / AI 助教），SSE 流式对话、工具调用卡片、分步作图卡片、出题/删除确认弹窗 |
| `login.html` 登录 | `LoginView`：登录 / 注册（学生邀请码）/ 游客试用 / 服务器地址与自签证书设置 |
| `wrong-book.html` 错题本 | `WrongBookView`：本子 CRUD、筛选排序、详情与复习流水、错因标注、拍照解析录入、题库挑题加入、重做深链（复习标记 review=true） |
| `student-memory.html` 学习档案 | `MemoryView`：统计卡、AI 画像、每日正确率图、主题掌握度、动笔习惯、答题流水、记忆事实、手动固化画像 |
| `my-children.html` 我的孩子 | `MyChildrenView`：孩子卡片（学习统计）、会话查看、绑定码/邀请码、解绑 |
| `eval.html` / `student-eval.html` 评估 | `EvalView`：总览、Turns 分页（触发 Judge）、会话评估、学生评估 |
| `prompts.html` Prompt 管理 | `PromptsView`：版本列表、内容查看、新建、激活、删除 |
| `settings.html` 模型配置 | `ModelSettingsView`：通用/主对话/视觉/Judge 四组 API 配置 + 连接测试 |
| `accounts.html` 账号管理 | `AccountsView`：用户表、新建、重置密码、停用、设管、改名、删除、游客清理、审计日志 |
| 账户弹窗 | `AccountDialog`：改密、切换查看孩子、邀请码/绑定码、按角色裁剪的页面入口 |

关键机制同样保留：

- **草稿**：全量笔画模型（`{t:pen|eraser, p:[{x,y}]}`），每轮对话前同步笔画数 + 白底 JPEG 草稿图；识别缓存失效机制由服务端处理。
- **题目锚点**：turn 请求显式携带 `currentProblemId`；切题 PATCH session。
- **错题深链重做**：`PATCH /api/session/:id {currentProblemId, review:true}`，等级推进由服务端结算。
- **Markdown + LaTeX**：复用后端 `/vendor` 下的 marked + KaTeX 本地资源（WKWebView），与 Web 端渲染完全一致。
- **会话持久化**：按「账号 × 角色」保存 session id，语义与 Web 端 localStorage 一致。

## 构建与运行

```bash
# 先起后端（仓库根目录，Node 26）
SKIP_STARTUP_CHECK=1 DB_PATH=$PWD/xsolve.db node backend/server.js

# 开发运行（无麦克风/相机权限声明，语音与相机功能不可用）
cd macos && swift run

# 打包成 .app（启用语音 + 相机权限声明；局域网 http 不受 ATS 限制）
cd macos && ./scripts/make-app.sh
open XsolveMac.app
```

- 默认服务器地址 `http://localhost:8765`，可在登录页「服务器设置」里改（NAS 部署填 `https://<NAS>:8443` 并打开「允许自签名证书」，真证书无需打开）。
- macOS 13+，Apple Silicon / Intel 均可。

## 接口契约自检（无界面）

客户端用到的每个接口都真跑一遍，并按「界面里实际使用的模型」解码，用来发现字段/类型漂移：

```bash
swift run XsolveMac --selftest --base http://localhost:8765            # 22 项
swift run XsolveMac --selftest --base http://localhost:8765 --turn     # 额外跑一次真实 SSE 对话
# 账号可用 --user / --password 覆盖（默认 demo / demo123）
```

退出码 0 = 全绿。改后端返回体或客户端模型后，先跑它再手点界面。

## UI 回归探针（WKWebView 不要爆炸）

消息体是 WKWebView 渲染的，每条都对应一个 WebContent 进程，所以「重复创建」的代价极高。
两个探针把这类问题变成可测的数字：

```bash
swift run XsolveMac --uiprobe                                   # 打字/流式重算 → 结果写 /tmp/xsolve-uiprobe.log
swift run XsolveMac --uisend --base http://localhost:8765        # 真登录 + 真 SSE 三轮 → /tmp/xsolve-uisend.log
```

- `--uiprobe`：模拟 20 次输入 + 10 次流式增量，断言 `created` 不随重算次数增长（理想为 0）。
- `--uisend`：自己挂 `NSHostingView` 强制真实布局（无窗口环境下 WindowGroup 不会开窗，
  `windows=0` 时任何 `created` 都是假数据），断言 `created` 每条新消息只 +1、`live` 有回落。
- 主线程被卡死时只有后台线程能跑，探针带 30s 看门狗，卡住也会写出结论并 `exit 2`。

## 数位板手写（笔压）

草稿区的输入层是自绘的 `ScratchInputNSView`（`Features/Tutor/ScratchInputView.swift`），不是 SwiftUI 的
`DragGesture` —— 后者只给坐标，**拿不到笔压**。这一层直接读 `NSEvent` 的 tablet 事件
（`subtype == .tabletPoint` 或 `pointingDeviceType == .pen`）取 `pressure`，再按与 Web 端**同一套参数**
映射线宽（1.1–4.0pt，gamma 0.65；无压感设备固定 2.6pt）。渲染与导出共用 `ScratchModel.widthRuns(of:)`
分段，所以屏幕上的粗细和导出的图片一致。

⚠️ **必须装厂商驱动**（XP-Pen / 绘王的 macOS 驱动，装完在「系统设置 → 隐私与安全性」授权后重启）。
不装驱动时系统只把它当普通 HID 鼠标：能画、但**不会产生 tablet 事件，压感恒为 0**，
这不是客户端 bug。装完驱动后若仍无压感，用下面的诊断开关一眼分辨：

```bash
XSOLVE_PEN_DEBUG=1 ./macos/XsolveMac.app/Contents/MacOS/XsolveMac
# 或开发态：XSOLVE_PEN_DEBUG=1 swift run --disable-sandbox XsolveMac
```

开启后草稿区右上角常驻一行 `tabletPoint · pen · p=0.31 · pen 2.9pt`：`p` 随力度变化＝正常；
一直是 `mouse · device? · p=—` ＝驱动没把压感交给系统。默认关闭（连标签视图都不建）。

笔尾橡皮：免驱时多映射为右键，装驱动后是 button 5（AppKit 的 `otherMouse`），两条路都接，
擦除只是临时换工具，不会改你当前选的画笔。

```bash
swift run --disable-sandbox XsolveMac --uipen    # 25 项：压力判定 / 线宽映射 / 分段 / 渲染粗细 / 事件层 / Dock 让路
```

探针用合成事件验通道，但**合成事件造不出真 tablet 事件**（`NSEvent.mouseEvent` 的 subtype 只能是 mouse），
所以「这块板子到底给不给压力」只能插上真板子看诊断行。

## 与 Web 端的实现差异（踩过的坑）

- **SSE 分帧不能靠 `AsyncBytes.lines`**：它不产出空行，拼不回 `\n\n` 分隔符，会一条事件都收不到且不报错。已改为按字节扫描。
- **macOS 没有 `AVAudioSession`**：语音权限走 `AVCaptureDevice.requestAccess(for: .audio)`；录音与实时转写共用同一个 `AVAudioEngine` 的 tap（同时写 WAV + 喂 `SFSpeechAudioBufferRecognitionRequest`），避免抢麦克风。
- **`Shape.path(in:)` 的入参是 `CGRect`**（不是 `CGSize`），`NSButton` 也没有 `onAction` —— 相机窗口用 `ClosureButton` 包了一层 target/action。
- **`ForEach` 的 id 必须是存储属性**：`ChatEntry.id` 曾写成 `switch { case .user: return UUID() }`，
  每次访问都是新身份 → 视图被反复销毁重建 → 每重建一次就 new 一个 WKWebView。
  打字当时就崩在 `IORegisterForSystemPower`（新建 WebProcessPool 阻塞），实测 25 秒造出 400 个 WebContent 进程。
- **WKWebView 必须显式拆**：`userContentController.add(coordinator)` 强引用 handler，
  coordinator 再强引用 webView 就成了循环引用，webview 永不释放、进程只涨不降。
  现在 `webView` 是 `weak`，并在 `dismantleNSView` 里 `removeScriptMessageHandler` + `stopLoading`。
- **纯文本不必过 WKWebView**：无 Markdown / 公式的消息直接用原生 `Text` 渲染，
  一条普通聊天不再拉起一个进程；含 `$...$`、`**`、表格等才走 WebView。

## 应用图标

图标是**代码画出来的矢量图**，不是位图素材，每一档尺寸都从矢量重绘（16px 下笔画依然清晰）：

```bash
swift scripts/make-icon.swift                 # 生成 Resources/AppIcon-1024.png + iconset
iconutil -c icns Resources/AppIcon.iconset -o Resources/AppIcon.icns
```

- 设计沿用 Web 端品牌：`#5B4FF0 → #3B2FD0` 渐变、白色 ×、中心青色 `#27D2BF` 圆点。
  但造型按 macOS 规范重绘 —— **超椭圆**（squircle）而非 Web 的普通圆角矩形，内容区 824/1024 留白 + 投影。
- 改配色/造型：编辑 `scripts/make-icon.swift` 里的色值与 `arm` / `thickness`，重跑上面两条命令。
- `make-app.sh` 在 `Resources/AppIcon.icns` 缺失时会自动生成；想强制重建就删掉它。
- 小尺寸（≤32px）会自动关掉中心光晕，否则 16px 下会糊成一团青雾。

## 结构

```
macos/
├── Package.swift
├── Resources/AppIcon.icns       # 应用图标（由 scripts/make-icon.swift 生成）
├── scripts/
│   ├── make-app.sh              # 打包 .app + Info.plist（权限声明）
│   └── make-icon.swift          # 矢量绘制图标 → iconset / icns
└── Sources/XsolveMac/
    ├── App.swift                # 入口、全局状态、侧栏导航
    ├── Core/
    │   ├── APIClient.swift      # Cookie 会话、JSON 请求、SSE 流（取消即断流）
    │   ├── Models.swift         # 全部 API 的 Codable 模型 + JSONValue
    │   ├── RichText.swift       # marked + KaTeX 渲染（WKWebView，自适高；纯文本走原生 Text）
    │   ├── SelfTest.swift       # --selftest 接口契约自检
    │   ├── UIProbe.swift        # --uiprobe 列表重算探针
    │   ├── SendProbe.swift      # --uisend 真实发送链路探针
    │   └── Util.swift           # 图片/DataURL/裁剪/时间格式化
    └── Features/
        ├── LoginView.swift
        ├── Tutor/               # 做题主界面（状态编排、草稿、聊天、上传、语音、弹窗）
        ├── WrongBookView.swift
        ├── MemoryView.swift
        ├── MyChildrenView.swift
        ├── EvalView.swift
        ├── PromptsView.swift
        ├── ModelSettingsView.swift
        ├── AccountsView.swift
        └── AccountDialog.swift
```
