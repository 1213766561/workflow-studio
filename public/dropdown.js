// 自绘下拉：App 内置浏览器的 WebView 弹不出原生 <select> 选择框（点击无反应），
// 桌面浏览器不受影响。这里在捕获阶段拦下对 select 的指针按下，取消默认行为
// （原生 picker 就是在这一步弹出的），改为弹一层 HTML 选项列表；选中后写回
// select 并按原生顺序派发 input / change——页面现有的 data-k 绑定、自动保存、
// designPick 都走委托事件，一行不用改。样式见 style.css 的「自绘下拉」一节。
(() => {
  "use strict";

  // 只接管「会弹原生选择框」的普通下拉；多选 / 带 size 的列表框保持原生
  const selectOf = (t) => {
    const s = t instanceof Element ? t.closest("select") : null;
    return s && !s.disabled && !s.multiple && !(s.size > 1) ? s : null;
  };

  let pop = null;   // 选项层
  let owner = null; // 展开中的 select

  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const optionHtml = (opt) =>
    `<button type="button" class="sd-opt${opt.selected ? " sd-cur" : ""}" data-i="${opt.index}"${opt.disabled ? " disabled" : ""}>` +
    `<span>${esc(opt.label || opt.value)}</span>${opt.selected ? '<span class="sd-check">✓</span>' : ""}</button>`;

  function optionsHtml(select) {
    let html = "";
    for (const node of select.children) {
      if (node.tagName === "OPTGROUP") {
        html += `<div class="sd-group">${esc(node.label)}</div>`;
        for (const opt of node.children) html += optionHtml(opt);
      } else if (node.tagName === "OPTION") {
        html += optionHtml(node);
      }
    }
    return html;
  }

  function place() {
    if (!pop || !owner) return;
    const r = owner.getBoundingClientRect();
    // 内嵌 WebView 的 CSS vh 可能解析成 0（布局层初始包含块高度为 0，而 JS 的
    // innerHeight 是准的），样式里的 max-height:60vh 会把选项层压成几像素的空壳。
    // 所以上限一律在这里用 JS 视口换算成像素内联写死，不依赖 vh；视口拿不到时退 320px。
    // 注意要在下面量 offsetHeight 之前设置，翻转逻辑拿到的就是钳过的高度。
    const vw = window.innerWidth || 0, vh = window.innerHeight || 0;
    pop.style.maxHeight = `${Math.round(vh > 50 ? Math.max(160, Math.min(vh * 0.6, 480)) : 320)}px`;
    if (vw < 50 || vh < 50) {
      pop.style.top = `${Math.round(r.bottom + 6)}px`;
      pop.style.left = `${Math.round(r.left)}px`;
      return;
    }
    const pad = 6;
    pop.style.minWidth = `${Math.max(Math.round(r.width), 160)}px`;
    const h = pop.offsetHeight, w = pop.offsetWidth;
    let top = r.bottom + pad; // 下方放不下、上方够用就往上翻
    if (top + h > vh - pad && r.top - pad - h >= pad) top = r.top - pad - h;
    top = Math.max(pad, Math.min(top, vh - pad - Math.min(h, vh - pad * 2)));
    const left = Math.max(pad, Math.min(r.left, vw - pad - w));
    pop.style.top = `${Math.round(top)}px`;
    pop.style.left = `${Math.round(left)}px`;
  }

  // select 里一个能选的 option 都没有就不弹（弹出来只是个空壳，还挡住页面）；
  // 按下仍然被取消，不会掉回那个点不开的原生选择框。
  function enabledOptions(select) {
    let n = 0;
    for (const node of select.children) {
      if (node.tagName === "OPTION" && !node.disabled) n++;
      else if (node.tagName === "OPTGROUP") n += [...node.children].filter((o) => !o.disabled).length;
    }
    return n;
  }

  function openFor(select) {
    if (owner === select) return close(); // 再点同一个 select 就是收起
    close();
    if (enabledOptions(select) === 0) return;
    owner = select;
    pop = document.createElement("div");
    pop.className = "sd-pop";
    pop.innerHTML = optionsHtml(select);
    document.body.appendChild(pop);
    place();
    pop.addEventListener("click", (e) => {
      const btn = e.target.closest(".sd-opt");
      if (!btn || btn.disabled) return;
      owner.selectedIndex = Number(btn.dataset.i);
      // 按原生顺序派发：input 先（页面绑定走它）、change 后（designPick 走它）
      owner.dispatchEvent(new Event("input", { bubbles: true }));
      owner.dispatchEvent(new Event("change", { bubbles: true }));
      close();
    });
  }

  function close() {
    if (pop) pop.remove();
    pop = owner = null;
  }

  document.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (e.target instanceof Element && e.target.closest(".sd-pop")) return; // 点选项层，交给它自己
    const s = selectOf(e.target);
    if (s) {
      e.preventDefault(); // 取消原生 picker
      openFor(s);
    } else if (pop) close(); // 点页面其它地方就收起，不影响别的控件
  }, true);
  // 兜底：个别旧内核在 mousedown / touchend 时弹框，一并取消
  const swallow = (e) => { if (selectOf(e.target)) e.preventDefault(); };
  document.addEventListener("mousedown", swallow, true);
  document.addEventListener("touchend", swallow, true);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); }, true);
  // 页面滚动 / 改窗口尺寸时选项层跟随；select 被页面重绘替换（isConnected=false）就收起
  const follow = () => {
    if (pop && (!owner || !owner.isConnected)) return close();
    place();
  };
  document.addEventListener("scroll", (e) => { if (e.target !== pop) follow(); }, true);
  window.addEventListener("resize", follow);
})();
