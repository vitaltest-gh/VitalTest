# Releasing VitalTest

This repository does **not** auto-commit or auto-tag from workflows. Follow these steps in order for every release `X.Y.Z`.

## 1. Publish the runner image (GHCR, `linux/amd64` only)

1. Go to **Actions → Release Runner Image (GHCR, amd64 only) → Run workflow**.
2. Branch: `main`.
3. Enter `version` as semver without a leading `v` (e.g. `0.1.0`).
4. Click **Run workflow** and wait for it to finish.
5. Verify the **Step Summary** shows:
   - Image: `ghcr.io/<owner-lowercase>/vitaltest-runner:0.1.0`
   - Immutable digest: `sha256:...`
   - Size, build time, `builtFromSha`, and platform (`linux/amd64` only).
6. Download the **`image-digest`** artifact (`image-digest.json`).

### First release only: make the GHCR package public & link it to the repo

1. Open your GitHub profile/org → **Packages → `vitaltest-runner`**.
2. Click **Package settings** (right sidebar).
3. Under **Manage Actions access**, verify this repository has **Read** (and **Write** for releasing).
4. Under **Connect repository**, link it to this repository if it is not already linked.
5. Under **Danger Zone → Change package visibility**, change visibility to **Public** so external repos can pull the image without extra credentials.

## 2. Pin the digest in the repo

1. Copy the downloaded `image-digest.json` to `apps/action/image-digest.json`.
2. Verify it parses and matches `HEAD`:
   ```bash
   packages/runner/node_modules/.bin/tsx scripts/verify-image-pin.ts
   ```
   (Before the first release, when `apps/action/image-digest.json` does not exist yet, this script prints a notice and exits `0`.)

## 3. Rebuild the Action bundle and verify everything

```bash
pnpm --filter @vitaltest/action build
git diff --exit-code apps/action/dist   # expect no unexpected diffs before committing
pnpm typecheck
pnpm test
```

## 4. Commit, tag, and create the GitHub Release

```bash
git add apps/action/image-digest.json apps/action/dist
git commit -m "chore(release): pin runner image v0.1.0"
git tag v0.1.0
git push origin main v0.1.0
```

Then on GitHub: **Releases → Draft a new release → Choose tag `v0.1.0`**, paste release notes (include the immutable image digest), and click **Publish release**.

## 5. Verify from an external test repository

1. In a separate public or private test repo, add a PR workflow using `uses: <owner>/VitalTest@<full-commit-sha-of-v0.1.0>`.
2. Open a PR touching a static asset or URL.
3. Confirm the Action:
   - Runs **without** `pnpm install` (uses `apps/action/dist/run-action.js`).
   - Pulls `ghcr.io/<owner-lowercase>/vitaltest-runner@sha256:...` (`image-mode: pinned`).
   - Posts the advisory PR comment cleanly with zero Docker hostnames and no probe warnings.
   - Leaves zero leftover containers or networks on the runner.

## Checking for stale image pins

Whenever `docker/`, `packages/runner/`, `packages/presets/`, or `pnpm-lock.yaml` changes after a pinned image release, `scripts/verify-image-pin.ts` reports:

`image is stale: rebuild and re-pin`

Run Steps 1–4 above to publish a new image version and re-pin `apps/action/image-digest.json`.

## Release `0.2.0` notes

`0.2.0` changes `packages/presets/` (schema v2 with per-field provenance, new `india-4g-*` presets, and removal of `tier2-jio-peak`, `tier3-patchy-4g`, and `budget-android-floor`). Because `packages/presets/` is baked into the runner container image, `scripts/verify-image-pin.ts` will report the `v0.1.0` pin as **stale** until you rebuild, publish `0.2.0` via **Release Runner Image**, commit the updated `apps/action/image-digest.json` (plus rebuilt `apps/action/dist/run-action.js`), and tag `v0.2.0`. See [`CHANGELOG.md`](./CHANGELOG.md).
