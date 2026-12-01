# Changelog

## 1.9.0
- Chrome support: the same code now runs in Chrome 111+ and other Chromium browsers.
- Releases include a Firefox zip and a Chrome zip, each with the version number in the file name, plus copies under fixed names for the latest-download links.

## 1.8.0
- Fixed: listings could stay faded forever when their seller couldn't be found or the lookup failed. Only listings whose check is actually on its way are faded now.
- Fixed: a seller lookup that failed (e.g. a deleted account) was retried on every scan, which could trigger Vinted's rate limit. Failed lookups now wait 10 minutes.
- The Rating menu shows a status line: how many listings are checked, waiting or unknown, and when Vinted is slowing lookups down.
- The rating badge moved to the top-right corner, so it no longer covers Vinted's own labels.

## 1.7.0
- Added an extension icon (toolbar, add-ons manager).

## 1.6.0
- Added Spanish to the on-page interface.
- French text now says "aucune évaluation", matching Vinted's own wording.

## 1.5.0
- The Rating menu now has five clickable stars (half stars supported; hover preview; click the same value again to clear; arrow keys work) instead of a list of options.
- Minimum number of reviews is set with a slider from 0 to 500+, with finer steps at the low end.

## 1.4.0
- Added a "Rating" chip to Vinted's own filter bar, styled like Vinted's other filters, that turns teal and shows the active limits.
- On-page text follows the language selected on Vinted (Dutch, French, German, English).
- The menu opens towards the left when the chip is near the right edge of the window.

## 1.3.0
- Adaptive request pacing: speeds up while Vinted answers normally, backs off for 30 seconds (or Vinted's Retry-After) on 429 or 403, and remembers the speed that worked.
- Sellers whose listings are on screen are looked up first.
- New option "Fade listings until checked".

## 1.2.0
- Works after changing pages or filters: listings loaded from `api.vinted.be/svc-*` and `api.edge.vinted.be` are now read too.
- Works on listing pages ("more from this seller", "similar items").
- Handles promoted closets, where the seller is given once for the whole row.
- Listing boxes are found despite Vinted's hashed class-name prefixes.

## 1.1.0
- Fixed: sellers with zero reviews weren't filtered, because the seller ID was never found.
- Fixed: rate limiting. Seller IDs are now read from data embedded in the search page instead of downloading every listing's page.
- Ratings are cached for 48 hours; lookups only happen for listings near the screen.

## 1.0.0
- First version: hides or dims listings from sellers below a minimum star rating or review count, with a rating badge on each listing and a toolbar popup for settings.
