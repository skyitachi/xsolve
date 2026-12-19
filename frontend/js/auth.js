// 统一鉴权包装（用户系统 P0 + P1/P2）
//   - 所有 /api 请求自动带 Cookie（同源 fetch 默认 same-origin，已含 Cookie）
//   - 401 → 跳登录页（带 next 回跳）；403 → 提示无权限
//   - 提供当前用户、账户菜单（改密 / 我的孩子 / 账号管理）、按权限（ACL）裁剪 UI
(function () {
  "use strict";

  var LOGIN_PAGE = "/login.html";

  var _me = null;
  var _redirecting = false;

  function redirectToLogin() {
    if (_redirecting) return;
    _redirecting = true;
    var next = encodeURIComponent(location.pathname + location.search);
    location.replace(LOGIN_PAGE + "?next=" + next);
  }

  // ---------- 请求包装 ----------

  function isAuthEndpoint(url) {
    return /\/api\/auth\/(login|register)$/.test(url);
  }

  /**
   * 统一 fetch：带 Cookie、401 跳登录、403 抛错（便于调用方提示）。
   */
  function api(url, opts) {
    var o = Object.assign({ credentials: "include" }, opts || {});
    o.headers = Object.assign({}, (opts && opts.headers) || {});
    if (o.body && typeof o.body === "string" && !o.headers["content-type"]) {
      o.headers["content-type"] = "application/json";
    }
    return fetch(url, o).then(function (resp) {
      if (resp.status === 401 && !isAuthEndpoint(url)) {
        redirectToLogin();
        throw new Error("未登录");
      }
      return resp;
    });
  }

  /**
   * 兜底：老代码里直接 fetch('/api/...') 的 401 也能触发跳转。
   * 只做「观察」，不改请求语义。
   */
  function installFetchGuard() {
    if (window.__xsolveFetchGuard) return;
    window.__xsolveFetchGuard = true;
    var orig = window.fetch;
    window.fetch = function (input, init) {
      var url = typeof input === "string" ? input : (input && input.url) || "";
      var p = orig.apply(this, arguments);
      if (!/^\/api\//.test(url) || isAuthEndpoint(url)) return p;
      return p.then(function (resp) {
        if (resp.status === 401) redirectToLogin();
        return resp;
      });
    };
  }

  // ---------- 当前用户 ----------

  function guard() {
    if (_me) return Promise.resolve(_me);
    return fetch("/api/auth/me", { credentials: "include" })
      .then(function (resp) {
        if (!resp.ok) { redirectToLogin(); return null; }
        return resp.json().then(function (data) {
          _me = data.user;
          if (typeof state !== "undefined") state.userId = _me.id;
          return _me;
        });
      })
      .catch(function () {
        // 网络异常不跳转，交给后续请求报错
        return null;
      });
  }

  function me() { return _me; }

  // ---------- 权限（ACL） ----------

  function permissions() {
    return _me && Array.isArray(_me.permissions) ? _me.permissions : [];
  }

  /** 当前用户是否拥有某个权限（未登录/权限未解析时一律 false） */
  function can(permission) {
    if (!permission) return true;
    var list = permissions();
    return list.indexOf(permission) >= 0 || list.indexOf("*") >= 0;
  }

  /**
   * 把 [data-acl] 元素按当前权限标记为 allowed/denied。
   * design-tokens.css 里默认隐藏，只有 allowed 才放行（避免刷新时闪出无权按钮）。
   * 动态插入的 DOM（账户弹窗、孩子卡片等）渲染后需要手动再调一次。
   */
  function applyAcl(root) {
    var nodes = (root || document).querySelectorAll("[data-acl]");
    Array.prototype.forEach.call(nodes, function (el) {
      var ok = can(el.getAttribute("data-acl"));
      el.setAttribute("data-acl-state", ok ? "allowed" : "denied");
    });
  }

  /** 页面级权限：body[data-acl-page] 不通过时隐藏主容器并给出提示 */
  function applyPageAcl() {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", applyPageAcl, { once: true });
      return;
    }
    var need = document.body && document.body.getAttribute("data-acl-page");
    if (!need || can(need)) return;
    if (document.getElementById("acl-denied")) return;

    var container = document.querySelector(".container, .wrap, main");
    if (container) container.style.display = "none";

    var box = document.createElement("div");
    box.id = "acl-denied";
    box.className = "acl-denied";
    var h = document.createElement("h2");
    h.textContent = "当前账号无权访问";
    var p = document.createElement("p");
    p.textContent = "这个页面需要更高的账号权限。如需使用，请切换到有权限的账号。";
    var a = document.createElement("a");
    a.href = "/";
    a.textContent = "返回做题台";
    box.appendChild(h);
    box.appendChild(p);
    box.appendChild(a);
    document.body.appendChild(box);
  }

  function logout() {
    return fetch("/api/auth/logout", { method: "POST", credentials: "include" })
      .catch(function () {})
      .then(function () { location.replace(LOGIN_PAGE); });
  }

  /** 家长当前查看的孩子 id（默认第一个绑定的孩子） */
  function viewStudentId() {
    var stored = null;
    try { stored = localStorage.getItem("xsolve_view_student"); } catch (e) { /* ignore */ }
    var kids = (_me && _me.children) || [];
    if (stored && kids.some(function (c) { return c.id === stored; })) return stored;
    return kids.length ? kids[0].id : null;
  }

  function setViewStudentId(id) {
    try {
      if (id) localStorage.setItem("xsolve_view_student", id);
      else localStorage.removeItem("xsolve_view_student");
    } catch (e) { /* ignore */ }
  }

  // ---------- 按权限裁剪 UI ----------

  function applyRoleUI(user) {
    if (!user) return;
    // 极早期（auth 响应先于 body / 容器解析）时等 DOM 就绪再裁剪
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", function () { applyRoleUI(user); }, { once: true });
      return;
    }

    // 所有按钮/入口的显示与否都走同一套 data-acl 权限名
    applyAcl(document);
    applyPageAcl();

    if (typeof setModeUI === "function" && typeof state !== "undefined") {
      var nextMode = typeof getInitialModeForUser === "function"
        ? getInitialModeForUser(user)
        : (user.role === "parent" ? "parent" : "student");
      setModeUI(nextMode, { persist: false });
    }

    if (user.is_guest) showGuestBanner(user);

    renderAccountButton(user);
  }

  /** 游客顶部提示条（一次性插入，不干扰原有布局） */
  function showGuestBanner(user) {
    if (document.getElementById("guest-banner")) return;
    var bar = document.createElement("div");
    bar.id = "guest-banner";
    bar.setAttribute("style", [
      "position:sticky;top:0;z-index:70;display:flex;gap:8px;align-items:center;flex-wrap:wrap",
      "padding:7px 14px;font-size:12.5px;background:#fef9ec;color:#92400e;border-bottom:1px solid rgba(180,83,9,.18)",
    ].join(";"));
    bar.innerHTML =
      "<span>游客试用中" + (guestRemaining(user) ? "（" + guestRemaining(user) + "，到期后数据会自动清理）" : "") + "</span>" +
      '<a href="/login.html" style="margin-left:auto;color:#111827;font-weight:600;">注册正式账号 →</a>';
    document.body.insertBefore(bar, document.body.firstChild);
  }

  // ---------- 账户按钮 + 弹窗 ----------

  function labelOf(user) {
    return user.display_name || user.username || "账户";
  }

  function roleText(user) {
    if (user.role === "parent") return "家长";
    if (user.role === "admin") return "管理员";
    return "学生";
  }

  function ensureDialog() {
    var dlg = document.getElementById("account-dialog");
    if (dlg) return dlg;
    dlg = document.createElement("dialog");
    dlg.id = "account-dialog";
    dlg.innerHTML = [
      '<h3>我的账户</h3>',
      '<p class="muted" id="account-who"></p>',
      '<p class="muted" id="account-guest" hidden></p>',
      '<div id="account-children" hidden>',
      '  <label for="account-child-select" style="font-size:13px;display:block;margin-bottom:4px;">查看的孩子</label>',
      '  <select id="account-child-select" style="width:100%;padding:7px 10px;"></select>',
      '  <div style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap;">',
      '    <button type="button" id="account-invite-btn" data-acl="family.invite">生成邀请码（孩子注册）</button>',
      '    <button type="button" id="account-bindcode-btn" data-acl="family.bind_code">生成绑定码（关联家长）</button>',
      '  </div>',
      '  <p class="muted" id="account-invite-out" hidden></p>',
      '</div>',
      '<nav class="dialog-admin-nav" id="account-nav"></nav>',
      '<details id="account-pw-box" data-acl="account.password.change" style="margin-top:14px;">',
      '  <summary style="cursor:pointer;font-size:13px;font-weight:500;">修改密码</summary>',
      '  <label for="account-old-pw" style="font-size:13px;display:block;margin:8px 0 4px;">原密码</label>',
      '  <input id="account-old-pw" type="password" autocomplete="current-password" style="width:100%;padding:8px;font-size:16px;" />',
      '  <label for="account-new-pw" style="font-size:13px;display:block;margin:8px 0 4px;">新密码（至少 6 位）</label>',
      '  <input id="account-new-pw" type="password" autocomplete="new-password" style="width:100%;padding:8px;font-size:16px;" />',
      '  <button type="button" id="account-pw-submit" style="margin-top:8px;">提交修改</button>',
      '  <p class="muted" id="account-pw-out" hidden></p>',
      '</details>',
      '<menu>',
      '  <button type="button" id="account-logout">退出登录</button>',
      '  <button type="button" id="account-close">关闭</button>',
      '</menu>'
    ].join("\n");
    document.body.appendChild(dlg);

    dlg.querySelector("#account-logout").addEventListener("click", function () { logout(); });
    // 关闭：这个弹窗是动态拼的，没有 <form method="dialog"> 包裹，
    // 所以 <button value="ok"> 不会触发原生关闭，必须显式 close()。
    dlg.querySelector("#account-close").addEventListener("click", function () { dlg.close(); });

    // 邀请码（孩子注册）
    dlg.querySelector("#account-invite-btn").addEventListener("click", function () {
      var out = dlg.querySelector("#account-invite-out");
      out.hidden = false;
      out.textContent = "生成中…";
      api("/api/auth/invite", { method: "POST" })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (d.error) { out.textContent = "失败：" + d.error; return; }
          out.textContent = "邀请码：" + d.code + "（7 天内有效，让孩子注册时填写）";
        })
        .catch(function (e) { out.textContent = "失败：" + e.message; });
    });

    // 绑定码（多家长绑定同一个孩子）
    dlg.querySelector("#account-bindcode-btn").addEventListener("click", function () {
      var out = dlg.querySelector("#account-invite-out");
      var sel = dlg.querySelector("#account-child-select");
      var sid = sel && sel.value;
      out.hidden = false;
      out.textContent = "生成中…";
      api("/api/family/bind-codes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ studentId: sid || undefined }),
      })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (d.error) { out.textContent = "失败：" + d.error; return; }
          out.textContent = "绑定码：" + d.code + "（7 天内有效，让另一位家长在「我的孩子」页填码绑定）";
        })
        .catch(function (e) { out.textContent = "失败：" + e.message; });
    });

    // 改密
    dlg.querySelector("#account-pw-submit").addEventListener("click", function () {
      var out = dlg.querySelector("#account-pw-out");
      var oldPw = dlg.querySelector("#account-old-pw").value;
      var newPw = dlg.querySelector("#account-new-pw").value;
      if (!oldPw || !newPw) { out.hidden = false; out.textContent = "请填写原密码与新密码"; return; }
      out.hidden = false;
      out.textContent = "提交中…";
      api("/api/auth/password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ old_password: oldPw, new_password: newPw }),
      })
        .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
        .then(function (res) {
          if (!res.ok) { out.textContent = "失败：" + (res.d.error || "未知错误"); return; }
          out.textContent = "已修改。其它设备的登录已失效。";
          dlg.querySelector("#account-old-pw").value = "";
          dlg.querySelector("#account-new-pw").value = "";
        })
        .catch(function (e) { out.textContent = "失败：" + e.message; });
    });

    var sel = dlg.querySelector("#account-child-select");
    sel.addEventListener("change", function () {
      setViewStudentId(sel.value);
      location.reload();
    });
    return dlg;
  }

  /** 游客剩余试用时长文案（如「剩余约 3 小时」） */
  function guestRemaining(user) {
    if (!user || !user.guest_expires_at) return "";
    var ms = user.guest_expires_at * 1000 - Date.now();
    if (ms <= 0) return "已到期";
    var hours = Math.floor(ms / 3600000);
    var mins = Math.floor((ms % 3600000) / 60000);
    return hours > 0 ? ("剩余约 " + hours + " 小时") : ("剩余约 " + mins + " 分钟");
  }

  /** 账户弹窗里的游客提示 */
  function guestHint(user) {
    if (!user || !user.is_guest) return "";
    var left = guestRemaining(user);
    return "游客试用中" + (left ? "（" + left + "，到期后数据会自动清理）" : "") +
      " · 注册正式账号可长期保存学习记录";
  }

  function renderAccountButton(user) {
    var host = document.querySelector(".topbar-actions") || document.querySelector(".topbar-actions-host");
    if (!host) return;
    var btn = document.getElementById("account-btn");
    if (!btn) {
      btn = document.createElement("button");
      btn.id = "account-btn";
      btn.title = "账户";
      host.appendChild(btn);
      btn.addEventListener("click", function () {
        var dlg = ensureDialog();
        var u = me() || user;
        dlg.querySelector("#account-who").textContent =
          labelOf(u) + "（" + roleText(u) + (u.username ? " · " + u.username : "") + "）";

        var guestBox = dlg.querySelector("#account-guest");
        var gh = guestHint(u);
        guestBox.hidden = !gh;
        guestBox.textContent = gh;

        // 孩子下拉 + 邀请码 / 绑定码：入口由 data-acl 控制，没有权限的按钮不会出现
        var kidsBox = dlg.querySelector("#account-children");
        var sel = dlg.querySelector("#account-child-select");
        var kids = u.children || [];
        if (can("family.children.view") && (u.role === "parent" || kids.length)) {
          kidsBox.hidden = false;
          sel.innerHTML = kids.length
            ? kids.map(function (c) {
                var name = (c.display_name || c.username) + (c.relation ? "（" + c.relation + "）" : "");
                return '<option value="' + c.id + '">' + name + "</option>";
              }).join("")
            : '<option value="">（尚未绑定孩子）</option>';
          sel.value = viewStudentId() || "";
          sel.disabled = kids.length === 0;
          dlg.querySelector("#account-invite-btn").hidden = false;
          dlg.querySelector("#account-bindcode-btn").hidden = kids.length === 0;
        } else {
          kidsBox.hidden = true;
        }

        // 账户菜单里的页面入口：全部先渲染，再按权限统一裁剪
        var nav = dlg.querySelector("#account-nav");
        nav.innerHTML = [
          '<a data-acl="guest.upgrade" href="/login.html">注册正式账号（保留长期记录）</a>',
          '<a data-acl="family.children.view" href="/my-children.html">我的孩子</a>',
          '<a href="/student-memory.html">学习档案</a>',
          '<a data-acl="admin.accounts" href="/accounts.html">账号管理</a>',
          '<a data-acl="admin.eval" href="/eval.html">评估面板</a>',
          '<a data-acl="admin.prompts" href="/prompts.html">Prompt 管理</a>',
          '<a data-acl="admin.settings" href="/settings.html">模型配置</a>'
        ].join("");

        // 动态生成的按钮/链接（含游客改密入口）统一走 ACL
        applyAcl(dlg);

        if (typeof dlg.showModal === "function") dlg.showModal();
        else dlg.setAttribute("open", "");
      });
    }
    // 头像是「姓名首字」圆形色块 + 名字，比 emoji 更像现代 app 的账号入口
    var who = labelOf(user);
    btn.textContent = "";
    var av = document.createElement("span");
    av.className = "avatar";
    av.textContent = (who || "我").trim().charAt(0).toUpperCase();
    var nm = document.createElement("span");
    nm.className = "acct-name";
    nm.textContent = who;
    btn.appendChild(av);
    btn.appendChild(nm);
  }

  // ---------- 对外暴露 ----------

  window.XsolveAuth = {
    api: api,
    guard: guard,
    me: me,
    can: can,
    permissions: permissions,
    applyAcl: applyAcl,
    applyPageAcl: applyPageAcl,
    logout: logout,
    viewStudentId: viewStudentId,
    setViewStudentId: setViewStudentId,
    applyRoleUI: applyRoleUI,
    redirectToLogin: redirectToLogin,
    // 启动时即解析登录态；app.js 可 await 本 Promise
    ready: null,
  };

  installFetchGuard();
  window.XsolveAuth.ready = guard().then(function (user) {
    if (user) applyRoleUI(user);
    // 未登录 / 网络异常时也拦住受限页面（fail closed）
    else applyPageAcl();
    return user;
  });
})();
