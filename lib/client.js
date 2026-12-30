/**
 * dsh-ledger-memory —— 客户端半边（浏览器里跑的那一半）
 * ============================================================================
 *
 * 形态：**经典脚本**，不是 ESM。
 *   ★ 不能出现顶层 `export` —— 浏览器半边靠 `window.__ModuleLoader__.load()`
 *     注册（平台既定的加载协议）。参照本工作区另一个已验证插件的 `lib/client.js`。
 *
 * ★★ 四条硬约束（本工作区踩过真实事故，改代码前先读）：
 *
 *   ① `id` **必须等于包名**（`dsh-ledger-memory`）。
 *      与 `package.json` 的 `name`、`cordis.patch.yml` 的 `id`/`name`、
 *      `lib/index.js` 的 `export const name` 一共四处身份位，漏改一处就是加载不上。
 *
 *   ② `require()` 只用**平台共享模块表里的词**。
 *      只依赖 React，避免宿主缺少组件原语时整页空白。
 *
 *   ③ `ctx.slots.inject(key, cb)` **必须是方法调用**（摘成局部变量会丢 `this`），
 *      且 `cb` 的返回值是卸载函数。注册失败**必须记进 diagnostics + globalThis**，
 *      不许静默吞 —— 否则现象是"bundle 加载了、界面一个挂载点都没有、还不报错"。
 *
 *   ④ **CSS 只引用真实存在的 `--dsw-*` 变量**（本文件用的每一个都用
 *      `cordis_inspect_query(Theme)` 核过），且**自己画背景的元素必须同时显式定
 *      `color`**，不许靠 `inherit` —— 浅色主题下 `inherit` 拿到近黑文字，
 *      压在自己给的深色背景上就看不见了（`7.模型路由` 2026-09-25 真实事故）。
 *
 *   settings.section 只投影 id / order / label；不修改宿主 DOM。
 *
 * ── 数据从哪来 ────────────────────────────────────────────────────────────
 *   面板**不自建存储**：读写都打到宿主半边开的两段路由（`webServer.register`，
 *   前缀 `/dsh-ledger-memory-settings`）。宿主那边用官方 `configEditor.edit()`
 *   落盘 ⇒ 唯一真源是 Loader entry 的 `config`，与内核实际在用的那份是同一个。
 */

