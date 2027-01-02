// xsolve Service Worker —— PWA 离线外壳
// 策略：
//   app shell（HTML/CSS/JS/字体/图标）  → 预缓存 + cache-first
//   GET /api/*、/healthz、/diagrams/*   → network-only（绝不缓存，含对话/评估数据）
//   POST 等非 GET 请求                  → 直接放行（SSE 流式对话走这里）
//   导航请求                            → network-first，离线回退到缓存的 index.html
// v3：UI 重写（styles.css 全量替换 + SVG 图标系统 + 深色模式），必须换 key 才能让老客户端拿到新样式
// v8：批量出题多 agent 架构（chat.js 处理 problems_proposed_batch 批量事件）
// v9：批量出题防抖 1.5s→15s，修复「出多道题」逐题刷屏（dialogs.js 变更）
// v10：弹窗打开时新题只累积不替换（dialogOpen 守卫，防刷屏核心不变量）
// v11：拆题部分成功时提示用户（chat.js 处理 split_problems_partial）
// v20：Design System v3（Crisp Studio 极简现代工作台：design-tokens.css + 全站样式重构 + 工程网格草稿纸与墨水三色）
// v23：草稿全屏专注模式（work-focus 覆盖层 + 全屏图标）+ 草稿导出长边缩到 1600px
// v28：进出全屏时笔迹改「等比 + 居中」重映射（原来 x/y 各缩各的，字被拉扁 → 识别读错）
// v29：按钮文案「全屏」→「放大」（桌面端只是铺满窗口，不切系统全屏）
// v30：放大草稿区时隐藏 AI 助教（蒙层底下只留题目）
// v31：放大时题目吃满整宽（单列 grid + 助教 display:none）
// v32：工具调用卡片改为设置项，默认隐藏（设置弹窗「界面偏好」可打开）
// v33：ACL 权限裁剪（data-acl / data-acl-page），无权限的按钮与页面入口不展示
// v34：草稿区支持数位板（XP-Pen）撤销快捷键：Ctrl/⌘+Z 认成撤销上一笔
// v35：数位板快捷键扩成整套（撤销/重做/画笔/橡皮/清空/识别草稿）+ 画布上的按键回显
// v36：静音浏览器原生快捷键（Ctrl/⌘+O 不再弹系统「打开文件」框，数位板默认档常撞上它）
// v37：数位板按键按物理顺序对应 Dock 8 个功能（⌃⌥1..8 / F13..F20：画笔·橡皮·撤销·清空·三色·识别）
// v38：未映射的组合也会回显（配驱动时能直接读出板子键实际发的是什么），只提示不拦截
// v39：色点合并成一个「切换墨色」动作 —— 板子前 6 颗键 = 画笔/橡皮/撤销/清空/换色/识别，其余键留原功能
// v40：板子顺序位（⌥⌃1..6 / F13..F18）不再因为「焦点还停在聊天输入框」而整排失效
// v41：数位板按键面板 —— 先录制每颗键实际发出的组合，再绑到画笔/橡皮/撤销/清空/换色/识别
// v42：录制不再拒收裸键（驱动常把 ExpressKey 配成裸数字/字母，旧规则导致「录不上」）：
//      裸键照录，生效改为「刚用过笔的 10s 内 + 焦点在输入框时不抢」；修饰键单按不再污染录制结果
// v43：支持「整颗键只发一个修饰键」的驱动档位（录制时 900ms 等不到主键就认定为单修饰键，
//      生效侧用 keyup 判孤立按下，Ctrl+C 之类组合键照常）
// v44：空格键归一化为 space（旧版存的是空格字符，面板显示成空白）；箭头/编辑键有可读名；
//      录到键盘通用组合（Ctrl+Z/Ctrl+S…）时明确警告「键盘上的原有行为也会被改掉」
// v45：区分板子与键盘 —— 修饰键与主键间隔 ≤12ms 判为驱动合成（板子），否则落回键盘语义；
//      于是「板子第 6 键 = Ctrl+Z → 识别草稿」不再抢走键盘的 Ctrl+Z
// v46：草稿识别结果卡片（准确/错误反馈 + 识别图片预览弹窗）与评估面板效果追踪
// v47：家长模式（家长登录默认进入家长模式、按账号隔离模式偏好与提示词分流）
// v48：修复 index.html 聊天区残留重复快捷按钮与多余闭合标签
// v49：草稿导出改为直接从矢量笔画离屏渲染，彻底消除放大态/缩放后识别图片被裁切的问题
// v50：题目区去留白 —— 题目面板按内容自适应高度（长题 45% 封顶内部滚动），正文不再限宽 780px
// v51：全站 Crisp Studio 现代风格精修 —— 多层细腻投影、统一磨砂玻璃顶栏与分段胶囊导航、登录页重塑、全站去硬编码色值与裸 Emoji
const CACHE = 'xsolve-shell-v51';

const SHELL = [
  '/',
  '/index.html',
  '/design-tokens.css',
  '/styles.css',
  '/app.js',
  '/favicon.svg',
  '/manifest.webmanifest',
  '/js/state.js',
  '/js/dom-utils.js',
  '/js/markdown.js',
  '/js/scratch.js',
  '/js/problem.js',
  '/js/chat.js',
  '/js/dialogs.js',
  '/js/upload.js',
  '/js/voice.js',
  '/js/panel-resizer.js',
  '/js/pwa.js',
  '/vendor/katex/katex.min.css',
  '/vendor/katex/katex.min.js',
  '/vendor/katex/contrib/auto-render.min.js',
  '/vendor/marked/marked.min.js',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-512.png',
  '/icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      // 逐个添加，单个失败不影响整体安装
      await Promise.all(
        SHELL.map((url) =>
          cache.add(new Request(url, { cache: 'reload' })).catch(() => null),
        ),
      );
      self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
      await self.clients.claim();
    })(),
  );
});

// 这些前缀一律不缓存，直接走网络
const NETWORK_ONLY = ['/api/', '/healthz', '/diagrams/'];

self.addEventListener('fetch', (event) => {
  const req = event.request;

  // 只处理同源 GET
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // 接口 / 健康检查 / 生成的图表 → 不缓存
  if (NETWORK_ONLY.some((p) => url.pathname.startsWith(p))) return;

  // 导航请求：network-first，离线回退到外壳
  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(req);
          const cache = await caches.open(CACHE);
          cache.put('/index.html', fresh.clone());
          return fresh;
        } catch {
          const cache = await caches.open(CACHE);
          return (
            (await cache.match('/index.html')) ||
            (await cache.match('/')) ||
            Response.error()
          );
        }
      })(),
    );
    return;
  }

  // 其余静态资源：cache-first + 后台更新
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match(req);
      if (cached) {
        // 后台静默更新
        fetch(req)
          .then((res) => {
            if (res && res.ok) cache.put(req, res.clone());
          })
          .catch(() => {});
        return cached;
      }
      try {
        const res = await fetch(req);
        if (res && res.ok && res.type === 'basic') cache.put(req, res.clone());
        return res;
      } catch {
        return cached || Response.error();
      }
    })(),
  );
});
