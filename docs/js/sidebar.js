/**
 * T Core Command Sidebar (AetherOps-style navigation rail).
 * Self-contained: builds nav from existing HUD sections, scroll-spies the active
 * section, proxies quick actions to existing header buttons, and mirrors live
 * status badges. Desktop = pinned rail (collapsible); mobile = slide-in drawer.
 */

const STORAGE_KEY = "qd_sidebar_collapsed";
const APK_URL = "https://github.com/Kaichixx/donchian-20-10-bot/releases/tag/android-latest";

const ICONS = {
  overview: '<path d="M3 12l9-8 9 8"/><path d="M5 10v10h14V10"/>',
  ai: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
  risk: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  ticket: '<path d="M4 7h16v4a2 2 0 0 0 0 4v4H4v-4a2 2 0 0 0 0-4z"/>',
  bots: '<rect x="5" y="8" width="14" height="11" rx="3"/><path d="M12 4v4M9 13h.01M15 13h.01"/>',
  chart: '<path d="M3 17l5-5 4 4 8-9"/><path d="M15 7h5v5"/>',
  positions: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 20V10"/>',
  orders: '<path d="M4 6h16M4 12h16M4 18h10"/>',
  equity: '<path d="M3 20h18"/><path d="M5 16l4-6 4 3 6-8"/>',
  shield: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/>',
  evidence: '<path d="M9 3h6l4 4v14H5V3z"/><path d="M9 13l2 2 4-4"/>',
  quant: '<circle cx="12" cy="12" r="3"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4M5 5l3 3M16 16l3 3M19 5l-3 3M8 16l-3 3"/>',
  radar: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><path d="M12 12l6-6"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M17 6l3 3"/>',
  github: '<path d="M12 3a9 9 0 0 0-3 17.5V17c-2.5.5-3-1-3-1-.5-1-1-1.5-1-1.5-1-.5 0-.5 0-.5 1 0 1.5 1 1.5 1 1 1.5 2.5 1 3 .8.1-.7.4-1.2.7-1.4-2.2-.3-4.5-1.1-4.5-5 0-1.1.4-2 1-2.7-.1-.3-.4-1.3.1-2.7 0 0 .8-.3 2.7 1a9 9 0 0 1 5 0c1.9-1.3 2.7-1 2.7-1 .5 1.4.2 2.4.1 2.7.6.7 1 1.6 1 2.7 0 3.9-2.3 4.7-4.5 5 .4.3.7.9.7 1.8v3.2A9 9 0 0 0 12 3z"/>',
  bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z"/><path d="M10 21h4"/>',
  log: '<path d="M6 3h12v18H6z"/><path d="M9 8h6M9 12h6M9 16h4"/>',
  theme: '<circle cx="12" cy="12" r="9"/><path d="M12 3v18a9 9 0 0 0 0-18z" fill="currentColor"/>',
  compact: '<rect x="4" y="4" width="16" height="6" rx="1"/><rect x="4" y="14" width="16" height="6" rx="1"/>',
  phone: '<rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/>',
  collapse: '<path d="M15 6l-6 6 6 6"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
};

export const SIDEBAR_NAV = Object.freeze([
  { id: "overview", label: "Overview", icon: "overview", target: ".kpi-strip" },
  { id: "ai", label: "AI Copilot", icon: "ai", target: "#ai-copilot-card" },
  { id: "risk", label: "Force & Risk", icon: "risk", target: "#heading-risk-pressure" },
  { id: "ticket", label: "Order Ticket", icon: "ticket", target: "#order-ticket-card" },
  { id: "bots", label: "Bots & Heartbeats", icon: "bots", target: "#bot-orchestration-card" },
  { id: "council", label: "7-Agent Council", icon: "bots", target: "#agent-council-card" },
  { id: "chart", label: "Live Chart", icon: "chart", target: "#live-chart-card" },
  { id: "positions", label: "Positions & Orders", icon: "positions", target: "#heading-positions" },
  { id: "evidence", label: "Risk & Evidence", icon: "evidence", target: "#evidence-suite-card" },
  { id: "quant", label: "Quant Engine", icon: "quant", target: "#heading-turnover" },
  { id: "radars", label: "Strategy Radars", icon: "radar", target: "#bot-cards-grid" },
]);

