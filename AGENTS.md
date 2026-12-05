# UI 设计规范
- Web 端（`frontend/`）与 macOS 原生端（`macos/`）统一遵循 **`docs/design-system.md`（Design System v3 · Crisp Studio）**，采用浅色护眼现代工作台风格。
- 所有新增页面、样式调整、原生视图必须复用设计令牌（Web：`frontend/design-tokens.css`；macOS：`Core/Theme.swift`），禁止硬编码色值、禁止在按钮/标题中使用裸 Emoji。
- 前端要兼容 PC 端和移动端（含 360px/390px 窄屏与 1280+ 桌面屏），交互上同时兼容触控与键鼠。
- 修改 `frontend/` 任意静态资源（HTML/CSS/JS）后，必须同步递增 `frontend/sw.js` 的 `CACHE` 版本号。

# 测试规范
- 如果要决定启动server自己测试，先kill掉当前正在运行的server，然后启动新的server，不要主动关掉测试的server