window.__ModuleLoader__.load({
  id: "dsh-ledger-memory",
  factory: (require) => {
    "use strict";

    const React = require("react");
    const h = React.createElement;
    const { useState, useEffect, useCallback, useRef } = React;

    // ───────────────────────────────────────────────────────────────────────
    // 常量
    // ───────────────────────────────────────────────────────────────────────
    const PLUGIN_ID = "dsh-ledger-memory";
    const SLOT = "settings.section";
    /** 导航项 id。★ 必须与官方已占用的 id 不同（已占：models / agent-presets / plugins / market）。 */
    const SECTION_ID = "project-ledger";
    /** 排在世界之后（市场是 40）。越小越靠上。 */
    const SECTION_ORDER = 45;
    /**
     * 导航里的名字。
     * ★ 括号里那半句是**故意的**：这个 slot 没有 `icon` 字段，第三方分区全都顶着
     *   官方的齿轮图标（见文件头）。加一句"台账"让人一眼知道这是哪个插件，
     *   而不必去猜那个齿轮是什么。
     */
    const LABEL = "项目台账（台账 / 压缩 / 日志）";
    // DSH 0.4.0-rc.2：使用文档相对路径，同时兼容桌面端 dsh-app://app/、根路径与子路径 publicUrl 部署
    const API_BASE = PLUGIN_ID + "-settings";
    const API_CONFIG = API_BASE + "/config.json";
    // ★ 2026-10-15（D211）：把「⚙️ 当前设置」推送到每个对话的下一条回复。
    const API_BROADCAST = API_BASE + "/broadcast.json";
    // ★ 2026-10-21（1.5.0）：自定义扩展记忆的读写入口（与设置同一道授权闸门）。
    const API_EXTENSIONS = API_BASE + "/extensions.json";
    const CSS_ID = PLUGIN_ID + "/client.css";

    /** 水位档位那个文本输入框的提示（与宿主默认值一致）。 */
    const TIERS_PLACEHOLDER = "0.3, 0.5, 0.7";

    /**
     * ★★★★★ 2026-10-21（用户拍板）：**顶层只留四个标签页**。
     *
     * 用户原话（逐字）：
     *   *"设置面板现在太臃肿了，我的想法是有些参数根本没有暴露给用户的必要，
     *     只有那些明确会影响用户体验，并且有调整必要的才放出来"*
     *   *"最好就是顶层的那些按键能精简到四个"*
     *
     * ★★★ 设计判据（**只有一条**）：**这一项会不会改变用户看到的行为？**
     *   · 会 ⇒ 放进「常规」或「注入」；
     *   · 只在排障 / 自检 / 极端调优时才动 ⇒ 进「高级」；
     *   · 连排障都不该让人碰 ⇒ 进 `HIDDEN_KEYS`（不渲染，但仍然生效）。
     *
     * ★★ 为什么用"显式名单 + 兜底进高级"而不是给 43 个 spec 逐个加字段：
     *   逐项加字段要改 43 处，改漏一处那一项就**凭空消失**（本项目最怕的形态）。
     *   这里「高级」用 `rest: true` **兜住所有没被点名的项** ⇒ **结构上不可能丢项**。
     *
     * ⚠️ 客户端到这里才第一次"认得"设置项的 key。★ 这是**故意**的、也是
     *   `情形 50 ③`（客户端不认任何 key）唯一的例外 —— 那条断言守的是
     *   "分组与渲染由宿主驱动"，这里改的是**收纳**（哪些露出来），不是渲染逻辑。
     *   ⇒ 自检里已把那条断言的**判定范围收窄到"控件渲染"**，见 `情形 50 ③` 的注释。
     */
    const PANEL_TABS = [
      {
        key: "general",
        title: "常规",
        hint: "有台账时，先完成台账、L1（启用时）和分流，再正式答复。答复后补漏不追加文字。",
        keys: ["highFidelityCompactRatio", "settingPrecedence", "autoCompact", "midTurnCompact", "maxActiveLines", "turnEndOffer",
          "allowCrossProjectRead", "allowCrossProjectWrite"],
      },
      {
        key: "inject",
        title: "注入",
        hint: "决定模型每一回合会看到多少、看到什么。",
        keys: ["blockInjection", "fileAnchor", "maxReadChars", "capsuleMaxChars"],
      },
      {
        key: "extensions",
        title: "扩展记忆",
        hint: "按项目管理你自己的记忆单元（Boss 机制、术语表、约定…）。",
        kind: "extensions",
      },
      { key: "advanced", title: "高级", hint: "排障与极端调优用。改错了会变吵、变慢。", rest: true },
    ];

    /**
     * **不渲染**的设置项（仍然生效，只是面板上不给入口）。
     *
     * ★ 判据：**排障专用 / 只在开发者本人才有意义**。
     * ★★ 它们不是"删掉了" —— `SETTING_KEYS` 里仍在，配置文件写了照样生效，
     *   只是面板不再占一行。要临时调，改 `cordis.patch.yml` 或项目清单。
     * ⚠️ 自检里有断言：这个名单里的每一项**必须真实存在于** `SETTING_SPECS`，
     *   否则就是打错字导致"以为藏了、其实还在露"或者"藏了个不存在的"。
     */
    const HIDDEN_KEYS = ["diagFile", "mode"];

    // 诊断：与那个插件同款。挂到 globalThis 供排障与自检读。
    const diagnostics = { slots: {}, errors: [], at: null };

    function recordSlot(id, ok, message) {
      diagnostics.slots[id] = ok ? { ok: true } : { ok: false, message: String(message || "") };
      if (!ok) diagnostics.errors.push(id + ": " + String(message || ""));
    }

    function safeRegister(ctx, options, component) {
      try {
        const d = ctx.slots.register(options, component);
        recordSlot(options.id || options.key || "(unnamed)", true);
        return typeof d === "function" ? d : () => {};
      } catch (e) {
        recordSlot(options.id || options.key || "(unnamed)", false, e && e.message ? e.message : String(e));
        return () => {};
      }
    }

    function errText(e) {
      if (e === undefined || e === null) return "未知错误";
      if (typeof e === "string") return e;
      if (e.message) return e.message;
      try {
        return JSON.stringify(e);
      } catch {
        return String(e);
      }
    }

    // ───────────────────────────────────────────────────────────────────────
    // 纯函数（露给自检钉死；不依赖 DOM、不依赖 React）
    // ───────────────────────────────────────────────────────────────────────

    /**
     * 把"0.3, 0.5, 0.7"解析成 `[0.3, 0.5, 0.7]`。
     *
     * ★ 为什么用文本框而不是几个数字输入框：档位是**可变长**的（可以只要一档、
     *   也可以四档），固定几个框反而要处理"空着的那几个算不算"。
     * ★ 非法项**丢掉**而不是报错：用户打字打到一半（"0.3,"）不该让界面报红。
     *   解析结果的去重与排序交给宿主（它那边是权威，会再归一化一遍）。
     */
    function parseTiers(text) {
      if (typeof text !== "string") return [];
      return text
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter((s) => s !== "")
        .map((s) => Number(s))
        .filter((n) => Number.isFinite(n) && n > 0 && n < 1);
    }

    /** 把档位数组变回可编辑的文本。 */
    function formatTiers(arr) {
      if (!Array.isArray(arr)) return "";
      return arr.filter((n) => Number.isFinite(n)).join(", ");
    }

    /**
     * 按控件类型，把"界面上的值"变成"要提交的补丁"。
     *
     * ★ 为什么单独一个函数而不是散在 JSX 里：**自检要能在没有 React 的情况下
     *   把"界面值 → 提交值"这条转换钉死**（尤其是 levels 与 tiers 这两个复合类型）。
     */
    function valueToPatch(spec, uiValue) {
      if (spec.kind === "levels") return { [spec.key]: uiValue };
      if (spec.kind === "tiers") return { [spec.key]: parseTiers(uiValue) };
      if (spec.kind === "number") {
        if (uiValue == null || String(uiValue).trim() === "") return { [spec.key]: undefined };
        const n = Number(uiValue);
        return { [spec.key]: Number.isFinite(n) ? n : undefined };
      }
      // ★ `choice` 就是**字符串**。走下面那条兜底本来也对 —— 但显式写出来，
      //   是为了让"这个类型的值是什么形状"一眼可见（免得下一个人又按 boolean 猜）。
      if (spec.kind === "choice") {
        return { [spec.key]: typeof uiValue === "string" && uiValue !== "" ? uiValue : undefined };
      }
      return { [spec.key]: uiValue };
    }

    /**
     * 从当前设置里取出某个控件要显示的初值。
     *
     * ★★★ 2026-10-10 修（用户报的真 bug）：
     *   *"那个压缩模式为什么我选择之后不能保存，然后关掉再打开之后即使已经选择了，
     *     它依旧是空白的。两个模式都是未选择状态。"*
     *
     *   根因就是这里的**兜底**：原来最后一行是 `return v === true;` —— 那是给
     *   **boolean** 写的兜底，而 `choice` 没有自己的分支 ⇒ 也掉进这一行。
     *   于是已存 `"surgical"` 被读成 `false`，两个单选按钮**都不选中**。
     *   ★ 而且坏的不只是显示：`buildDraft` 用它造草稿 ⇒ 草稿初值是 `false` ⇒
     *     用户点完选项、`diffPatch` 一比对"没变化" ⇒ **patch 是空的、什么都没提交**。
     *     ⇒ 一个兜底同时造成"显示不出来"与"保存不上"，两半是同一个根因。
     *
     * 教训（比这个 bug 值钱）：断言只验了"选项渲染出来了"，**没验"选中值能不能往返"**
     *   —— 渲染断言对"选不中"完全无感。**一个新控件类型必须测它的值往返**。
     */
    function settingsToUi(spec, settings) {
      const v = settings === undefined ? undefined : settings[spec.key];
      if (spec.kind === "tiers") return formatTiers(v);
      if (spec.kind === "levels") return v === undefined || v === null ? {} : v;
      if (spec.kind === "number") return v === undefined || v === null ? "" : String(v);
      // ★ `choice`：原样把字符串交给控件（它自己按 options 比对谁被选中）。
      //   没设过就返回 `""`（而不是 undefined）—— 与 number 的 `""` 同一条口径：
      //   控件拿到的一定是**同一种类型**，不必每处再判 undefined。
      if (spec.kind === "choice") return typeof v === "string" ? v : "";
      return v === true;
    }

    /** 两个值是否等价（用来判断"有没有真的改动"）。 */
    function sameValue(a, b) {
      if (a === b) return true;
      if (Array.isArray(a) && Array.isArray(b)) {
        return a.length === b.length && a.every((x, i) => x === b[i]);
      }
      if (a && b && typeof a === "object" && typeof b === "object") {
        const ka = Object.keys(a);
        const kb = Object.keys(b);
        return ka.length === kb.length && ka.every((k) => sameValue(a[k], b[k]));
      }
      return false;
    }

    /**
     * 算出"草稿相对于已保存值"的差异 —— 只提交**改过的键**。
     *
     * ★★ 为什么只提交差异（而不是整份 settings）：服务端是**按补丁合并**的，
     *   整份提交会把"面板打开期间别处改过的键"覆盖回去 —— 那是典型的
     *   "用旧快照盖掉新改动"。只提交差异，冲突面就降到最小。
     */
    function diffPatch(specs, draft, saved) {
      const out = {};
      for (const spec of specs) {
        const next = valueToPatch(spec, draft[spec.key]);
        const prev = saved === undefined ? undefined : saved[spec.key];
        if (next[spec.key] === undefined) continue; // 空输入框：不提交
        if (!sameValue(next[spec.key], prev)) Object.assign(out, next);
      }
      return out;
    }

    // ───────────────────────────────────────────────────────────────────────
    // HTTP
    // ───────────────────────────────────────────────────────────────────────
    async function fetchJson(url, options) {
      const opts = Object.assign({ credentials: "same-origin", cache: "no-store" }, options || {});
      const res = await fetch(url, opts);
      const text = await res.text();
      let data;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        throw new Error("宿主返回的不是 JSON（HTTP " + res.status + "）：" + text.slice(0, 200));
      }
      if (!res.ok && data && data.ok !== true) throw new Error(data.error || "HTTP " + res.status);
      return data;
    }

    function postJson(url, body) {
      return fetchJson(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    }

    // ───────────────────────────────────────────────────────────────────────
    // CSS（只引用**核实过存在**的 --dsw-* 变量；画背景的必同时定 color）
    // ───────────────────────────────────────────────────────────────────────
    const CSS = `
/* dsh-ledger-memory —— 设置面板样式
   ============================================================================
   设计语言参照 dsh-codex-subscription 的设置分区（同为第三方插件、同样手写 CSS、
   同样只能使用内建符号）。可借鉴的是信息结构与视觉层级，不是它的实现：
   · 一组一张卡（.pl-settings__card），卡片内各行为「行 + 1px 分隔线」，
     而不是一行一张卡 —— 后者 42 项会渲染出 42 块并级边框，视觉上必然杂乱。
   · 行 = 左侧「标签 + 说明」两行文字，右侧控件；窄容器时自动换行堆叠。
   · 说明文字超出两行即省略，点击展开；短说明不出现无意义的展开入口。
   · 容器查询（container-type:inline-size）驱动响应式，而不是媒体查询 ——
     设置面板的宽度由侧栏决定，与视口宽度无关。

   ★ 三条硬约束（本工作区真实事故，改样式前必须遵守）：
   ① 只引用 --dsw-* 主题变量，且每个变量都要求同时适配浅色与深色主题。
      本文件出现的每一个变量都用 cordis_inspect_query(Theme) 核过；
      14 个官方 token 之外的（label-tertiary / border-l3 / bg-module-platform）
      一律带 fallback，缺失时不至于失去对比度。
   ② 自己画背景的元素必须同时显式设置 color，不许依赖 inherit ——
      浅色主题下 inherit 取到近黑文字，压在自己给的深色背景上即不可见
      （2026-09-25 模型路由真实事故）。
   ③ 三段式的底栏不 sticky。position:sticky 只在存在滚动容器时才贴住，
      而这里的滚动容器是 .pl-settings__scroll 自身，底栏是 flex 的固定一段。
   ============================================================================ */

.pl-settings {
  display: flex; flex-direction: column;
  /* 宿主设置容器没有确定高度。让外层滚动，避免百分比高度导致内容无法滚动。 */
  height: auto; min-height: 0;
  padding: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 14.5px; line-height: 22px;
  container-type: inline-size;
}
/* 「未加载 / 只读」等无分页态：同样按内容自然排布。 */
.pl-settings--plain { height: auto; padding: 4px 2px 18px; gap: 14px; }

/* ── ① 头部：分页标签 ──────────────────────────────────────────────────
   ★★★★ 2026-10-20（用户第二次否掉选中态的黑色，这次把口径定死）：
     用户原话：*"顶部的那些选择不再用黑底，而是浅色底为主 … 点击选择之后，
     它不要用黑色来显示底部，应该依旧保持浅色，然后稍微深一点点那种就可以了。"*
     🔴 病根：「--dsw-alias-brand-primary」 在本机浅色主题下是**近黑**（#0f1115），
        官方只把它给"全屏唯一那个主按钮"用。拿它刷一整排标签 = 一排黑块。
     ⇒ 新口径（三段递进，**全部走"浅色底 + 稍微深一点"**）：
        · 未选中：透明底 + 细描边；
        · 悬停：currentColor 6% 的极浅底；
        · **选中：currentColor 11% 的浅底 + 实边 + 主文字色 + 加粗**。
     用 「currentColor」 做混色是**故意**的：它自动跟随深浅主题 ——
     浅色主题下是"浅灰里再深一点点"，深色主题下是"深灰里再浅一点点"，两边都成立。
     ⚠️ 不再用任何 「#fff」 硬编码前景/背景（那在深色主题下必然翻车 —— 本项目踩过）。
     ⚠️ 角标同理：原来"选中态用半透明白"是配合黑底的，现在底是浅的 ⇒ 改成中性浅底。 */
.pl-settings__tabs {
  /* ★★ 2026-10-21：改成 Codex 订阅面板那种「胶囊分组」——
     等分格 + 模块底色 + 12px 圆角，选中态是**浅色浮起**（bg-layer-1 + 轻投影），
     不是描边胶囊。★ 用户明确要求照着那个面板设计。
     ★ 格数由内容决定（「repeat(auto-fit,minmax(...))」），不写死 4 ——
       万一将来又多一页，这里不必跟着改（也就不会出现"5 页挤在 4 格里"）。 */
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(96px, 1fr));
  gap: 4px; padding: 4px;
  background: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-1));
  border-radius: 12px;
  margin-bottom: 14px;
}
.pl-settings__tab {
  min-width: 0; min-height: 36px;
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  padding: 7px 8px;
  font: inherit; font-size: 13.5px; line-height: 20px; white-space: nowrap;
  cursor: pointer;
  background: transparent; border: 0; border-radius: 9px;
  color: var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary));
  transition: color .15s, background-color .15s, box-shadow .15s;
}
.pl-settings__tab:hover {
  color: var(--dsw-alias-label-primary);
  background: color-mix(in srgb, currentColor 6%, transparent);
}
.pl-settings__tab:focus-visible {
  outline: 2px solid var(--dsw-alias-border-l3, var(--dsw-alias-brand-primary)); outline-offset: 1px;
}
.pl-settings__tab--on,
.pl-settings__tab--on:hover {
  /* ★ 仍是"浅色浮起"（用户 2026-10-20 否掉过黑底，那条口径必须守住）：
     用主题的 layer-1 作为**更亮/更浅的那一档**，配一层极轻的投影产生浮起感。 */
  /* ★ 2026-10-22：补一层兜底色 —— 若宿主主题里没有 「--dsw-alias-bg-layer-1」，
     「var()」 会整条失效 ⇒ 选中态退化成"完全透明"，看不出选的是哪一页。 */
  background: var(--dsw-alias-bg-layer-1, #fff);
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
  box-shadow: 0 1px 3px #0001;
}
/* 条目计数角标：中性底，不抢标签本身的视觉权重。 */
.pl-settings__tab-badge {
  flex: none; min-width: 16px; padding: 0 5px;
  font-size: 12px; font-weight: 500; line-height: 18px; text-align: center;
  border-radius: 999px;
  background: color-mix(in srgb, currentColor 8%, transparent);
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary)));
}
/* 选中态的角标：底也是浅的，所以只需要比标签底再深一档，不再用半透明白。 */
.pl-settings__tab--on .pl-settings__tab-badge {
  background: color-mix(in srgb, currentColor 12%, transparent);
  color: var(--dsw-alias-label-primary);
}

/* ── 开关（滑块式）─────────────────────────────────────────────────────
   ★ 2026-10-21（用户：*"一部分关于开关的可以做成滑块开关"*）。
   ★★ 里面那枚 <input type=checkbox> **不删除、只隐藏**（opacity 0 + 绝对定位铺满）：
      它仍在焦点链里、仍能被空格键切换、读屏仍念得到 label —— 外观交给轨道与圆点。
      ⚠️ 不能用 display:none 隐藏它，那会让这个开关**键盘按不动、读屏念不到**。 */
.pl-settings__switch {
  position: relative;
  display: inline-flex; align-items: center; flex: none;
  width: 40px; height: 24px; cursor: pointer;
}
.pl-settings__switch input {
  position: absolute; inset: 0; width: 100%; height: 100%;
  margin: 0; opacity: 0; cursor: pointer; z-index: 1;
}
.pl-settings__switch-track {
  display: block; box-sizing: border-box;
  width: 40px; height: 24px; padding: 2px;
  border-radius: 999px;
  background: color-mix(in srgb, currentColor 14%, transparent);
  border: 1px solid var(--dsw-alias-border-l2);
  transition: background-color .16s, border-color .16s;
}
.pl-settings__switch-knob {
  display: block; width: 18px; height: 18px; border-radius: 999px;
  /* ★ 2026-10-22：手柄用**固定白**，不用主题变量 —— 与滑块圆点同一条理由：
     深色主题下 「--dsw-alias-bg-*」 也变深 ⇒ 手柄与轨道糊成一团，看着就是个空椭圆。
     ★ 同时补一层细描边与投影：白手柄落在浅灰轨道上，没有描边会"边界不清"。 */
  background: #fff;
  border: 1px solid color-mix(in srgb, currentColor 22%, transparent);
  box-shadow: 0 1px 2px #0003;
  transition: transform .16s;
}
.pl-settings__switch--on .pl-settings__switch-track {
  background: color-mix(in srgb, currentColor 34%, transparent);
  border-color: color-mix(in srgb, currentColor 42%, transparent);
}
.pl-settings__switch--on .pl-settings__switch-knob { transform: translateX(16px); }
.pl-settings__switch input:focus-visible + .pl-settings__switch-track {
  outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px;
}
.pl-settings__switch input:disabled { cursor: not-allowed; }
.pl-settings__switch input:disabled + .pl-settings__switch-track { opacity: .45; }

/* ── 数值：拉条 + 精确输入 ─────────────────────────────────────────────
   ★ 2026-10-21（用户：*"关于数值的也可以做成拉条数值，而不是手填"*）。
   ★ 拉条给"快"，右边小框给"准" —— 有些值必须能精确到小数/个位（见 NumberRow 注释）。 */
.pl-settings__ctl-wrap--num {
  /* ★★★★★ 2026-10-22（用户第二次调这一处，原话）：
     *"滑快有必要给这么大空间吗？让他占据一小行，然后和数字框留相同的宽度就行了，
       数字放在它右边，这样子会好看很多。如果是题目更短的话，甚至可以让题目块和数字在同一行，
       保持相同的宽度。"*
     ⇒ 三件事：
       ① **滑块不再抢宽度**：原来 「flex: 1 1 140px; max-width: 260px」 会撑满整行右侧，
          看着像根晾衣杆。现在它与数字框**同宽**（同一个变量 「--pl-num-w」），
          整簇是**固定小宽度** ⇒ 所有数值行右边缘齐平，视觉上成一列。
       ② 数字框永远在滑块**右边**（DOM 顺序本来就是滑块 → 数字，这里只保证不换行）。
       ③ 行本身已经是「标签左 / 控件右 + 「align-items:center」」⇒ 标签短时天然同一行。
     ★ 为什么用变量而不是两处各写一个数：**"同宽"这件事只能有一个真源**。
       写两遍 「112px」 的话，以后改一处就不同宽了，而且不会有任何断言会红。 */
  --pl-num-w: 72px;
  display: flex; align-items: center; gap: 8px; min-width: 0;
  flex: none; flex-wrap: nowrap; justify-content: flex-end;
}
.pl-settings__range-input {
  /* ★★★★★ 2026-10-22（用户当场抓到：「那堆滑块怎么全部做成椭圆形了」）：
     我把「轨道那条线」画在了 <input> **自己的背景**上（height:4px + radius:999px）。
     这在真机里是**脆的**：宿主只要对 input 设了 height / min-height / padding 中任意一项，
     那个盒子就会被撑高，而 「border-radius:999px」 会把**任何**高度的盒子画成椭圆/stadium
     ⇒ 于是"滑块"变成一堆椭圆。
     ★★ 我在隔离环境量过：单独渲染时它是 260×4 的一条细线（看起来是对的）；
        所以这**不是"我的 CSS 写错了"，是"它依赖了一个不该依赖的默认值"**。
     ⇒ 正解：**线条交给伪元素画**（「::-webkit-slider-runnable-track」），
       「<input>」 自己只当一个高度正常、背景透明的点击区。
       ★ 宿主改 input 的高度也**伤不到轨道** —— 那是另一套渲染盒子。
     ⚠️ 别退回"给 input 设 height + radius"那种写法，它只在没被覆盖时对。 */
  /* ★ 2026-10-22：宽度与数字框**同一个变量** ⇒ 恒等宽，且不再随容器伸缩。 */
  flex: 0 0 var(--pl-num-w);
  width: var(--pl-num-w); min-width: 0; max-width: var(--pl-num-w);
  height: 24px;
  margin: 0; padding: 0;
  background: transparent; border: 0; border-radius: 0;
  cursor: pointer;
  -webkit-appearance: none; appearance: none;
}
/* Chromium / Edge / Safari：轨道 = 那条 4px 的线 */
.pl-settings__range-input::-webkit-slider-runnable-track {
  height: 4px;
  border: 0;
  border-radius: 999px;
  background: color-mix(in srgb, currentColor 18%, transparent);
}
/* 圆点：白底 + 细描边。★ 用固定白而不是主题变量 —— 开关/滑块的手柄在任何主题下都是白的，
   而 「--dsw-alias-bg-*」 在深色主题下会变成深色 ⇒ 手柄与轨道糊在一起（那是"看不见"，比"丑"更糟）。 */
.pl-settings__range-input::-webkit-slider-thumb {
  -webkit-appearance: none; appearance: none;
  width: 14px; height: 14px;
  margin-top: -5px; /* (14 - 4) / 2 的一半 ⇒ 让圆点垂直居中在 4px 轨道上 */
  border-radius: 999px;
  background: #fff;
  border: 1px solid color-mix(in srgb, currentColor 45%, transparent);
  box-shadow: 0 1px 3px #0003;
  cursor: pointer;
}
/* Firefox：它不认 -webkit-slider-runnable-track，必须单独给 */
.pl-settings__range-input::-moz-range-track {
  height: 4px; border: 0; border-radius: 999px;
  background: color-mix(in srgb, currentColor 18%, transparent);
}
.pl-settings__range-input::-moz-range-thumb {
  width: 14px; height: 14px; border-radius: 999px;
  background: #fff;
  border: 1px solid color-mix(in srgb, currentColor 45%, transparent);
  box-shadow: 0 1px 3px #0003;
  cursor: pointer;
}
.pl-settings__range-input:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 4px;
}
.pl-settings__range-input:disabled { opacity: .45; cursor: not-allowed; }
.pl-settings__num-box {
  display: inline-flex; align-items: center; gap: 4px; flex: none;
}
.pl-settings__unit {
  /* ★ 2026-10-22：单位文字的宽度不同（「%」「行」「字符」）会把数字框的**右边缘**推得参差不齐 ——
     实测三行分别是 671.8 / 670.5 / 659，看着就是没对齐。
     ⇒ 给单位一个固定的最小宽度并左对齐 ⇒ 整列数字框右边缘齐平。
     ⚠️ 不要改回 auto 宽度：那样"对齐"只取决于这一页恰好有哪些单位，换一页又歪。 */
  display: inline-block;
  box-sizing: border-box;
  min-width: 2.6em;
  text-align: left;
  font-size: 13px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
  white-space: nowrap;
}

/* ── 按钮变体：主操作 / 危险操作 ─────────────────────────────────────── */
.pl-settings__btn--primary {
  background: color-mix(in srgb, currentColor 10%, transparent);
  border-color: color-mix(in srgb, currentColor 32%, transparent);
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}
.pl-settings__btn--primary:hover:not(:disabled) {
  background: color-mix(in srgb, currentColor 15%, transparent);
}
.pl-settings__btn--danger {
  color: #b3261e;
  border-color: color-mix(in srgb, #b3261e 38%, transparent);
}
.pl-settings__btn--danger:hover:not(:disabled) {
  background: color-mix(in srgb, #b3261e 9%, transparent);
}
.pl-settings__btn:disabled { opacity: .5; cursor: not-allowed; }

/* ── 扩展记忆页（1.5.0）───────────────────────────────────────────────
   ★ 结构与设置页一致：卡片 + 分隔线，不做成表格式。
   ⚠️ 不用任何硬编码前景色（深色主题下会翻车 —— 本项目踩过）。 */
.pl-ext { display: flex; flex-direction: column; gap: 12px; }
.pl-ext__top {
  display: flex; align-items: flex-end; gap: 10px; flex-wrap: wrap;
  justify-content: space-between;
}
.pl-ext__pick { display: inline-flex; flex-direction: column; gap: 4px; font-size: 13px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.pl-ext__pick select,
.pl-ext__input {
  font: inherit; font-size: 14px; line-height: 20px;
  min-height: 30px; padding: 4px 8px;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px;
  min-width: 180px;
}
.pl-ext__input { flex: 1 1 220px; min-width: 0; }
.pl-ext__card {
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 12px;
  padding: 2px 16px;
}
.pl-ext__card-head {
  display: flex; align-items: baseline; justify-content: space-between; gap: 10px;
  padding: 12px 0 8px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
}
.pl-ext__card-title { font-size: 14.5px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.pl-ext__card-hint { font-size: 13px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.pl-ext__card-body { display: flex; flex-direction: column; gap: 10px; padding: 12px 0; }
.pl-ext__field { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.pl-ext__flabel {
  flex: none; min-width: 96px; font-size: 14px;
  color: var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary));
}
.pl-ext__modehint {
  font-size: 13px; line-height: 19px;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
  padding-left: 106px;
}
.pl-ext__form-actions { display: flex; justify-content: flex-end; padding-top: 2px; }
.pl-ext__list { display: flex; flex-direction: column; }
.pl-ext__item {
  display: flex; align-items: flex-start; gap: 12px; justify-content: space-between;
  padding: 10px 0; flex-wrap: wrap;
}
.pl-ext__item + .pl-ext__item { border-top: 1px solid var(--dsw-alias-border-l2); }
.pl-ext__item-main { display: flex; flex-direction: column; gap: 3px; flex: 1 1 260px; min-width: 0; }
.pl-ext__item-name { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 14.5px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.pl-ext__badge {
  padding: 0 6px; border-radius: 999px;
  font-size: 12px; font-weight: 500; line-height: 18px;
  background: color-mix(in srgb, currentColor 9%, transparent);
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
}
.pl-ext__badge--on { background: color-mix(in srgb, currentColor 18%, transparent); color: var(--dsw-alias-label-primary); }
.pl-ext__item-desc { font-size: 13.5px; line-height: 20px; color: var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary)); }
.pl-ext__item-usage {
  font-size: 12.5px; line-height: 18px; word-break: break-all;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
}
.pl-ext__item-actions { display: flex; align-items: center; gap: 8px; flex: none; }
.pl-ext__confirm {
  display: flex; flex-direction: column; gap: 8px;
  padding: 10px 12px; border-radius: 10px;
  border: 1px solid color-mix(in srgb, #b3261e 40%, transparent);
  background: color-mix(in srgb, #b3261e 6%, transparent);
}
.pl-ext__confirm-text { font-size: 14px; line-height: 21px; color: var(--dsw-alias-label-primary); }
.pl-ext__confirm-actions { display: flex; justify-content: flex-end; gap: 8px; }

/* ── ② 中部：**不是**滚动容器，只是内容的自然容器 ────────────────────────
   ★★★★ 2026-10-20（用户报「完全无法上下滑动，只能看到最顶上」）：
     这里原来是 「flex:1 1 auto; min-height:0; overflow-y:auto」 —— 那套写法**只有在
     「.pl-settings」 自己能拿到确定高度时才成立**。而官方是把它塞进
     「.wCInkW_options{flex:1; min-height:0; overflow-y:auto}」 里的，那一层**只给剩余高度、
     不给确定高度** ⇒ 我们的 「height:100%」 退化成 auto ⇒ 中段高度塌成内容高度的一部分，
     「overflow-y:auto」 一次都不会触发 ⇒ **整页只有最上面可见，滚不动**。
   ⇒ 正解：**滚动交给官方的 「_options」**（它天生就是滚动的）。
     本层退回普通容器：不设 flex 拉伸、不设 overflow、不设高度。
   ★ 同样去掉的还有 「.pl-settings__tabs」 的 「flex:none」 依赖 —— 没有 flex 父级就无所谓了，
     留着也无害，但不要再在注释里写"固定一段"这种只对旧结构成立的承诺。 */
.pl-settings__scroll {
  display: flex; flex-direction: column; gap: 14px;
  padding: 14px 2px 18px;
}
.pl-settings__intro {
  max-width: 720px; padding: 10px 12px;
  font-size: 14px; line-height: 21px;
  color: var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary));
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px;
}

/* ── 分组：一组一张卡 ──────────────────────────────────────────────────
   卡内有若干行，行与行之间用 1px 分隔线，而不是让每一行各带一圈边框。
   这是与旧版最直观的差别：旧版 42 项 = 42 块并级卡片。 */
.pl-settings__card {
  display: flex; flex-direction: column;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
}
.pl-settings__card-head {
  display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap;
  padding: 11px 14px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.pl-settings__card-title {
  font-size: 14.5px; font-weight: 600; line-height: 22px;
  color: var(--dsw-alias-label-primary);
}
.pl-settings__card-hint {
  font-size: 13px; line-height: 19px;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary)));
}
.pl-settings__card-body { display: flex; flex-direction: column; }

/* ── 行 ────────────────────────────────────────────────────────────────
   min-height 而非固定高：说明展开时自然长高。
   窄容器下 flex-wrap 让控件落到下一行，不会把标签挤成一列单字。 */
.pl-settings__row {
  display: flex; flex-wrap: wrap; align-items: center;
  justify-content: space-between; gap: 8px 14px;
  min-height: 34px; box-sizing: border-box;
  padding: 10px 14px;
  color: var(--dsw-alias-label-primary);
}
/* 行间分隔线：只在相邻行之间，首行前与末行后都不画。 */
.pl-settings__row + .pl-settings__row,
.pl-settings__row--stack + .pl-settings__row {
  border-top: 1px solid var(--dsw-alias-border-l2);
}
.pl-settings__row--stack { flex-direction: column; align-items: stretch; }
/* 关键规则项：左侧一道品牌色描边。去掉 markdown 标记后，
   这是「表达重点」的主要手段（用户明确要求面板纯文本）。 */
.pl-settings__row--emphasis { border-left: 3px solid var(--dsw-alias-brand-primary); }
.pl-settings__row--stack.pl-settings__row--emphasis { border-left: 3px solid var(--dsw-alias-brand-primary); }

/* ★★★★ 2026-10-20（用户截图：\"上面一大片空白\"）：
   「.pl-settings__main { flex: 1 1 240px }」 —— 这个 「240px」 是 **flex-basis**，
   它的方向**跟着父级的 flex-direction 变**：
     · 横向行（父级 row）  ⇒ 240px 是**宽度**，本意如此，没问题；
     · **stack 行（父级 column）⇒ 240px 变成高度** ⇒ 整行被撑到 240px 高，
       而里面只有标签+hint 那两三行文字（约 60~80px）⇒ **底下空出一大块**。
   用户截图里那块空白正是它：一行文字顶到最上面，下面 150 多像素全空。
   ⇒ 正解：**在 stack 行里把 basis 归零、让它按内容高**。
     不能在 「.pl-settings__main」 上直接把 240px 改小 —— 横向行需要它做\"最小宽度\"。 */
.pl-settings__main { flex: 1 1 200px; min-width: 0; display: flex; flex-direction: column; gap: 3px; }

/* 标签与固定宽控件同排，说明独占下一行。水位与日志等堆叠行保留 flex。 */
.pl-settings__row:not(.pl-settings__row--stack) {
  --pl-ctl-w: 192px;
  display: grid;
  grid-template-columns: minmax(0, 1fr) var(--pl-ctl-w);
  align-items: center;
  column-gap: 12px; row-gap: 2px;
}
/* ★★★★★ 2026-10-22（用户："你在浏览器那里打开的面板很整齐，但是一放到我们的设置面板这里就乱了"）：
   这一版**不再依赖 display:contents**（那个技巧只要被宿主任何一条样式碰到就会失效，
   一失效就退化成"标签 / 控件 / 说明全堆成竖条"—— 正是用户看到的样子）。
   现在 grid 的三个部分都是行的**直接子元素**，结构上没什么可被打坏的。 */
.pl-settings__row:not(.pl-settings__row--stack) > .pl-settings__label-line {
  grid-column: 1; grid-row: 1;
}
.pl-settings__row:not(.pl-settings__row--stack) > .pl-settings__ctl {
  grid-column: 2; grid-row: 1;
  /* 控件一律靠右贴着固定列的右边缘 ⇒ 右边缘齐平；左边缘由列宽保证。 */
  justify-content: flex-end;
  min-width: 0;
}
.pl-settings__row:not(.pl-settings__row--stack) > .pl-settings__hint {
  grid-column: 1 / -1; grid-row: 2;
}
.pl-settings__row:not(.pl-settings__row--stack) > .pl-settings__scope-warn {
  grid-column: 1 / -1; grid-row: 3;
}
/* ★ stack 行（column 方向）里，弹性和基准都不能按宽度算 —— 一律按内容。 */
.pl-settings__row--stack > .pl-settings__main { flex: 0 1 auto; }
.pl-settings__label-line { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.pl-settings__label {
  font-size: 14.5px; font-weight: 500; line-height: 22px;
  color: var(--dsw-alias-label-primary);
}
/* hint 折叠：超过两行省略，展开后完整显示。 */
.pl-settings__hint {
  font-size: 13px; line-height: 19px;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary)));
}
.pl-settings__hint-text {
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2;
  overflow: hidden;
}
.pl-settings__hint--open .pl-settings__hint-text {
  display: block; -webkit-line-clamp: unset; overflow: visible;
}
.pl-settings__hint-more {
  display: inline-flex; align-items: center; gap: 3px;
  margin-top: 2px; padding: 0; border: 0; background: none;
  font: inherit; font-size: 13px; line-height: 19px; cursor: pointer;
  color: var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary));
}
/* 展开箭头用 CSS 边框画，不引图标资源。 */
.pl-settings__hint-more::after {
  content: ""; width: 5px; height: 5px; margin-top: -2px;
  border: solid currentColor; border-width: 0 1.5px 1.5px 0;
  transform: rotate(45deg); transition: transform .15s;
}
.pl-settings__hint--open .pl-settings__hint-more::after { margin-top: 2px; transform: rotate(-135deg); }
.pl-settings__hint-more:hover { color: var(--dsw-alias-label-primary); }
.pl-settings__hint-more:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; border-radius: 3px;
}

/* 「清单优先」徽标：中性胶囊，不抢主标签。
   注意：它是否出现由 settingPrecedence 动态决定，静态文案不许断言作用域。 */
.pl-settings__tag {
  flex: none; padding: 0 6px; border-radius: 999px;
  font-size: 11.5px; font-weight: 500; line-height: 18px;
  background: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-2));
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary)));
  border: 1px solid var(--dsw-alias-border-l2);
}
.pl-settings__scope-warn {
  margin-top: 4px; padding: 6px 10px; border-radius: 8px;
  font-size: 13px; line-height: 19px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary));
  border-left: 3px solid var(--dsw-alias-state-warn-primary);
}

/* ── 控件 ────────────────────────────────────────────────────────────── */
.pl-settings__ctl { flex: 0 0 auto; display: flex; align-items: center; gap: 8px; }
.pl-settings__ctl-wrap { display: flex; flex-direction: column; align-items: flex-end; gap: 3px; }
.pl-settings__range {
  font-size: 12px; line-height: 17px; white-space: nowrap;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary)));
  font-variant-numeric: tabular-nums;
}
.pl-settings__levels { display: flex; flex-wrap: wrap; gap: 12px; padding-top: 2px; }
.pl-settings__lvl {
  display: flex; align-items: center; gap: 6px;
  font-size: 13.5px; line-height: 20px; color: var(--dsw-alias-label-primary);
}
.pl-settings__num {
  /* ★ 2026-10-22：与滑块**同一个宽度变量**（见 「__ctl-wrap--num」 的注释）。
     变量没定义时（例如别处单独用到这个类）退回 72px，不会变成一个怪异宽度。 */
  width: var(--pl-num-w, 72px); box-sizing: border-box; padding: 5px 9px;
  font: inherit; font-size: 14px; border-radius: 8px;
  background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary);
  border: 1px solid var(--dsw-alias-border-l2);
  /* ★★★ 2026-10-22（截图里「60000」被截成「6000(」）：
     number 输入框右侧那对**上下箭头**要占掉约 14px，而这里框只有 72px 宽
     ⇒ 文字区只剩 ~38px，六位数放不下。
     ⇒ 去掉箭头（值仍可键盘输入、也可用左边拉条调）。
     ⚠️ 不是把框加宽 —— 用户要的是"收窄"，加宽等于把刚解决的问题又还回去。
     ⚠️ 只去掉**数字框**的箭头；别动其它 input。 */
  -moz-appearance: textfield;
  appearance: textfield;
}
.pl-settings__num::-webkit-outer-spin-button,
.pl-settings__num::-webkit-inner-spin-button {
  -webkit-appearance: none;
  appearance: none;
  margin: 0;
}
.pl-settings__num:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 0;
  border-color: transparent;
}
.pl-settings__num:disabled { opacity: .55; cursor: not-allowed; }
.pl-settings__num--wide { width: 176px; }

/* ★★★ 2026-10-22（用户报「那堆滑块怎么全部做成椭圆形了」，顺着量出来的同型问题）：
   面板里的输入控件**必须压得住宿主对「input」的通用样式**。
   ★ 实测（截图存证）：给宿主加一条 「input{border-radius:999px;height:32px}」，
     「70」「300」两个数字框当场变成椭圆 —— 原因是我原来只写单类选择器（特异性 0,1,0），
     而宿主只要写「.某个容器 input」就比它高，**谁赢取决于加载顺序**，那不是设计。
   ⇒ 用「.pl-settings .pl-settings__num」把特异性抬到 0,2,0，在**不动用 !important**
     的前提下稳压一层容器选择器。
   ⚠️ 宿主若用了 「!important」，面板应当**认输并显形**，不要反过来也堆 !important ——
     两边都 !important 只会变成"谁写得多谁赢"的军备竞赛，而且下一个改的人看不懂。
   ⚠️ 同理：滑块那条线**不再画在 input 自己身上**（那会被 height 撑成椭圆），
     改画在 「::-webkit-slider-runnable-track」 上 —— 见上面的 「__range-input」 注释。 */
.pl-settings .pl-settings__num { border-radius: 8px; padding-inline: 4px; }
.pl-settings .pl-settings__range-input { border-radius: 0; background: transparent; }
.pl-settings .pl-settings__switch input { border-radius: 0; }

/* 核选框 / 单选框：跟随主题强调色，不写死颜色。 */
.pl-settings__row input[type="checkbox"]:not(.pl-settings__switch input),
.pl-settings__row input[type="radio"],
.pl-settings__lvl input[type="checkbox"] {
  flex: none; width: 15px; height: 15px; margin: 0;
  accent-color: var(--dsw-alias-brand-primary); cursor: pointer;
}
.pl-settings__row input:disabled,
.pl-settings__lvl input:disabled { cursor: not-allowed; opacity: .55; }

/* 二选一：把两个选项的取舍都摆在眼前，不用下拉框折叠。 */
.pl-settings__choices { display: flex; flex-direction: column; gap: 6px; width: 100%; padding-top: 2px; }
.pl-settings__choice {
  display: flex; gap: 9px; align-items: flex-start; cursor: pointer;
  padding: 9px 11px; border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  transition: border-color .15s, background-color .15s;
}
.pl-settings__choice:hover { border-color: var(--dsw-alias-label-secondary, var(--dsw-alias-border-l1)); }
.pl-settings__choice--on {
  border-color: var(--dsw-alias-brand-primary);
  background: var(--dsw-alias-bg-layer-2);
}
.pl-settings__choice input { margin-top: 3px; }
.pl-settings__choice-body { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.pl-settings__choice-label { font-size: 14px; line-height: 21px; color: var(--dsw-alias-label-primary); }
.pl-settings__choice-hint {
  font-size: 13px; line-height: 19px;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary)));
}

/* ── ③ 底部：固定操作栏（flex 的固定一段，不 sticky，不铺底色）──────────
   旧写法给 bg-base，在深色主题下是一条黑带，整排按键像浮在黑布上
   （2026-10-18 用户原话：「为什么要用黑色的底布来作为这个按钮的衬托」）。
   三段式下内容不重叠，本就不需要遮挡，因此只留一条分隔线。 */
.pl-settings__bar {
  flex: none; display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
  padding: 12px 2px 2px;
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.pl-settings__bar-msg { flex: none; padding: 0 2px 8px; font-size: 13.5px; line-height: 20px; }
/* 推送按钮推到最右端，与左侧三键在视觉上分开（它原来挤在同一行，像浮窗）。 */
.pl-settings__btn--push { margin-left: auto; }

.pl-settings__btn {
  display: inline-flex; align-items: center; justify-content: center;
  min-height: 32px; padding: 6px 16px;
  font: inherit; font-size: 14px; font-weight: 500; cursor: pointer;
  border-radius: 8px;
  /* ★★★★ 2026-10-20（用户：*"它不要用黑色来显示底部，应该依旧保持浅色，然后稍微深一点点"*）：
     原来 「background: brand-primary」 —— 本机浅色主题下那是**近黑 #0f1115**，
     于是"保存"变成一块黑砖，正是用户反复说的那种别扭。
     ⇒ 主按钮也换成**浅色底 + 稍微深一档**（17% currentColor，比标签选中态 11% 再深），
       文字用 label-primary，**不再有 #ffffff 硬编码**（深色主题下它本来就会翻车）。 */
  background: color-mix(in srgb, currentColor 17%, transparent);
  color: var(--dsw-alias-label-primary);
  border: 1px solid color-mix(in srgb, currentColor 30%, transparent);
  transition: opacity .15s, border-color .15s, background-color .15s;
}
.pl-settings__btn:hover:not(:disabled) {
  background: color-mix(in srgb, currentColor 23%, transparent);
}
.pl-settings__btn:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px;
}
.pl-settings__btn:disabled { opacity: .45; cursor: not-allowed; }
.pl-settings__btn--ghost {
  background: transparent; color: var(--dsw-alias-label-primary);
  border: 1px solid var(--dsw-alias-border-l2);
}
.pl-settings__btn--ghost:hover:not(:disabled) {
  opacity: 1; border-color: var(--dsw-alias-label-secondary, var(--dsw-alias-border-l1));
}

.pl-settings__msg { font-size: 13.5px; line-height: 20px; }
.pl-settings__msg--ok { color: var(--dsw-alias-state-success-primary); }
.pl-settings__msg--err { color: var(--dsw-alias-state-error-primary); }
.pl-settings__msg--warn { color: var(--dsw-alias-state-warn-primary); }
/* 中性提示块：画了背景，因此必须同时显式指定 color。 */
.pl-settings__note {
  padding: 10px 12px; border-radius: 10px;
  font-size: 13.5px; line-height: 20px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary));
  border: 1px solid var(--dsw-alias-border-l1);
}
.pl-settings__mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }

/* ── 响应式：按容器宽度，不按视口宽度 ────────────────────────────────
   面板宽度由设置侧栏决定，与浏览器窗口不是一回事。
   ★★★★★ 2026-10-22（用户截图：滑块独占一行、数字框又掉到下一行）：
     原来这里写着
       「.pl-settings__main { flex: 1 1 100% }」 + 「.pl-settings__ctl { flex: 1 1 100% }」
     ⇒ 只要侧栏窄于 560px（**设置侧栏几乎总是窄于 560px**）就会命中，
       于是「标签+说明」吃满一行、控件被挤到下一行、数字框再掉一行 —— 用户看到的三层堆叠。
     ★ 这不是"响应式写错了"，是**断点选错了**：560px 对设置侧栏来说不是"窄"，是常态。
     ⇒ 改法：**控件永不换行**，只按宽度收缩滑块；真正的堆叠留到 360px 以下（那时确实放不下）。
       ★ 收缩滑块只需改 「--pl-num-w」 一个变量 —— 滑块与数字框都从它取值（见上面的注释）。 */
@container (max-width: 640px) {
  .pl-settings__ctl-wrap--num { --pl-num-w: 64px; }
  .pl-settings__row:not(.pl-settings__row--stack) { --pl-ctl-w: 176px; }
}
@container (max-width: 460px) {
  .pl-settings__tabs { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .pl-settings__ctl-wrap--num { --pl-num-w: 62px; }
  .pl-settings__row:not(.pl-settings__row--stack) { --pl-ctl-w: 170px; }
  .pl-settings__row { gap: 6px 10px; padding: 9px 11px; }
}
@container (max-width: 360px) {
  /* 真放不下了才堆叠。★ 到这一档才允许控件独占一行。 */
  /* 只在极窄容器撤销 Row 的内联双列，其余宽度保留原有宿主防覆盖布局。 */
  .pl-settings__row:not(.pl-settings__row--stack) { display: flex !important; flex-direction: column; align-items: stretch !important; }
  .pl-settings__main { flex: 1 1 100%; }
  .pl-settings__ctl { flex: 1 1 100%; justify-content: flex-start; }
  .pl-settings__ctl-wrap { align-items: flex-start; }
  .pl-settings__row { padding: 10px 11px; }
  .pl-settings__card-head { padding: 10px 11px; }
  .pl-settings__tab { padding: 5px 9px; }
  .pl-settings__btn { padding: 6px 12px; }
}
`;

    function installCss(ctx) {
      return ctx.effect(() => {
        if (typeof document === "undefined") return () => {};
        if (document.querySelector('style[data-plugin-css="' + CSS_ID + '"]') !== null) return () => {};
        const tag = document.createElement("style");
        tag.dataset.plugin = PLUGIN_ID;
        tag.dataset.pluginCss = CSS_ID;
        tag.textContent = CSS;
        document.head.appendChild(tag);
        return () => {
          tag.remove();
        };
      }, PLUGIN_ID + ": styles");
    }

    // ───────────────────────────────────────────────────────────────────────
    // 面板
    // ───────────────────────────────────────────────────────────────────────

    /**
     * ★★★★★ 2026-10-18（D256，用户拍板）：**长说明折叠成一句**（"精简里面的说明"）。
     *
     * ★ 判据（纯函数，自检可钉死）：给定一条 hint，返回「首句」。
     *   · 短于 `HINT_FOLD_CHARS` ⇒ 原样返回（`folded === text`，界面不显示展开按钮）
     *   · 长于它 ⇒ 截到**第一个句末标点**（。！？）之后；找不到就截到该长度并加省略号
     * ★ 为什么按"首句"而不是"前 N 字"：首句通常是**这个开关干什么**，
     *   而后面才是实测数据与边界 —— 那正是可以收起的那部分。
     * ★ 首句本身就超长时（某些 hint 一句话就很长）仍要截，否则折叠等于没折。
     */
    const HINT_FOLD_CHARS = 60;

    function firstSentence(text) {
      const s = typeof text === "string" ? text : "";
      if (s.length <= HINT_FOLD_CHARS) return s;

      // ★★★ 三条判据按顺序试，**每一条的结果都必须严格短于原文**才算数。
      //   （这是探针连抓两次才立起来的硬约束 —— 见下方注释里的两次真缺陷。）
      const shorter = (v) => typeof v === "string" && v.length < s.length;

      const tail = s.slice(HINT_FOLD_CHARS);

      // ① 优先：阈值之后的第一个句末标点（读起来最自然）
      const m = /[。！？]/.exec(tail);
      if (m !== null) {
        const cand = s.slice(0, HINT_FOLD_CHARS + m.index + 1);
        if (shorter(cand)) return cand;
      }

      // ② 次选：更弱的断句符（分号 / 破折号 / 箭头 / 空白）
      //
      //   ★★★ 探针抓到的真缺陷之一：只找句号时，有 11 条 hint 在 60 字之后
      //     整段没有句号（它们是"逗号+分号"的长句）⇒ 折叠完全没生效（61→61、63→63…）。
      //     那些恰恰最该收起。加这一级之后才真能折。
      const weak = /[；;—–⇒\s]/.exec(tail);
      if (weak !== null) {
        const cand = s.slice(0, HINT_FOLD_CHARS + weak.index);
        if (shorter(cand)) return cand;
      }

      // ③ 兜底：硬截 + 省略号，并且**必须比原文短**。
      //
      //   ★★★ 探针抓到的真缺陷之二（比第一条更隐蔽）：
      //     兜底原写 `slice(0, HINT_FOLD_CHARS) + "…"` ⇒ 长度 = 61。
      //     而有些 hint 原文就**恰好 61 字**（第 61 字是句号）⇒ 61 === 61
      //     ⇒ 「一个字都没变短」，折叠等于没做。
      //     ⇒ 只有当强/弱分隔给出**严格更短**的结果时才用它们，否则一路截到 60 以内。
      const cut = Math.min(HINT_FOLD_CHARS - 1, s.length - 1);
      return s.slice(0, Math.max(1, cut)) + "…";
    }

    /** 长说明 → 两行截断、可展开。短说明原样显示，不出现无意义的展开入口。 */
    function Hint(props) {
      const text = typeof props.text === "string" ? props.text : "";
      const [open, setOpen] = useState(false);
      if (text === "") return null;
      // ★ 2026-10-22：接受 `style` —— 由 Row 传**内联定位**（grid-column / grid-row）。
      //   内联是唯一不会被宿主样式表打败的定位方式（见 Row 的注释）。
      //   ⚠️ 这里只透传 `style`，不合并别的属性：Hint 的装饰仍然全在 CSS 里。
      const st = props.style;
      // 短说明没有展开按钮，窄栏换行时也必须完整可见。
      if (text.length <= HINT_FOLD_CHARS) {
        return h(
          "div",
          { className: "pl-settings__hint pl-settings__hint--open", style: st },
          h("span", { className: "pl-settings__hint-text" }, text)
        );
      }
      return h(
        "div",
        { className: "pl-settings__hint" + (open ? " pl-settings__hint--open" : ""), style: st },
        h("span", { className: "pl-settings__hint-text" }, text),
        h(
          "button",
          {
            className: "pl-settings__hint-more",
            type: "button",
            "aria-expanded": open,
            onClick: () => setOpen(!open),
          },
          open ? "收起" : "展开"
        )
      );
    }

    /** 「清单优先」徽标：是否出现由 settingPrecedence 的**实时生效值**决定。 */
    function ScopeTag(props) {
      if (props.scopeNote !== "project-first" || props.projectFirst !== true) return null;
      return h("span", { className: "pl-settings__tag" }, "清单优先");
    }

    /** 作用域说明块：同样只在「以项目清单为准」时成立。 */
    function ScopeNote(props) {
      if (props.scopeNote !== "project-first" || props.projectFirst !== true) return null;
      return h(
        "div",
        { className: "pl-settings__scope-warn", style: props.style },
        "项目清单未指定本项时，才使用这里的面板值。"
      );
    }

    /**
     * 一行设置项：左侧「标签 + 说明」，右侧控件。
     *
     * ★ 相邻行之间的分隔线由 CSS 的 `.row + .row` 提供，行自身不画边框 ——
     *   这样一组 42 项只会出现一张卡片的轮廓，而不是 42 圈并级边框。
     *
     * ★★★★★ 2026-10-22（用户真机截图：**标签 / 滑块 / 数字框 / 说明 仍然是四层**）：
     *   **CSS 方案在真实宿主 DOM 里被打败了 —— 这一轮换成内联 style。**
     *
     *   前两轮我一直在改 `.pl-settings__*` 这些**类选择器**（grid 两列、`display:contents`、
     *   容器查询断点、固定列宽…）。隔离页里量着都对，用户那边一放就是竖条。原因很简单：
     *   **类选择器永远会输给宿主的任何一条更具体的规则**，而宿主对 `div` / `label` / `input`
     *   可能还有全局规则，甚至我们不知道它给侧栏容器设了什么。
     *   ⇒ ★★★ 正解：**结构布局写在 `style` 上（内联）。**
     *     内联的唯一对手是样式表里的 `!important`（宿主极少对这类结构属性用），
     *     它**不吃选择器特异性、不吃样式表解析失败、不吃加载顺序**。
     *   ⇒ 判据（本轮学到的）：**「对齐」若只靠样式表，就一定会被环境改写；
     *     想让它成为结构保证，就得写在结构本身上。**
     *
     *   ★ 但**响应式仍然要保留**：所以内联的**值**用 `var(--pl-ctl-w, 192px)` 这种形式 ——
     *     属性由内联锁死，**取值**仍可由容器查询改（两条路互不打架）。
     *     ★ 这也顺带解决了"窄屏下该收窄"的诉求：断点只需改变量，不必改 JS。
     *
     *   ⚠️ **装饰（圆角 / 颜色 / 分隔线 / 开关外观）故意仍留在 CSS** ——
     *     那部分被宿主覆盖只是"不好看"，不会让布局塌成竖条。
     *     **结构与装饰分开承受风险**，这是这次修复的核心取舍。
     */
    function Row(props) {
      const cls =
        "pl-settings__row" +
        (props.stack === true ? " pl-settings__row--stack" : "") +
        (props.emphasis === true ? " pl-settings__row--emphasis" : "");
      const stack = props.stack === true;

      // ★ 行容器：普通行 = 两列 grid（标签左 / 控件右，说明独占第二行）；
      //   stack 行 = 竖向 flex（选择项 / 多行控件本来就该上下排）。
      const rowStyle = stack
        ? {
            display: "flex",
            flexDirection: "column",
            alignItems: "stretch",
            justifyContent: "flex-start",
            flexWrap: "nowrap",
            gap: "6px",
            minWidth: 0,
            boxSizing: "border-box",
          }
        : {
            display: "grid",
            // ★ 属性内联锁死；**宽度值走变量** ⇒ 容器查询仍能把它改窄。
            gridTemplateColumns: "minmax(0, 1fr) var(--pl-ctl-w, 192px)",
            columnGap: "12px",
            rowGap: "3px",
            alignItems: "center",
            justifyContent: "normal",
            minWidth: 0,
            boxSizing: "border-box",
          };

      const labelStyle = {
        display: "flex",
        alignItems: "center",
        flexWrap: "wrap",
        gap: "6px",
        minWidth: 0,
        ...(stack ? {} : { gridColumn: "1", gridRow: "1" }),
      };

      const ctlStyle = {
        display: "flex",
        alignItems: "center",
        flexWrap: "nowrap",
        gap: "8px",
        minWidth: 0,
        // 普通行：控件贴着固定列的右边缘 ⇒ 各行右边缘齐平（"对齐"由列宽保证，不靠巧合）。
        ...(stack ? { justifyContent: "flex-start" } : { gridColumn: "2", gridRow: "1", justifyContent: "flex-end" }),
      };

      // 说明与作用域提示：普通行里**横跨两列、各占一整行**（这就是"说明独占一行"的结构保证）。
      const fullRow = stack ? {} : { gridColumn: "1 / -1" };

      return h("div", { className: cls, style: rowStyle }, [
        h(
          "div",
          { key: "l", className: "pl-settings__label-line", style: labelStyle },
          h("span", { key: "t", className: "pl-settings__label" }, props.label),
          h(ScopeTag, { key: "g", scopeNote: props.scopeNote, projectFirst: props.projectFirst })
        ),
        h("div", { key: "c", className: "pl-settings__ctl", style: ctlStyle }, props.children),
        props.hint
          ? h(Hint, {
              key: "h",
              text: props.hint,
              style: { ...fullRow, ...(stack ? {} : { gridRow: "2" }), minWidth: 0 },
            })
          : null,
        h(ScopeNote, {
          key: "s",
          scopeNote: props.scopeNote,
          projectFirst: props.projectFirst,
          style: { ...fullRow, ...(stack ? {} : { gridRow: "3" }), minWidth: 0 },
        }),
      ]);
    }

    /**
     * 布尔行：**滑块开关**（不是裸复选框）。
     *
     * ★ 用户原话（2026-10-21）：*"一部分关于开关的可以做成滑块开关"*
     * ★★ 做法：仍然是 `<input type="checkbox">`（**原生、可键盘操作、可读屏**），
     *   只是外面包一层 `<span class="pl-settings__switch">`，由 CSS 把方块画成轨道 + 圆点。
     *   ⇒ 无障碍语义一个字没变，变的是外观；**不用自己造一个 role="switch" 的 div**
     *     （那样要自己处理空格键、焦点环、禁用态，每个都是一处出错面）。
     */
    function BoolRow(props) {
      const { spec, value, onChange, disabled } = props;
      return h(
        Row,
        {
          label: spec.label,
          hint: spec.hint,
          emphasis: spec.emphasis,
          scopeNote: spec.scopeNote,
          projectFirst: props.projectFirst,
        },
        [
          h(
            "label",
            {
              key: "sw",
              className: "pl-settings__switch" + (value === true ? " pl-settings__switch--on" : ""),
            },
            [
              h("input", {
                key: "c",
                type: "checkbox",
                checked: value === true,
                disabled: disabled === true,
                "aria-label": spec.label,
                onChange: (e) => onChange(e.target.checked),
              }),
              h("span", { key: "t", className: "pl-settings__switch-track", "aria-hidden": "true" }, [
                h("span", { key: "k", className: "pl-settings__switch-knob" }),
              ]),
            ]
          ),
        ]
      );
    }

    /**
     * 数字行：**拉条 + 数字读数**（不再是手填输入框）。
     *
     * ★ 用户原话（2026-10-21）：*"关于数值的也可以做成拉条数值，而不是手填"*
     *
     * ★★★ 但**保留了精确输入**（这是有意的，不是没改干净）：
     *   拉条只能给到 `step` 的整数倍；而这里有些值必须精确
     *   （例：`highFidelityCompactRatio` 是 0.3~0.79、`capsuleMaxChars` 是几千字符）。
     *   纯拉条会让人**无法填到想要的数**，反而更难用。
     *   ⇒ 拉条负责"快"，右侧小数字框负责"准"，两者绑同一个值。
     *
     * ★ `step` 缺失时按范围算一个合理步长（范围 / 50），绝不写死 —— 写死会
     *   让"范围改了但步长没跟"变成又一个分叉点（D138 同型）。
     */
    function NumberRow(props) {
      const { spec, value, onChange, disabled } = props;
      const hasRange = typeof spec.min === "number" && typeof spec.max === "number";
      const step =
        typeof spec.step === "number" && spec.step > 0
          ? spec.step
          : hasRange && spec.max > spec.min
            ? Number(((spec.max - spec.min) / 50).toPrecision(2))
            : 1;
      const num = typeof value === "number" ? value : Number(value);
      const safe = Number.isFinite(num) ? num : spec.min;

      const slider = hasRange
        ? h("input", {
            key: "r",
            className: "pl-settings__range-input",
            type: "range",
            min: spec.min,
            max: spec.max,
            step,
            value: safe,
            disabled: disabled === true,
            "aria-label": spec.label,
            onChange: (e) => onChange(e.target.value),
            // ★ 2026-10-22：宽度内联锁死，**值仍走 `var(--pl-num-w)`** ⇒ 与数字框恒等宽，
            //   且容器查询还能把两者一起收窄。滑块"抢宽度撑成晾衣杆"的结构性原因就此消失。
            style: {
              flex: "0 0 var(--pl-num-w, 72px)",
              width: "var(--pl-num-w, 72px)",
              minWidth: 0,
              maxWidth: "var(--pl-num-w, 72px)",
              margin: 0,
              padding: 0,
              boxSizing: "border-box",
            },
          })
        : null;

      return h(
        Row,
        {
          label: spec.label,
          hint: spec.hint,
          emphasis: spec.emphasis,
          scopeNote: spec.scopeNote,
          projectFirst: props.projectFirst,
        },
        [
          h(
            "div",
            {
              key: "w",
              className: "pl-settings__ctl-wrap pl-settings__ctl-wrap--num",
              // ★★★★★ 2026-10-22（真机截图：滑块与数字框**各掉一行**）：
              //   这一簇的横向排列也改成**内联**。原来靠 `.pl-settings__ctl-wrap--num`
              //   的 `display:flex; flex-wrap:nowrap`，一旦宿主把它当普通块，滑块与数字框
              //   就各自成为块级元素 ⇒ 上下两层。内联之后这个结构不再可被改写。
              //   ⚠️ 宽度的**值**仍取 `var(--pl-num-w, 72px)` ⇒ 容器查询还能收窄。
              style: {
                display: "flex",
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "flex-end",
                flexWrap: "nowrap",
                gap: "8px",
                flex: "none",
                minWidth: 0,
                maxWidth: "100%",
              },
            },
            [
              slider,
              h(
                "div",
                {
                  key: "n",
                  className: "pl-settings__num-box",
                  // 数字框永远在滑块**右边**（DOM 顺序 + 不换行 + 不收缩 ⇒ 三重保证）。
                  style: {
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "4px",
                    flex: "none",
                    whiteSpace: "nowrap",
                  },
                },
                [
                  h("input", {
                    key: "i",
                    className: "pl-settings__num",
                    type: "number",
                    value: value ?? "",
                    min: spec.min,
                    max: spec.max,
                    step,
                    disabled: disabled === true,
                    "aria-label": spec.label + "（精确值）",
                    onChange: (e) => onChange(e.target.value),
                    // ★ 宽度内联锁死（值仍走变量）：宿主对 `input{width}` 的规则再也压不过它。
                    //   `boxSizing: border-box` 必须一起内联 —— 否则 padding 会把它撑出列宽。
                    style: {
                      width: "var(--pl-num-w, 72px)",
                      minWidth: 0,
                      maxWidth: "var(--pl-num-w, 72px)",
                      boxSizing: "border-box",
                      flex: "none",
                    },
                  }),
                  spec.unit
                    ? h(
                        "span",
                        {
                          key: "u",
                          className: "pl-settings__unit",
                          // 单位给固定最小宽度并左对齐 ⇒ 整列数字框右边缘齐平（不同单位字数不同）。
                          style: { minWidth: "2.6em", textAlign: "left", flex: "none", whiteSpace: "nowrap" },
                        },
                        spec.unit
                      )
                    : null,
                ]
              ),
            ]
          ),
        ]
      );
    }

    /**
     * 二选一（含以上）行：每个选项一个单选按钮 + 名称 + 说明。
     *
     * ★ 不使用下拉框：两个选项各有取舍（省一次模型输出 对 按内容分流），
     *   使用者需要看见取舍才能选对，下拉框会把说明藏起来。
     * ★ 选项来自宿主（`spec.options` 是已展开的数组），客户端不认识任何模式名，
     *   只按 value/label/hint 渲染 —— 以后新增模式不必改本文件。
     */
    function ChoiceRow(props) {
      const { spec, value, onChange, disabled } = props;
      const opts = Array.isArray(spec.options) ? spec.options : [];
      const radioScope = typeof React.useId === "function" ? React.useId() : "pl";
      return h(
        Row,
        {
          label: spec.label,
          hint: spec.hint,
          stack: true,
          emphasis: spec.emphasis,
          scopeNote: spec.scopeNote,
          projectFirst: props.projectFirst,
        },
        [
          h(
            "div",
            { key: "g", className: "pl-settings__choices", role: "radiogroup", "aria-label": spec.label },
            opts.map((o) =>
              h(
                "label",
                {
                  key: String(o.value),
                  className:
                    "pl-settings__choice" + (String(o.value) === String(value) ? " pl-settings__choice--on" : ""),
                },
                [
                  h("input", {
                    key: "r",
                    type: "radio",
                    name: radioScope + ":" + spec.key,
                    value: o.value,
                    checked: String(o.value) === String(value),
                    disabled: disabled === true,
                    onChange: () => onChange(o.value),
                  }),
                  h("span", { key: "t", className: "pl-settings__choice-body" }, [
                    h("span", { key: "l", className: "pl-settings__choice-label" }, o.label || String(o.value)),
                    o.hint ? h("span", { key: "h", className: "pl-settings__choice-hint" }, o.hint) : null,
                  ]),
                ]
              )
            )
          ),
        ]
      );
    }

    /** 档位行（文本框，逗号分隔）。 */
    function TiersRow(props) {
      const { spec, value, onChange, disabled } = props;
      return h(
        Row,
        {
          label: spec.label,
          hint: spec.hint,
          emphasis: spec.emphasis,
          scopeNote: spec.scopeNote,
          projectFirst: props.projectFirst,
        },
        [
          h("input", {
            key: "t",
            className: "pl-settings__num pl-settings__num--wide",
            type: "text",
            value: value,
            placeholder: TIERS_PLACEHOLDER,
            disabled: disabled === true,
            "aria-label": spec.label,
            onChange: (e) => onChange(e.target.value),
          }),
        ]
      );
    }

    /** 日志档位行（五档复选）。横排放不下，单独排一行。 */
    function LevelsRow(props) {
      const { spec, value, onChange, disabled } = props;
      const levels = ["L0", "L1", "L2", "L3", "L4"];
      const names = {
        L0: "L0 里程碑",
        L1: "L1 回合摘要",
        L2: "L2 文件流水",
        L3: "L3 工具流水",
        L4: "L4 用户原话与提问卡",
      };
      return h(
        "div",
        {
          className:
            "pl-settings__row pl-settings__row--stack" +
            (spec.emphasis === true ? " pl-settings__row--emphasis" : ""),
          // ★ 2026-10-22：与 Row 同样的理由 —— 结构走内联，装饰留 CSS。
          style: {
            display: "flex",
            flexDirection: "column",
            alignItems: "stretch",
            flexWrap: "nowrap",
            gap: "6px",
            minWidth: 0,
            boxSizing: "border-box",
          },
        },
        h(
          "div",
          {
            className: "pl-settings__main",
            style: { display: "flex", flexDirection: "column", gap: "3px", minWidth: 0, flex: "0 1 auto" },
          },
          h(
            "div",
            {
              className: "pl-settings__label-line",
              style: { display: "flex", alignItems: "center", flexWrap: "nowrap", gap: "6px", minWidth: 0 },
            },
            h("span", { className: "pl-settings__label" }, spec.label),
            h(ScopeTag, { scopeNote: spec.scopeNote, projectFirst: props.projectFirst })
          ),
          spec.hint ? h(Hint, { text: spec.hint, style: { minWidth: 0 } }) : null,
          h(ScopeNote, { scopeNote: spec.scopeNote, projectFirst: props.projectFirst, style: { minWidth: 0 } })
        ),
        h(
          "div",
          {
            className: "pl-settings__levels",
            role: "group",
            "aria-label": spec.label,
            // 五档横排，放不下就换行 —— 这里**允许** wrap（它本来就是一组短标签）。
            style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "12px", minWidth: 0 },
          },
          levels.map((k) =>
            h(
              "label",
              {
                key: k,
                className: "pl-settings__lvl",
                style: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "nowrap" },
              },
              h("input", {
                type: "checkbox",
                checked: value[k] === true,
                disabled: disabled === true,
                onChange: (e) => onChange(Object.assign({}, value, { [k]: e.target.checked })),
              }),
              h("span", null, names[k])
            )
          )
        )
      );
    }

    function controlFor(spec, draft, setDraft, disabled, projectFirst) {
      const value = draft[spec.key];
      const set = (v) => setDraft(Object.assign({}, draft, { [spec.key]: v }));
      const common = { key: spec.key, spec, value, disabled, projectFirst };
      if (spec.kind === "boolean") return h(BoolRow, { ...common, onChange: set });
      if (spec.kind === "choice") return h(ChoiceRow, { ...common, onChange: set });
      if (spec.kind === "number") return h(NumberRow, { ...common, onChange: set });
      if (spec.kind === "tiers") return h(TiersRow, { ...common, onChange: set });
      if (spec.kind === "levels") return h(LevelsRow, { ...common, onChange: set });
      return null;
    }

    /**
     * 算出分页结构：哪几页、每页哪些 spec。
     *
     * 两条稳健性要求（都会导致「某项凭空消失」，比排版问题严重得多）：
     *   ① 分组信息来自宿主（`spec.group`）。宿主为旧版而缺少 `group` 时，
     *      不得丢弃那些项，要归入「其他」页照常渲染。
     *   ② 页标题同样来自宿主（`data.groups`）。未提供时以 `spec.group` 作标题，
     *      绝不因为「没有标题」而不画。
     *   ⇒ 总原则：渲染遵循宿主提供的结构，客户端不硬编码任何具体 key。
     *
     * 把「算页」与「画页」拆成两个纯函数，自检不必引入 React
     * 即可钉死「共几页、每页几项、42 项有无遗漏」。
     */
    function buildPages(data) {
      const specs = Array.isArray(data.specs) ? data.specs : [];

      // ★★★★★ 2026-10-21（用户拍板「顶层精简到四个」）：分组改由 `PANEL_TABS` 决定。
      //
      //   旧实现按宿主 `data.groups`（6 组）分页 ⇒ 用户看到 6 个标签、43 行，觉得臃肿。
      //   新实现只有 4 个标签，且：
      //     · 「常规」「注入」用**显式 key 名单**（唯一真源在本文件上方 `PANEL_TABS`）；
      //     · 「高级」用 `rest: true` **兜住所有没被点名的项** ⇒ 结构上不可能漏项；
      //     · `HIDDEN_KEYS` 里的项**不出现**（但仍生效）。
      //
      //   ★★★ 三条必须保住的老承诺（`情形 100① g` 守着）：
      //     ① 不丢项：`pageSum + hiddenCount === specs.length`；
      //     ② 不重复：同一个 key 只出现一次；
      //     ③ 宿主给了没见过的 key / 名单里写了不存在的 key ⇒ **都不许崩、不许静默吞**：
      //        未知 key ⇒ 自动落进「高级」（多露一项，比丢项安全）；
      //        名单里写了不存在的 key ⇒ 忽略（自检另有断言守名单准确性）。
      const byKey = new Map();
      for (const spec of specs) {
        if (spec !== null && typeof spec === "object" && typeof spec.key === "string") {
          if (!byKey.has(spec.key)) byKey.set(spec.key, spec);
        }
      }

      const hidden = new Set(HIDDEN_KEYS);
      const named = new Set();
      const pages = [];

      for (const tab of PANEL_TABS) {
        if (tab.rest === true) continue; // 兜底页最后建，见下
        const picked = [];
        for (const k of Array.isArray(tab.keys) ? tab.keys : []) {
          const spec = byKey.get(k);
          if (spec === undefined) continue; // 宿主旧版没有这一项 ⇒ 静默略过（不画空行）
          if (hidden.has(k)) continue; // 藏起来的不许被点名页画出来
          picked.push(spec);
          named.add(k);
        }
        pages.push({ key: tab.key, title: tab.title, hint: tab.hint, kind: tab.kind, specs: picked });
      }

      // 兜底页：所有既没被点名、也没被隐藏的项。
      const restTab = PANEL_TABS.find((t) => t.rest === true);
      if (restTab !== undefined) {
        const rest = [];
        for (const [k, spec] of byKey) {
          if (named.has(k) || hidden.has(k)) continue;
          rest.push(spec);
        }
        pages.push({ key: restTab.key, title: restTab.title, hint: restTab.hint, specs: rest });
      }

      // ★ 极端情况：`PANEL_TABS` 被改坏（比如忘了写 rest 页）⇒ 剩下那些项**不许消失**。
      //   全部塞进最后一页，宁可挤，也不让某一项变得无法在界面上修改。
      const seen = new Set();
      for (const p of pages) for (const s of p.specs) seen.add(s.key);
      const orphans = [];
      for (const [k, spec] of byKey) {
        if (seen.has(k) || hidden.has(k)) continue;
        orphans.push(spec);
      }
      if (orphans.length > 0 && pages.length > 0) {
        pages[pages.length - 1].specs = pages[pages.length - 1].specs.concat(orphans);
      }

      return pages;
    }

    /**
     * ★★★★★ 2026-10-21（1.5.0 · 任务书 §6.1）：**自定义扩展记忆**的界面。
     *
     * ★★★ 三条硬要求（都来自任务书，不是我的偏好）：
     *   ① 建满任意多个扩展之后，**核心记忆必须逐字节不变** —— 那是 part8 的语义边界，
     *      界面这边**只调用 `extensions.json`**，绝不碰 LEDGER / decisions / JOURNAL。
     *   ② **不许出现"界面说成功、文件却不存在"**（任务书 §6.3 第 10 条）：
     *      ⇒ 每次写操作之后**重新拉一遍真状态**，界面上显示的 todos
     *      永远是**服务端读回来的**，不是本地猜的。
     *   ③ 删除有内容的扩展**必须二次确认**：服务端回 `200 + ok:false + needConfirm`
     *      ⇒ 这里弹确认条，**不当红色报错**（那不是失败，是"还没做，等你点头"）。
     *
     * ★ 模式清单、label、hint **全部来自服务端**（`data.modes`）—— 客户端零硬编码，
     *   以后加一种模式只改 `part8.js` 那一张表。
     */
    function ExtensionsPage() {
      const [view, setView] = useState({ loading: true, error: null, data: null });
      const [root, setRoot] = useState("");
      const [msg, setMsg] = useState(null);
      const [busy, setBusy] = useState(false);
      const [pending, setPending] = useState(null); // {id, name, usage} —— 待二次确认的删除
      const [form, setForm] = useState({ open: false, name: "", description: "", mode: "", inject: false });
      const alive = useRef(true);

      const load = useCallback(() => {
        fetchJson(API_EXTENSIONS)
          .then((data) => {
            if (!alive.current) return;
            setView({ loading: false, error: null, data });
            const first = Array.isArray(data?.projects) && data.projects.length > 0 ? data.projects[0].root : "";
            setRoot((cur) => (cur !== "" && (data?.projects ?? []).some((p) => p.root === cur) ? cur : first));
            if (data?.modes?.length > 0) setForm((f) => (f.mode === "" ? Object.assign({}, f, { mode: data.modes[0].key }) : f));
          })
          .catch((e) => {
            if (!alive.current) return;
            setView({ loading: false, error: errText(e), data: null });
          });
      }, []);

      useEffect(() => {
        alive.current = true;
        load();
        return () => {
          alive.current = false;
        };
      }, [load]);

      const data = view.data ?? {};
      const modes = Array.isArray(data.modes) ? data.modes : [];
      const projects = Array.isArray(data.projects) ? data.projects : [];
      const cur = projects.find((p) => p.root === root) ?? projects[0];

      /** 一次写操作：所有 op 走同一个出口，写完**总是重新拉真状态**。 */
      const send = useCallback(
        (body, okText) => {
          setBusy(true);
          setMsg(null);
          const effectiveRoot = cur?.root ?? root;
          postJson(API_EXTENSIONS, Object.assign({ root: effectiveRoot }, body))
            .then((r) => {
              if (!alive.current) return;
              setBusy(false);
              if (r?.ok === true) {
                setMsg({ kind: "ok", text: okText });
                setPending(null);
                load();
              } else if (r?.needConfirm === true) {
                const matchedExt = ((view.data?.projects ?? []).find((p) => p.root === effectiveRoot) ?? (view.data?.projects ?? [])[0])?.extensions?.find((x) => x.id === body.id);
                setPending({ id: body.id, name: matchedExt?.name ?? body.id ?? "", usage: r?.usage, reason: r?.reason });
              } else {
                setMsg({ kind: "err", text: String(r?.reason ?? r?.error ?? "操作被拒绝。") });
              }
            })
            .catch((e) => {
              if (!alive.current) return;
              setBusy(false);
              setMsg({ kind: "err", text: "请求失败：" + errText(e) });
            });
        },
        [root, load, view.data, cur?.root]
      );

      const card = (title, hint, body) =>
        h(
          "div",
          { className: "pl-ext__card" },
          [
            h("div", { key: "h", className: "pl-ext__card-head" }, [
              h("span", { key: "t", className: "pl-ext__card-title" }, title),
              hint ? h("span", { key: "s", className: "pl-ext__card-hint" }, hint) : null,
            ]),
            h("div", { key: "b", className: "pl-ext__card-body" }, body),
          ]
        );

      if (view.loading) return h("div", { className: "pl-ext" }, h("div", { className: "pl-settings__note" }, "正在读取扩展记忆…"));
      if (view.error !== null) {
        return h(
          "div",
          { className: "pl-ext" },
          [
            h("div", { key: "e", className: "pl-settings__msg pl-settings__msg--err" }, "读取扩展记忆失败：" + view.error),
            h(
              "div",
              { key: "n", className: "pl-settings__note" },
              "扩展记忆是附加能力：读不到它时，台账、压缩、日志全部照常工作。"
            ),
          ]
        );
      }

      if (projects.length === 0) {
        return h(
          "div",
          { className: "pl-ext" },
          h(
            "div",
            { className: "pl-settings__note" },
            "当前没有可配置的项目。扩展记忆按项目存放，需要先有一个用本插件登记过台账的项目，并在一个活跃的对话里打开过它。"
          )
        );
      }
      const list = Array.isArray(cur.extensions) ? cur.extensions : [];
      const modeOf = (k) => modes.find((m) => m.key === k);

      return h(
        "div",
        { className: "pl-ext" },
        [
          // ① 项目选择 + 新建按钮
          h("div", { key: "top", className: "pl-ext__top" }, [
            h("label", { key: "l", className: "pl-ext__pick" }, [
              h("span", { key: "s" }, "项目"),
              h(
                "select",
                {
                  key: "sel",
                  value: cur.root,
                  disabled: busy === true,
                  onChange: (e) => {
                    setRoot(e.target.value);
                    setPending(null);
                    setMsg(null);
                  },
                },
                projects.map((p) => h("option", { key: p.root, value: p.root }, p.name))
              ),
            ]),
            h(
              "button",
              {
                key: "add",
                type: "button",
                className: "pl-settings__btn pl-settings__btn--primary",
                disabled: busy === true || modes.length === 0,
                onClick: () => setForm({ open: !form.open, name: "", description: "", mode: modes[0]?.key ?? "", inject: false }),
              },
              form.open ? "取消新建" : "新建扩展记忆"
            ),
          ]),

          msg === null
            ? null
            : h("div", { key: "m", className: "pl-settings__msg pl-settings__msg--" + msg.kind }, msg.text),

          // ② 二次确认条（删除有内容时）
          pending === null
            ? null
            : h("div", { key: "pc", className: "pl-ext__confirm" }, [
                h(
                  "div",
                  { key: "t", className: "pl-ext__confirm-text" },
                  `「${pending.name || pending.id}」里已经有内容（${pending.usage?.detail ?? "有数据"}）。` +
                    "确认删除吗？删除后该单元的文件会被移走，核心记忆不受影响。"
                ),
                h("div", { key: "a", className: "pl-ext__confirm-actions" }, [
                  h(
                    "button",
                    {
                      key: "no",
                      type: "button",
                      className: "pl-settings__btn",
                      disabled: busy === true,
                      onClick: () => setPending(null),
                    },
                    "先不删"
                  ),
                  h(
                    "button",
                    {
                      key: "yes",
                      type: "button",
                      className: "pl-settings__btn pl-settings__btn--danger",
                      disabled: busy === true,
                      onClick: () => send({ op: "delete", id: pending.id, confirm: true }, "已删除。"),
                    },
                    "确认删除"
                  ),
                ]),
              ]),

          // ③ 新建表单
          form.open === false
            ? null
            : card(
                "新建扩展记忆",
                "给它一个名字、说明它管什么，再选一套管理规则。",
                [
                  h("div", { key: "r1", className: "pl-ext__field" }, [
                    h("span", { key: "l", className: "pl-ext__flabel" }, "名称"),
                    h("input", {
                      key: "i",
                      className: "pl-ext__input",
                      type: "text",
                      value: form.name,
                      placeholder: "例如：Boss 机制记录",
                      disabled: busy === true,
                      onChange: (e) => setForm(Object.assign({}, form, { name: e.target.value })),
                    }),
                  ]),
                  h("div", { key: "r2", className: "pl-ext__field" }, [
                    h("span", { key: "l", className: "pl-ext__flabel" }, "说明"),
                    h("input", {
                      key: "i",
                      className: "pl-ext__input",
                      type: "text",
                      value: form.description,
                      placeholder: "例如：每个 Boss 的技能、弱点、掉落",
                      disabled: busy === true,
                      onChange: (e) => setForm(Object.assign({}, form, { description: e.target.value })),
                    }),
                  ]),
                  h("div", { key: "r3", className: "pl-ext__field" }, [
                    h("span", { key: "l", className: "pl-ext__flabel" }, "模式"),
                    h(
                      "select",
                      {
                        key: "s",
                        className: "pl-ext__input",
                        value: form.mode,
                        // ★★★★★ 2026-10-23（D311）：原来这里是 `disabled: busy === true || form.mode === "principles"` ——
                        //   **硬编码了一个已经不存在的模式名**（用户拍板去掉「原则型」之后 `form.mode === "principles"`
                        //   永远为 false，那半句成了死条件，而读代码的人还以为"有个模式叫 principles 要特殊对待"）。
                        //   ★ 面板文案必须与当前功能对应（发布前硬规矩之二）：
                        //     面板里不许出现"当前代码做不到、或已经不这么做"的东西。
                        //   ★ 这个表单是**新建**表单（`form` 只有 open/name/description/mode/inject，
                        //     没有"正在编辑既有扩展"的状态）⇒ 新建时模式本来就该可选，去掉那个死条件即可。
                        //     ★ 模式**建好后不可改**这条规则仍成立，它由 `updateExtension` 在服务端拒绝（语义层），
                        //       不需要面板再表达一遍 —— 判据在语义层，不在调用层（D292）。
                        disabled: busy === true,
                        onChange: (e) => setForm(Object.assign({}, form, { mode: e.target.value })),
                      },
                      modes.map((m) => h("option", { key: m.key, value: m.key }, m.label))
                    ),
                  ]),
                  (() => {
                    const m = modeOf(form.mode);
                    return m === undefined
                      ? null
                      : h("div", { key: "mh", className: "pl-ext__modehint" }, m.hint);
                  })(),
                  h("div", { key: "r4", className: "pl-ext__field" }, [
                    h("span", { key: "l", className: "pl-ext__flabel" }, "每回合注入内容摘要"),
                    h(
                      "label",
                      { key: "sw", className: "pl-settings__switch" + (form.inject === true ? " pl-settings__switch--on" : "") },
                      [
                        h("input", {
                          key: "c",
                          type: "checkbox",
                          checked: form.inject === true,
                          disabled: busy === true,
                          "aria-label": "每回合注入内容摘要",
                          onChange: (e) => setForm(Object.assign({}, form, { inject: e.target.checked })),
                        }),
                        h("span", { key: "t", className: "pl-settings__switch-track", "aria-hidden": "true" }, [
                          h("span", { key: "k", className: "pl-settings__switch-knob" }),
                        ]),
                      ]
                    ),
                  ]),
                  h(
                    "div",
                    { key: "act", className: "pl-ext__form-actions" },
                    h(
                      "button",
                      {
                        type: "button",
                        className: "pl-settings__btn pl-settings__btn--primary",
                        disabled: busy === true || form.name.trim() === "",
                        onClick: () =>
                          send(
                            { op: "create", name: form.name, description: form.description, mode: form.mode, inject: form.inject },
                            "已创建。"
                          ),
                      },
                      "创建"
                    )
                  ),
                ]
              ),

          // ④ 已有列表
          card(
            "这个项目里的扩展记忆",
            list.length === 0 ? "还没有。扩展是可选的，不建也不影响核心记忆。" : `${list.length} 个`,
            list.length === 0
              ? h("div", { className: "pl-settings__note" }, "点右上角「新建扩展记忆」加一个。")
              : h(
                  "div",
                  { className: "pl-ext__list" },
                  list.map((x) =>
                    h("div", { key: x.id, className: "pl-ext__item" }, [
                      h("div", { key: "m", className: "pl-ext__item-main" }, [
                        h("div", { key: "n", className: "pl-ext__item-name" }, [
                          h("span", { key: "s" }, x.name),
                          h("span", { key: "b", className: "pl-ext__badge" }, x.modeLabel),
                          x.inject === true ? h("span", { key: "j", className: "pl-ext__badge pl-ext__badge--on" }, "注入中") : null,
                        ]),
                        x.description ? h("div", { key: "d", className: "pl-ext__item-desc" }, x.description) : null,
                        h(
                          "div",
                          { key: "u", className: "pl-ext__item-usage" },
                          (x.usage?.hasContent === true
                            ? `已有内容（${x.usage.detail}）`
                            : "还没有内容") + ` · ${x.storagePath}`
                        ),
                      ]),
                      h("div", { key: "a", className: "pl-ext__item-actions" }, [
                        h(
                          "button",
                          {
                            key: "t",
                            type: "button",
                            className: "pl-settings__btn",
                            disabled: busy === true,
                            onClick: () => send({ op: "update", id: x.id, inject: x.inject !== true }, x.inject === true ? "已关闭注入。" : "已开启注入。"),
                          },
                          x.inject === true ? "停止注入" : "开启注入"
                        ),
                        h(
                          "button",
                          {
                            key: "d",
                            type: "button",
                            className: "pl-settings__btn pl-settings__btn--danger",
                            disabled: busy === true,
                            onClick: () => {
                              if (x.usage?.hasContent === true) {
                                setPending({ id: x.id, name: x.name, usage: x.usage });
                                setMsg(null);
                              } else {
                                send({ op: "delete", id: x.id }, "已删除。");
                              }
                            },
                          },
                          "删除"
                        ),
                      ]),
                    ])
                  )
                )
          ),

          Array.isArray(cur.inconsistent) && cur.inconsistent.length > 0
            ? h(
                "div",
                { key: "inc", className: "pl-settings__note" },
                "注册表与磁盘不一致（不会自动修复，以免覆盖你以为存在的东西）：" + cur.inconsistent.join("；")
              )
            : null,
        ]
      );
    }

    /** 只渲染一页。一次只画一页，视觉长度降到 1/N。 */
    function renderPage(page, draft, setDraft, disabled, projectFirst) {
      if (page === undefined || page === null) return null;
      const head = h(
        "div",
        { key: "h", className: "pl-settings__card-head" },
        h("span", { key: "t", className: "pl-settings__card-title" }, page.title),
        page.hint ? h("span", { key: "s", className: "pl-settings__card-hint" }, page.hint) : null
      );
      // ★ 扩展页不是"一串设置项"，它有自己的读写状态 ⇒ 走独立组件。
      if (page.kind === "extensions") {
        return h(
          "div",
          { key: page.key, className: "pl-settings__card", role: "tabpanel" },
          [head, h("div", { key: "b", className: "pl-settings__card-body" }, h(ExtensionsPage, {}))]
        );
      }
      return h(
        "div",
        { key: page.key, className: "pl-settings__card", role: "tabpanel" },
        head,
        h(
          "div",
          { key: "b", className: "pl-settings__card-body" },
          page.specs.map((spec) => controlFor(spec, draft, setDraft, disabled, projectFirst))
        )
      );
    }

    /**
     * 设置页本体。
     *
     * 生命周期：挂载时 GET 一次；保存时 POST 差异补丁；保存成功后以服务端回报的
     * 生效值刷新草稿 —— 服务端会归一化越界值，本地草稿可能已不准确。
     */
    function SettingsPage() {
      const [view, setView] = useState({ loading: true, error: null, data: null });
      const [draft, setDraft] = useState(null);
      const [saving, setSaving] = useState(false);
      const [broadcasting, setBroadcasting] = useState(false);
      const [msg, setMsg] = useState(null);
      /** 当前页码，0 起。 */
      const [pageIndex, setPageIndex] = useState(0);
      const alive = useRef(true);

      /** 仅挂载或读取失败重试时初始化草稿。 */
      const load = useCallback(() => {
        fetchJson(API_CONFIG)
          .then((data) => {
            if (!alive.current) return;
            if (data?.ok === false || !Array.isArray(data?.specs) || !data.settings) throw new Error(data?.error || "设置数据不完整。");
            setView({ loading: false, error: null, data });
            setDraft(buildDraft(data));
          })
          .catch((e) => {
            if (!alive.current) return;
            setView({ loading: false, error: errText(e), data: null });
          });
      }, []);

      useEffect(() => {
        alive.current = true;
        load();
        return () => {
          alive.current = false;
        };
      }, [load]);

      const onSave = useCallback(() => {
        if (view.data === null || draft === null) return;
        const patch = diffPatch(view.data.specs, draft, view.data.settings);
        if (Object.keys(patch).length === 0) {
          setMsg({ kind: "warn", text: "没有改动。" });
          return;
        }
        setSaving(true);
        setMsg(null);
        postJson(API_CONFIG, { settings: patch })
          .then((r) => {
            if (!alive.current) return;
            if (r?.ok !== true || !r.settings) throw new Error(r?.error || "未收到已保存的设置，请核对后再试。");
            setSaving(false);
            // 用服务端回报的生效值刷新（越界值会被夹紧，例如水位填 0.9 会被夹到 0.79）。
            const next = Object.assign({}, view.data, { settings: r.settings });
            setView(Object.assign({}, view, { data: next }));
            setDraft(buildDraft(next));
            const extra = [];
            if (Array.isArray(r.clamped) && r.clamped.length > 0) extra.push("已夹紧：" + r.clamped.join("、"));
            if (Array.isArray(r.dropped) && r.dropped.length > 0) extra.push("已忽略：" + r.dropped.join("、"));
            setMsg({
              kind: extra.length > 0 ? "warn" : "ok",
              text: "已保存。" + (extra.length > 0 ? " " + extra.join(" ") : ""),
            });
          })
          .catch((e) => {
            if (!alive.current) return;
            setSaving(false);
            setMsg({ kind: "err", text: "保存失败：" + errText(e) });
          });
      }, [view, draft]);

      /**
       * 「取消」：丢弃本次未保存的改动，回到已保存状态。
       * 与「恢复默认」的区别：取消回到已保存的那份（可能不是默认值）；
       * 恢复默认填回插件默认值（与当前保存了什么无关）。
       */
      const onCancel = useCallback(() => {
        if (view.data === null) return;
        setDraft(buildDraft(view.data));
        setMsg({ kind: "warn", text: "已放弃未保存的改动。" });
      }, [view]);

      /**
       * 「恢复默认」：把草稿中每一项都填回插件默认值。
       * 只改草稿，不落盘 —— 仍需按「保存」才生效，与「取消」同一条边界。
       *
       * ★ 默认值的真源是服务端视图里的 `data.defaults`（宿主 settingDefaults() 的
       *   返回值）。早先版本曾写成 `spec.def`，而那个字段根本不存在，结果按钮
       *   静默无操作却提示「已填入默认值」—— 这正是「谎报成功」。
       * ★ 取不到 defaults 时（宿主为旧版）原样保留并如实说明，不写坏值、不谎报。
       */
      const onRestoreDefaults = useCallback(() => {
        if (view.data === null) return;
        const defs = view.data.defaults;
        if (defs === null || typeof defs !== "object") {
          setMsg({ kind: "err", text: "当前宿主版本未提供默认值，无法恢复默认。" });
          return;
        }
        const next = { ...draft };
        for (const spec of view.data.specs) {
          if (HIDDEN_KEYS.includes(spec.key)) continue;
          const hasDef = Object.prototype.hasOwnProperty.call(defs, spec.key);
          next[spec.key] = hasDef ? settingsToUi(spec, defs) : draft === null ? undefined : draft[spec.key];
        }
        setDraft(next);
        setMsg({ kind: "warn", text: "已填入默认值，按「保存」后才会生效。" });
      }, [view, draft]);

      /**
       * 「推送到所有对话」：只做一件事 —— 让服务端把一个全局序号 +1。
       * 该序号进入去重指纹，因此每个对话的下一次回复都会重注「当前设置」快照。
       * 与「保存」是两件独立的事：保存改值，推送让所有对话重新读取当前值。
       * 因此没有改动时也允许推送 —— 那正是它主要的用法。
       */
      const onBroadcast = useCallback(() => {
        if (broadcasting) return;
        setBroadcasting(true);
        setMsg(null);
        postJson(API_BROADCAST, {})
          .then((r) => {
            if (!alive.current) return;
            if (r?.ok !== true) throw new Error(r?.error || "未收到推送确认。");
            setBroadcasting(false);
            // 广播只更新序号；重新 GET 会覆盖推送期间新输入的草稿。
            setMsg({ kind: "ok", text: r.text || "已请求推送已保存的设置。" });
          })
          .catch((e) => {
            if (!alive.current) return;
            setBroadcasting(false);
            setMsg({ kind: "err", text: "推送失败：" + errText(e) });
          });
      }, [broadcasting]);

      if (view.loading) {
        return h(
          "div",
          { className: "pl-settings pl-settings--plain" },
          h("div", { className: "pl-settings__intro" }, "正在读取设置…")
        );
      }
      if (view.error !== null) {
        return h(
          "div",
          { className: "pl-settings pl-settings--plain" },
          h("div", { className: "pl-settings__msg pl-settings__msg--err" }, "读取设置失败：" + view.error),
          h(
            "div",
            { className: "pl-settings__note" },
            "未读取到配置，无法确认当前设置。请检查宿主连接后重试。"
          ),
          h("button", { className: "pl-settings__btn", type: "button", onClick: () => {
            setView({loading:true,error:null,data:null}); load();
          } }, "重新读取设置")
        );
      }

      const data = view.data;
      const disabled = data.writable !== true || saving;
      const dirty = draft !== null && Object.keys(diffPatch(data.specs, draft, data.settings)).length > 0;
      const projectFirst = data.settings?.settingPrecedence === "project";

      const pages = buildPages(data);
      const safeIndex = pages.length === 0 ? 0 : Math.min(Math.max(pageIndex, 0), pages.length - 1);
      const current = pages[safeIndex];

      /** 分页标签的键盘导航（← → Home End），与官方 tablist 的行为一致。 */
      const onTabKeyDown = (event, index) => {
        if (pages.length === 0) return;
        const next =
          event.key === "ArrowRight"
            ? (index + 1) % pages.length
            : event.key === "ArrowLeft"
              ? (index + pages.length - 1) % pages.length
              : event.key === "Home"
                ? 0
                : event.key === "End"
                  ? pages.length - 1
                  : -1;
        if (next < 0) return;
        event.preventDefault();
        setPageIndex(next);
        const tabList = event.currentTarget?.parentElement;
        const buttons = tabList ? tabList.querySelectorAll('[role="tab"]') : null;
        const el = buttons?.[next] ?? null;
        if (el !== null && typeof el.focus === "function") el.focus();
      };

      return h(
        "div",
        { className: "pl-settings" },

        // ── ① 头部：分页标签（固定，不随内容滚动）──────────────────────
        pages.length > 0
          ? h(
              "div",
              { className: "pl-settings__tabs", role: "tablist", "aria-label": "设置分类" },
              pages.map((p, i) =>
                h(
                  "button",
                  {
                    key: p.key,
                    "data-tab-key": p.key,
                    type: "button",
                    role: "tab",
                    "aria-selected": i === safeIndex,
                    tabIndex: i === safeIndex ? 0 : -1,
                    className: "pl-settings__tab" + (i === safeIndex ? " pl-settings__tab--on" : ""),
                    onClick: () => setPageIndex(i),
                    onKeyDown: (e) => onTabKeyDown(e, i),
                  },
                  p.title,
                  p.kind === "extensions" ? null : h("span", { className: "pl-settings__tab-badge" }, String(p.specs.length))
                )
              )
            )
          : null,

        // ── ② 中部：唯一可滚动区（顶部说明 + 当前页）────────────────────
        h(
          "div",
          { className: "pl-settings__scroll" },
          h(
            "div",
            { className: "pl-settings__intro" },
            // 本段必须跟着「配置来源的优先级」走 —— 在「以面板为准」下，
            // 描述「以项目清单为准」的话就是错话。错话比不写更坏。
            // 面板为纯文本渲染：不使用星号与反引号，强调用「」。
            (projectFirst
              ? "当前配置来源：项目清单优先。标记项未在清单中指定时，仍使用面板值。"
              : "当前配置来源：以设置面板为准（默认）。保存后优先使用面板值，不改写项目清单。") +
            "项目实际取值见「当前设置」快照。",
            h("div", null, "侧栏「项目台账」→「大记忆地图」可查主线和未结清的临时事项。卡片请打开原件编辑，根本原则须单独授权。"),
            current?.key === "inject" ? h("div", null, "V5 是记忆协议，V3 是独立目录布局。项目清单优先读取 .ledger-memory.json，兼容 .dsh-ledger.json。") : null
          ),
          data.writable !== true
            ? h(
                "div",
                { className: "pl-settings__note" },
                (data.why || "当前无法保存设置。") + "下方显示面板值，不代表每个项目的实际取值。"
              )
            : null,
          draft === null ? null : renderPage(current, draft, setDraft, disabled, projectFirst)
        ),

        // ── ③ 底部：固定操作栏 ──────────────────────────────────────────
        msg === null
          ? null
          : h(
              "div",
              { className: "pl-settings__bar-msg", role: msg.kind === "err" ? "alert" : "status" },
              h("span", { className: "pl-settings__msg pl-settings__msg--" + msg.kind }, msg.text)
            ),
        h(
          "div",
          { className: "pl-settings__bar" },
          h(
            "button",
            {
              className: "pl-settings__btn",
              type: "button",
              disabled: disabled || !dirty,
              onClick: onSave,
            },
            saving ? "保存中…" : "保存"
          ),
          h(
            "button",
            {
              className: "pl-settings__btn pl-settings__btn--ghost",
              type: "button",
              disabled: disabled || !dirty,
              onClick: onCancel,
            },
            "取消"
          ),
          h(
            "button",
            {
              className: "pl-settings__btn pl-settings__btn--ghost",
              type: "button",
              disabled: disabled,
              onClick: onRestoreDefaults,
            },
            "恢复默认"
          ),
          h(
            "button",
            {
              className: "pl-settings__btn pl-settings__btn--ghost pl-settings__btn--push",
              type: "button",
              disabled: broadcasting || saving,
              title: "只推送已保存的设置，不包含未保存的草稿。",
              onClick: onBroadcast,
            },
            broadcasting ? "推送中…" : "推送到所有对话"
          )
        )
      );
    }


    /** 由服务端视图造一份可编辑草稿。 */
    function buildDraft(data) {
      const draft = {};
      for (const spec of data.specs) draft[spec.key] = settingsToUi(spec, data.settings);
      return draft;
    }

    // ───────────────────────────────────────────────────────────────────────
    // 插件
    // ───────────────────────────────────────────────────────────────────────
    const name = PLUGIN_ID;

    /**
     * ★ 只写**确定存在**的服务。
     *   `slots` 是渲染器提供的一等服务。多写一个不存在的名字 = 插件**永远不 apply**
     *   = 界面什么都没有、**且不报错**。少写比多写安全。
     */
    const inject = ["slots"];

    function apply(ctx) {
      installCss(ctx);

      ctx.slots.inject(SLOT, () =>
        safeRegister(
          ctx,
          { name: SLOT, id: SECTION_ID, order: SECTION_ORDER, label: LABEL },
          () => h(SettingsPage, null)
        )
      );

      diagnostics.at = new Date().toISOString();
      try {
        globalThis.__dshProjectLedgerSettings = {
          plugin: PLUGIN_ID,
          slot: SLOT,
          sectionId: SECTION_ID,
          label: LABEL,
          api: API_CONFIG,
          diagnostics,
          apiConfig: () => fetchJson(API_CONFIG),
          /**
           * ★ 把面板的**纯函数**露出来，只为可测与可排障。
           *   露出来之后，自检可以在**不用真 React** 的情况下把它们逐条钉死。
           *   它们本来就是闭包里的纯函数，露出来不改变任何行为。
           */
          helpers: {
            parseTiers,
            formatTiers,
            valueToPatch,
            settingsToUi,
            sameValue,
            diffPatch,
            buildDraft,
            // ★ 2026-10-18（D256）：分页的**纯函数** —— 自检要在不用 React 的情况下
            //   钉死"一共几页、每页几项、42 项有没有漏"（情形 100）。
            buildPages,
            // ★ 2026-10-18（D256）：长说明折叠的**纯函数** —— 自检钉死"折叠后确实更短、
            //   且短文案不被误折"。
            firstSentence,
            HINT_FOLD_CHARS,
          },
        };
      } catch {
        /* 没有 globalThis 就算了。 */
      }
      // ★★★★★ 2026-11-12（D385）：**座位一直不出现的真因就在这里。**
      //   下面那整段看板注册原来写在 `apply` **之外**（工厂体顶层）——
      //   那里拿到的 `ctx` 不是插件上下文（没有挂在插件 fiber 上的 `slots`）⇒
      //   `ctx.slots.inject(...)` 抛错 ⇒ 被那段 `try/catch` 吞掉 ⇒
      //   **设置页照常出现（它在这里面），座位永远不出现，而且哪都不报错**。
      //   ★ 现场铁证（`cordis_inspect_query(client/Slots)`）：
      //     `settings.section` 有 `registrant:"dsh-ledger-memory"`，
      //     而 `main` / `sidebar.panellist` 的 occupants 里**没有 `ledger-board`**。
      //   ⇒ 判据：**凡是 `ctx.slots.*` 注册，必须写在 `apply(ctx)` 里** ——
      //     写在外面不是"也能跑"，是"静默不生效"。
      registerBoard(ctx);
    }

    // ═══════════════════════════════════════════════════════════════════════
    // ★ 2026-11-10（D379）：**项目工作台（台账看板）**
    //
    //   用户原话：*"下一步，在图片上面的界面中注册一个座位项目工作台，点击后进入看板，
    //   将我们的台账体系展现在用户面前，也方便用户进行查阅、修改、追加"*
    //
    //   ★ 为什么**不是**「开始」页的 guide 卡（第一版那么写，实测失败，别再走回去）：
    //     那条路要 `sidebarRightTabs.register({guide})`，而**本 profile 根本没有这个服务**。
    //     详见下面那段的实测记录。
    // ═══════════════════════════════════════════════════════════════════════
    //   ★★ **第一版走错了（2026-11-10 实测修正，别再走回去）**：
    //     本来按 `16.local-browser` 的写法用 `sidebarRightTabs.register({guide})` 往
    //     「开始」页加卡片 —— 但**本 profile 的客户端服务目录里没有 `sidebarRightTabs`**
    //     （`cordis_inspect_query(client/Service)` 实测：layout / locale / sessions /
    //       slots / theme / timer / uiWorkspace / workspaces，**就这八个**）。
    //     `ctx.inject` 对不存在的服务是**永不回调、也不抛错** ⇒ 卡片静默消失。
    //   ⇒ 现行：`sidebar.panellist`（左栏座位）+ `main`（中央面板，按座位 id 选中）。
    //   ⇒ root scope 没有直接 sessionId；通过全局 useSessions 的 mainView 引用读取当前主会话。
    //     无唯一主会话时显式选项目（可选范围为宿主 knownRoots，而非任意路径）。
    // ═══════════════════════════════════════════════════════════════════════
    const BOARD_ID = "ledger-board";
    const BOARD_API = PLUGIN_ID + "-board";

    /** 卡片与页签上的图标：一本带书签的册子（自绘 SVG，不引任何 UI 库）。 */
    function LedgerIcon(props) {
      const size = (props && props.size) || 20;
      return h(
        "svg",
        {
          width: size,
          height: size,
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.7,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": "true",
        },
        h("path", { d: "M5 4.5A1.5 1.5 0 0 1 6.5 3H18a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H6.5A1.5 1.5 0 0 1 5 19.5z" }),
        h("path", { d: "M9 3v6l2-1.4L13 9V3" }),
        h("path", { d: "M9 14h6M9 17.5h4" })
      );
    }

    async function boardFetch(pathAndQuery, init) {
      const options = { credentials: "same-origin", cache: "no-store", ...init };
      if (AbortSignal.any && AbortSignal.timeout) {
        options.signal = AbortSignal.any([options.signal, AbortSignal.timeout(60000)].filter(Boolean));
      }
      const response = await fetch(BOARD_API + pathAndQuery, options);
      let json;
      try { json = await response.json(); }
      catch { throw new Error("服务端未返回 JSON（HTTP " + response.status + "）。请检查连接或授权后重试。"); }
      if (!response.ok || !json || json.ok === false) {
        const error = new Error(json?.error || json?.reason || "请求失败（HTTP " + response.status + "）");
        error.status = response.status;
        error.payload = json;
        throw error;
      }
      return { ...json, readAt: json.readAt || new Date().toISOString() };
    }

    // 不写 localStorage：正文草稿仅在此页面的插件实例内暂存，刷新/关闭会消失。
    // 达到容量时拒绝新修改，不驱逐未保存内容。导航离开看板也不丢草稿。
    const boardDrafts = new Map();
    const opinionDrafts = new Map();
    const BOARD_DRAFT_LIMIT = 24;
    const BOARD_DRAFT_CHARS = 2000000;
    let boardLastLocation = null;
    let boardPendingWrite = null; // { key }，寿命跨面板卸载；不存正文。
    const boardWriteOutcomes = new Map();
    const boardWriteListeners = new Set();
    function boardPublishWrite() {
      for (const listener of boardWriteListeners) listener();
    }
    function boardRememberOutcome(key, outcome) {
      boardWriteOutcomes.delete(key);
      boardWriteOutcomes.set(key, outcome);
      // 草稿相关错误不能驱逐；仅淘汰已无草稿的旧回执。
      for (const oldKey of boardWriteOutcomes.keys()) {
        if (boardWriteOutcomes.size <= 48) break;
        if (!boardDrafts.has(oldKey) && boardPendingWrite?.key !== oldKey) boardWriteOutcomes.delete(oldKey);
      }
    }
    const boardKey = (target) => JSON.stringify([target.root, target.kind, target.entry || ""]);
    const boardClone = (value) => JSON.parse(JSON.stringify(value));
    const boardKinds = [
      ["active", "台账"], ["decisions", "决策"], ["lessons", "经验教训"],
      ["goals", "目标树"], ["journal", "流水"],
      // ★ 2026-11-21（D402，用户原话：「加一个归档档，我现在查看不了归档，不方便」）：
      //   归档是**只读**的第七个标签，但它**不是记忆面**（不登记、不可写、两层嵌套）。
      //   服务端 `/board.json?kind=archive` 返回与记忆面**同形**的 rows + selected
      //   ⇒ 下面这套目录/正文渲染**一行都不用改**，只多这一个标签。
      ["archive", "归档"], ["principles", "根本原则"],
    ];
    const boardKindLabel = (kind) => boardKinds.find((item) => item[0] === kind)?.[1] || kind;
    // 只剥离与编号列完全相同的标题前缀，D2 不吞 D20，历史正文保持原样。
    function displayTitle(title, id) {
      return String(title || "").replace(/^\s*(?:#{1,6}\s*)?(?:\[|【)?([DELG]\d+)(?:\]|】)?(?:\s*[·:：、.\-—|]\s*|\s+|$)/i,
        (all, key) => key.toLowerCase() === String(id).toLowerCase() ? "" : all);
    }

    // ── 大记忆地图六读法（M54）+ 关系呈现的纯函数 ──────────────────────────
    // ★ 顺序即用户原答顺序：先看目前结论和条件 → 时间顺序 → 树形分支与合流 →
    //   以对象为中心 → 两时点对比 → 原文与归纳左右对照。
    const MAP_READ_MODES = [
      ["current", "① 现行结论与转折"],
      ["timeline", "② 时间顺序"],
      ["tree", "③ 分支与合流"],
      ["object", "④ 对象中心"],
      ["diff", "⑤ 两时点对比"],
      ["side", "⑥ 原文对照"],
    ];
    /** 影响有效性的关系种类（与引擎 MAP_EFFECT_CHANGING_KINDS 同一判据；候选另算）。 */
    const MAP_EFFECT_KINDS = new Set(["revises", "supersedes", "revokes", "corrects_error", "contradicts"]);
    const mapTimeOf = (row) => String(row?.effectiveAt || row?.recordedAt || row?.at || row?.date || "");
    const mapByTimeAsc = (a, b) => mapTimeOf(a).localeCompare(mapTimeOf(b));
    const mapByTimeDesc = (a, b) => mapTimeOf(b).localeCompare(mapTimeOf(a));
    /** 一条关系的单行写法：来源 / 种类 / 是否已确认 / 目标。候选与确证靠调用方分栏，不在这里混。 */
    function mapRelLabel(r) {
      if (!r) return "";
      const from = r.fromCard || r.fromRef || r.fromClaim || "?";
      const to = r.toCard || r.toRef || r.toClaim || "?";
      return from + ' → ' + to + ' · ' + (r.kindLabel || r.kind || '关联') + (r.sourceLabel ? '（' + r.sourceLabel + '）' : '');
    }
    /**
     * ★ 确证与候选必须分开：confirmed !== true 一律当候选，绝不判已生效（复验：未确认也判有效变化）。
     * ★ 两端字段不同也能用：Core 给 confirmedRevisions / revisionCandidates；DSH 给 revisions + revisionCandidates。
     *   同一条关系按 id 只落一个桶，避免 revisions 与 revisionCandidates 重复计数。
     */
    function mapSplitRevisions(item) {
      const seen = new Set();
      const keyOf = (r) => r?.id || JSON.stringify([r.fromCard||r.fromRef,r.toCard||r.toRef,r.kind,r.source,r.condition]);
      const take = (list) => (list || []).filter((r) => { const k = keyOf(r); if (seen.has(k)) return false; seen.add(k); return true; });
      if (Array.isArray(item?.confirmedRevisions)) {
        const confirmed = take(item.confirmedRevisions);
        const candidates = take(item.revisionCandidates || []);
        for (const r of item.revisions || []) {
          if (seen.has(keyOf(r))) continue;
          (r.confirmed === true ? confirmed : candidates).push(r);
          seen.add(keyOf(r));
        }
        return { confirmed, candidates };
      }
      const all = take([...(item?.revisions || []), ...(item?.revisionCandidates || [])]);
      return { confirmed: all.filter((r) => r.confirmed === true), candidates: all.filter((r) => r.confirmed !== true) };
    }
    /** ★ 存储损坏 / 读失败必须明说「已停止」，绝不能显示成空地图（M99a / 复验 P0）。 */
    function mapErrorText(e, prefix) {
      const payload = (e && e.payload) || {};
      const reason = payload.reason || errText(e);
      if (payload.corrupt === true || /损坏|corrupt/i.test(String(reason))) {
        return "地图存储损坏，已停止一切写入（原件保持原样）。原因：" + reason;
      }
      if (payload.readFailure === true) return "地图存储读取失败，已停止写入。原因：" + reason;
      return (prefix || "地图操作失败") + "：" + reason;
    }

    // 已安装 DSH 0.2.2-rc.2：ui-session/index.ts:697 注入全局 useSessions；
    // ui-workspace/navigation.ts:523-552 用唯一 source:'mainView' 保留当前主会话，
    // 官方 rows/WorkspaceBrowser.tsx:325-329 使用相同 retainedBy.mainView 判据。
    // 不读事件正文，不把 updatedAt/最近活跃推断为当前；短暂多引用时拒绝猜测。
    function boardCurrentSession(snapshot) {
      const candidates = Object.values(snapshot?.byId || {}).filter((row) => (row.retainedBy?.mainView || 0) > 0);
      return candidates.length === 1 ? candidates[0].id : undefined;
    }
    function LedgerBoard(props) {
      // 独立适配组件保证 hook 可用性变化时不会改变 LedgerBoardView 的 hook 顺序。
      return typeof props?.useSessions === "function"
        ? h(LedgerBoardWithSession, props)
        : h(LedgerBoardView, { currentSid: undefined, hasSessionHook: false });
    }
    function LedgerBoardWithSession(props) {
      const currentSid = props.useSessions(boardCurrentSession);
      return h(LedgerBoardView, { currentSid, hasSessionHook: true });
    }

    // ── 看板：Markdown 渲染 / 纯文本规范化 / 保存前校验（2026-11-16）
    //   用户要求：「查看的文本要经过渲染；修改时可选纯文本或 Markdown，统一经校验器刷成 Markdown」。
    const MD_SAFE_LINK = /^(https?:\/\/|mailto:|\/|#)/i;

    function mdInline(text, keyBase) {
      const out = [];
      const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*]+\*)|(\[([^\]]+)\]\(([^)\s]+)\))/g;
      let last = 0;
      let match;
      let n = 0;
      const pushText = (piece) => { if (piece) out.push(piece); };
      while ((match = re.exec(text))) {
        pushText(text.slice(last, match.index));
        const key = keyBase + "-i" + (n++);
        if (match[1]) out.push(h("code", { key }, match[1].slice(1, -1)));
        else if (match[2]) out.push(h("strong", { key }, match[2].slice(2, -2)));
        else if (match[3]) out.push(h("em", { key }, match[3].slice(1, -1)));
        else if (match[4]) {
          const label = match[5];
          const href = match[6];
          out.push(MD_SAFE_LINK.test(href)
            ? h("a", { key, href, target: "_blank", rel: "noreferrer noopener" }, label)
            : label);
        }
        last = match.index + match[0].length;
      }
      pushText(text.slice(last));
      return out;
    }

    // 只支持台账里真会出现的 Markdown 子集：标题 / 段落 / 无序·有序列表 / 引用 / 分隔线 / 围栏代码 / 表格。
    // ★ 故意不支持 HTML 与内嵌图片：台账是文本记忆，渲染器越窄越安全。
    function renderMarkdown(text, keyBase) {
      const src = String(text ?? "").replace(/\r\n?/g, "\n");
      const lines = src.split("\n");
      const blocks = [];
      let i = 0;
      let n = 0;
      const nextKey = () => (keyBase || "md") + "-b" + (n++);
      while (i < lines.length) {
        const line = lines[i];
        if (!line.trim()) { i++; continue; }
        const fence = /^\s*```(.*)$/.exec(line);
        if (fence) {
          const code = [];
          i++;
          while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) code.push(lines[i++]);
          i++;
          blocks.push(h("pre", { key: nextKey() }, h("code", null, code.join("\n"))));
          continue;
        }
        const heading = /^(#{1,6})\s+(.*)$/.exec(line);
        if (heading) {
          const level = Math.min(heading[1].length, 4);
          blocks.push(h("h" + level, { key: nextKey() }, mdInline(heading[2], nextKey())));
          i++;
          continue;
        }
        if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { blocks.push(h("hr", { key: nextKey() })); i++; continue; }
        if (/^\s*>\s?/.test(line)) {
          const quote = [];
          while (i < lines.length && /^\s*>\s?/.test(lines[i])) quote.push(lines[i++].replace(/^\s*>\s?/, ""));
          blocks.push(h("blockquote", { key: nextKey() }, h("p", null, mdInline(quote.join(" "), nextKey()))));
          continue;
        }
        if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) {
          const ordered = /^\s*\d+[.)]\s+/.test(line);
          const items = [];
          while (i < lines.length && /^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[i])) {
            items.push(lines[i++].replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ""));
          }
          blocks.push(h(ordered ? "ol" : "ul", { key: nextKey() },
            items.map((item, index) => h("li", { key: nextKey() + "-" + index }, mdInline(item, nextKey())))));
          continue;
        }
        // 表格：本行含 |，下一行是分隔行
        if (line.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1]) && lines[i + 1].includes("-")) {
          const splitRow = (row) => row.replace(/^\s*\|/, "").replace(/\|\s*$/, "").split("|").map((cell) => cell.trim());
          const head = splitRow(line);
          i += 2;
          const body = [];
          while (i < lines.length && lines[i].includes("|") && lines[i].trim()) body.push(splitRow(lines[i++]));
          blocks.push(h("table", { key: nextKey() },
            h("thead", null, h("tr", null, head.map((cell) => h("th", { key: nextKey() }, mdInline(cell, nextKey()))))),
            h("tbody", null, body.map((cells) => h("tr", { key: nextKey() },
              cells.map((cell) => h("td", { key: nextKey() }, mdInline(cell, nextKey()))))))));
          continue;
        }
        const para = [];
        while (i < lines.length && lines[i].trim() && !/^\s*(?:```|#{1,6}\s|>|[-*+]\s|\d+[.)]\s)/.test(lines[i])) para.push(lines[i++]);
        blocks.push(h("p", { key: nextKey() }, mdInline(para.join(" "), nextKey())));
      }
      return h("div", { className: "plb-md" }, blocks);
    }

    // 纯文本 → Markdown：只做**无损**规范化（不猜结构、不吞内容），结构由用户或服务端决定。
    function normalizePlainText(text) {
      let out = String(text ?? "").replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "");
      out = out.replace(/^[•·‧∙]\s*/gm, "- ");      // 中文输入法常见的项目符号
      out = out.replace(/^[－—–]\s+/gm, "- ");       // 全角/长破折号当项目符号
      out = out.replace(/^(\d+)、\s*/gm, "$1. ");    // 「1、」→「1. 」
      out = out.replace(/\n{3,}/g, "\n\n");          // 段间最多一个空行
      return out.trim() ? out.trim() + "\n" : "";
    }

    // 保存前校验（只报**会改变语义**的问题，不做风格警察）
    function validateMarkdown(text) {
      const problems = [];
      const src = String(text ?? "");
      const fences = (src.match(/^\s*```/gm) || []).length;
      if (fences % 2) problems.push("围栏代码块 ``` 没有闭合（共 " + fences + " 个 ```，应为偶数）。");
      if (/\t/.test(src)) problems.push("正文里有制表符 Tab；台账按空格对齐，建议改成空格。");
      if (/\n{4,}/.test(src)) problems.push("连续 3 个以上空行；协议里段间只留一个空行。");
      return { ok: problems.length === 0, problems };
    }

    // 项目是状态边界。卸载时废弃旧读请求；草稿与跨挂载的保存回执仍按完整项目键隔离。
    function LedgerBoardView(props) {
      const [target, setTarget] = useState(() => boardLastLocation || { root: "", kind: "active", entry: "" });
      const [projects, setProjects] = useState([]);
      return h(LedgerProject, { ...props, key: target.root, target, setTarget, projects, setProjects });
    }
    function LedgerProject({ currentSid, hasSessionHook, target, setTarget, projects, setProjects }) {
      const [board, setBoard] = useState(null);
      const [draft, setDraft] = useState(null);
      const [loading, setLoading] = useState(true);
      const [saving, setSaving] = useState(false);
      const [previewing, setPreviewing] = useState(false);
      const [preview, setPreview] = useState(null);
      const [msg, setMsg] = useState(null);
      const [refresh, setRefresh] = useState(0);
      const [query, setQuery] = useState("");
      const [filter, setFilter] = useState("");
      const [search, setSearch] = useState({ items: [], total: 0, busy: false, error: "" });
      const [offset, setOffset] = useState(0);
      const [draftCount, setDraftCount] = useState(boardDrafts.size);
      const [writeEpoch, setWriteEpoch] = useState(0);
      // 编辑输入模式：Markdown（默认，尊重用户手写）或纯文本（保存前统一规范化成 Markdown）
      const [inputMode, setInputMode] = useState("md");
      const [showRendered, setShowRendered] = useState(true);
      // 大记忆地图与项目级共用意见暂存（M52–M70）
      const [boardView, setBoardView] = useState(target.entry ? "memory" : "map");
      const [mapSnapshot, setMapData] = useState(null);
      const mapData = mapSnapshot || {}; // 首次概览失败仍可显示带独立版本的只读检索；不伪造空地图。
      const [previousMap, setPreviousMap] = useState(null);
      const [threadFilter, setThreadFilter] = useState("");
      const [onlyPending, setOnlyPending] = useState(false);
      const [fault, setFault] = useState(null);
      const [copied, setCopied] = useState("");
      const [busyRead, setBusyRead] = useState({});
      const [audit, setAudit] = useState(null);
      const [offlineBusy, setOfflineBusy] = useState(false);
      const [mapQueryRes, setMapQueryRes] = useState(null);
      const [selectedThreadId, setSelectedThreadId] = useState("");
      const [expandedCtx, setExpandedCtx] = useState(null);
      const [opinionsData, setOpinionsData] = useState({ opinions: [], openCount: 0, total: 0 });
      const [opinionText, setOpinionText] = useState(opinionDrafts.get(target.root)?.text || "");
      const [opinionContext, setOpinionContext] = useState(opinionDrafts.get(target.root)?.context || {});
      const [opinionBindCurrent, setOpinionBindCurrent] = useState(opinionDrafts.get(target.root)?.bind ?? true);
      const [opinionBusy, setOpinionBusy] = useState(false);
      const [mapMsg, setMapMsg] = useState(null);
      // ── 六读法（M54）+ 位置栈（M21「点进分支后能回到原先的地图位置」）──
      const [mapMode, setMapMode] = useState("current"); // current | timeline | tree | object | diff | side
      const [mapThread, setMapThread] = useState(null);
      const mapThreadLoading = busyRead.thread;
      const [mapObjectQuery, setMapObjectQuery] = useState("");
      const [mapObjectRes, setMapObjectRes] = useState(null);
      const [mapOccRes, setMapOccRes] = useState(null);
      const [mapDiffFrom, setMapDiffFrom] = useState("");
      const [mapDiffTo, setMapDiffTo] = useState("");
      const [mapDiffRes, setMapDiffRes] = useState(null);
      const [mapTrail, setMapTrail] = useState([]);
      const [mapSideItem, setMapSideItem] = useState(null);
      const [opinionReply, setOpinionReply] = useState(opinionDrafts.get(target.root)?.reply || {});
      const [mapReturn, setMapReturn] = useState(null);
      const hydrated = useRef(-1);
      const reads = useRef(new Map());
      const halted = useRef(false);
      const panel = useRef(null);
      const restore = useRef(null);
      const searchInput = useRef(null);
      const sideWrite = useRef(false);
      const requestSeq = useRef(0);
      const searchSeq = useRef(0);
      const previewSeq = useRef(0);
      const mounted = useRef(false);
      const submitting = useRef(false);
      const locationRef = useRef(target);
      const editorRef = useRef(null);
      locationRef.current = target;
      const selected = board?.selected;
      const key = boardKey(target);
      const dirty = boardDrafts.has(key);
      const structured = ["goals", "lessons", "decisions", "section"].includes(selected?.editor?.type);
      const journal = target.kind === "journal";
      const locked = saving || previewing || !!boardPendingWrite || opinionBusy || offlineBusy;
      const stale = dirty && !!selected?.ok && draft?.ifMatch !== selected?.etag;
      const frozen = !!fault || loading;
      const canWrite = !frozen && !stale && !["principles", "archive"].includes(target.kind) &&
        selected?.ok === true && selected?.writable === true && typeof selected.etag === "string" && !!selected.etag && !!target.root;
      const rows = board?.rows || [];
      const offKinds = new Set(rows.filter((item) => item.unregistered).map((item) => item.kind));
      const row = rows.find((item) => item.kind === target.kind);
      // ★ D396：「没登记」（正常空状态）与「读不到」（真错误）必须分开 —— 混在一起就会出现
      //   「顶部红字 + 红框 + 底部红字」三处报同一个"错"，而其实这个项目根本不用这一类记忆。
      const unregistered = Boolean(row?.unregistered);
      const readFailed = !loading && !unregistered && (Boolean(row?.unavailable) || Boolean(selected && selected.ok !== true));
      const items = (row?.items || []).filter((item) =>
        (item.key + " " + item.title).toLocaleLowerCase().includes(filter.toLocaleLowerCase()));
      // 当前正文（草稿优先）+ 保存前校验结论：纯文本与 Markdown 走同一套校验，先看问题再保存。
      const textNow = draft?.text ?? selected?.text ?? "";
      const mdProblems = structured || !textNow ? [] : validateMarkdown(textNow).problems;

      useEffect(() => {
        if (opinionText || Object.values(opinionReply).some(Boolean)) opinionDrafts.set(target.root,
          { text: opinionText, reply: opinionReply, context: opinionContext, bind: opinionBindCurrent });
        else opinionDrafts.delete(target.root);
      }, [opinionText, opinionReply, opinionBindCurrent, opinionContext]);

      // 诊断只拼本地产生的固定分类、时间和数字状态；绝不复制异常文本或响应对象。
      function freeze(source, e) {
        halted.current = true;
        const code = Number.isInteger(e?.status) && e.status >= 100 && e.status < 600 ? e.status : "—";
        const issue = e?.payload?.corrupt || /损坏|corrupt/i.test(e?.message || "") ? "存储损坏" : "读取或连接异常";
        setFault({ source, issue, diagnostic: ["DSH 项目台账", source, issue, "HTTP " + code, new Date().toISOString()].join(" | ") });
        setCopied("");
      }
      async function copyText(label, text) {
        try { await navigator.clipboard.writeText(text); setCopied(label + "已复制"); }
        catch { setCopied("剪贴板不可用，请选中文字手动复制。"); }
      }
      function invalidate(...channels) {
        for (const name of channels) {
          reads.current.get(name)?.abort(); reads.current.delete(name);
        }
        setBusyRead((old) => Object.fromEntries(Object.entries(old).filter(([k]) => !channels.includes(k))));
      }
      const mapUrl = (view, p = {}) => "/map.json?" + new URLSearchParams({ root: target.root, view, ...p });
      const opinionsUrl = "/opinions.json?" + new URLSearchParams({ root: target.root, status: "all" });
      async function readLatest(channel, label, urls, receive) {
        if (!target.root || hydrated.current !== refresh) return;
        invalidate(channel);
        const controller = new AbortController();
        reads.current.set(channel, controller);
        const valid = () => mounted.current && reads.current.get(channel) === controller;
        setBusyRead((v) => ({ ...v, [channel]: label })); setMapMsg(null);
        try {
          const result = await Promise.all([].concat(urls).map(url => boardFetch(url, { signal: controller.signal })));
          if (valid()) receive(...result);
        } catch (e) {
          if (valid()) {
            if (e.payload?.corrupt || e.payload?.readFailure || ![200, 400, 404, 422].includes(e.status)) freeze(label, e);
            else setMapMsg({ kind: "err", text: mapErrorText(e, label + "失败") });
          }
        } finally { if (valid()) invalidate(channel); }
      }

      useEffect(() => {
        mounted.current = true;
        const changed = () => { setWriteEpoch((value) => value + 1); setDraftCount(boardDrafts.size); };
        boardWriteListeners.add(changed);
        return () => {
          boardWriteListeners.delete(changed);
          mounted.current = false;
          for (const c of reads.current.values()) c.abort();
          reads.current.clear();
          requestSeq.current += 1; searchSeq.current += 1; previewSeq.current += 1;
        };
      }, []);

      useEffect(() => {
        const controller = new AbortController();
        const seq = ++requestSeq.current;
        const fresh = () => mounted.current && seq === requestSeq.current && !controller.signal.aborted;
        // 旧实例还在提交时，新实例不能载入旧快照/编辑；settle 发布后再读取。
        if (boardPendingWrite) {
          setLoading(true);
          setDraft(boardDrafts.has(boardKey(target)) ? boardClone(boardDrafts.get(boardKey(target))) : null);
          return () => controller.abort();
        }
        const outcome = boardWriteOutcomes.get(key);
        const full = !!target.root && hydrated.current !== refresh;
        if (full) {
          invalidate(...reads.current.keys()); setMapMsg(null); setCopied("");
          if (refresh) { setSearch({ items: [], total: 0, busy: !!query.trim() }); setMapQueryRes(null); }
        }
        setMsg(outcome || null); setLoading(true); setPreview(null);
        if (boardDrafts.has(key)) setDraft(boardClone(boardDrafts.get(key)));
        const params = new URLSearchParams({ kind: target.kind, entry: target.entry || "" });
        if (target.root) params.set("root", target.root);
        else if (currentSid) params.set("sid", currentSid);
        (async () => {
          try {
            const paths = ["/board.json?" + params];
            if (full) paths.push(mapUrl("overview"), opinionsUrl);
            const results = await Promise.allSettled(paths.map(path => boardFetch(path, { signal: controller.signal })));
            if (!fresh()) return;
            if (full) hydrated.current = refresh;
            const [data, overview, opinions] = results.map(r => r.value);
            const failure = results.findIndex(r => r.status === "rejected");
            const invalid = full && (!Array.isArray(overview?.threadDetails) || !Array.isArray(opinions?.opinions));
            const wrongEntry = data?.selected?.kind && (data.selected.kind !== target.kind || (data.selected.entry || "") !== target.entry);
            const broken = data && (data.root !== target.root || wrongEntry || !Array.isArray(data.rows) ||
              data.rows.some(x => x.unavailable || x.items?.some(i => i.ok === false)) ||
              (!data.selected?.ok && !data.selected?.unregistered));
            if (target.root && (failure >= 0 || invalid || broken)) {
              freeze(["记忆目录", "地图概览", "意见暂存"][failure] || (invalid ? "项目快照" : "记忆目录"), results[failure]?.reason || data?.selected);
              if (board || !data || wrongEntry || !Array.isArray(data.rows)) return;
            } else if (full) {
              halted.current = false; setFault(null);
            }
            if (!data) throw results[0].reason;
            if (Array.isArray(data.projects)) setProjects(data.projects);
            // 兼容旧宿主也不能把自动 recent 结果当作已选项目。
            if (data.needPick || (!target.root && (!currentSid || data.followed === true))) {
              setMsg({ kind: "info", text: "请选择项目。最近活跃只可作排序参考，不代表当前会话。" });
              return;
            }
            if (!target.root && data.root) {
              const resolved = { ...target, root: data.root };
              boardLastLocation = resolved; setTarget(resolved);
              return;
            }
            if (data.root !== target.root) throw new Error("服务端回执项目与请求不一致，已停止加载。");
            if (full && !invalid) {
              setPreviousMap(mapSnapshot); setMapData(overview); setOpinionsData(opinions);
              setMapThread(null); setAudit(null); setExpandedCtx(null); setMapSideItem(null);
              setMapObjectRes(null); setMapOccRes(null); setMapDiffRes(null); setMapTrail([]);
              if (mapMode === "side") setMapMode("current");
              if (!overview.threadDetails.some(t => t.id === selectedThreadId)) {
                setSelectedThreadId(""); setMapMode("current");
              }
            } else if (full) {
              if (Array.isArray(overview?.threadDetails)) setMapData(overview);
              if (Array.isArray(opinions?.opinions)) setOpinionsData(opinions);
            }
            setBoard(data);
            if (data.selected?.ok !== true) {
              // ★ D396：未登记的记忆面是**正常空状态**（本项目不用这一类），不是「读取失败」——
              //   用中性提示，别让红色报错样式冒充错误。只有真错误才走 err。
              setMsg(data.selected?.unregistered
                ? { kind: "info", text: "这一类记忆未在本项目登记（记忆清单没有对应键，磁盘上也没有同名文件）。看板不展示、也不写入。" }
                : { kind: "err", text: data.selected?.reason || "条目读取失败；没有用空白内容替代原文。" });
              return;
            }
            const cached = boardDrafts.get(boardKey(target));
            setDraft(cached ? boardClone(cached) : {
              text: journal ? "" : data.selected.text || "",
              fields: boardClone(data.selected.editor?.fields || {}),
              editorType: data.selected.editor?.type || "markdown",
              ifMatch: data.selected.etag,
            });
            if (cached && !outcome) setMsg({ kind: "info", text: "已恢复本页暂存的草稿。" });
            if (outcome && !broken) boardWriteOutcomes.delete(key);
          } catch (error) {
            if (!fresh() || error.name === "AbortError") return;
            if (target.root) freeze("记忆目录", error);
            setMsg({ kind: "err", text: (outcome ? outcome.text + " 随后重新读取失败：" : "") + errText(error) });
            // sid 未登记时仍可显式选项目，但绝不显示另一个项目的正文。
            if (!target.root && currentSid) {
              try {
                const catalog = await boardFetch("/board.json", { signal: controller.signal });
                if (fresh() && Array.isArray(catalog.projects)) setProjects(catalog.projects);
              } catch { /* 保留原始错误，不把目录失败覆盖成成功。 */ }
            }
          } finally { if (fresh()) setLoading(false); }
        })();
        return () => controller.abort();
      }, [target.root, target.kind, target.entry, target.root ? undefined : currentSid, refresh, writeEpoch]);

      useEffect(() => {
        const seq = ++searchSeq.current;
        const controller = new AbortController();
        if (!target.root || !query.trim()) {
          setSearch({ items: [], total: 0, busy: false, error: "" });
          return () => controller.abort();
        }
        setSearch({ items: [], total: 0, busy: true, error: "" });
        if (boardPendingWrite || hydrated.current !== refresh) return () => controller.abort();
        const timer = setTimeout(async () => {
          try {
            const params = new URLSearchParams({ root: target.root, q: query.trim(), offset: String(offset), limit: "40" });
            const result = await boardFetch("/search.json?" + params, { signal: controller.signal });
            if (mounted.current && !controller.signal.aborted && seq === searchSeq.current) {
              if (result.errors?.length) freeze("全局搜索", null);
              setSearch({ version: result.version ?? result.revision, readAt: result.readAt,
                items: result.items || [], total: result.total || 0, busy: false, error: "",
                errors: Array.isArray(result.errors) ? result.errors : [] });
            }
          } catch (error) {
            if (mounted.current && !controller.signal.aborted && seq === searchSeq.current && error.name !== "AbortError") {
              if (error.status !== 400) freeze("全局搜索", error);
              setSearch({ items: [], total: 0, busy: false, error: errText(error) });
            }
          }
        }, 250);
        return () => { clearTimeout(timer); controller.abort(); };
      }, [target.root, query, offset, refresh, writeEpoch, hydrated.current]);

      function loadOpinions() { return readLatest("opinions", "意见暂存", opinionsUrl, setOpinionsData); }
      function refreshPage() {
        if (locked || loading) return;
        invalidate(...reads.current.keys()); searchSeq.current++; requestSeq.current++;
        setLoading(true); setRefresh(v => v + 1);
      }
      function resetQuery(value) {
        invalidate("query"); searchSeq.current++; setCopied("");
        setQuery(value); setOffset(0); setMapQueryRes(null); setMapMsg(null);
      }
      // 栈内保留同一版只读结果的引用，不在 React 状态更新器中发请求。切项目自动销毁。
      const scrollNodes = () => [panel.current, ...panel.current.querySelectorAll(".plb-map .plb-list,.plb-reading,.plb-map pre")];
      const positions = () => scrollNodes().map(el => el.scrollTop);
      React.useLayoutEffect(() => {
        if (boardView !== "map" || !restore.current) return;
        scrollNodes().forEach((el, i) => { el.scrollTop = restore.current[i] || 0; });
        restore.current = null;
      });
      function pushMapTrail() {
        const at = { mapMode, selectedThreadId, mapThread, query, offset, mapQueryRes, threadFilter, onlyPending,
          mapObjectQuery, mapObjectRes, mapOccRes, mapDiffFrom, mapDiffTo, mapDiffRes, expandedCtx, mapSideItem, pos: positions() };
        setMapTrail(stack => [...stack.slice(-11), at]);
        invalidate("expand", "object", "diff", "query"); setMapMsg(null); setExpandedCtx(null); setMapSideItem(null); setMapQueryRes(null);
        restore.current = at.pos.slice(0, 2);
      }
      function popMapTrail() {
        const last = mapTrail.at(-1);
        if (!last) return;
        invalidate("thread", "query", "expand", "object", "diff");
        setMapMsg(null); setMapMode(last.mapMode); setSelectedThreadId(last.selectedThreadId); setMapThread(last.mapThread);
        setQuery(last.query); setOffset(last.offset); setMapQueryRes(last.mapQueryRes); setThreadFilter(last.threadFilter);
        setOnlyPending(last.onlyPending); setMapObjectQuery(last.mapObjectQuery); setMapObjectRes(last.mapObjectRes);
        setMapOccRes(last.mapOccRes); setMapDiffFrom(last.mapDiffFrom); setMapDiffTo(last.mapDiffTo); setMapDiffRes(last.mapDiffRes);
        setExpandedCtx(last.expandedCtx); setMapSideItem(last.mapSideItem); restore.current = last.pos;
        setMapTrail(stack => stack.slice(0, -1));
      }
      function selectThread(id) {
        if (boardView === "map") {
          if (id === selectedThreadId && mapMode === "current" && !expandedCtx && !mapQueryRes && !busyRead.query) return;
          pushMapTrail();
        } else {
          setMapSideItem(null); setExpandedCtx(null); setMapMsg(null);
          requestAnimationFrame(() => panel.current?.querySelector(".plb-threads [aria-current=true]")?.scrollIntoView({block:"nearest"}));
        }
        invalidate("thread", "query"); setMapMode("current"); setSelectedThreadId(id);
        setMapThread(null); setMapDiffRes(null); setMapQueryRes(null);
        if (id && !fault) readLatest("thread", "读取主线详情", mapUrl("thread", { threadId: id }), r => {
          if (r.thread?.id !== id) throw new Error("主线不匹配，请刷新核对。");
          setMapThread(r);
        });
      }
      function openCard(kind, entry) {
        if (locked) return;
        if (boardView === "map") {
          setMapReturn(positions()); invalidate("expand", "object", "diff", "query", "thread", "audit");
          if (target.kind === kind && target.entry === entry) setWriteEpoch(v => v+1);
        }
        setMapMsg(null);
        setBoardView("memory"); navigate({ kind, entry });
      }
      function returnToMap() {
        restore.current = mapReturn; setMapReturn(null); setBoardView("map"); setMapMsg(null);
      }

      async function runMapSearch(extra) {
        if (!target.root) return;
        const text = (extra?.query ?? query).trim();
        if (!text && !extra?.threadId) { setMapQueryRes(null); return; }
        setBoardView("map"); setMapQueryRes(null);
        if (boardView === "map" && (mapMode !== "current" || selectedThreadId || expandedCtx || mapQueryRes)) pushMapTrail();
        invalidate("thread", "expand"); setMapMode("current");
        setMapSideItem(null); setExpandedCtx(null); setMapReturn(null);
        return readLatest("query", "地图检索", mapUrl("query", { ...extra, query:text }), r => {
          setMapQueryRes(r); panel.current?.querySelector(".plb-reading")?.scrollTo(0,0);
        });
      }

      // 读法④：以对象为中心 —— 同一对象周围直接相关的记忆 + 该句原话的全部出现（M50/M72）。
      async function runMapObject(expandAll) {
        if (!target.root || !mapObjectQuery.trim()) { setMapObjectRes(null); setMapOccRes(null); return; }
        const text = mapObjectQuery.trim();
        setMapObjectRes(null); setMapOccRes(null);
        return readLatest("object", "对象检索", [mapUrl("query", { query: text, limit: "20" }),
          mapUrl("occurrences", { query: text, expandAll })], (q, occ) => { setMapObjectRes(q); setMapOccRes(occ); });
      }

      // 读法⑤：两个历史时点对比（新增 / 撤销 / 纠正；候选与生效日未知单列）。
      async function runMapDiff() {
        if (!target.root) return;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(mapDiffFrom) || !/^\d{4}-\d{2}-\d{2}$/.test(mapDiffTo)) {
          setMapMsg({ kind: "err", text: "对比需要两个 YYYY-MM-DD 日期。" });
          return;
        }
        setMapDiffRes(null);
        return readLatest("diff", "时点对比", mapUrl("diff", { fromDate: mapDiffFrom, toDate: mapDiffTo, threadId: selectedThreadId }), setMapDiffRes);
      }

      async function expandMapAddress(address, extra) {
        if (!target.root) return;
        setExpandedCtx(null);
        const p = new URLSearchParams({ root: target.root, view: "expand" });
        if (address) p.set("address", address);
        for (const k of ["scope", "ref", "version", "line", "startLine", "endLine"]) if (extra?.[k]) p.set(k, String(extra[k]));
        return readLatest("expand", "展开原文", "/map.json?" + p, (r) => {
          setExpandedCtx(r);
          requestAnimationFrame(() => panel.current?.querySelector(".plb-expanded")?.scrollIntoView({ block: "nearest" }));
        });
      }

      async function generateOfflineMap() {
        if (!target.root || frozen || locked || halted.current || sideWrite.current) return;
        sideWrite.current = true; setOfflineBusy(true); setMapMsg(null);
        try {
          const r = await boardFetch("/map.json", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ root: target.root, action: "render_offline" }),
          });
          if (mounted.current) {
            setMapMsg({
              kind: "ok",
              text: "已生成只读离线总图与问题沿革页（共 " + (r.writtenCount || 0) + " 份，入口：" + (r.mapRel || "_memory-map/MAP.md") + "）。" +
                (r.preservedHandEdits?.length ? " 注意：检测到 " + r.preservedHandEdits.length + " 处手工改动已先保全。" : ""),
            });
          }
        } catch (e) {
          if (mounted.current) {
            if (![400,422].includes(e.status)) freeze("离线总图", e);
            setMapMsg({
              kind: "err",
              text: mapErrorText(e, "生成离线地图失败") +
                (e?.payload?.failedFiles?.length ? " 未写成的页：" + e.payload.failedFiles.join("、") : ""),
            });
          }
        } finally { sideWrite.current = false; if (mounted.current) setOfflineBusy(false); }
      }

      // 离开原页面前捕获定位，不在意见表单里重读选择区，也不把上次编辑的卡附到无关主线。
      function showOpinions() {
        if (boardView === "opinions") return;
        const map = boardView === "map";
        if (map) {
          setMapReturn(positions()); invalidate("thread", "query", "object", "diff", "expand", "audit");
        }
        if (!opinionText && !fault) {
          const selection = window.getSelection?.();
          const selectedText = selection?.anchorNode && panel.current.contains(selection.anchorNode) && panel.current.contains(selection.focusNode)
            ? String(selection).trim().slice(0, 600) : "";
          const context = map ? {
            page: "board:map:" + mapMode,
            returnLocation: expandedCtx?.address || mapSideItem?.address || selectedThreadId || "map",
            targetRef: expandedCtx?.ref || mapSideItem?.ref,
            targetCard: mapSideItem?.cardKey || (!expandedCtx && !mapQueryRes ? thNow?.subjectCard : undefined),
            targetVersion: expandedCtx?.version || mapSideItem?.version || mapQueryRes?.version || mapThread?.version || mapSnapshot?.version,
            contextSnippet: String(expandedCtx?.text || mapSideItem?.excerpt || "").slice(0,600),
          } : {
            page: "board:memory:" + target.kind, targetCard: target.entry, targetRef: selected?.rel,
            returnLocation: target.kind + (target.entry ? "/" + target.entry : ""), targetVersion: selected?.etag,
          };
          setOpinionContext(selectedText ? { ...context, selectedText, contextSnippet:selectedText } : context);
        }
        setBoardView("opinions"); setMapMsg(null);
      }
      async function submitOpinion() {
        if (!target.root || !opinionText.trim() || frozen || locked || halted.current || sideWrite.current) return;
        sideWrite.current = true;
        setOpinionBusy(true);
        try {
          const body = {
            root: target.root,
            op: "add",
            text: opinionText.trim(),
            sourceSurface: "dsh-board",
            sessionId: currentSid || null,
            ...(opinionBindCurrent ? opinionContext : { page: "board:opinions" }),
          };
          await boardFetch("/opinions.json", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          if (mounted.current) {
            setOpinionText("");
            await loadOpinions();
            if (mounted.current && !halted.current) setMapMsg({ kind: "ok", text: "意见已暂存至本项目共用队列。" });
          }
        } catch (e) {
          if (mounted.current) {
            if (![400,422].includes(e.status)) freeze("提交意见", e);
            setMapMsg({ kind: "err", text: "提交意见失败：" + errText(e) });
          }
        } finally {
          sideWrite.current = false; if (mounted.current) setOpinionBusy(false);
        }
      }

      async function removeOrDismissOpinion(id, op, userReply) {
        if (!target.root || !id || frozen || locked || halted.current || sideWrite.current) return;
        if (op === "delete" && !window.confirm("删除这条暂存意见？此操作不能撤销。")) return;
        sideWrite.current = true; setOpinionBusy(true);
        try {
          await boardFetch("/opinions.json", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ root: target.root, op, id, ...(userReply ? { userReply } : {}) }),
          });
          if (mounted.current) {
            setOpinionReply((state) => { const next = { ...state }; delete next[id]; return next; });
            await loadOpinions();
          }
        } catch (e) {
          if (mounted.current) {
            if (![400,422].includes(e.status)) freeze("操作意见", e);
            setMapMsg({ kind: "err", text: "操作意见失败：" + errText(e) });
          }
        } finally { sideWrite.current = false; if (mounted.current) setOpinionBusy(false); }
      }

      function navigate(next) {
        if (submitting.current || boardPendingWrite || locked) return;
        const destination = { root: next.root ?? target.root, kind: next.kind ?? target.kind, entry: next.entry ?? target.entry };
        if (boardKey(destination) === boardKey(target)) return;
        requestSeq.current += 1; previewSeq.current += 1;
        boardLastLocation = destination;
        setLoading(true); setBoard(null); setDraft(null); setPreview(null); setMsg(null); setMapMsg(null); setCopied(""); setInputMode("md"); setShowRendered(true);
        if (destination.kind !== target.kind) setFilter("");
        setTarget(destination);
        if (destination.root !== target.root) { setQuery(""); setOffset(0); searchSeq.current += 1; }
      }
      function changeDraft(patch) {
        if (!canWrite || halted.current || locked || !draft) return;
        const next = { ...draft, ...patch };
        if (!boardDrafts.has(key) && boardDrafts.size >= BOARD_DRAFT_LIMIT) {
          setMsg({ kind: "err", text: "已暂存 24 份草稿。请先保存或下载并放弃一份草稿，再继续编辑；已有草稿不会被驱逐。" }); return;
        }
        let chars = JSON.stringify(next).length;
        for (const [otherKey, value] of boardDrafts) if (otherKey !== key) chars += JSON.stringify(value).length;
        if (chars > BOARD_DRAFT_CHARS) {
          setMsg({ kind: "err", text: "本页草稿容量已满（约 200 万字符），此次输入未接受。请先下载或保存已有草稿。" }); return;
        }
        boardDrafts.set(key, boardClone(next)); setDraft(next); setDraftCount(boardDrafts.size);
        setPreview(null); previewSeq.current += 1;
        setMsg((previous) => previous?.source === "preview" || previous?.kind === "ok" ? null : previous);
      }
      function payload() {
        return {
          root: target.root, kind: target.kind, entry: target.entry || "",
          mode: journal ? "append" : "replace", ifMatch: draft?.ifMatch,
          ...(structured ? { fields: draft.fields } : { content: draft.text }),
        };
      }
      async function submit(isPreview) {
        if (!canWrite || halted.current || !draft || submitting.current || boardPendingWrite || locked) return;
        const capturedKey = key;
        const captured = boardDrafts.get(key);
        const body = payload();
        const seq = ++previewSeq.current;
        submitting.current = true;
        if (isPreview) setPreviewing(true);
        else { setSaving(true); boardPendingWrite = { key: capturedKey }; boardPublishWrite(); }
        const requestController = new AbortController();
        const timeout = setTimeout(() => requestController.abort(), 30000);
        try {
          const result = await boardFetch(isPreview ? "/preview.json" : "/board.json", {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: requestController.signal,
          });
          if (!isPreview) {
            if (boardDrafts.get(capturedKey) === captured) boardDrafts.delete(capturedKey);
            const warnings = [result.warning, result.backupFailed ? "备份失败：" + errText(result.backupFailed) : null,
              result.backup?.ok === false ? "备份失败：" + (result.backup.reason || "原因未知") : null].filter(Boolean);
            boardRememberOutcome(capturedKey, {
              kind: warnings.length ? "warn" : "ok",
              text: "正文已保存到「" + boardKindLabel(body.kind) + "」" + (body.entry ? " / " + body.entry : "") +
                "，修订 " + (result.revision ?? "—") + "。" + (warnings.length ? " 注意：" + warnings.map(errText).join("；") + " 请检查回执，不要重复提交。" : ""),
            });
          }
          if (!mounted.current || boardKey(locationRef.current) !== capturedKey) return;
          if (isPreview) {
            if (seq === previewSeq.current) setPreview(result.text || "");
            setMsg({ kind: "ok", source: "preview", text: "格式校验通过。下方是服务端生成的实际 Markdown；预览没有写入文件。" });
          } else {
            setDraftCount(boardDrafts.size);
            setRefresh((value) => value + 1);
            setMsg(boardWriteOutcomes.get(capturedKey));
            // settle 的订阅通知驱动固定 target 重读，跨卸载实例也会收到。
          }
        } catch (error) {
          const outcome = {
            kind: "err", text: (requestController.signal.aborted ? "请求超过 30 秒，已停止等待。" : errText(error)) +
              (isPreview ? " 预览未完成，草稿已保留。" : " 草稿及原版本凭据已保留。写入结果可能未知；先刷新核对，不要盲目重试追加。"),
          };
          if (!isPreview) boardRememberOutcome(capturedKey, outcome);
          if (mounted.current && boardKey(locationRef.current) === capturedKey) {
            setMsg(outcome);
            if (![400, 422].includes(error.status)) freeze(isPreview ? "校验" : "保存", error);
          }
        } finally {
          clearTimeout(timeout);
          submitting.current = false;
          if (!isPreview) { boardPendingWrite = null; boardPublishWrite(); }
          if (mounted.current) { setSaving(false); setPreviewing(false); }
        }
      }
      function discard() {
        if (frozen || halted.current || locked || submitting.current || boardPendingWrite) return;
        if (dirty && !window.confirm("放弃这一条未保存的草稿，并重新读取磁盘原文？其他草稿不会受影响。")) return;
        boardDrafts.delete(key); boardWriteOutcomes.delete(key); setDraftCount(boardDrafts.size); setMsg(null); setLoading(true); setRefresh((value) => value + 1);
      }
      function downloadDraft() {
        if (!draft) return;
        const asFields = ["goals", "lessons", "decisions", "section"].includes(draft.editorType);
        const data = asFields ? JSON.stringify({ ...target, fields: draft.fields, ifMatch: draft.ifMatch,
          note: "未保存草稿；fields 为结构化字段，不是协议 Markdown。" }, null, 2) : draft.text;
        const url = URL.createObjectURL(new Blob([data], { type: asFields ? "application/json;charset=utf-8" : "text/markdown;charset=utf-8" }));
        const anchor = document.createElement("a");
        anchor.href = url; anchor.download = "ledger-" + target.kind + "-" + (target.entry || "draft").replace(/[^a-z0-9_-]/gi, "_") + (asFields ? ".json" : ".md");
        anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      const button = (text, onClick, disabled, primary, extra) => h("button", {
        type: "button", onClick, disabled: !!disabled, className: "plb-button" + (primary ? " plb-primary" : ""), ...extra,
      }, text);
      const fieldLabel = {
        title: "标题", body: "正文（支持 Markdown，编号与标题级别由系统保留）", parent: "父目标 ID（根目标填 -）", status: "状态", kr: "关键结果（每行一条）",
        lessons: "目标教训（每行一条）", type: "类型", kind: "分类", symptom: "观察到的症状", cause: "根因（教训必填）",
        source: "证据出处（经验必填）", fix: "正确做法 / 修改入口", scope: "适用范围", files: "相关文件（每行一个）",
      };
      function renderField(name) {
        const value = draft?.fields?.[name];
        const editor = selected.editor;
        // L/E 是条目身份，不是可原地切换的显示分类。
        if (name === "type") return h("div", { key: name, className: "plb-field" },
          h("span", null, "类型（由条目身份固定）"), h("strong", null, editor.fields.type || value),
          h("span", { className: "plb-muted" }, "经验 / 教训不能原地互换；如需另一类型，请新增对应条目。"));
        const options = name === "status" ? editor.statuses : name === "kind"
          ? (editor.fields.type === "经验" ? editor.experienceKinds : editor.lessonKinds) : null;
        const array = ["kr", "lessons", "files"].includes(name);
        const multiline = array || ["body", "symptom", "cause", "source", "fix", "scope"].includes(name);
        const onChange = (event) => {
          const fields = { ...draft.fields, [name]: array ? event.target.value.split("\n") : event.target.value };
          changeDraft({ fields });
        };
        return h("label", { key: name, className: "plb-field" + (name === "body" ? " plb-wide" : "") }, h("span", null, fieldLabel[name] || name),
          options ? h("select", { value: value ?? "", onChange, disabled: !canWrite || locked },
            !(options || []).includes(value) ? h("option", { value: value ?? "" }, value || "请选择") : null,
            options.map((item) => h("option", { key: item, value: item }, item)))
            : h(multiline ? "textarea" : "input", {
              value: array ? (Array.isArray(value) ? value.join("\n") : value || "") : value ?? "",
              onChange, readOnly: !canWrite || locked, rows: name === "body" ? 12 : multiline ? 3 : undefined,
            }));
      }
      const draftLocations = Array.from(boardDrafts.keys()).map((draftKey) => {
        const [root, kind, entry] = JSON.parse(draftKey); return { root, kind, entry, draftKey };
      }).filter(d => d.root === target.root);
      const threads = mapData.threadDetails || [];
      const pending = t => t.pending ?? (t.relations || []).some(r => r.confirmed !== true);
      const visible = React.useMemo(() => threads.filter(t => (!onlyPending || pending(t)) &&
        (!threadFilter || [t.id, t.subjectCard, t.title, ...(t.aliases || []), ...(t.items || []).map(i => i.cardKey)].join(" ").toLowerCase().includes(threadFilter.trim().toLowerCase()))),
        [threads, onlyPending, threadFilter]);
      const thNow = mapThread?.thread || threads.find(t => t.id === selectedThreadId);
      const oldRule = target.kind === "decisions" && target.entry && threads.find(t => t.subjectCard?.toUpperCase() === target.entry.toUpperCase());
      const stamp = (label, data) => data && h("div", { className: "plb-muted plb-stamp", title:data.version },
        label + " · 版本 " + String(data.version ?? data.revision ?? "未知").replace(/^([a-f0-9]{12})[a-f0-9]{20,}$/i,'$1…') + " · 读取 " + (data.readAt || "时间未知"));
      const notice = row => row?.noticeText ? h("div", {className:"plb-fact plb-rule"}, h("strong", null, "改口核对"),
        row.mapVersion ? h("div", {className:"plb-muted"}, "地图版本 " + row.mapVersion) : null, h("div", null, row.noticeText)) : null;
      const draftBody = () => ["goals", "lessons", "decisions", "section"].includes(draft?.editorType) ? JSON.stringify(draft.fields, null, 2) : draft?.text || "";
      const openOriginal = (it) => {
        const id = it?.cardKey;
        const kind = /^D\d+$/i.test(id) ? "decisions" : /^[LE]\d+$/i.test(id) ? "lessons" : /^g\d+$/i.test(id) ? "goals" : "";
        return kind && (!it.scope || it.scope === kind) ? button(fault ? "查看原卡" : "打开原卡", () => openCard(kind, id), locked || loading) : null;
      };
      function citations(list) {
        return list?.length ? h("details", null, h("summary", null, "用户原话与出处（" + list.length + "）"),
          list.map((x, i) => h("div", { className: "plb-mapitem", key: i }, h("div", null, x.text),
            h("span", { className: "plb-muted" }, (x.at || "时间未知") + " · " + (x.ref || "出处未知") + " "),
            x.address ? button("查看上下文", () => expandMapAddress(x.address)) : null))) : null;
      }
      function renderAudit() {
        const tri = v => v === true ? "是" : v === false ? "否" : "未知";
        return h("div", null, h("div", { className: "plb-actions" },
          button("查送达与采用", () => readLatest("audit", "读取对账记录", mapUrl("audit", { limit: 20 }), setAudit), loading || busyRead.audit),
          h("span", { className: "plb-muted" }, "全项目最近 20 条，送达不代表已回读或采用。")),
          audit ? h("div", null, stamp("独立查询 · 对账", audit),
            audit.badLines ? h("p", { className: "plb-error" }, "存在无法解析的记录：" + audit.badLines) : null,
            audit.records?.length ? h("div", { className: "plb-list" }, audit.records.map((a,i) => h("div", { key: i, className: "plb-mapitem" },
              h("strong", null, [a.at || "时间未知", a.surface || a.client || "端未知", a.model || "模型未知", a.stage || a.kind].join(" · ")),
              h("div", null, "送达：" + tri(a.deliveryOk) + "　接续成功：" + tri(a.continuationOk) + "　采用证据：" +
                ({ fetched: "已回读", cited: "已引用", verified: "已核验" }[a.adoption] || "未知")),
              h("div", { className: "plb-muted" }, "资料版本：" + (Object.keys(a.versions || {}).length ? JSON.stringify(a.versions) : "未知")),
              a.note ? h("div", null, a.note) : null))) : h("p", null, "暂无对账证据。")) : null);
      }
      const changes = React.useMemo(() => {
        if (!previousMap) return [];
        const old = new Map(previousMap.threadDetails.map(t => [t.id, t]));
        const changes = [];
        for (const t of threads) {
          const prev = old.get(t.id); old.delete(t.id);
          if (!prev || JSON.stringify(prev) !== JSON.stringify(t)) changes.push([prev, t]);
        }
        for (const t of old.values()) changes.push([t, null]);
        return changes;
      }, [previousMap, threads]);
      function compareMap() {
        const describe = t => t ? [t.title, pending(t) ? "待核" : "", t.current?.summary || "无明确结论", ...(t.current?.conditions || []),
          ...(t.items || []).map(i => (i.cardKey || i.ref) + "@" + (i.version || "未知"))].filter(Boolean).join(" · ") : "无此主线";
        return h("details", null, h("summary", null, "对比刷新前后 · 主线变化 " + changes.length + " 条"), stamp("上次概览", previousMap),
          changes.map(([a,b], i) => h("div", { key:i, className:"plb-mapitem" }, h("div", null, "之前：" + describe(a)), h("div", null, "现在：" + describe(b)),
            b && b.id !== selectedThreadId ? button("定位主线", () => selectThread(b.id)) : null)));
      }
      const searchResults = query.trim() ? h("aside", { className: "plb-results", "aria-label": "搜索结果" },
        h("div", { className: "plb-actions" }, h("strong", null, "全项目搜索"),
          h("span", { role: "status" }, search.busy ? "正在搜索…" : search.error || ((search.errors?.length ? "已读取部分中找到 " : "共 ") + search.total + " 条")),
          search.readAt ? stamp("独立查询 · 记忆", search) : null,
          search.total > 40 || offset ? h(React.Fragment, null,
            button("上一页", () => setOffset(Math.max(0, offset - 40)), locked || search.busy || offset === 0),
            button("下一页", () => setOffset(offset + 40), locked || search.busy || offset + 40 >= search.total)) : null),
        search.errors?.length ? h("div", { className: "plb-notice plb-error", role: "alert" }, "搜索结果不完整，以下内容未读取成功：", search.errors.map((item, index) =>
          h("div", { key: index }, typeof item === "string" ? item : boardKindLabel(item.kind) + (item.key ? " / " + item.key : "") + "：" + (item.reason || item.error || "原因未知")))) : null,
        h("div", { className: "plb-list" }, search.items.map((item, index) =>
          button(h(React.Fragment, null, h("span", { className: "plb-key" }, boardKindLabel(item.kind) + " " + (item.key || "全文")),
            h("span", { className: "plb-title" }, displayTitle(item.title,item.key)), h("span", { className: "plb-snippet plb-wide" }, item.snippet)),
            () => openCard(item.kind, item.key || ""), locked || loading, false, { key: index, className: "plb-button plb-item", title: item.title }))),
        !search.busy && !search.error && !search.errors?.length && search.total === 0 ? h("p", { className: "plb-muted" }, "没有匹配条目。试试编号、较短的关键词，或清除搜索浏览目录。") : null) : null;
      return h("section", { className: "plb-board", ref: panel, "aria-label": "项目台账工作台", "aria-busy": loading || saving,
        onKeyDown: e => {
          if (e.isComposing || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
          if (e.key.toLowerCase() === "f") { e.preventDefault(); searchInput.current?.focus(); }
          if (e.key.toLowerCase() === "s" && boardView === "memory") { e.preventDefault(); if (dirty && canWrite) submit(false); }
        } },
        h("style", null, `
          .plb-board{height:100%;min-height:0;overflow:auto;box-sizing:border-box;padding:16px;padding-inline-start:max(16px,var(--dsh-frame-leading-clearance,0px));background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.5;container-type:inline-size}
          html[data-platform="darwin"] .plb-board{padding-top:max(16px,var(--dsh-frame-top-clearance,0px))}
          .plb-board *{box-sizing:border-box}.plb-head,.plb-actions,.plb-tabs{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.plb-head h2{font-size:18px;margin:0}.plb-context{overflow-wrap:anywhere;margin:8px 0;color:var(--dsw-alias-label-secondary)}
          .plb-board input,.plb-board select,.plb-board textarea,.plb-button{font:inherit;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:7px 9px;max-width:100%;min-width:0}.plb-board textarea{resize:vertical}.plb-board input:focus-visible,.plb-board textarea:focus-visible,.plb-board select:focus-visible,.plb-button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
          .plb-button{cursor:pointer;min-height:34px;text-align:left}.plb-button:disabled{opacity:.55;cursor:not-allowed}.plb-primary{border-color:var(--dsw-alias-brand-primary);font-weight:600}.plb-button[aria-current=true],.plb-button[aria-pressed=true]{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-2)}
          .plb-tabs{margin:12px 0}.plb-grid{display:grid;grid-template-columns:minmax(180px,260px) minmax(0,1fr);gap:16px}.plb-nav{min-width:0}.plb-nav input{width:100%;margin-bottom:8px}.plb-list{display:flex;flex-direction:column;gap:4px;max-height:55vh;overflow:auto}.plb-list .plb-button{white-space:normal;overflow-wrap:anywhere}.plb-editor{min-width:0;display:flex;flex-direction:column;gap:10px}.plb-editor h3{margin:0;font-size:15px}.plb-text{width:100%;min-height:260px;font-family:ui-monospace,monospace!important}.plb-form{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.plb-field{display:flex;flex-direction:column;gap:4px}.plb-field textarea{min-height:82px}.plb-notice{padding:10px 12px;margin:8px 0;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;overflow-wrap:anywhere}.plb-error{color:var(--dsw-alias-state-error-primary)}.plb-muted{color:var(--dsw-alias-label-secondary);font-size:12px}.plb-preview{white-space:pre-wrap;overflow-wrap:anywhere;max-height:55vh;overflow:auto;padding:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px}.plb-searchbox{flex:1;min-width:180px!important}.plb-snippet{display:block;font-size:12px;color:var(--dsw-alias-label-secondary);margin-top:3px}.plb-project{flex:1;max-width:620px!important}.plb-drafts{margin:8px 0}.plb-drafts summary{cursor:pointer}
          .plb-wide{grid-column:1/-1}
          @container (max-width:650px){.plb-grid{grid-template-columns:minmax(0,1fr)}.plb-list{max-height:220px}.plb-form{grid-template-columns:minmax(0,1fr)}.plb-text{min-height:220px}}
          @media(max-width:700px){.plb-board{padding:12px;padding-top:max(12px,var(--dsh-frame-top-clearance,0px));padding-inline-start:max(12px,var(--dsh-frame-leading-clearance,0px))}.plb-board input,.plb-board textarea,.plb-board select{font-size:16px}.plb-button{min-height:40px}}
          /* 编号与标题分轨；flex 列表内按实际行高滚动，不把长标题挤到下一行按钮下。 */
          .plb-list>*{flex:none;min-width:0;overflow-wrap:anywhere}
          .plb-list .plb-item{display:grid;grid-template-columns:fit-content(36%) minmax(0,1fr);align-items:baseline;gap:2px 8px;padding:6px 10px;min-height:30px}
          .plb-item .plb-key{font:600 12px/1.7 ui-monospace,monospace;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary);min-width:0}
          .plb-item .plb-title{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;min-width:0;overflow:hidden;white-space:normal;line-height:1.5;overflow-wrap:anywhere}
          .plb-item:is(:hover,:focus-visible,[aria-current=true]) .plb-title{display:block;overflow:visible}
          .plb-item[aria-current=true] .plb-title{font-weight:600}
          .plb-list .plb-plain{white-space:normal;overflow-wrap:anywhere;text-align:left}
          /* ── 收敛观感：更少的边框、更稳的层级 ── */
          .plb-board{overflow-wrap:anywhere;font-size:14px;line-height:1.55;font-variant-numeric:tabular-nums;scrollbar-gutter:stable}
          .plb-head{gap:10px}
          .plb-head h2{font-size:16px;font-weight:600;letter-spacing:.01em}
          .plb-tabs{margin:10px 0 8px;gap:4px;padding:3px;border-radius:9px;background:var(--dsw-alias-bg-layer-1)}
          .plb-tabs .plb-button{border-color:transparent;background:transparent;min-height:28px;padding:4px 10px;border-radius:7px}
          .plb-tabs .plb-button[aria-pressed=true]{background:var(--dsw-alias-bg-layer-2);border-color:transparent}
          .plb-tabs .plb-button[data-off=true]{color:var(--dsw-alias-label-secondary)}
          .plb-nav h3,.plb-editor h3{font-size:15px;font-weight:600;margin:0 0 6px}
          .plb-list{gap:2px;max-height:60vh;padding-right:2px}
          .plb-list .plb-button{padding:6px 10px;min-height:30px;border-color:transparent;background:transparent;border-radius:7px}
          .plb-list .plb-button:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}
          .plb-list .plb-button[aria-current=true]{background:var(--dsw-alias-bg-layer-2);border-color:transparent;box-shadow:inset 2px 0 0 var(--dsw-alias-brand-primary)}
          .plb-editor{gap:12px}
          .plb-preview{border-color:transparent;background:var(--dsw-alias-bg-layer-1);border-radius:9px;padding:14px}
          /* ── Markdown 渲染体 ── */
          .plb-md{overflow-wrap:anywhere;font-size:13.5px;line-height:1.75;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border-radius:9px;padding:14px;max-height:58vh;overflow:auto}
          .plb-md>:first-child{margin-top:0}.plb-md>:last-child{margin-bottom:0}
          .plb-md h1,.plb-md h2,.plb-md h3,.plb-md h4{margin:1.05em 0 .4em;line-height:1.35;font-weight:650}
          .plb-md h1{font-size:19px}.plb-md h2{font-size:16.5px}.plb-md h3{font-size:15px}.plb-md h4{font-size:13.5px}
          .plb-md p{margin:.5em 0}
          .plb-md ul,.plb-md ol{margin:.45em 0;padding-left:1.4em}
          .plb-md li{margin:.2em 0}
          .plb-md code{font-family:ui-monospace,monospace;font-size:.92em;padding:.1em .34em;border-radius:4px;background:var(--dsw-alias-bg-layer-2)}
          .plb-md pre{margin:.65em 0;padding:10px 12px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);overflow:auto;max-height:45vh}
          .plb-md pre code{padding:0;background:none}
          .plb-md blockquote{margin:.65em 0;padding:.1em 0 .1em .8em;border-left:2px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}
          .plb-md hr{border:0;border-top:1px solid var(--dsw-alias-border-l2);margin:.9em 0}
          .plb-md table{border-collapse:collapse;margin:.65em 0;font-size:12.5px}
          .plb-md th,.plb-md td{border:1px solid var(--dsw-alias-border-l2);padding:4px 8px;text-align:left}
          .plb-md th{background:var(--dsw-alias-bg-layer-2);font-weight:600}
          .plb-md a{color:var(--dsw-alias-brand-primary);text-decoration:underline}
          /* ── 编辑模式分段器 ── */
          .plb-seg{display:inline-flex;gap:2px;padding:2px;border-radius:8px;background:var(--dsw-alias-bg-layer-1)}
          .plb-mapitem{padding:8px 0;border-top:1px solid var(--dsw-alias-border-l2)}.plb-mapitem:first-of-type{border-top:0}
          .plb-side{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;align-items:start}
          .plb-side-col{min-width:0;display:flex;flex-direction:column;gap:6px}
          .plb-side-col h4{margin:0;font-size:12px;font-weight:650;color:var(--dsw-alias-label-secondary)}
          @container (max-width:650px){.plb-side{grid-template-columns:minmax(0,1fr)}}
          .plb-seg .plb-button{border-color:transparent;background:transparent;min-height:26px;padding:3px 10px;font-size:12px;border-radius:6px}
          .plb-seg .plb-button[aria-pressed=true]{background:var(--dsw-alias-bg-layer-2);font-weight:600}
          .plb-fieldset{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
          .plb-board :is(.plb-muted,.plb-snippet){font-size:13px}
          .plb-board :is(.plb-head,.plb-actions,.plb-seg,.plb-tabs,.plb-editor,.plb-fieldset)>*{min-width:0;max-width:100%}
          .plb-board .plb-searchbox{flex:1 1 16em;min-width:0!important}
          .plb-board .plb-project{flex:1 1 16em;max-width:100%!important}
          .plb-seg{flex-wrap:wrap;align-self:flex-start}
          .plb-board summary{cursor:pointer;padding:4px 0}
          .plb-board input::placeholder,.plb-board textarea::placeholder{color:var(--dsw-alias-label-secondary);opacity:1}
          .plb-rule{white-space:pre-wrap;max-height:30vh;overflow:auto}
          .plb-board :is(summary,button,input,select,textarea,a):focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
          .plb-board :is(button,summary,a,select):not(:disabled):hover{background-color:var(--dsw-alias-bg-layer-2)}
          .plb-board :is(summary,button,a):not(:disabled):active{opacity:.75}
          @media(prefers-reduced-motion:no-preference){.plb-button:not(:disabled):hover{transition:background-color .12s ease-out}}
          .plb-board .plb-tabs .plb-button[aria-current=true],.plb-board .plb-seg button[aria-pressed=true]{opacity:1;font-weight:600;background:var(--dsw-alias-bg-base);box-shadow:0 1px 3px var(--dsw-alias-border-l2)}
          .plb-board .plb-grid{grid-template-columns:clamp(230px,30%,360px) minmax(0,1fr);gap:20px;align-items:start}
          .plb-map .plb-nav{position:sticky;top:0}
          .plb-map .plb-nav .plb-fieldset{margin-bottom:6px}
          .plb-map .plb-nav h3{margin:0}
          .plb-map .plb-nav .plb-list{max-height:clamp(200px,55vh,760px)}
          .plb-map .plb-nav .plb-threads .plb-item{grid-template-columns:minmax(3.4em,18%) minmax(0,1fr);align-items:start;padding:9px 8px}
          .plb-threads .plb-key{font-family:inherit;font-weight:600}
          .plb-key small{display:block;font:inherit;color:var(--dsw-alias-label-primary)}
          .plb-reading{max-height:clamp(320px,72vh,1100px);overflow:auto;padding:0 8px 12px;scrollbar-gutter:stable}
          .plb-reading h4{font-size:14px;margin:14px 0 6px}.plb-reading p{margin:4px 0 8px}
          .plb-board .plb-results{margin:8px 0}.plb-results .plb-list{max-height:22vh}
          .plb-fact{padding:12px 14px;background:var(--dsw-alias-bg-layer-1);border-radius:8px;line-height:1.7}
          .plb-fact strong{font-size:16px}.plb-fact .plb-actions{margin-top:6px}
          .plb-board .plb-stamp{font-variant-numeric:tabular-nums}
          .plb-board .plb-freeze{background:var(--dsw-alias-bg-layer-1);padding:10px 12px;margin-block:8px;border-radius:6px}
          .plb-board .plb-mapitem .plb-actions{margin-top:6px}
          .plb-map .plb-button,.plb-board .plb-actions button{padding:4px 9px;min-height:30px}
          .plb-board .plb-md{font-size:16px}.plb-board .plb-field{min-width:0}
          @container (max-width:650px){.plb-board .plb-grid{grid-template-columns:minmax(0,1fr);gap:12px}.plb-map .plb-nav{position:static}.plb-map .plb-nav .plb-list{max-height:24vh}.plb-reading{padding-inline:0;max-height:none}}
          @container (max-width:460px){.plb-board .plb-searchbox{flex-basis:100%}.plb-board .plb-tabs .plb-button{padding:4px 7px}.plb-board .plb-context{margin:4px 0}}
        `),
        h("header", { className: "plb-head" }, h(LedgerIcon, { size: 22 }), h("h2", null, "项目台账"),
          h("select", { className: "plb-project", "aria-label": "选择项目", value: target.root, disabled: locked,
            onChange: (event) => navigate({ root: event.target.value, kind: "active", entry: "" }) },
            h("option", { value: "", disabled: true }, "选择项目…"),
            target.root && !projects.some((project) => project.root === target.root) ? h("option", { value: target.root }, target.root) : null,
            projects.map((project) => h("option", { key: project.root, value: project.root }, (project.name || project.root) + " — " + project.root))),
          button("定位当前会话项目", () => { boardLastLocation = null; navigate({ root: "", kind: "active", entry: "" }); setRefresh((value) => value + 1); }, locked || !currentSid),
          button(loading ? "读取中…" : fault ? "重试整页刷新" : "刷新（保留草稿）", refreshPage, locked || loading)),
        h("p", { className: "plb-context" }, target.root ? "已固定项目：" + target.root + " · " + (board?.layout === "v3" ? "独立目录 V3" : board ? "平铺目录 V2" : "读取中") + " · 修订 " + (board?.revision ?? "—")
          : currentSid ? "正在解析当前主会话的项目；未登记时请显式选择。" : hasSessionHook ? "没有唯一的当前主会话。请选择项目，不会按最近活动猜测。" : "当前环境未提供会话选择接口。请选择项目；最近活跃仅作列表参考。"),
        fault ? h("div", { className:"plb-freeze", role:"alert" },
          h("div", { className: "plb-actions" }, h("strong", { className:"plb-error" }, "只读 · " + fault.source + "：" + fault.issue + "，已停止写入。"),
            button("复制脱敏诊断", () => copyText("诊断", fault.diagnostic))),
          h("div", null, "保留同项目可用快照，草稿可复制。整页刷新成功前暂停编辑、保存与意见操作；新查询单独标注版本。"),
          h("details", null, h("summary", null, "查看诊断内容"), h("code", null, fault.diagnostic))) : null,
        copied ? h("div", { role: "status" }, copied) : null,
        h("div", { className: "plb-actions" }, h("input", { className: "plb-searchbox", ref: searchInput, type: "search", value: query, maxLength: 300,
          "aria-label": "全局搜索", placeholder: "全局搜索 · 编号、标题、正文，回车查地图", disabled: !target.root || locked,
          onKeyDown: e => { if (!e.nativeEvent.isComposing && e.key === "Enter" && !loading) runMapSearch(); },
          onChange: (event) => resetQuery(event.target.value) }),
          button("查地图", () => runMapSearch(), !query.trim() || loading || locked || busyRead.query),
          query ? button("清除搜索", () => resetQuery(""), locked) : null),
        h("nav", { className: "plb-tabs", "aria-label": "记忆类别" },
          button("大记忆地图", returnToMap, locked || !target.root, boardView === "map",
            { key: "__map", "aria-current": boardView === "map" ? "true" : undefined }),
          boardKinds.map(([kind, title]) =>
            button(title, () => openCard(kind, ""), locked || !target.root || (loading && !board) || (boardView === "memory" && kind === target.kind), false,
              { key: kind, "aria-current": boardView === "memory" && kind === target.kind ? "true" : undefined,
                "data-off": offKinds.has(kind) ? "true" : undefined,
                title: offKinds.has(kind) ? "本项目未登记这一类记忆（正常状态，不是读取失败）" : undefined })),
          button("意见暂存" + (opinionsData.openCount ? " (" + opinionsData.openCount + ")" : ""),
            showOpinions, locked || !target.root || loading, boardView === "opinions",
            { key: "__opinions", "aria-current": boardView === "opinions" ? "true" : undefined })),
        searchResults,
        Object.keys(busyRead).length ? h("div", { role:"status" }, Object.values(busyRead).join("、") + "中…") : null,
        mapMsg ? h("div", { className: "plb-notice" + (mapMsg.kind === "err" ? " plb-error" : ""), role: "status" }, mapMsg.text) : null,
        !target.root ? h("div", { role:"status" }, msg?.text || "请选择项目。") : null,
        boardView === "map" && target.root ? h("section", { className: "plb-editor plb-map", "aria-label": "大记忆地图浏览" },
          h("div", { className: "plb-fieldset" }, mapSnapshot ? stamp("DSH · 只读浏览 · 概览快照", mapSnapshot) : "DSH · 只读浏览 · 暂无概览快照",
            h("div", { className: "plb-actions" },
              button("返回上一位置（" + mapTrail.length + "）", popMapTrail, !mapTrail.length || loading),
              button(offlineBusy ? "生成中…" : "生成只读离线总图 (MAP.md)", generateOfflineMap, frozen || locked))),
          mapSnapshot || mapQueryRes || expandedCtx ? h("div", { className: "plb-grid" },
            h("aside", { className: "plb-nav", "aria-label":"问题主线" },
              h("div", { className: "plb-fieldset" }, h("h3", null, "问题主线 " + visible.length + " / " + threads.length),
                button("只看待核", () => setOnlyPending(v => !v), false, false, { "aria-pressed": onlyPending })),
              h("input", { type:"search", value:threadFilter, placeholder:"筛选主线", "aria-label":"筛选主线", onChange:e => setThreadFilter(e.target.value) }),
              h("div", { className:"plb-list plb-threads" }, visible.map(t => {
                const id = t.subjectCard || (t.id.length > 10 ? '主线' : t.id);
                const title = displayTitle(t.title, id) || "未命名主线";
                return button(h(React.Fragment, null, h("span", { className:"plb-key" }, id, pending(t) ? h("small", null, "待核") : null),
                  h("span", { className:"plb-title" }, title)), () => selectThread(t.id), loading, false,
                  { key:t.id, className:"plb-button plb-item", title:(t.subjectCard || t.id) + "　" + title, "aria-current": t.id === selectedThreadId ? "true" : undefined });
              })), !visible.length ? h("p", { className:"plb-muted" }, !mapSnapshot ? "主线快照不可用。" : threads.length ? "未匹配主线，请调整筛选条件。" : "暂无问题主线，可先从全局搜索查原文。") : null),
            h("div", { className:"plb-editor" },
              h("div", { className:"plb-actions" }, button("项目概览", () => selectThread(""), loading, false,
                { "aria-pressed": !selectedThreadId && mapMode === "current" }),
                thNow ? h("strong", null, thNow.title, pending(thNow) ? "（待核）" : "") : null),
              thNow && mapThread ? stamp("独立查询 · 主线详情", mapThread) : null,
              mapThread && mapThread.version !== mapData.version ? h("div", { role:"status" }, "主线和概览版本不同，请刷新整页后核对。") : null,
              thNow?.partial ? h("div", { role:"status" }, "此主线仅展示部分资料，省略 " + thNow.omittedCount + " 条。") : null,
              h("div", { className: "plb-seg", role: "group", "aria-label": "主线读法" },
                MAP_READ_MODES.map(([mode, label]) => button(label, () => { if (mode !== mapMode || mapQueryRes || busyRead.query) { pushMapTrail(); setMapMode(mode); } },
                  loading || (!thNow && ["timeline", "tree", "current"].includes(mode)), false,
                  { key:mode, "aria-pressed": Boolean(!mapQueryRes && (thNow || mapMode !== "current") && mapMode === mode) }))),
              h("div", { className:"plb-editor plb-reading", tabIndex:0, "aria-label":"地图阅读区" },
              previousMap ? h(React.Fragment, null, compareMap()) : null,
              mapSnapshot && !thNow && mapMode === "current" && !mapQueryRes ? h(React.Fragment, null,
              h("div", { className:"plb-fact" }, h("h3", null, "正在做什么"),
              (mapData.activeWork || []).length
                ? h("div", { className: "plb-list" }, mapData.activeWork.map((w, idx) =>
                    h("div", { key: idx, className: "plb-mapitem" }, (w.cardKey ? w.cardKey + " " : "") + w.title + " ",
                      w.address ? button("查看原文", () => expandMapAddress(w.address)) : null)))
                : h("p", { className: "plb-muted" }, "暂无显式推进中事项")),
              h("div", null, h("h3", null, "临时事项"),
                mapData.temporaryItems?.length ? h("div", { className:"plb-list" }, mapData.temporaryItems.map(w => h("div", { key:w.id, className:"plb-mapitem" },
                  h("strong", null, w.title || w.id), "　" + [{ exception:"一次性例外", interrupt:"插单", restore:"待恢复" }[w.kind] || w.kind,
                    { active:"进行中",restore_pending:"还原待核实" }[w.status] || w.status,w.needsCheck ? "待核" : ""].filter(Boolean).join(" / "),
                  w.impact ? h("div", null, "影响：" + w.impact + "　还原依据：" + (w.restoreBasis || "待核")) : null,
                  h("div", { className:"plb-muted" }, "范围：" + (w.scope || "待核") + (w.returnTo ? "　返回：" + w.returnTo : "") + "　" + (w.updatedAt || "")))))
                : h("p", { className:"plb-muted" }, Array.isArray(mapData.temporaryItems) ? "暂无未结清的临时事项。" : "本次读取未提供临时事项。")),
              // ★ 已结束与状态异常的事项单列，绝不冒充「正在做什么」（M75 / 引擎 workIssues）。
              (mapData.endedWork || []).length ? h("p", { className: "plb-muted" },
                "已结束事项 " + mapData.endedWork.length + " 条（不计入正在做什么）。") : null,
              (mapData.workIssues || []).length ? h("div", { className: "plb-notice plb-error", role: "alert" },
                "事项状态异常（单列，不当作当前工作）：" +
                mapData.workIssues.map((w) => (w.workId || w.id || "?") + " " + (w.status || "") + (w.reason ? "（" + w.reason + "）" : "")).join("；")) : null,
              citations(mapData.oralCorrections),
              h("h3", null, "覆盖与整理进度"),
              h("p", { className: "plb-muted" }, "覆盖：" + (mapData.coverage?.complete ? "完整" : "缺口 " + (mapData.coverage?.gapCount ?? "未知")) +
                " · 共 " + (mapData.coverage?.files || 0) + " 份 / " + (mapData.coverage?.segments || 0) + " 段；已整理 " +
                (mapData.curation?.processed || 0) + "/" + (mapData.curation?.totalManageable || 0) + "（已收录原件均可直查）。")) : null,
              mapQueryRes ? h("div", { className: "plb-notice" },
                h("h3", null, "地图检索结果（" + (mapQueryRes.items || []).length + "）"),
                stamp("独立查询 · " + (mapQueryRes.query || query), mapQueryRes),
                notice(mapQueryRes),
                citations(mapQueryRes.oralCorrections),
                mapQueryRes.mergeResolution ? h("p", { className: "plb-muted" },
                  "合并提示：" + (mapQueryRes.mergeResolution.switchHint || ""),
                  button("切到" + (mapQueryRes.purpose === "history" ? "现行" : "历史") + "视图",
                    () => runMapSearch({ query: mapQueryRes.query, purpose: mapQueryRes.purpose === "history" ? "current" : "history" }), false)) : null,
                (mapQueryRes.items || []).map((it, idx) => { const split = mapSplitRevisions(it); return h("div", { key: idx, className: "plb-mapitem" },
                  h("strong", null, (it.cardKey || it.ref) + " · " + displayTitle(it.title,it.cardKey)),
                  it.noticeText !== mapQueryRes.noticeText ? notice(it) : null,
                  it.hasRevision ? h("span", { className: "plb-error" }, " [⚠️此处已改]") : null,
                  (it.hasCandidateRevision || split.candidates.length) ? h("span", { className: "plb-muted" }, " [有候选修订·未确认]") : null,
                  it.curated === false ? h("span", { className: "plb-muted" }, " [已收录·未整理]") : null,
                  it.openOpinionsCount ? h("span", { className: "plb-muted" }, " [待澄清意见 " + it.openOpinionsCount + "]") : null,
                  h("div", { className: "plb-muted" }, "依据：" + (it.why || "范围收录") + (it.status ? " · 状态 " + it.status : "")),
                  it.divergence ? h("div", { className: "plb-muted" },
                    "分叉：" + it.divergence.branchPoint + "；" +
                    (it.divergence.branches || []).map((b) => (b.condition || "未标条件") + "→" + (b.fromCard || b.fromRef)).join("；")) : null,
                  split.confirmed.length ? h("div", { className: "plb-muted" },
                    "已确证变更：" + split.confirmed.map((r) => mapRelLabel(r)).join("；")) : null,
                  split.candidates.length ? h("div", { className: "plb-muted" },
                    "候选（未确认，不判已生效）：" + split.candidates.map((r) => mapRelLabel(r)).join("；")) : null,
                  it.asOfSummary ? h("div", { className: "plb-muted" }, "时点 " + it.asOfSummary.asOf + "：" +
                    ((it.asOfSummary.applicableAtDate || []).length
                      ? "当时已生效 " + it.asOfSummary.applicableAtDate.length + " 条（其中补录 " +
                        it.asOfSummary.applicableAtDate.filter((x) => x.backfilled).length + " 条）"
                      : "当时没有已生效的变更") +
                    ((it.asOfSummary.errorFixes || []).length ? "；纠正误记 " + it.asOfSummary.errorFixes.length + " 条" : "") +
                    ((it.asOfSummary.laterChanges || []).length ? "；之后才发生 " + it.asOfSummary.laterChanges.length + " 条" : "") +
                    ((it.asOfSummary.candidates || []).length ? "；候选（未确认）" + it.asOfSummary.candidates.length + " 条" : "") +
                    ((it.asOfSummary.unknownEffectiveAt || []).length ? "；生效日未知 " + it.asOfSummary.unknownEffectiveAt.length + " 条" : "")) : null,
                  h("div", { className: "plb-actions" },
                    openOriginal(it),
                    button("展开连续原文", () => expandMapAddress(it.address, { scope: it.scope, ref: it.ref, version: it.version }), false),
                    button("对照原文", () => { pushMapTrail(); setMapSideItem(it); setMapMode("side"); expandMapAddress(it.address, { scope: it.scope, ref: it.ref, version: it.version }); }, false),
                     button("以此对象为中心", () => { pushMapTrail(); setMapObjectRes(null); setMapOccRes(null); setMapObjectQuery(it.cardKey || it.title || ""); setMapMode("object"); }, false))); })) : null,
              // ── 读法①：先看目前结论和条件，再看关键转折 ──
              mapMode === "current" && !mapQueryRes ? (() => {
                const th = thNow;
                if (!th) return null;
                const head = th.current;
                const items = (th.items || []).filter(x => !head || !head.cardKey || x.cardKey !== head.cardKey).sort(mapByTimeDesc);
                const rels = th.coreRelations || mapThread?.relations || th.relations || [];
                const turning = rels.filter((r) => MAP_EFFECT_KINDS.has(r.kind)).slice().sort(mapByTimeDesc);
                const ids = new Set((th.items || []).map(i => i.cardKey).filter(Boolean));
                function group(label, entries) {
                  return entries.length ? h("div", null, h("h4", null, label + "（" + entries.length + "）"),
                    entries.map((r, i) => h("div", { className:"plb-mapitem", key:i },
                      h("strong", null, mapRelLabel(r)),
                      h("div", { className:"plb-muted" }, (r.confirmed === true ? "生效 " + (r.effectiveAt || "未知") : "方向与效力待核") +
                        " · 记录 " + (r.recordedAt || "未知") + " · " + (r.scopeNote || "范围未标注")),
                      r.condition ? h("div", null, "适用条件：" + r.condition) : null,
                      r.reason && !r.sourceLabel ? h("div", null, "理由：" + r.reason) : null,
                      r.evidenceContext || r.evidenceSnippet ? h("div", null, "依据：" + (r.evidenceContext || r.evidenceSnippet)) : null,
                      r.unchangedNote ? h("div", null, "仍保留：" + r.unchangedNote) : null,
                      r.evidenceRef ? button("查看依据 · " + r.evidenceRef + (r.evidenceLine ? " L" + r.evidenceLine : ""),
                        () => expandMapAddress("", {ref:r.evidenceRef, line:r.evidenceLine})) : null))) : null;
                }
                return h("div", null,
                  head ? h("div", { className: "plb-fact" },
                    h("strong", null, "卡片明文 · " + (head.cardKey || head.ref)),
                    h("p", null, head.summary),
                    h("div", null, "适用条件：" + (head.conditions?.join("；") || "未标注")),
                    head.rangePending ? h("div", null, "旧卡受影响范围待核，不据此推断整体失效。") : null,
                    h("div", { className: "plb-muted" }, "生效 " + (head.effectiveAt || "未知") + " · 记录 " + (head.recordedAt || "未知")),
                    h("div", { className: "plb-actions" },
                      openOriginal(head),
                      button("展开原文", () => expandMapAddress(head.address || "", { scope: head.scope, ref: head.ref }), false),
                      button("对照原文", () => { pushMapTrail(); setMapSideItem(head); setMapMode("side"); expandMapAddress(head.address || "", { scope: head.scope, ref: head.ref }); }, false))) :
                    h("p", { className:"plb-fact" }, "没有明确的现行结论。请核对原话与适用条件。"),
                  (!mapThread || mapThread.version === mapData.version) ? citations(mapData.oralCorrections?.filter(x => x.citedCards?.some(k => ids.has(k)))) : null,
                  h("h4", null, "关键转折（" + turning.length + "）"),
                  group("已确认", turning.filter(r => r.confirmed === true)),
                  group("候选 · 待核", turning.filter(r => r.confirmed !== true)),
                  mapThread?.relatedRelations?.length ? h("details", null, h("summary", null, "相关关系，不计入本主线转折"),
                    mapThread.relatedRelations.map((r,i) => h("p", {key:i}, mapRelLabel(r), r.confirmed === true ? "" : "（待核）"))) : null,
                  h("h4", null, "相关记忆（" + items.length + "）"),
                  items.map((it, idx) => h("div", { key: idx, className: "plb-mapitem" },
                    (it.cardKey ? it.cardKey + " · " : "") + (displayTitle(it.title,it.cardKey) || it.ref) + " ",
                    h("div", { className:"plb-actions" }, openOriginal(it),
                      button("展开原文", () => expandMapAddress(it.address || "", it)),
                      button("对照原文", () => { pushMapTrail(); setMapSideItem(it); setMapMode("side"); expandMapAddress(it.address, it); })))));
              })() : null,
              // ── 读法②：从最初问题开始，按时间顺序展开 ──
              mapMode === "timeline" ? (() => {
                const th = thNow;
                if (!th) return h("p", { className: "plb-muted" }, "选择左侧一条问题主线查看时间顺序。");
                const items = (th.items || []).slice().sort(mapByTimeAsc);
                return h("div", null,
                  h("h3", null, "② 时间顺序：" + th.title + "（" + items.length + " 条）"),
                  mapThreadLoading ? h("p", { className: "plb-muted" }, "正在读取完整主线…") : null,
                  items.length ? h("ol", { className: "plb-list" }, items.map((it, idx) => h("li", { key: idx, className: "plb-notice" },
                    h("strong", null, "生效 " + (it.effectiveAt || "未知") + " · " + (it.cardKey ? it.cardKey + " · " : "") + (displayTitle(it.title,it.cardKey) || it.ref)),
                    h("div", { className: "plb-muted" }, "记录于 " + (it.recordedAt || "未知") + (it.status ? " · 状态 " + it.status : "")),
                    h("div", { className: "plb-actions" },
                      openOriginal(it),
                      button("展开原文", () => expandMapAddress(it.address || "", { scope: it.scope, ref: it.ref }), false),
                      button("对照原文", () => { pushMapTrail(); setMapSideItem(it); setMapMode("side"); expandMapAddress(it.address || "", { scope: it.scope, ref: it.ref }); }, false)))))
                    : h("p", { className: "plb-muted" }, "这条主线暂无可排序的条目。"));
              })() : null,
              // ── 读法③：像树一样展开分支与合流 ──
              mapMode === "tree" ? (() => {
                const th = thNow;
                if (!th) return h("p", { className: "plb-muted" }, "选择左侧一条问题主线查看分支与合流。");
                const rels = (mapThread?.relations || th.relations || []).filter((r) => r.kind !== "unrelated");
                const incoming = new Map();
                for (const r of rels) {
                  const to = String(r.toCard || r.toRef || "").toUpperCase();
                  if (!to) continue;
                  incoming.set(to, (incoming.get(to) || 0) + 1);
                }
                const forks = rels.filter((r) => MAP_EFFECT_KINDS.has(r.kind) && r.confirmed === true && r.condition);
                const merges = [...incoming.entries()].filter(([, n]) => n >= 2);
                return h("div", null,
                  h("h3", null, "③ 分支与合流：" + th.title),
                  h("p", { className: "plb-muted" }, "分支 = 同一判断按条件分开；合流 = 多条来源指向同一张卡。范围不明时只标未知，不替你判归属。"),
                  h("h4", null, "关系边（" + rels.length + "）"),
                  rels.length ? h("div", { className: "plb-list" }, rels.map((r, idx) => h("div", { key: idx, className: "plb-notice" },
                    mapRelLabel(r) + (r.confirmed !== true ? "（待核）" : ""),
                    r.condition ? h("div", { className: "plb-muted" }, "适用条件：" + r.condition) : null,
                    h("div", { className: "plb-muted" }, r.scopeNote || r.evidenceSnippet || "范围未标注"))))
                    : h("p", { className: "plb-muted" }, "这条主线还没有已记录的关系边。"),
                  h("h4", null, "分叉（" + forks.length + "）"),
                  forks.length ? h("div", { className: "plb-list" }, forks.map((r, idx) => h("div", { key: idx, className: "plb-muted" },
                    (r.fromCard || r.fromRef) + " 按「" + r.condition + "」分出 → " + (r.toCard || r.toRef))))
                    : h("p", { className: "plb-muted" }, "没有按条件分叉的记录。"),
                  h("h4", null, "合流（" + merges.length + "）"),
                  merges.length ? h("div", { className: "plb-list" }, merges.map(([key, n]) => h("div", { key, className: "plb-muted" },
                    key + " 收到 " + n + " 条来源；先回查原始依据，仍不能判定才并列未决。")))
                    : h("p", { className: "plb-muted" }, "没有多条来源指向同一张卡的情况。"));
              })() : null,
              // ── 读法④：以某个对象为中心，看周围直接相关的记忆 ──
              mapMode === "object" ? h("div", null,
                h("h3", null, "④ 以对象为中心"),
                h("div", { className: "plb-actions" },
                  h("input", { className: "plb-searchbox", type: "search", value: mapObjectQuery, "aria-label": "对象或原话片段",
                    placeholder: "输入对象、别称、卡号或一句原话…",
                    onChange: (e) => { invalidate("object"); setMapObjectRes(null); setMapOccRes(null); setMapObjectQuery(e.target.value); }, onKeyDown: (e) => { if (!e.nativeEvent.isComposing && e.key === "Enter") runMapObject(false); } }),
                  button("查周围相关", () => runMapObject(false), !mapObjectQuery.trim()),
                  button("展开全部出现", () => runMapObject(true), !mapObjectQuery.trim())),
                mapObjectRes ? h("div", null,
                  stamp("独立查询 · 对象", mapObjectRes), stamp("出现统计", mapOccRes),
                  notice(mapObjectRes),
                  (mapObjectRes.aliasHits || []).length ? h("p", { className: "plb-muted" },
                    "别名入口：" + mapObjectRes.aliasHits.map((a) => a.alias + "→" + (a.target || a.title || "")).join("；")) : null,
                  h("h4", null, "直接相关（" + (mapObjectRes.items || []).length + "）"),
                  (mapObjectRes.items || []).length ? h("div", { className: "plb-list" }, mapObjectRes.items.map((it, idx) => h("div", { key: idx, className: "plb-notice" },
                    h("strong", null, (it.cardKey || it.ref) + " · " + displayTitle(it.title,it.cardKey)),
                    it.noticeText !== mapObjectRes.noticeText ? notice(it) : null,
                    h("div", { className: "plb-muted" }, "依据：" + (it.why || "范围收录")),
                    (it.relatedNonEffect || []).length ? h("div", { className: "plb-muted" },
                      "仅共同依据、不判继承或替代：" + it.relatedNonEffect.map((r) => mapRelLabel(r)).join("；")) : null,
                    button("展开原文", () => expandMapAddress(it.address, { scope: it.scope, ref: it.ref }), false))))
                    : h("p", { className: "plb-muted" }, "没有直接相关的记忆。"),
                  mapOccRes?.ok ? h("div", null,
                    h("h4", null, "这句话/对象出现过 " + mapOccRes.totalOccurrences + " 次（独立证据 " + mapOccRes.independentCount +
                      " · 转存副本 " + mapOccRes.copyCount + "）"),
                    mapOccRes.timeRange ? h("p", { className: "plb-muted" }, "时间范围：" + mapOccRes.timeRange.from + " ~ " + mapOccRes.timeRange.to) : null,
                    mapOccRes.representative ? h("div", { className: "plb-notice" },
                      h("strong", null, "代表原文（" + mapOccRes.representative.role + "）"),
                      h("p", null, mapOccRes.representative.text),
                      button("展开原文", () => expandMapAddress(mapOccRes.representative.address, { scope: mapOccRes.representative.scope, ref: mapOccRes.representative.ref }), false)) : null,
                    h("div", { className: "plb-list" }, (mapOccRes.occurrences || []).map((o, idx) => h("div", { key: idx, className: "plb-muted" },
                      "[" + o.at + "] " + o.role + " · " + o.ref + " L" + o.line + " ",
                      button("定位", () => expandMapAddress(o.address, { scope: o.scope, ref: o.ref, line: o.line }), false)))),
                    mapOccRes.collapsed ? h("p", { className: "plb-muted" }, "已折叠重复出现；点「展开全部出现」按时间查看转存与独立证据。") : null)
                    : mapOccRes ? h("p", { className: "plb-muted" }, "出现统计：" + (mapOccRes.reason || "该端未提供出现统计。")) : null)
                  : h("p", { className: "plb-muted" }, "输入对象后查周围直接相关的记忆；同一句原话的出现次数与时间范围一并给出。")) : null,
              // ── 读法⑤：选两个历史时点，对比增加、撤销和纠正 ──
              mapMode === "diff" ? h("div", null,
                h("h3", null, "⑤ 两时点对比"),
                h("div", { className: "plb-actions" },
                  h("label", { className: "plb-field" }, h("span", null, "起（YYYY-MM-DD）"),
                    h("input", { type: "date", value: mapDiffFrom, onChange: (e) => { invalidate("diff"); setMapDiffRes(null); setMapDiffFrom(e.target.value); } })),
                  h("label", { className: "plb-field" }, h("span", null, "止（YYYY-MM-DD）"),
                    h("input", { type: "date", value: mapDiffTo, onChange: (e) => { invalidate("diff"); setMapDiffRes(null); setMapDiffTo(e.target.value); } })),
                  button("对比", runMapDiff, !mapDiffFrom || !mapDiffTo),
                  selectedThreadId ? h("span", { className: "plb-muted" }, "范围：当前主线") : h("span", { className: "plb-muted" }, "范围：全图")),
                stamp("独立查询 · 时点", mapDiffRes), mapDiffRes ? (mapDiffRes.ok === false
                  ? h("p", { className: "plb-error", role: "alert" }, mapDiffRes.reason || "对比失败。")
                  : h("div", null,
                    h("p", { className: "plb-muted" }, mapDiffRes.fromDate + " → " + mapDiffRes.toDate + (mapDiffRes.threadId ? " · 主线 " + mapDiffRes.threadId : " · 全图")),
                    [["新增", mapDiffRes.added], ["修订", mapDiffRes.revised], ["撤销/替代", mapDiffRes.revoked], ["纠正误记", mapDiffRes.errorCorrected]]
                      .map(([title, list]) => h("div", { key: title },
                        h("h4", null, title + "（" + (list || []).length + "）"),
                        (list || []).length ? h("div", { className: "plb-list" }, list.map((r, idx) => h("div", { key: idx, className: "plb-muted" },
                          r.cardKey ? r.cardKey + " · " + (r.title || "") + (r.date ? " · " + r.date : "") : mapRelLabel(r),
                          r.address ? button("展开原文", () => expandMapAddress(r.address), false) : null)))
                          : h("p", { className: "plb-muted" }, "无"))),
                    (mapDiffRes.candidates || []).length ? h("div", null,
                      h("h4", null, "候选（未确认，不判已生效）（" + mapDiffRes.candidates.length + "）"),
                      h("div", { className: "plb-list" }, mapDiffRes.candidates.map((r, idx) => h("div", { key: idx, className: "plb-muted" }, mapRelLabel(r))))) : null,
                    (mapDiffRes.unknownEffectiveAt || []).length ? h("div", null,
                      h("h4", null, "生效日未知（不静默当补记日期）（" + mapDiffRes.unknownEffectiveAt.length + "）"),
                      h("div", { className: "plb-list" }, mapDiffRes.unknownEffectiveAt.map((r, idx) => h("div", { key: idx, className: "plb-muted" }, mapRelLabel(r))))) : null))
                  : h("p", { className: "plb-muted" }, "选两个日期，看这段时间内新增、撤销和纠正了什么。")) : null,
              // ── 读法⑥：左右对照原文与地图归纳，定位到具体句子 ──
              mapMode === "side" ? h("div", null,
                h("h3", null, "⑥ 原文与归纳对照"),
                h("div", { className: "plb-side" },
                  h("div", { className: "plb-side-col" },
                    h("h4", null, "地图归纳"),
                    mapSideItem ? h("div", { className: "plb-notice" },
                      h("strong", null, (mapSideItem.cardKey || mapSideItem.ref || "") + " · " + (mapSideItem.title || mapSideItem.summary || "")),
                      openOriginal(mapSideItem),
                      mapSideItem.conditions?.length ? h("p", null, "适用条件：" + mapSideItem.conditions.join("；")) : null,
                      mapSideItem.why ? h("p", { className: "plb-muted" }, "依据：" + mapSideItem.why) : null,
                      mapSideItem.excerpt ? h("p", null, mapSideItem.excerpt) : mapSideItem.summary ? null : h("p", { className: "plb-muted" }, "暂无摘录，请对照原文核实。"),
                      mapSplitRevisions(mapSideItem).confirmed.length ? h("p", { className: "plb-muted" },
                        "已确证变更：" + mapSplitRevisions(mapSideItem).confirmed.map((r) => mapRelLabel(r)).join("；")) : null,
                      mapSplitRevisions(mapSideItem).candidates.length ? h("p", { className: "plb-muted" },
                        "候选（未确认）：" + mapSplitRevisions(mapSideItem).candidates.map((r) => mapRelLabel(r)).join("；")) : null)
                      : h("p", { className: "plb-muted" }, "在检索结果或主线条目上点「对照原文」，这里显示地图归纳。")),
                  h("div", { className: "plb-side-col" },
                    h("h4", null, "原文（按行定位）"),
                      expandedCtx ? h("div", { className:"plb-expanded" }, stamp("独立查询 · 原件", expandedCtx), notice(expandedCtx),
                      h("p", { className: "plb-muted" }, (expandedCtx.ref || "") + " L" + (expandedCtx.startLine || 1) + "–" + (expandedCtx.endLine || 1) +
                        (expandedCtx.versionChanged ? " · " + (expandedCtx.versionWarning || "原件版本已变化") : "")),
                      h("pre", { className: "plb-preview" }, expandedCtx.text || expandedCtx.reason || ""))
                      : h("p", { className: "plb-muted" }, "尚未展开原文。"))),
                expandedCtx?.hostLocalOnly ? h("p", { className: "plb-muted" }, expandedCtx.note || "") : null) : null,
              renderAudit(),
              mapData.recentChanges?.length && !thNow && !mapQueryRes && mapMode === "current" ? h(React.Fragment, null, h("h3", null, "最近变动"),
              h("div", { className: "plb-list" }, (mapData.recentChanges || []).slice(0, 8).map((c, idx) =>
                h("div", { key: idx, className: "plb-muted" },
                  c.updated + " · " + c.cardKey + " " + c.title + (c.hasRevision ? " [有修订]" : "") + " ",
                  button("查原文", () => expandMapAddress(c.address), false))))) : null,
              expandedCtx && mapMode !== "side" ? h("div", { className: "plb-notice plb-expanded" },
                stamp("独立查询 · 原件", expandedCtx),
                notice(expandedCtx),
                h("h3", null, "原文连续翻页：" + (expandedCtx.ref || "") + " L" + (expandedCtx.startLine || 1) + "–" + (expandedCtx.endLine || 1)),
                expandedCtx.versionChanged ? h("p", { className: "plb-error", role: "alert" }, expandedCtx.versionWarning || "原件版本已变化，请核对最新原文。") : null,
                h("div", { className: "plb-actions" },
                  button("向前翻页", () => expandedCtx.prevPage && expandMapAddress(expandedCtx.prevPage.address), !expandedCtx.prevPage),
                  button("向后翻页", () => expandedCtx.nextPage && expandMapAddress(expandedCtx.nextPage.address), !expandedCtx.nextPage),
                  button("关闭展开", () => setExpandedCtx(null), false)),
                h("pre", { className: "plb-preview" }, expandedCtx.text || expandedCtx.reason || "")) : null))) :
            h("p", { role:"status" }, loading ? "正在读取项目概览…" : "暂无可用地图快照，请刷新重试。")) : null,
        boardView === "opinions" ? h("section", { className: "plb-editor", "aria-label": "项目意见暂存" },
          h("div", { className: "plb-notice" },
            "本项目的意见与「记忆枢纽」共用。你未主动问起前，模型可以看到但不主动发问或擅自改记忆。"),
          h("label", { className: "plb-field" },
            h("span", null, "写下你的不同意见（可不选具体对象，选项目即可直接提交）"),
            h("textarea", { className: "plb-text", style: { minHeight: "96px" }, value: opinionText, readOnly:frozen || locked,
              placeholder: "例如：这条归类不对，或两条记录其实无关…",
              onChange: (e) => setOpinionText(e.target.value) })),
          h("div", { className: "plb-actions" },
            h("label", null,
              h("input", { type: "checkbox", checked: opinionBindCurrent, disabled:frozen || locked, onChange: (e) => setOpinionBindCurrent(e.target.checked) }),
              " 附带定位（" + (opinionContext.targetCard || opinionContext.targetRef || "整个项目") + "）"),
            button(opinionBusy ? "提交中…" : "暂存意见", submitOpinion, frozen || locked || !opinionText.trim(), true),
            button(mapReturn ? "返回地图" : "返回记忆条目", mapReturn ? returnToMap : () => { setMapMsg(null); setBoardView("memory"); }, locked)),
          h("h3", null, "本项目已暂存意见（" + opinionsData.opinions.length + "，待处理 " + opinionsData.openCount + "）"),
          opinionsData.opinions.length === 0
            ? h("p", { className: "plb-muted" }, loading ? "正在读取意见…" : fault && !opinionsData.readAt ? "暂无可用的意见快照。" : "暂无暂存意见。")
            : h("div", { className: "plb-list" }, opinionsData.opinions.slice().reverse().map((o) =>
                h("div", { key: o.id, className: "plb-notice" },
                  h("div", null, h("strong", null, "[" + o.status + "] " + (o.targetCard || o.targetRef || "项目整体")),
                    " · ", h("span", { className: "plb-muted" }, o.createdAt + " · 来源 " + o.sourceSurface +
                      (o.targetVersion ? " · 版本 " + o.targetVersion : ""))),
                  h("p", null, o.text),
                  o.selectedText ? h("p", { className: "plb-muted" }, "选中原文：" + o.selectedText) : null,
                  o.contextSnippet && o.contextSnippet !== o.selectedText ? h("p", { className: "plb-muted" }, "当时上下文：" + o.contextSnippet) : null,
                  o.returnLocation ? h("p", { className: "plb-muted" }, "返回位置：" + o.returnLocation) : null,
                  o.resolution?.userReply ? h("p", { className: "plb-muted" }, "澄清答复：" + o.resolution.userReply) : null,
                  o.status === "open" ? h("label", { className: "plb-field" },
                    h("span", null, "已问过并得到答复？写下答复再结束这条意见（保留问答）"),
                    h("textarea", { className: "plb-text", style: { minHeight: "60px" }, value: opinionReply[o.id] || "", readOnly:frozen || locked,
                      onChange: (e) => setOpinionReply((state) => ({ ...state, [o.id]: e.target.value })) })) : null,
                  h("div", { className: "plb-actions" },
                    o.status === "open" ? button("记录答复并结束", () => removeOrDismissOpinion(o.id, "resolve", (opinionReply[o.id] || "").trim()),
                      frozen || locked || !(opinionReply[o.id] || "").trim()) : null,
                    o.status === "open" ? button("标记忽略", () => removeOrDismissOpinion(o.id, "dismiss"), frozen || locked) : null,
                    button("删除", () => removeOrDismissOpinion(o.id, "delete"), frozen || locked)))))) : null,
        boardView !== "memory" ? null : h(React.Fragment, null,
        h("div", { className:"plb-actions" },
          mapReturn ? button("返回原主线与位置", returnToMap, locked) : null,
          button("进入编辑器", () => { editorRef.current?.focus(); editorRef.current?.scrollIntoView({ block: "start", behavior: "auto" }); }, false),
          h("span", { className: "plb-muted" }, "草稿仅暂存于本页面（最多 24 份）；刷新浏览器、关闭页面或重载插件会丢失。")),
        h("details", { className: "plb-drafts" },
          h("summary", null, "记忆枢纽（Ledger Core）跨平台桌面端与同系列插件（DSH / Antigravity / Codex / Pi）"),
          h("div", { className: "plb-list" },
            h("p", { className: "plb-muted" }, "想在一个桌面界面统一查看本机所有 Coding Agent 的项目、工具流水与各平台独立设置？安装纯独立桌面控制台「记忆枢纽」（关闭即退出，绝不影响本插件独立运行；安装后自动发现本机已有插件）："),
            h("p", { className: "plb-muted" }, "· 桌面控制台（记忆枢纽）下载与更新：",
              h("a", { href: "https://github.com/18477514055/ledger-memory/releases", target: "_blank", rel: "noreferrer noopener" }, "GitHub Releases (18477514055/ledger-memory)")),
            h("p", { className: "plb-muted" }, "· 同系列插件 npm 更新（国内镜像 npmmirror）：", h("code", null, "npm install dsh-ledger-memory --registry=https://registry.npmmirror.com")),
            h("p", { className: "plb-muted" }, "· 同系列生态（DSH / Antigravity / Codex / Pi）：",
              h("a", { href: "https://github.com/18477514055/ledger-memory", target: "_blank", rel: "noreferrer noopener" }, "github.com/18477514055/ledger-memory")))),
        draftCount > 0 && draftLocations.length ? h("details", { className: "plb-drafts" }, h("summary", null, "本项目未保存草稿（" + draftLocations.length + "）"),
          h("div", { className: "plb-list" }, draftLocations.map((item) => button(
            boardKindLabel(item.kind) + " · " + (item.entry || "全文 / 追加") + " — " + item.root,
            () => navigate(item), locked, false, { key: item.draftKey })))) : null,
        boardPendingWrite ? h("div", { className: "plb-notice", role: "status" }, "页面内有一笔保存尚未返回。暂时禁止编辑与切换；最多等待 30 秒，可下载草稿备份，不要重复提交。",
          draft ? button("下载待确认草稿", downloadDraft, false) : null) : null,
        rows.some((item) => item.unavailable) ? h("div", { className: "plb-notice plb-error", role: "alert" }, "部分记忆类别读取失败：", rows.filter((item) => item.unavailable).map((item) =>
          h("div", { key: item.kind }, boardKindLabel(item.kind) + "：" + (item.reason || "原因未知")))) : null,
        msg ? h("div", { className: "plb-notice" + (msg.kind === "err" ? " plb-error" : ""), role: msg.kind === "err" || msg.kind === "warn" ? "alert" : "status", "aria-live": "polite" }, msg.text +
          (dirty && msg.source !== "preview" && (msg.kind === "ok" || msg.kind === "warn") ? " 此为上次写入回执，不代表当前草稿已保存或通过校验。" : "")) : null,
        h("div", { className: "plb-grid" },
          h("aside", { className: "plb-nav", "aria-label":"条目目录" },
              h(React.Fragment, null, h("h3", null, boardKindLabel(target.kind) + "目录"),
                unregistered ? null : h("input", { type: "search", "aria-label": "筛选当前类别编号或标题", placeholder: "筛选编号 / 标题", value: filter, onChange: (event) => setFilter(event.target.value) }),
                h("div", { className: "plb-list" },
                  unregistered ? null : button(row?.card ? "选择下方卡片" : journal ? "阅读流水 / 追加新记录" : target.kind === "archive" ? "归档总览" : "全文", () => navigate({ entry: "" }), locked || !target.entry, false, { className: "plb-button plb-plain" }),
                  items.map((item) => button(
                    h(React.Fragment, null,
                      h("span", { className: "plb-key" }, item.key),
                      h("span", { className: "plb-title", title: item.title }, displayTitle(item.title,item.key))),
                     () => navigate({ entry: item.key }), locked || loading, false,
                    { key: item.key, className: "plb-button plb-item", "aria-current": item.key === target.entry ? "true" : undefined }))),
                row?.unavailable ? h("p", { className: "plb-error", role: "alert" }, "此类别读取失败：" + (row.reason || "原因未知")) :
                  unregistered ? h("p", { className: "plb-muted" }, "未登记：记忆清单里没有「" + boardKindLabel(target.kind) + "」，磁盘上也没有同名文件。看板不展示、也不写入这一类；要启用请在项目的 .dsh-ledger.json 里登记它。") :
                    !loading && items.length === 0 ? h("p", { className: "plb-muted" }, filter ? "没有匹配的编号或标题。" : "此类暂无可定位条目；可阅读全文。新增卡片请使用对应台账工具。") : null)),
          h("main", { className: "plb-editor", "aria-label": "条目编辑器", ref: editorRef, tabIndex: -1 },
            h("h3", null, boardKindLabel(target.kind) + (target.entry ? " / " + target.entry : " / 全文")),
            stamp("DSH · 原件", board),
            oldRule ? h("div", {className:"plb-fact"},
              stamp("关联线索 · 概览快照", mapSnapshot),
              h("strong", null, pending(oldRule) ? "后续关系待核，不判旧卡已失效" : "存在后续关系，请核对变更范围"),
              oldRule.current ? h("div", null, oldRule.current.cardKey + " 明文：" + oldRule.current.summary +
                "　条件：" + (oldRule.current.conditions?.join("；") || "未标注") + (oldRule.current.rangePending ? "　旧卡受影响范围待核" : "")) : null,
              button("查看关联主线", () => {
                setBoardView("map"); setMapReturn(null); setThreadFilter(""); setOnlyPending(false);
                selectThread(oldRule.id);
              }, locked || loading)) : null,
            dirty && draft ? h("div", { className:"plb-actions" }, button("复制草稿", () => copyText("草稿", draftBody())),
              fault ? h("span", null, "草稿已冻结") : null) : null,
            loading ? h("p", { role: "status" }, "正在读取所选条目…") : !selected || selected.ok !== true ? h(React.Fragment, null,
              h("p", null, unregistered
                ? "这一类记忆未在本项目登记，因此没有可读条目，也不会写入。"
                : "请选择项目或条目。" + (readFailed ? "读取失败时编辑器保持关闭。" : "")),
              draft ? h("div", { className: "plb-actions" }, h("span", null, "未保存草稿仍在，可先下载备份。"),
                button("下载保留的草稿", downloadDraft, locked), button("放弃此草稿并重读", discard, frozen || locked)) : null) : h(React.Fragment, null,
              !canWrite && !frozen && !stale ? h("div", { className: "plb-notice" }, target.kind === "principles"
                ? "根本原则只读。修改须由用户通过授权卡或 /ledger principles 批准，看板不会绕过授权。"
                : selected.reason || (selected.etag ? "此条目只读；请从左侧选择具体条目。" : "缺少版本凭据，已禁用保存；请刷新或检查宿主版本。")) : null,
              stale ? h("div", { className: "plb-notice", role: "alert" },
                h("strong", { className:"plb-error" }, "原文版本已变化，已暂停编辑和保存。请先核对差异，复制或下载草稿后再放弃旧稿并重读。"),
                h("div", { className:"plb-side" },
                  h("div", null, "本页草稿", h("pre", { className:"plb-preview" }, draftBody())),
                  h("div", null, "最新原文", h("pre", { className:"plb-preview" }, structured ? JSON.stringify(selected.editor.fields, null, 2) : selected.text)))) : null,
              journal ? h(React.Fragment, null,
                h("details", { open: !dirty }, h("summary", null, "已存流水（只读）"), renderMarkdown(selected.text || "暂无流水", "journal")),
                h("label", { className: "plb-field" }, h("span", null, "追加新记录（只提交下面的新内容，不重复旧流水）"),
                  h("textarea", { className: "plb-text", value: draft?.text || "", readOnly: !canWrite || locked, placeholder: "在这里输入本次新增的记录…", onChange: (event) => changeDraft({ text: event.target.value }) })))
                : structured && draft ? h("div", { className: "plb-form" },
                  (selected.editor.type === "goals" ? ["title", "parent", "status", "kr", "lessons"]
                    : selected.editor.type === "lessons" ? ["type", "kind", "title", "symptom", "cause", "source", "fix", "scope", "files"]
                      : ["title", "body"]).map(renderField))
                  : h(React.Fragment, null,
                    h("div", { className: "plb-fieldset" },
                      h("div", { className: "plb-seg", role: "group", "aria-label": "输入方式" },
                        h("button", { type: "button", className: "plb-button", "aria-pressed": inputMode === "md" ? "true" : "false",
                          onClick: () => setInputMode("md"), disabled: !canWrite || locked }, "Markdown"),
                        h("button", { type: "button", className: "plb-button", "aria-pressed": inputMode === "text" ? "true" : "false",
                          onClick: () => { if (inputMode !== "text") changeDraft({ text: normalizePlainText(draft?.text ?? selected.text ?? "") }); setInputMode("text"); },
                          disabled: !canWrite || locked }, "纯文本")),
                      h("button", { type: "button", className: "plb-button", "aria-pressed": showRendered ? "true" : "false",
                        onClick: () => setShowRendered((value) => !value) }, showRendered ? "隐藏渲染" : "显示渲染")),
                    canWrite || dirty ? h("textarea", {
                      className: "plb-text",
                      "aria-label": inputMode === "md" ? "条目 Markdown 正文" : "条目纯文本正文（保存前自动转 Markdown）",
                      value: textNow, readOnly: !canWrite || locked, spellCheck: false,
                      placeholder: inputMode === "md"
                        ? "直接写 Markdown： # 标题 / - 列表 / ``` 代码块 / | 表格 | 都会被渲染成阅读视图…"
                        : "直接写纯文本；切回 Markdown 或保存前，会统一经校验器规范成 Markdown…",
                      onChange: (event) => changeDraft({ text: event.target.value }),
                    }) : h("p", { className: "plb-muted" }, "只读：下面是渲染后的阅读视图；原始文本可用「下载草稿」导出。"),
                    mdProblems.length ? h("div", { className: "plb-notice plb-error", role: "alert" },
                      "保存前请先处理：", h("ul", null, mdProblems.map((text, index) => h("li", { key: index }, text)))) : null,
                    showRendered ? renderMarkdown(textNow, "edit") : null),
              structured ? h("p", { className: "plb-muted" }, "只填写字段即可；编号与协议格式由服务端保留并生成。保存前可预览实际 Markdown。" +
                (selected.editor.type === "lessons" ? " 症状、根因、证据、做法和范围可分行输入；协议要求单行，服务端会把换行与相邻空白折成空格，预览显示最终结果。" : "")) : null,
              h("div", { className: "plb-actions" },
                button(previewing ? "校验中…" : "校验 / 格式预览", () => submit(true), !canWrite || locked || stale),
                button(saving ? "保存中…" : journal ? "追加新记录" : target.entry ? "保存此条目" : "保存全文", () => submit(false), !canWrite || locked || !dirty || stale, true),
                button("下载草稿", downloadDraft, !draft),
                button(dirty ? "放弃此草稿并重读" : "重新读取", discard, frozen || locked),
                dirty ? h("span", { className: "plb-muted", role: "status" }, "未保存 · 草稿已暂存") : null),
              preview !== null ? h("section", { "aria-label": "服务端格式预览" }, h("h3", null, "格式预览（尚未写入）"),
                h("pre", { className: "plb-preview" }, preview),
                h("h3", null, "渲染结果"), renderMarkdown(preview, "preview")) : null)))));
    }

    /**
     * ★★★★★ 2026-11-12（D385）：**看板座位/面板的注册，必须在 `apply(ctx)` 里执行。**
     *   原样（`apply` 之外、工厂体顶层）⇒ `ctx` 不是插件上下文 ⇒ 抛错被吞 ⇒ 座位静默消失。
     *   ★ 这条与 D379 前两版是**同一种失败形态的第三个变体**：
     *     v1 服务名不存在（`ctx.inject` 永不回调）· v2 第二参数传 `()=>null`（渲染成空）
     *     · v3 **注册写在 apply 之外**（静默抛错）—— 三个都不报错，只有槽位快照能看出来。
     */
    function registerBoard(ctx) {
    try {
      // 页面级草稿寿命长于面板组件；离开看板后刷新页面仍需提示。
      ctx.effect(() => {
        const beforeUnload = (event) => {
          if (!boardDrafts.size && !opinionDrafts.size && !boardPendingWrite) return;
          event.preventDefault(); event.returnValue = "";
        };
        window.addEventListener("beforeunload", beforeUnload);
        return () => window.removeEventListener("beforeunload", beforeUnload);
      }, "ledger-board: unsaved draft navigation warning");
      // ★★ 槽位选型（2026-11-10 第二轮，**实测修正**）
      //
      //   第一版想挂「开始」页的 guide 卡，走 `ctx.inject(["slots","sidebarRightTabs"])`。
      //   ❌ **失败原因已查明**：客户端服务目录里**没有 `sidebarRightTabs`**
      //      （`cordis_inspect_query(client/Service)` 实测只有
      //       layout / locale / sessions / slots / theme / timer / uiWorkspace / workspaces）。
      //      而 `ctx.inject` 遇到**不存在的服务**是"**永不回调、也不报错**" ⇒ 卡片静默消失，
      //      `try/catch` 也抓不到（它压根没抛）。
      //   ✅ 改用 `Slots.listSubTree` 里**确实存在**的两个槽位：
      //      · `sidebar.panellist` —— 左栏座位（options 只投影 `id` / `order` / `label`；
      //         ★ **第二个参数是图标组件**，见下面登记处）
      //      · `main`             —— 中央面板，**按 sidebar 入口 id 选中**（官方文档原话）
      //   ⇒ root scope 不直接注入 sessionId，但全局 useSessions 提供 mainView 引用。
      //      无唯一引用 / 未登记项目时显式选择；已解析的 root 固定，不随后台会话活动切换。
      const offMain = ctx.slots.inject("main", () =>
        ctx.slots.register({ name: "main", key: BOARD_ID }, (bprops) =>
          h(LedgerBoard, Object.assign({}, bprops))
        )
      );
      // ★★★ 第二参数是**图标组件**，不是"内容渲染器" —— 这是第二版仍然看不见座位的真因。
      //   实测两个官方插件都这么传（解 app.asar 读到）：
      //     · `dsh-client-ui-plugin-manager`：`… }, PluginsPanelIcon)`
      //     · `dsh-client-ui-schedule`      ：`… }, TaskManagerIcon)`
      //   而 `dsh-client-ui-sidebar` 的 `syncPanels()` 只取 `options.id / order / label`
      //   建一个 `panels` 快照交给左栏视图，**图标由第二个参数的返回值渲染**。
      //   ⇒ 传 `() => null`（第二版就这么写的）时**注册成功、但那一行渲染成空** ⇒
      //     **座位看不见，`try/catch` 与自检全都不报**（与第一版 `ctx.inject` 静默同一种失败形态）。
      const offSeat = ctx.slots.inject("sidebar.panellist", () =>
        ctx.slots.register(
          { name: "sidebar.panellist", id: BOARD_ID, order: 8, label: "项目台账" },
          (panelProps) => h(LedgerIcon, Object.assign({ size: 18 }, panelProps))
        )
      );
      // ★ 登记成功的痕迹：上一版只在**失败**时写 globalThis，成功时什么都不留 ⇒
      //   现场分不清"没跑"与"跑了但看不见"。现在两边都留痕。
      try {
        globalThis.__dshProjectLedgerBoard = {
          plugin: PLUGIN_ID,
          ok: true,
          panelId: BOARD_ID,
          slots: ["sidebar.panellist", "main"],
        };
      } catch {}
      try {
        ctx.effect(
          () => () => {
            try {
              offMain && offMain();
            } catch {}
            try {
              offSeat && offSeat();
            } catch {}
          },
          PLUGIN_ID + ": 看板座位持有"
        );
      } catch {}
    } catch (e) {
      // ★ 与设置面板同一条纪律：注册失败**必须留痕**，不许静默吞。
      try {
        globalThis.__dshProjectLedgerBoard = {
          plugin: PLUGIN_ID,
          ok: false,
          message: String((e && e.message) || e),
        };
      } catch {}
      try {
        ctx.logger?.warn?.("[" + PLUGIN_ID + "] 看板注册失败：" + String((e && e.message) || e));
      } catch {}
    }
    }

    return { name, inject, apply };
  },
});
