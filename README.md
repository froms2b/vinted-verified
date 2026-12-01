# Vinted Verified

A Firefox and Chrome extension that hides (or greys out) Vinted listings from sellers with a low rating or too few reviews.

## Features

- **Rating filter in Vinted's own filter bar.** A "Rating" chip next to "Sort by" opens a menu with:
  - five stars you click to set the minimum rating (click the left half of a star for half stars, click the same value again to clear)
  - a slider for the minimum number of reviews, from 0 to 500+
- **Rating badge on every listing**, e.g. `★ 4.8 (120)` or `no reviews`
- **Hide or grey out** listings from sellers below your limits
- **Fade listings until checked**, so you never look at a listing that's about to disappear
- Works on search results, categories, the home feed and a listing's "more from this seller" / "similar items" sections
- Works on every Vinted country site
- Interface in Dutch, French, German, Spanish and English, following the language selected on Vinted

## How it works

- Seller IDs come from data Vinted already puts in the page or loads itself, so the extension never downloads extra listing pages.
- Each seller's rating is looked up once through Vinted's own API (`/api/v2/users/{id}`) and cached for 48 hours.
- Lookups are paced adaptively: they speed up while Vinted answers normally and back off for at least 30 seconds when Vinted returns 429 or 403. Sellers whose listings are on screen are looked up first.

## Install

**Download the latest version:** [⬇ Firefox](https://github.com/froms2b/vinted-verified/releases/latest/download/vinted-verified-firefox.zip) · [⬇ Chrome](https://github.com/froms2b/vinted-verified/releases/latest/download/vinted-verified-chrome.zip)

These links always point to the newest release. Each release also has the same zips with the version number in the name.

### Firefox (128 or later)

**Temporary (for testing):** open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…** and select the downloaded zip (or `manifest.json` from a clone of this repo). Firefox removes it again when it restarts.

**Permanent:** submit the zip as an **unlisted** add-on on [addons.mozilla.org](https://addons.mozilla.org/developers/). It's signed automatically for your own use, and you get back an `.xpi` to install.

If nothing gets filtered, check `about:addons` → the extension → **Permissions** and make sure the Vinted sites are allowed.

### Chrome (111 or later) and other Chromium browsers

Unzip the download, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and select the unzipped folder. It stays installed across restarts.

You can also load a clone of this repo directly; Chrome then warns about the Firefox-only `browser_specific_settings` key, which is harmless. The release zip leaves that key out.

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | Extension manifest (Manifest V3) |
| `main.js` | Runs in the page: finds sellers, looks up ratings, filters listings, adds the Rating chip |
| `bridge.js` | Passes settings between extension storage and `main.js` |
| `popup.html`, `popup.js` | Toolbar popup with all settings |
| `icons/` | Extension icon in 16, 32, 48, 96 and 128 px |
| `.github/workflows/release.yml` | Builds the Firefox and Chrome zips and publishes a GitHub release for each new version |

## Releasing a new version

1. Bump `version` in `manifest.json` and add a section for it to `CHANGELOG.md`.
2. Commit and push to `main`.

If that version has no release yet, the release workflow creates the `v1.8.0` tag, builds the Firefox and Chrome zips, and publishes it with that version's changelog as release notes. Pushing a `v*` tag yourself works too, as long as it matches the manifest version.
