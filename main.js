// Runs in the page's own context on Vinted, so its API calls use the site's normal session.
(() => {
  if (window.__vrfLoaded) return;
  window.__vrfLoaded = true;

  const CACHE_KEY = "vrf_user_cache_v1";
  const CACHE_TTL = 48 * 60 * 60 * 1000; // 48 hours
  // Adaptive pacing: speed up while Vinted answers normally, back off hard when it pushes back.
  const MAX_CONCURRENCY = 3;
  const MIN_INTERVAL = 120;    // fastest: ~8 requests/second
  const MAX_INTERVAL = 6000;
  const RATE_KEY = "vrf_rate_v1";

  let settings = { enabled: true, minStars: 4.5, minReviews: 5, mode: "hide", showBadge: true, fadeUnchecked: true };
  let settingsReady = false;

  const itemToUser = new Map(); // itemId -> userId
  const userInfo = new Map();   // userId -> { stars, count, ts }
  const pendingUsers = new Set();
  const failedUsers = new Map(); // userId -> time after which we may try again
  const FAIL_RETRY_MS = 10 * 60 * 1000;
  const stats = { checked: 0, waiting: 0, unknown: 0, failed: 0 };
  const pendingItems = new Set();
  const queue = new Set();      // userIds waiting for a lookup
  const cardTop = new Map();    // userId -> distance of its nearest card from the viewport
  let active = 0;
  let pausedUntil = 0;

  // ---------- cache ----------
  try {
    const raw = JSON.parse(localStorage.getItem(CACHE_KEY) || "{}");
    const now = Date.now();
    for (const [id, v] of Object.entries(raw)) {
      if (v && now - v.ts < CACHE_TTL) userInfo.set(id, v);
    }
  } catch (_) {}

  let saveTimer = null;
  function saveCache() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        const obj = {};
        for (const [id, v] of userInfo) obj[id] = v;
        localStorage.setItem(CACHE_KEY, JSON.stringify(obj));
      } catch (_) {}
    }, 1000);
  }

  // ---------- harvesting data from Vinted's own API responses ----------
  function storeUser(u) {
    if (!u || u.id == null || !("feedback_reputation" in u || "feedback_count" in u)) return;
    const count = Number(u.feedback_count ?? 0);
    const rep = u.feedback_reputation == null ? 0 : Number(u.feedback_reputation);
    userInfo.set(String(u.id), { stars: Math.round(rep * 50) / 10, count, ts: Date.now() });
    saveCache();
  }

  function harvest(obj, depth = 0) {
    if (!obj || typeof obj !== "object" || depth > 8) return;
    if (Array.isArray(obj)) {
      for (const x of obj) harvest(x, depth + 1);
      return;
    }
    const looksLikeItem = obj.id != null && ("title" in obj || "price" in obj || "photo" in obj);
    if (looksLikeItem) {
      if (obj.user && obj.user.id != null) {
        itemToUser.set(String(obj.id), String(obj.user.id));
        storeUser(obj.user);
      } else if (obj.user_id != null) {
        itemToUser.set(String(obj.id), String(obj.user_id));
      }
    }
    if (obj.login && obj.id != null) storeUser(obj);
    if (obj.user && obj.user.id != null && Array.isArray(obj.items)) {
      storeUser(obj.user);
      for (const it of obj.items) if (it && it.id != null) itemToUser.set(String(it.id), String(obj.user.id));
    }
    for (const k in obj) {
      const v = obj[k];
      if (v && typeof v === "object") harvest(v, depth + 1);
    }
    scheduleScan();
  }

  function isVintedUrl(u) {
    u = String(u || "");
    return u.startsWith("/") || /^https?:\/\/([a-z0-9-]+\.)*vinted\.[a-z.]+\//i.test(u);
  }

  const origFetch = window.fetch;
  window.fetch = async function (...args) {
    const res = await origFetch.apply(this, args);
    try {
      const url = typeof args[0] === "string" ? args[0] : args[0] && args[0].url;
      const ct = res.headers.get("content-type") || "";
      if (url && isVintedUrl(url) && ct.includes("json")) {
        res.clone().json().then((j) => harvest(j)).catch(() => {});
      } else if (ct.includes("x-component") || ct.includes("text/plain")) {
        res.clone().text().then(harvestText).catch(() => {});
      }
    } catch (_) {}
    return res;
  };

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__vrfUrl = url;
    return origOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (...a) {
    this.addEventListener("load", () => {
      try {
        if (!isVintedUrl(this.__vrfUrl)) return;
        if (this.responseType === "json") harvest(this.response);
        else if (this.responseType === "" || this.responseType === "text") harvest(JSON.parse(this.responseText));
      } catch (_) {}
    });
    return origSend.apply(this, a);
  };

  // ---------- request queue ----------
  let interval = 400;
  try {
    const saved = Number(localStorage.getItem(RATE_KEY));
    if (saved >= MIN_INTERVAL && saved <= MAX_INTERVAL) interval = saved;
  } catch (_) {}
  let lastStart = 0;
  let pumpTimer = null;
  let rateSaveTimer = null;

  function saveRate() {
    clearTimeout(rateSaveTimer);
    rateSaveTimer = setTimeout(() => {
      try { localStorage.setItem(RATE_KEY, String(Math.round(interval))); } catch (_) {}
    }, 2000);
  }

  function onSuccess() {
    interval = Math.max(MIN_INTERVAL, interval * 0.93);
    saveRate();
  }

  function onPushback(retryAfterSec) {
    interval = Math.min(MAX_INTERVAL, Math.max(interval * 2.5, 500));
    const pause = retryAfterSec > 0 ? retryAfterSec * 1000 : 30000;
    pausedUntil = Math.max(pausedUntil, Date.now() + pause);
    saveRate();
  }

  // Pick the waiting seller whose listing is closest to what you're looking at.
  function nextUser() {
    let best = null;
    let bestDist = Infinity;
    for (const id of queue) {
      const d = cardTop.has(id) ? Math.abs(cardTop.get(id)) : 1e9;
      if (d < bestDist) {
        bestDist = d;
        best = id;
      }
    }
    if (best !== null) queue.delete(best);
    return best;
  }

  function pump() {
    clearTimeout(pumpTimer);
    if (!queue.size || active >= MAX_CONCURRENCY) return;
    const now = Date.now();
    const wait = Math.max(pausedUntil - now, lastStart + interval - now);
    if (wait > 0) {
      pumpTimer = setTimeout(pump, wait);
      return;
    }
    const userId = nextUser();
    if (userId === null) return;
    lastStart = now;
    active++;
    lookupUser(userId).finally(() => {
      active--;
      pump();
    });
    pump();
  }

  async function lookupUser(userId) {
    try {
      const r = await origFetch(`/api/v2/users/${userId}`, {
        credentials: "include",
        headers: { Accept: "application/json" },
      });
      // 429 = too many requests; 403 is what Vinted's bot protection sends when it gets suspicious.
      if (r.status === 429 || r.status === 403) {
        onPushback(Number(r.headers.get("retry-after")) || 0);
        queue.add(userId); // try again later
        return;
      }
      if (r.ok) {
        const j = await r.json();
        storeUser(j.user || j);
        onSuccess();
      } else {
        // e.g. 404 for a deleted account: don't retry on every scan.
        failedUsers.set(userId, Date.now() + FAIL_RETRY_MS);
      }
    } catch (_) {
      failedUsers.set(userId, Date.now() + FAIL_RETRY_MS);
    } finally {
      if (!queue.has(userId)) pendingUsers.delete(userId);
      scheduleScan();
    }
  }

  function fetchUser(userId) {
    if (userInfo.has(userId) || pendingUsers.has(userId)) return;
    if ((failedUsers.get(userId) || 0) > Date.now()) return;
    pendingUsers.add(userId);
    queue.add(userId);
    pump();
  }

  // Vinted renders the catalog on the server and embeds the listings (with seller id)
  // in <script> tags, sometimes escaped. Pull item -> seller pairs out of that text.
  const PAIR_RE = /"productItem":\{"id":(\d+),(?:(?!"productItem")[\s\S]){0,4000}?"user":\{"id":(\d+)/g;
  const ITEM_RE = /"id":(\d+),"title":"(?:[^"\\]|\\.)*?",(?:(?!"title")[\s\S]){0,2500}?"user":\{"id":(\d+)/g;
  function harvestText(text) {
    if (!text || text.indexOf("user") === -1) return;
    const t = text.replace(/\\+"/g, '"');
    let found = false;
    for (const re of [PAIR_RE, ITEM_RE]) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(t))) {
        if (!itemToUser.has(m[1])) {
          itemToUser.set(m[1], m[2]);
          found = true;
        }
      }
    }
    if (found) scheduleScan();
  }

  const seenScripts = new WeakSet();
  function harvestScripts() {
    for (const sc of document.scripts) {
      if (seenScripts.has(sc)) continue;
      seenScripts.add(sc);
      if (!sc.src) harvestText(sc.textContent);
    }
  }

  // ---------- DOM ----------
  const style = document.createElement("style");
  style.textContent = `
    .vrf-hidden { display: none !important; }
    .vrf-dim { opacity: .25 !important; filter: grayscale(1) !important; }
    .vrf-pending { opacity: .15 !important; transition: opacity .2s; }
    .vrf-dim:hover { opacity: .8 !important; }
    .vrf-badge { position: absolute; top: 6px; right: 6px; z-index: 5; padding: 2px 6px;
      border-radius: 10px; font: 600 11px/1.4 system-ui, sans-serif; color: #fff;
      background: rgba(0,0,0,.7); pointer-events: none; }
    .vrf-badge.vrf-good { background: rgba(0,119,106,.85); }
    .vrf-badge.vrf-bad { background: rgba(190,30,45,.85); }
  `;
  (document.head || document.documentElement).appendChild(style);

  function findCard(a) {
    // Vinted prefixes class names with a random hash (e.g. "NoC3Da_new-item-box__container"),
    // so match on the part after the prefix.
    return (
      a.closest('[data-testid="grid-item"]') ||
      a.closest('[class*="feed-grid__item"]:not([class*="feed-grid__item-"])') ||
      a.closest('[class*="item-view-items__item"]') ||
      a.closest('[class*="new-item-box__container"]') ||
      null
    );
  }

  function verdict(info) {
    if (!info) return null;
    if (info.count < settings.minReviews) return "bad";
    if (info.count > 0 && info.stars < settings.minStars) return "bad";
    return "good";
  }

  function applyCard(card, info, waiting = false) {
    const v = settingsReady && settings.enabled ? verdict(info) : null;
    card.classList.toggle("vrf-hidden", v === "bad" && settings.mode === "hide");
    card.classList.toggle("vrf-dim", v === "bad" && settings.mode === "dim");
    card.classList.toggle("vrf-pending", settingsReady && settings.enabled && settings.fadeUnchecked && !info && waiting);

    let badge = card.querySelector(":scope > .vrf-badge");
    if (!settings.enabled || !settings.showBadge || !info) {
      if (badge) badge.remove();
      return;
    }
    if (!badge) {
      badge = document.createElement("span");
      badge.className = "vrf-badge";
      if (getComputedStyle(card).position === "static") card.style.position = "relative";
      card.appendChild(badge);
    }
    badge.textContent = info.count === 0 ? STR.none : `★ ${info.stars.toFixed(1)} (${info.count})`;
    badge.classList.toggle("vrf-good", v === "good");
    badge.classList.toggle("vrf-bad", v === "bad");
  }

  function scan() {
    if (!document.body) return;
    harvestScripts();
    ensureChip();
    const currentItem = (location.pathname.match(/\/items\/(\d+)/) || [])[1];
    const lookAhead = window.innerHeight * 3;
    cardTop.clear();
    const seen = new Set();
    stats.checked = stats.waiting = stats.unknown = stats.failed = 0;
    const now = Date.now();
    for (const a of document.querySelectorAll('a[href*="/items/"]')) {
      const m = a.getAttribute("href").match(/\/items\/(\d+)/);
      if (!m) continue;
      const itemId = m[1];
      if (itemId === currentItem) continue;
      const card = findCard(a);
      if (!card || card === document.body || seen.has(card)) continue;
      seen.add(card);

      // If the card shows the seller's profile link, use it directly.
      const member = card.querySelector('a[href*="/member/"]');
      const mm = member && member.getAttribute("href").match(/\/member\/(\d+)/);
      if (mm && !itemToUser.has(itemId)) itemToUser.set(itemId, mm[1]);

      const userId = itemToUser.get(itemId);
      if (!userId) {
        // We can't tell who sells this one, so don't keep it faded.
        stats.unknown++;
        applyCard(card, null, false);
        continue;
      }
      const info = userInfo.get(userId);
      if (info) stats.checked++;
      else if ((failedUsers.get(userId) || 0) > now) {
        stats.failed++;
        applyCard(card, null, false);
        continue;
      } else stats.waiting++;
      if (!info) {
        const top = card.getBoundingClientRect().top;
        const prev = cardTop.get(userId);
        if (prev === undefined || Math.abs(top) < Math.abs(prev)) cardTop.set(userId, top);
        if (settings.enabled && top < lookAhead) fetchUser(userId);
      }
      applyCard(card, info, !info);
    }
    renderStatus();
  }

  let scanTimer = null;
  function scheduleScan() {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scan, 250);
  }


  // ---------- "Rating" filter chip in Vinted's own filter bar ----------
  const LANG = (document.documentElement.lang || navigator.language || "en").slice(0, 2).toLowerCase();
  const STR = {
    nl: { chip: "Beoordeling", stars: "Minimum sterren", reviews: "Minimum aantal beoordelingen", all: "Alle", none: "geen reviews",
      status: (c, w, u, f) => `${c} gecontroleerd · ${w} wachtend · ${u + f} onbekend`, paused: (n) => `Vinted remt af, opnieuw over ${n} s` },
    fr: { chip: "Évaluation", stars: "Étoiles minimum", reviews: "Nombre d'évaluations minimum", all: "Toutes", none: "aucune évaluation",
      status: (c, w, u, f) => `${c} vérifiés · ${w} en attente · ${u + f} inconnus`, paused: (n) => `Vinted ralentit, nouvel essai dans ${n} s` },
    es: { chip: "Valoración", stars: "Estrellas mínimas", reviews: "Número mínimo de valoraciones", all: "Todas", none: "sin valoraciones",
      status: (c, w, u, f) => `${c} comprobados · ${w} en espera · ${u + f} desconocidos`, paused: (n) => `Vinted limita, reintento en ${n} s` },
    de: { chip: "Bewertung", stars: "Mindestens Sterne", reviews: "Mindestanzahl Bewertungen", all: "Alle", none: "keine Bewertungen",
      status: (c, w, u, f) => `${c} geprüft · ${w} wartend · ${u + f} unbekannt`, paused: (n) => `Vinted bremst, neuer Versuch in ${n} s` },
    en: { chip: "Rating", stars: "Minimum stars", reviews: "Minimum number of reviews", all: "All", none: "no reviews",
      status: (c, w, u, f) => `${c} checked · ${w} waiting · ${u + f} unknown`, paused: (n) => `Vinted is slowing us down, retrying in ${n}s` },
  }[LANG] || { chip: "Rating", stars: "Minimum stars", reviews: "Minimum number of reviews", all: "All", none: "no reviews",
      status: (c, w, u, f) => `${c} checked · ${w} waiting · ${u + f} unknown`, paused: (n) => `Vinted is slowing us down, retrying in ${n}s` };
    const fmt = (n) => String(n).replace(".", LANG === "en" ? "." : ",");

  let chipRoot = null;
  let panelOpen = false;

  function updateSettings(patch) {
    settings = { ...settings, ...patch };
    window.postMessage({ __vrf: "setSettings", patch }, location.origin);
    renderChip();
    scheduleScan();
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // Slider positions: fine steps at the low end, coarser towards 500+.
  const REVIEW_STEPS = [0, 1, 2, 3, 5, 10, 15, 20, 25, 30, 40, 50, 75, 100, 150, 200, 250, 300, 400, 500];
  const TEAL = "rgb(0, 119, 130)";
  const STAR_PATH = "M12 2.5l2.9 6.1 6.6.8-4.9 4.6 1.3 6.6L12 17.3l-5.9 3.3 1.3-6.6-4.9-4.6 6.6-.8z";
  const reviewLabel = (v) => (v >= 500 ? "500+" : String(v));
  const nearestStep = (v) => {
    let best = 0;
    REVIEW_STEPS.forEach((x, i) => { if (Math.abs(x - v) <= Math.abs(REVIEW_STEPS[best] - v)) best = i; });
    return best;
  };

  let panelEl = null;
  let previewStars = null;
  let reviewTimer = null;

  function sectionTitle(text) {
    const d = el("div", "");
    d.style.cssText = "display:flex;justify-content:space-between;align-items:baseline;padding:12px 16px 6px";
    d.appendChild(el("span", "web_ui__Text__text web_ui__Text__caption web_ui__Text__left", text));
    const value = el("span", "web_ui__Text__text web_ui__Text__body web_ui__Text__left vrf-value");
    value.style.cssText = `font-weight:600;color:${TEAL}`;
    d.appendChild(value);
    return d;
  }

  function starSvg(color, fill) {
    return `<svg viewBox="0 0 24 24" width="30" height="30" aria-hidden="true"><path d="${STAR_PATH}" fill="${fill}" stroke="${color}" stroke-width="1.5" stroke-linejoin="round"/></svg>`;
  }

  function paintStars() {
    if (!panelEl) return;
    const shown = previewStars ?? settings.minStars;
    panelEl.querySelectorAll(".vrf-star").forEach((star, i) => {
      const fill = Math.max(0, Math.min(1, shown - i));
      star.querySelector(".vrf-star-fill").style.width = fill * 100 + "%";
    });
    const v = settings.minStars;
    panelEl.querySelector(".vrf-stars-value").textContent =
      (previewStars ?? v) === 0 ? STR.all : `${fmt(previewStars ?? v)}+`;
  }

  function paintReviews() {
    if (!panelEl) return;
    const slider = panelEl.querySelector(".vrf-slider");
    const idx = Number(slider.value);
    const pct = (idx / (REVIEW_STEPS.length - 1)) * 100;
    slider.style.background = `linear-gradient(to right, ${TEAL} ${pct}%, rgb(222,226,227) ${pct}%)`;
    const v = REVIEW_STEPS[idx];
    panelEl.querySelector(".vrf-reviews-value").textContent = v === 0 ? STR.all : `${reviewLabel(v)}${v >= 500 ? "" : "+"}`;
  }

  function buildPanel() {
    const panel = el("div", "u-fill-width u-zindex-large vrf-panel");
    panel.setAttribute("role", "dialog");
    Object.assign(panel.style, { minWidth: "300px", width: "300px", top: "48px", left: "0px", position: "absolute" });
    panel.addEventListener("click", (e) => e.stopPropagation());
    const card = el("div", "web_ui__Card__card web_ui__Card__elevated");
    const inner = el("div", "");
    inner.style.paddingBottom = "16px";

    // --- stars ---
    const starsTitle = sectionTitle(STR.stars);
    starsTitle.querySelector(".vrf-value").classList.add("vrf-stars-value");
    inner.appendChild(starsTitle);
    const row = el("div", "vrf-stars");
    row.tabIndex = 0;
    row.setAttribute("role", "slider");
    row.setAttribute("aria-label", STR.stars);
    row.style.cssText = "display:flex;gap:4px;padding:0 12px;cursor:pointer;outline:none;width:max-content";
    for (let i = 0; i < 5; i++) {
      const star = el("span", "vrf-star");
      star.style.cssText = "position:relative;display:inline-block;width:30px;height:30px";
      star.innerHTML = starSvg("rgb(182,190,191)", "none");
      const fill = el("span", "vrf-star-fill");
      fill.style.cssText = "position:absolute;left:0;top:0;height:30px;overflow:hidden;pointer-events:none;width:0";
      fill.innerHTML = starSvg(TEAL, TEAL);
      star.appendChild(fill);
      const valueAt = (e) => {
        const r = star.getBoundingClientRect();
        return i + (e.clientX - r.left < r.width / 2 ? 0.5 : 1);
      };
      star.addEventListener("mousemove", (e) => { previewStars = valueAt(e); paintStars(); });
      star.addEventListener("click", (e) => {
        const v = valueAt(e);
        previewStars = null;
        updateSettings({ minStars: settings.minStars === v ? 0 : v }); // click the same value again to clear
        paintStars();
      });
      row.appendChild(star);
    }
    row.addEventListener("mouseleave", () => { previewStars = null; paintStars(); });
    row.addEventListener("keydown", (e) => {
      const step = { ArrowRight: 0.5, ArrowUp: 0.5, ArrowLeft: -0.5, ArrowDown: -0.5 }[e.key];
      if (step == null) return;
      e.preventDefault();
      updateSettings({ minStars: Math.max(0, Math.min(5, settings.minStars + step)) });
      paintStars();
    });
    inner.appendChild(row);

    // --- reviews ---
    const revTitle = sectionTitle(STR.reviews);
    revTitle.querySelector(".vrf-value").classList.add("vrf-reviews-value");
    revTitle.style.paddingTop = "18px";
    inner.appendChild(revTitle);
    const sliderWrap = el("div", "");
    sliderWrap.style.cssText = "padding:4px 16px 0";
    const slider = el("input", "vrf-slider");
    slider.type = "range";
    slider.min = "0";
    slider.max = String(REVIEW_STEPS.length - 1);
    slider.step = "1";
    slider.value = String(nearestStep(settings.minReviews));
    slider.setAttribute("aria-label", STR.reviews);
    slider.addEventListener("input", () => {
      paintReviews();
      clearTimeout(reviewTimer);
      reviewTimer = setTimeout(() => updateSettings({ minReviews: REVIEW_STEPS[Number(slider.value)] }), 150);
    });
    sliderWrap.appendChild(slider);
    const ticks = el("div", "");
    ticks.style.cssText = "display:flex;justify-content:space-between;font-size:12px;color:rgb(117,117,117);padding-top:4px";
    ticks.append(el("span", "", "0"), el("span", "", "500+"));
    sliderWrap.appendChild(ticks);
    inner.appendChild(sliderWrap);

    const status = el("div", "vrf-status");
    status.style.cssText = "margin:14px 16px 0;padding-top:10px;border-top:1px solid rgb(234,236,236);font-size:12px;line-height:1.5;color:rgb(117,117,117)";
    inner.appendChild(status);

    card.appendChild(inner);
    panel.appendChild(card);
    return panel;
  }

  const sliderStyle = document.createElement("style");
  sliderStyle.textContent = `
    .vrf-slider { -webkit-appearance: none; appearance: none; width: 100%; height: 4px; border-radius: 2px;
      outline: none; margin: 10px 0; cursor: pointer; }
    .vrf-slider::-moz-range-thumb { width: 20px; height: 20px; border-radius: 50%; background: #fff;
      border: 2px solid ${TEAL}; box-shadow: 0 1px 3px rgba(0,0,0,.2); cursor: grab; }
    .vrf-slider::-webkit-slider-thumb { -webkit-appearance: none; width: 20px; height: 20px; border-radius: 50%;
      background: #fff; border: 2px solid ${TEAL}; box-shadow: 0 1px 3px rgba(0,0,0,.2); cursor: grab; }
    .vrf-slider:focus-visible::-moz-range-thumb { outline: 2px solid ${TEAL}; outline-offset: 2px; }
    .vrf-stars:focus-visible { box-shadow: 0 0 0 2px ${TEAL}; border-radius: 4px; }
  `;
  (document.head || document.documentElement).appendChild(sliderStyle);

  let statusTimer = null;
  function renderStatus() {
    clearTimeout(statusTimer);
    const elStatus = panelEl && panelEl.querySelector(".vrf-status");
    if (!elStatus) return;
    let text = STR.status(stats.checked, stats.waiting, stats.unknown, stats.failed);
    const wait = Math.ceil((pausedUntil - Date.now()) / 1000);
    if (wait > 0 && stats.waiting > 0) text += "\n" + STR.paused(wait);
    elStatus.style.whiteSpace = "pre-line";
    elStatus.textContent = text;
    if (wait > 0) statusTimer = setTimeout(renderStatus, 1000);
  }

  function renderChip() {
    if (!chipRoot) return;
    const btn = chipRoot.querySelector("button");
    const active = settings.enabled && (settings.minStars > 0 || settings.minReviews > 0);
    btn.className = "web_ui__Chip__chip web_ui__Chip__outlined web_ui__Chip__round" +
      (active ? " web_ui__Chip__activated" : "") + (panelOpen ? " web_ui__Chip__clicked" : "");
    btn.setAttribute("aria-expanded", String(panelOpen));
    let label = STR.chip;
    if (active) {
      const parts = [];
      if (settings.minStars > 0) parts.push(`★ ${fmt(settings.minStars)}+`);
      if (settings.minReviews > 0) parts.push(settings.minReviews >= 500 ? "500+" : `${settings.minReviews}+`);
      label += " · " + parts.join(" · ");
    }
    btn.querySelector(".vrf-chip-text").textContent = label;

    if (!panelOpen) {
      if (panelEl) panelEl.remove();
      panelEl = null;
      return;
    }
    if (!panelEl || !panelEl.isConnected) {
      panelEl = buildPanel();
      chipRoot.querySelector(".u-position-relative").appendChild(panelEl);
      // Near the right edge of the window, open the menu towards the left instead.
      if (panelEl.getBoundingClientRect().right > document.documentElement.clientWidth - 8) {
        panelEl.style.left = "auto";
        panelEl.style.right = "0px";
      }
    }
    // Keep the open panel in sync with settings changed elsewhere (e.g. the toolbar popup).
    const slider = panelEl.querySelector(".vrf-slider");
    if (document.activeElement !== slider) slider.value = String(nearestStep(settings.minReviews));
    paintStars();
    paintReviews();
    renderStatus();
  }

  function ensureChip() {
    if (chipRoot && chipRoot.isConnected) return;
    const sortBtn = document.querySelector('[data-testid="catalog--sort-filter--trigger"]');
    // sort button -> .u-position-relative -> div -> margin wrapper (one per chip in the flex row)
    const sortItem = sortBtn && sortBtn.parentElement && sortBtn.parentElement.parentElement &&
      sortBtn.parentElement.parentElement.parentElement;
    if (!sortItem || !sortItem.parentElement) return;

    chipRoot = el("div", sortItem.className || "u-ui-margin-right-regular u-ui-margin-bottom-regular");
    chipRoot.dataset.vrfChip = "1";
    const holder = el("div", "");
    const rel = el("div", "u-position-relative");
    const btn = el("button", "web_ui__Chip__chip web_ui__Chip__outlined web_ui__Chip__round");
    btn.type = "button";
    const textWrap = el("div", "web_ui__Chip__text");
    textWrap.appendChild(el("span", "web_ui__Text__text web_ui__Text__subtitle web_ui__Text__left web_ui__Text__amplified web_ui__Text__truncated vrf-chip-text", STR.chip));
    const suffix = el("div", "web_ui__Chip__suffix");
    suffix.innerHTML = '<span class="u-flexbox u-align-items-center"><span class="web_ui__Icon__icon" style="width:16px"><svg fill="none" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M2.47 4.47a.75.75 0 0 1 1.06 0L8 8.94l4.47-4.47a.75.75 0 1 1 1.06 1.06l-5 5a.75.75 0 0 1-1.06 0l-5-5a.75.75 0 0 1 0-1.06"></path></svg></span></span>';
    btn.append(textWrap, suffix);
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      panelOpen = !panelOpen;
      renderChip();
    });
    rel.appendChild(btn);
    holder.appendChild(rel);
    chipRoot.appendChild(holder);
    // Put it just before "Sort by", as the last real filter.
    sortItem.parentElement.insertBefore(chipRoot, sortItem);
    renderChip();
  }

  document.addEventListener("click", (e) => {
    if (panelOpen && chipRoot && !chipRoot.contains(e.target)) {
      panelOpen = false;
      renderChip();
    }
  }, true);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && panelOpen) {
      panelOpen = false;
      renderChip();
    }
  });

  // ---------- settings from the extension ----------
  window.addEventListener("message", (e) => {
    if (e.source !== window || !e.data || e.data.__vrf !== "settings") return;
    settings = { ...settings, ...e.data.settings };
    settings.minStars = Number(settings.minStars) || 0;
    settings.minReviews = Number(settings.minReviews) || 0;
    settingsReady = true;
    renderChip();
    scheduleScan();
  });
  window.postMessage({ __vrf: "getSettings" }, location.origin);

  window.addEventListener("scroll", scheduleScan, { passive: true });

  const startObserver = () => {
    new MutationObserver(scheduleScan).observe(document.body, { childList: true, subtree: true });
    scheduleScan();
  };
  if (document.body) startObserver();
  else document.addEventListener("DOMContentLoaded", startObserver);
})();
