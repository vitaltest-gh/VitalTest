# VitalTest Demo Site

`demo/site/` is a deterministic static dogfood site with:

- A hero banner image (`hero.bmp`, ~80 KB)
- A client-side-only catalog of **30 items** (no network requests)
- A search box (`#search` + `#search-btn`) that filters items client-side
- Per-item **Add to cart** buttons (`.add-to-cart`) updating `#cart-status`

`demo/flows/search-add.json` drives the multi-step flow: load page → fill `"shoes"` → click `#search-btn` (measured as `search`) → click `.add-to-cart` (measured as `add-to-cart`).

## Ready-to-apply regression patches

| Patch | Intended regression | Expected flagged metric(s) |
|---|---|---|
| `demo/regressions/payload.patch` | Adds a ~300 KB deterministic BMP (`extra-banner.bmp`, `400x256`) | Transferred bytes, LCP (and names `extra-banner.bmp` in the request diff) |
| `demo/regressions/slow-click.patch` | Adds a deterministic fixed-work loop (~25 ms unthrottled) inside the add-to-cart click handler | Click to paint (`add-to-cart`) |
| `demo/regressions/long-task.patch` | Adds a deterministic fixed-work task (~84 ms unthrottled) scheduled right after first paint | TBT (lab) |

## How to open a test PR from each patch

Run these commands from the repository root (pick one patch per branch):

```bash
# 1. Payload regression (~300 KB extra image)
git checkout main && git pull
git checkout -b demo/regress-payload
git apply demo/regressions/payload.patch
git add demo/site
git commit -m "demo: add 300 KB banner image"
git push -u origin demo/regress-payload
# Open a PR against main on GitHub.

# 2. Slow click regression (fixed work in add-to-cart)
git checkout main
git checkout -b demo/regress-slow-click
git apply demo/regressions/slow-click.patch
git add demo/site
git commit -m "demo: add fixed work to add-to-cart handler"
git push -u origin demo/regress-slow-click
# Open a PR against main on GitHub.

# 3. Long task regression (fixed work on load after FCP)
git checkout main
git checkout -b demo/regress-long-task
git apply demo/regressions/long-task.patch
git add demo/site
git commit -m "demo: add fixed-work long task on load"
git push -u origin demo/regress-long-task
# Open a PR against main on GitHub.
```

Close each demo PR without merging when you finish inspecting the VitalTest comment.