export const SIDEBAR_ACTIONS = Object.freeze([
  { label: "Alpaca Keys", icon: "key", proxy: "btn-connect-keys" },
  { label: "GitHub Sync", icon: "github", proxy: "btn-github-sync" },
  { label: "Alert Rules", icon: "bell", proxy: "btn-alert-rules" },
  { label: "Audit Log", icon: "log", proxy: "btn-audit-log" },
  { label: "Summary Mode", icon: "compact", proxy: "btn-compact-mode" },
  { label: "Cycle Theme", icon: "theme", proxy: "btn-theme-cycle" },
]);

function svg(name, cls = "sb-icon") {
  return `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ""}</svg>`;
}

export function renderSidebarHtml() {
  const nav = SIDEBAR_NAV.map(
    (n) => `
      <a class="sb-link" href="#" data-sb-nav="${n.id}" data-sb-target="${n.target}" title="${n.label}">
        ${svg(n.icon)}<span class="sb-label">${n.label}</span>
      </a>`
  ).join("");
  const actions = SIDEBAR_ACTIONS.map(
    (a) => `
      <button type="button" class="sb-link sb-action" data-sb-proxy="${a.proxy}" title="${a.label}">
        ${svg(a.icon)}<span class="sb-label">${a.label}</span>
      </button>`
  ).join("");

  return `
    <div class="sb-brand">
      <span class="sb-logo" aria-hidden="true">
        <svg viewBox="0 0 40 40"><circle cx="20" cy="20" r="16" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="9 5"/><circle cx="20" cy="20" r="6" fill="currentColor"/></svg>
      </span>
      <span class="sb-label sb-brand-text">T CORE</span>
      <button type="button" id="btn-sidebar-collapse" class="sb-collapse" aria-label="Collapse sidebar">${svg("collapse")}</button>
      <button type="button" id="btn-sidebar-close" class="sb-close" aria-label="Close menu">${svg("close")}</button>
    </div>
    <nav class="sb-nav" aria-label="HUD sections">
      <div class="sb-section-title sb-label">Command</div>
      ${nav}
      <div class="sb-section-title sb-label">Options</div>
      ${actions}
    </nav>
    <div class="sb-cards">
      <div class="sb-card sb-status">
        <div class="sb-card-title"><span id="sb-status-dot" class="sb-dot"></span><span class="sb-label">Platform status</span></div>
        <div class="sb-label sb-card-body mono">
          <div id="sb-status-mode">—</div>
          <div id="sb-status-market">—</div>
          <div id="sb-status-sync" class="muted">Sync: —</div>
        </div>
      </div>
      <a class="sb-card sb-app" href="${APK_URL}" target="_blank" rel="noopener noreferrer" title="Download T Core Android app">
        ${svg("phone", "sb-icon sb-app-icon")}
        <span class="sb-label sb-card-body">
          <strong>T Core Mobile</strong><br />
          <span class="muted">Monitor bots anywhere</span><br />
          <span class="sb-app-cta">Download app →</span>
        </span>
      </a>
    </div>`;
}

function resolveTarget(selector) {
  const node = document.querySelector(selector);
  if (!node) return null;
  return node.closest?.("section, article, .card") || node;
}

