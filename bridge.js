// Runs in the extension's isolated world: passes settings from extension storage to main.js.
const DEFAULTS = {
  enabled: true,
  minStars: 4.5,
  minReviews: 5,
  mode: "hide", // "hide" | "dim"
  showBadge: true,
  fadeUnchecked: true,
};

function sendSettings() {
  browser.storage.local.get(DEFAULTS).then((settings) => {
    window.postMessage({ __vrf: "settings", settings }, location.origin);
  });
}

window.addEventListener("message", (e) => {
  if (e.source !== window || !e.data) return;
  if (e.data.__vrf === "getSettings") sendSettings();
  if (e.data.__vrf === "setSettings" && e.data.patch) {
    const patch = {};
    if (typeof e.data.patch.minStars === "number") patch.minStars = e.data.patch.minStars;
    if (typeof e.data.patch.minReviews === "number") patch.minReviews = e.data.patch.minReviews;
    browser.storage.local.set(patch);
  }
});

browser.storage.onChanged.addListener((_changes, area) => {
  if (area === "local") sendSettings();
});

sendSettings();
