#!/bin/bash
# 把 SPM 构建产物打包成 XsolveMac.app
#
# 为什么需要 .app：语音输入（麦克风）和相机（连续互通相机）依赖 Info.plist 里的
# 用途声明；裸跑 swift run 的进程没有这些 key，申请权限会直接失败/崩溃。
# 打包后语音与相机功能才可用。
set -euo pipefail
cd "$(dirname "$0")/.."

echo "==> swift build -c release"
# 某些环境（受管/沙箱）下 SPM 自身的沙箱起不来，退回 --disable-sandbox 重试
if ! swift build -c release; then
  echo "    构建失败，改用 --disable-sandbox 重试..."
  swift build -c release --disable-sandbox
fi

BIN=".build/release/XsolveMac"
APP="XsolveMac.app"

# 图标：icns 不存在时从矢量脚本重新生成（改了配色/造型后删掉 Resources/AppIcon.icns 即可）
if [ ! -f Resources/AppIcon.icns ]; then
  echo "==> 生成应用图标"
  swift scripts/make-icon.swift
  iconutil -c icns Resources/AppIcon.iconset -o Resources/AppIcon.icns
fi

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/XsolveMac"
cp Resources/AppIcon.icns "$APP/Contents/Resources/AppIcon.icns"

cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleName</key><string>小学AI做题助手</string>
    <key>CFBundleDisplayName</key><string>小学AI做题助手</string>
    <key>CFBundleIdentifier</key><string>cn.xsolve.mac</string>
    <key>CFBundleVersion</key><string>1</string>
    <key>CFBundleShortVersionString</key><string>1.0</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>CFBundleExecutable</key><string>XsolveMac</string>
    <key>CFBundleIconFile</key><string>AppIcon</string>
    <key>LSMinimumSystemVersion</key><string>13.0</string>
    <key>NSHighResolutionCapable</key><true/>
    <key>NSMicrophoneUsageDescription</key>
    <string>用于语音输入题目与保存录音，交给 AI 处理。</string>
    <key>NSSpeechRecognitionUsageDescription</key>
    <string>用于把语音实时转写为题目文本。</string>
    <key>NSCameraUsageDescription</key>
    <string>用于拍题（连续互通相机 / 内置摄像头）。</string>
    <!-- ⚠️ macOS 15+ 起访问「局域网地址」（如 http://192.168.x.x:8765）要「本地网络」权限。
         缺这个 key 时系统**不弹窗、静默拒绝**，URLSession 只会报 -1009
         “The Internet connection appears to be offline”。localhost 不受此限制，
         所以「本机能开网页、App 却连不上 NAS」多半就是这条。 -->
    <key>NSLocalNetworkUsageDescription</key>
    <string>用于连接你在局域网内部署的做题服务（如 NAS 上的 192.168.x.x:8765）。</string>
    <key>NSAppTransportSecurity</key>
    <dict>
        <!-- 局域网部署常是 http://<内网IP> 或自签名 https，放开 ATS 限制 -->
        <key>NSAllowsArbitraryLoads</key><true/>
    </dict>
</dict>
</plist>
PLIST

# Ad-hoc 签名。不签名时 TCC（隐私权限库）认不出这是「同一个 App」，
# 「本地网络」权限的授予/拒绝记录可能对不上 bundle id —— 表现就是
# 「设置里明明允许了，重开还是连不上」。ad-hoc 签名不需要开发者账号，本地够用。
echo "==> codesign (ad-hoc)"
codesign --force --deep --sign - "$APP" 2>&1 | sed 's/^/    /' || echo "    签名失败（不影响本机使用，但本地网络权限可能不稳定）"

echo "==> 已生成 $APP"
echo "    运行：open $APP   （或双击）"
echo "    首次启动后请在登录页设置服务器地址（默认 http://localhost:8765）"
