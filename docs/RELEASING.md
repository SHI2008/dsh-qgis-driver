# Releasing

Everything needed to ship a change, written down because releases are rare here:
the repository may run ahead of what is published for months at a time, and that
is fine — but the gap has to be legible.

**Status: publishing is paused (2026-12-04).** Nothing is being pushed to npm,
GitHub Releases, the catalogues or plugins.qgis.org until that changes. The
section “Where things stand” records the exact versions left behind so the next
release can start from facts instead of guesses.

## Where things stand

| Place | What is published | Notes |
|---|---|---|
| repo `package.json` / `dsh-tools/package.json` | `0.1.96-rc` | ahead of npm on purpose |
| npm `dsh-qgis-driver` | `0.1.93-rc` (`latest`, `next`) | placeholder `0.0.0-stage` deprecated |
| GitHub Release | `v0.1.92-rc` (prerelease=false) | assets `dsh-qgis-driver.tgz`, `dsh_qgis_driver.zip` |
| DSH market index (`docs/market/index.json`) | `0.1.93-rc`, source `npm` | deliberately never ahead of npm |
| awesome-dsh-plugin (`data/plugins/SHI2008__dsh-qgis-driver.yml`) | merged (PR #19085) | old market; `tarball` points at `latest/download` |
| plugins.qgis.org (Plugin ID 7172) | `0.18.19` awaiting manual approval | repo plugin is `0.18.20` |

So: the QGIS plugin and the DSH bundle are **two products with separate version
lines**. `0.18.x` is the plugin, `0.1.x-rc` is the bundle. They must never be
packed into each other — see `docs/PUBLISHING.md`.

## The five places a version can go

1. **npm** — the only thing the DSH 0.2 aggregate index can see (`source.type`
   is `npm` or `git`; Release tarballs are not expressible).
2. **GitHub Release** — the human-facing download, and the `latest/download`
   URL that catalogue entries point at.
3. **DSH market index** — `docs/market/index.json`, served from
   `raw.githubusercontent.com`; each user adds it by URL.
4. **awesome-dsh-plugin** — the older community list; one YAML per plugin.
5. **plugins.qgis.org** — the QGIS plugin zip, uploaded through the web UI.

## Order of operations

```
# 0. versions (one command writes every manifest)
ELECTRON_RUN_AS_NODE=1 "/d/shichencai/HARNESS/DeepSeek Harness.exe" scripts/bump.mjs 0.1.97-rc 0.18.21

# 1. static checks: pyflakes + metadata for the plugin, acorn lint for the bundle
ELECTRON_RUN_AS_NODE=1 "/d/shichencai/HARNESS/DeepSeek Harness.exe" scripts/pack.mjs

# 2. suites
cd dsh-tools && ELECTRON_RUN_AS_NODE=1 "/d/shichencai/HARNESS/DeepSeek Harness.exe" tests/pure.mjs
# same for docdrift.mjs, batch.mjs, live.mjs, chaos.mjs

# 3. commit and tag
git commit -F <message file> && git push origin main
git tag -a v0.1.97-rc -m "0.1.97-rc" && git push origin v0.1.97-rc
```

Then, in this order (each step depends on the previous one being live):

1. **GitHub Release** — `POST /repos/SHI2008/dsh-qgis-driver/releases` with
   `{"tag_name":"v0.1.97-rc","prerelease":false}` (must not be a prerelease or
   `releases/latest` will not resolve it), then upload the two assets with
   **fixed names** (`?name=dsh-qgis-driver.tgz`, `?name=dsh_qgis_driver.zip`) to
   `https://uploads.github.com/repos/SHI2008/dsh-qgis-driver/releases/<id>/assets`.
2. **npm** — a first-time package needs staged publishing:
   `stage publish dist/dsh-qgis-driver-0.1.97-rc.tgz`, approve on the web (2FA),
   then `dist-tag add dsh-qgis-driver@0.1.97-rc latest` (otherwise `latest`
   still points at the placeholder `0.0.0-stage`). Verify by downloading the
   tarball from the registry and comparing sha256 with `dist/`.
3. **Market index** — `scripts/market-index.mjs` then commit. The index must lag
   npm: it lists what is installable, not what is in the repository. `pure.mjs`
   enforces “index version ≤ manifest version”.
4. **awesome-dsh-plugin** — only if the entry needs changing (it points at
   `latest/download` and never at a versioned asset name, so most releases need
   no PR at all).
5. **plugins.qgis.org** — upload `dist/dsh_qgis_driver-0.18.21.zip` by hand; the
   automated security/quality checks run asynchronously, then a volunteer
   approves. Expect days.

## Credentials and one-time setup

| What | How |
|---|---|
| git push | SSH: `~/.ssh/config` has `Host github.com` → `HostName ssh.github.com`, `Port 443`, key `~/.ssh/id_ed25519` |
| GitHub API / asset upload | device flow (`POST /login/device/code`, client id `178c6fc778ccc68e1d6a`), then use the token once and delete it |
| npm | token in `C:\Users\Dell\.npmrc` (`//registry.npmjs.org/:_authToken=…`); staged publish approval needs 2FA on the web |
| plugins.qgis.org | log in with GitHub (no OSGeo account needed) |
| local toolchain | no node on PATH → `ELECTRON_RUN_AS_NODE=1 "/d/shichencai/HARNESS/DeepSeek Harness.exe"`; python 3.12 + pyyaml for the index check |

HTTPS to `github.com` is unreliable here (TLS reset); `api.github.com`,
`uploads.github.com` and `raw.githubusercontent.com` work over curl, and git
goes over SSH on port 443.

## Traps that have bitten before

- **Asset names carry no version.** `releases/latest/download/dsh-qgis-driver.tgz`
  only keeps working if the asset is always called that.
- **A release marked prerelease disappears from `latest`.** Use a scratch
  release if you need to test the upload path.
- **Repacking rewrites zip timestamps**, so the sha changes even when nothing
  else did. Use `scripts/pack.mjs --only=bundle` or `--only=plugin` and rebuild
  only the half that changed; the already-published tgz can be pulled back with
  `Accept: application/octet-stream`.
- **The market index must not run ahead of npm**, or every install offered by the
  card 404s.
- **plugins.qgis.org scanners** reject what `py_compile` accepts: bare
  `try/except: pass` (Bandit B110 — `# nosec B110` is honoured, a `.bandit` file
  in the zip is not) and undefined names (pyflakes F821). Both run in
  `scripts/pack.mjs` before packing.
- **QGIS metadata rules**: one top-level directory, `metadata.txt`, `__init__.py`,
  `LICENSE` without extension, `qgisMaximumVersion` (never `supportsQt6`),
  single-line `description` (≤ 200 chars), `tags`, an `icon` file that exists.
- **The QGIS plugin never belongs in the DSH package.** No `qgis-plugin` entry
  in any `files` list, no ZIP link in any catalogue entry.