export function initSidebar() {
  if (typeof document === "undefined" || document.getElementById("app-sidebar")) return;

  const aside = document.createElement("aside");
  aside.id = "app-sidebar";
  aside.className = "app-sidebar";
  aside.setAttribute("aria-label", "T Core navigation");
  aside.innerHTML = renderSidebarHtml();

  const backdrop = document.createElement("div");
  backdrop.id = "sidebar-backdrop";
  backdrop.className = "sidebar-backdrop";

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.id = "btn-sidebar-toggle";
  toggle.className = "sidebar-menu-btn";
  toggle.setAttribute("aria-label", "Open menu");
  toggle.setAttribute("aria-expanded", "false");
  toggle.innerHTML = svg("menu");

  document.body.prepend(backdrop);
  document.body.prepend(aside);
  const brandGroup = document.querySelector(".top-header .brand-group");
  if (brandGroup) {
    brandGroup.prepend(toggle);
  } else {
    document.body.prepend(toggle);
  }
  document.body.classList.add("has-sidebar");

  let collapsed = false;
  try {
    collapsed = globalThis.localStorage?.getItem(STORAGE_KEY) === "1";
  } catch {
    collapsed = false;
  }
  document.body.classList.toggle("sidebar-collapsed", collapsed);

  const openDrawer = (open) => {
    document.body.classList.toggle("sidebar-open", open);
    toggle.setAttribute("aria-expanded", String(open));
  };

  toggle.addEventListener("click", () => openDrawer(!document.body.classList.contains("sidebar-open")));
  backdrop.addEventListener("click", () => openDrawer(false));
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") openDrawer(false);
  });
  aside.querySelector("#btn-sidebar-close")?.addEventListener("click", () => openDrawer(false));
  aside.querySelector("#btn-sidebar-collapse")?.addEventListener("click", () => {
    collapsed = !document.body.classList.contains("sidebar-collapsed");
    document.body.classList.toggle("sidebar-collapsed", collapsed);
    try {
      globalThis.localStorage?.setItem(STORAGE_KEY, collapsed ? "1" : "0");
    } catch {
      // Ignore storage failures
    }
  });

  const setActive = (id) => {
    for (const link of aside.querySelectorAll("[data-sb-nav]")) {
      link.classList.toggle("active", link.getAttribute("data-sb-nav") === id);
    }
  };

  aside.addEventListener("click", (ev) => {
    const navLink = ev.target.closest?.("[data-sb-nav]");
    if (navLink) {
      ev.preventDefault();
      const id = navLink.getAttribute("data-sb-nav");
      const target = resolveTarget(navLink.getAttribute("data-sb-target"));
      if (id === "overview") {
        globalThis.scrollTo?.({ top: 0, behavior: "smooth" });
      } else if (target) {
        if (target.classList?.contains("hidden")) target.classList.remove("hidden");
        target.scrollIntoView?.({ behavior: "smooth", block: "start" });
      }
      setActive(id);
      openDrawer(false);
      return;
    }
    const actionBtn = ev.target.closest?.("[data-sb-proxy]");
    if (actionBtn) {
      document.getElementById(actionBtn.getAttribute("data-sb-proxy"))?.click();
      openDrawer(false);
    }
  });

  // Scroll-spy: highlight whichever section occupies the upper viewport
  if (typeof globalThis.IntersectionObserver === "function") {
    const map = new Map();
    for (const n of SIDEBAR_NAV) {
      const t = resolveTarget(n.target);
      if (t) map.set(t, n.id);
    }
    const visible = new Map();
    const io = new globalThis.IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) visible.set(e.target, e.boundingClientRect.top);
          else visible.delete(e.target);
        }
        let best = null;
        let bestTop = Infinity;
        for (const [node, top] of visible) {
          if (Math.abs(top) < bestTop) {
            bestTop = Math.abs(top);
            best = node;
          }
        }
        if (best) setActive(map.get(best));
      },
      { rootMargin: "-10% 0px -55% 0px", threshold: 0 }
    );
    for (const node of map.keys()) io.observe(node);
  }
  setActive("overview");

  // Mirror live status badges into the sidebar status card
  const mirror = () => {
    const mode = document.getElementById("mode-badge")?.textContent?.trim() || "—";
    const market = document.getElementById("market-status-badge")?.textContent?.trim() || "—";
    const sync = document.getElementById("last-sync")?.textContent?.trim() || "Sync: —";
    const modeEl = document.getElementById("sb-status-mode");
    const mktEl = document.getElementById("sb-status-market");
    const syncEl = document.getElementById("sb-status-sync");
    if (modeEl) modeEl.textContent = mode;
    if (mktEl) mktEl.textContent = market;
    if (syncEl) syncEl.textContent = sync;
    const dot = document.getElementById("sb-status-dot");
    if (dot) {
      const live = /LIVE/i.test(mode);
      const open = /OPEN/i.test(market);
      dot.className = `sb-dot ${live ? (open ? "is-live" : "is-idle") : "is-demo"}`;
    }
  };
  mirror();
  if (typeof globalThis.MutationObserver === "function") {
    const mo = new globalThis.MutationObserver(mirror);
    for (const id of ["mode-badge", "market-status-badge", "last-sync"]) {
      const node = document.getElementById(id);
      if (node) mo.observe(node, { childList: true, characterData: true, subtree: true });
    }
  } else {
    setInterval(mirror, 5000);
  }
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initSidebar);
  } else {
    initSidebar();
  }
}
