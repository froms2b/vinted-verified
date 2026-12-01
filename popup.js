const DEFAULTS = { enabled: true, minStars: 4.5, minReviews: 5, mode: "hide", showBadge: true, fadeUnchecked: true };
const fields = Object.keys(DEFAULTS);

browser.storage.local.get(DEFAULTS).then((s) => {
  for (const k of fields) {
    const el = document.getElementById(k);
    if (el.type === "checkbox") el.checked = s[k];
    else el.value = s[k];
    el.addEventListener("change", save);
  }
});

function save() {
  const out = {};
  for (const k of fields) {
    const el = document.getElementById(k);
    out[k] = el.type === "checkbox" ? el.checked : el.type === "number" ? Number(el.value) : el.value;
  }
  browser.storage.local.set(out);
}
