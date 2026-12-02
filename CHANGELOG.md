# Changelog

All notable changes to the OpenRouter Quota Panel are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.4.0] - 2026-12-02

### Added
- **Analytics Time-Range Selector (`30m` | `1h` | `6h` | `24h` | `48h` | `7d` | `30d`)**:
  - Added `AnalyticsRange`, `AnalyticsGranularity`, and `AnalyticsSource` to `src/protocol.ts`, accepting `{ force?: boolean; range?: AnalyticsRange }` in `quota.getAnalytics`.
  - Replaced `mgmtGetOnly` with `mgmtReadOnlyRequest(url, mgmtKey, options?)` (keeping `mgmtGetOnly` as a backward-compatible wrapper) with a strict read-only allowlist: `GET /api/v1/credits`, `GET /api/v1/activity`, `GET /api/v1/analytics/meta`, and `POST /api/v1/analytics/query`.
  - Queries `/api/v1/analytics/meta` + `/api/v1/analytics/query` with per-range caching (`2m` for `30m`/`1h`/`6h`, `5m` for `24h`/`48h`/`7d`/`30d`), `localStorage` persistence, dynamic section titles & bucket tooltips (`HH:MM`, `MM-DD HH:00`, `YYYY-MM-DD`), and automatic fallback to `/api/v1/activity` when `/analytics/query` returns 400/404/422/5xx (preserving 401/403/429 handling).
- **Cross-Install Encrypted Vault & Management Key PIN Reveal**:
  - Added machine-local AES-256-GCM encrypted fallback vault (`~/.orca/quota-panel/vault.enc`, mode `0o600` on POSIX, overridable via `QUOTA_PANEL_VAULT_PATH` for tests) storing encrypted API key, Management Key, and PIN hash across reinstalls and ID switches.
  - Added `quota.revealManagementKey` RPC and **Show key** button under **API keys → Management key** using the same PIN verification/creation flow, one-click copy, and 30s/collapse auto-hide.
- **Orca Bottom Status Bar Widget, Click-to-Open & Refresh Commands**:
  - Contributed `open` (`Quota Panel: Open Panel`) and `refresh` (`Quota Panel: Refresh Quota`) commands in `orca-plugin.json` (with `statusBarItems[0].command` set to `open`, plus `author` and `homepage` metadata).
  - Added `StatusBarConfig` (`visible`, `mode`: `'auto' | 'rpd' | 'percent' | 'bars' | 'spend' | 'balance' | 'combined'`, `showPace`, `showPrefix`, `clickAction`: `'open' | 'refresh'`) and `quota.setStatusBarConfig` RPC in `src/protocol.ts` and `src/worker.ts`, with immediate status bar re-rendering, `quota.updated` broadcasts, `latestCachedBalance` hydration on `activate()`, and clean 1-line localized summaries from `open` / `refresh`.
  - Upgraded the `⚙` Settings modal in `src/panel.html` with a 2-tab switcher (**Thresholds** | **Status bar**) featuring a live miniature dark status-bar preview, 7 format pills, prefix/pace/visibility toggles, and click-action switcher.
- **Built-in Quick Links, Inline Key Creation & Non-Intrusive Star CTA**:
  - Added `openExternalUrl` (`window.orca.shell.openExternal` with `window.open` fallback), inline **Get key ↗** buttons next to API key and Management key headers, a compact 4-pill **Quick Links** footer (`OpenRouter ↗`, `Credits ↗`, `API Keys ↗`, `Mgmt Keys ↗`), and a non-intrusive periodic (20-minute interval, 60s auto-hide) & permanently dismissible **★ Star on GitHub ↗** banner persisted in both `orca.storage` and `localStorage`.
  - Added a symmetric **Replace** button (`#replaceApiKey`) and inline edit/cancel flow for the OpenRouter API Key matching the Management Key row.
  - Updated `mgmtKeyHint` (EN/RU/ZH) and docs to instruct users to select **Access level: Read only** at `openrouter.ai/settings/management-keys`, with the client-side read-only allowlist enforced as defense-in-depth.

### Fixed
- **Skill `(optional)` label contrast**: updated the `(optional)` / `(опционально)` / `(可选)` label color in `src/panel.html` from `var(--orca-muted)` to `var(--orca-muted-foreground, #8a8a93)` for crisp legibility on dark backgrounds.

### Changed
- Expanded `src/worker.test.ts` with unit tests for `mgmtReadOnlyRequest`, time-range analytics & `/activity` fallback, `vault.enc` persistence & `quota.revealManagementKey`, and `formatStatusBar` / `refresh` command.
- Regenerated `assets/preview-{en,ru,zh}.png` and updated `assets/cover.png` (`v1.4` badge + status bar preview), `README.md`, `README.ru.md`, and `README.zh.md`.

## [1.3.1] - 2026-12-01

### Added
- **Marketplace cover banner (`assets/cover.png`)**: added a custom `1600x1000` dark-theme marketplace cover banner and configured `"cover"` in `orca-plugin.json`.

### Changed
- **Standalone onboarding & docs**:
  - Added an `(optional)` / `(опционально)` / `(可选)` hint and clearer standalone tooltip on the **Skill** section header in `src/panel.html`.
  - Updated `README.md`, `README.ru.md`, and `README.zh.md` with the cover banner, 1-click Marketplace install instructions, and a standalone Quick Start guide.
  - Bumped `orca-plugin.json` version to `1.3.1` and polished the marketplace `description`.

## [1.3.0] - 2026-11-30

### Added
- **Tier 1 Dual-Mode Live Monitor (`Requests (RPD)` | `Spend ($)`)**:
  - Added a 2-pill toggle in the Tier 1 sub-header (`Requests (RPD)` | `Spend ($)` / `Запросы (RPD)` | `Баланс ($)` / `请求 (RPD)` | `消费 ($)`) persisted in `localStorage`, with smart auto-default (`Requests (RPD)` when monthly key spend < `$1.00`, `Spend ($)` when >= `$1.00`).
  - Extended rolling `rateSamples` in `src/worker.ts` to capture `usageDaily` (USD) and added `liveSpend: LiveSpendStats` (`usdPerHour`, `weekAvgPerDay`, `keyLimitPctRemaining`, `keyLimitRunwayDays`) to `quota.get` in `src/protocol.ts`.
  - Added 4 USD KPI tiles in **`Spend ($)`** mode (**Today** with live `$/h`, **Week** with `avg $/d` over elapsed UTC week days, **Month** with all-time total, and **Key limit / Balance runway** with utilization bar or account runway) plus a compact RPD status line.
- **Tier 2 Paid + Free 30-Day Analytics Enhancements**:
  - Persisted the `Requests | Tokens | USD` tab in `localStorage` with smart auto-default (`USD` when `spend30d >= $1.00`, `Requests` otherwise).
  - Extended `AnalyticsData`, `AnalyticsTopModel`, and `AnalyticsTopProvider` with `avgSpendPerActiveDay`, `avgCostPerReq`, `avgCostPer1MTokens`, `runwayDays`, `spendSharePct`, and `tokenSharePct`.
  - Added balance runway (`· ~Xd`) to the **Balance / Spend** tile and compact **cost efficiency chips** (`$/req`, `$/1M tok`) when `spend30d > 0`.
  - Updated **Top Models (30d)** and **Top Providers (30d)** to sort and format dynamically by the active metric (`Requests`, `Tokens`, or `USD`).
  - Added full EN/RU/ZH localization and `ⓘ` tooltips for all new metrics.
- Added unit tests in `src/worker.test.ts` for `liveSpend` and paid `aggregateAnalytics` metrics.

### Changed
- Bumped `orca-plugin.json` version to `1.3.0` and updated description to cover both free-tier RPD monitoring and paid balance/spend analytics.
- Regenerated dark-theme screenshots (`assets/preview-{en,ru,zh}.png`) and updated `README.md`, `README.ru.md`, `README.zh.md`, and `CHANGELOG.md`.

## [1.2.1] - 2026-11-30

### Added
- **Detailed Statistics tooltips**: added `ⓘ` info icons with localized EN/RU/ZH tooltips on every KPI tile (Rate, Burn, Safe pace, Forecast, Requests, Tokens, Active days, Balance / Spend), token breakdown chips, Top models, Top providers, and the 30-day daily chart.
- **HTTP `401` vs `403` split** for `quota.getAnalytics`: added `'unauthorized'` to `src/protocol.ts` and `src/worker.ts` (logging invalid/expired/revoked key separately from `403` insufficient permissions), with distinct localized UI callouts, quick jump buttons to **API keys**, and unit test coverage in `src/worker.test.ts`.

### Changed
- **Unified 4-section panel layout** (`Statistics`, `API keys`, `Skill`, `Logs`):
  - Merged API Key and Management Key into a single collapsible **API keys** section with `API ●` / `Mgmt ●` header status badges, removing duplicate Management Key controls from **Statistics** (replaced with a compact inline callout + quick jump button when unset or `401`/`403`).
  - Merged Skill installation/target status and `config.json` into a single collapsible **Skill** section (preserving the `✓ Installed` header badge).
- **Redesigned Mode Thresholds modal**: replaced the 4-input matrix with a live 3-zone proportional bar, two boundary sliders + number inputs (**Eco / Balance** and **Balance / Turbo** with smooth min-gap enforcement), a 3-zone summary list, and a **Reset defaults** (`150 / 400`) + **Save thresholds** footer.
- **Localized Statistics units**: native RU/ZH units for ETA (`~2ч 36м`, `~2小时 36分`) and active days (`8 / 30 дн`, `8 / 30 天`), and clearer Forecast subtext (`until empty` / `до исчерпания` / `耗尽倒计时`).
- Regenerated dark-theme screenshots (`assets/preview-{en,ru,zh}.png`) and updated `README.md`, `README.ru.md`, `README.zh.md`, and `CHANGELOG.md`.

## [1.2.0] - 2026-11-28

### Added
- **Statistics section** (collapsible, EN/RU/ZH) with manual refresh, redesigned for free-tier (`$0.00`) request & rate monitoring:
  - **Tier 1 (Live rate & pace, no Management Key required)**: persists a 24h rolling buffer of `(ts, used, remaining, limit)` samples in `orca.storage` (resetting on UTC rollover / `used` decrease, capped at 500 entries) and computes `liveRate` (`rpm`, `rps`, `rpmPeak`, `rpmCap`, `rph`, `safeRph`, `etaEmptySec`, `samplesCount`). Displays 4 request/rate KPI tiles (Rate with `rpmCap` utilization bar, Burn 1h + peak RPM, Safe pace until 00:00 UTC, Forecast/ETA) plus a compact secondary USD key spend line.
  - **Tier 2 (Request-first 30-day analytics)**: optional Management Key encrypted at-rest (`orMgmtKeyEnc`, AES-256-GCM, never exported to `key.txt`) guarded by `mgmtGetOnly` — a strict client-side `GET`-only allowlist permitting only `https://openrouter.ai/api/v1/credits` and `https://openrouter.ai/api/v1/activity` (with honest UI/README guidance that OpenRouter Personal Accounts only issue Read/Write Management Keys).
  - Adds a **`Requests | Tokens | USD`** metric toggle (defaulting to `Requests`), 4 KPI tiles (Requests with avg/peak, Tokens with cache hit % or in/out, Active days with today's requests, Balance / 30d Spend), a token breakdown strip (`Prompt`, `Completion`, `Cached`, `Reasoning`), Top-8 models sorted and scaled by the active metric (ranking `$0.00` free models #1 by requests), Top-5 providers strip, and a 30-day daily SVG bar chart with per-day tooltips.
- **Skill target status**: `quota.getSkillStatus` (and `quota.getInstalled`) inspects `~/.orca/bots/*/skills/quota-aware-planning` and `~/.config/opencode/skills/quota-aware-planning`, showing `Bots: X/Y` and `OpenCode` chips with target tooltips and a `Sync all targets` button when any target is missing.
- Unit tests in `src/worker.test.ts` covering `mgmtGetOnly` allowlist enforcement, `liveRate` rolling samples/resets, Tier 1 extraction, Tier 2 request-first aggregation, caching, `403`/`429` handling, and skill target status.

### Changed
- Bumped `orca-plugin.json` version to `1.2.0` and updated `repository` from `gitea.local` to `https://github.com/sleet1k/orca-quota-panel`.
- Regenerated dark-theme screenshots (`assets/preview-{en,ru,zh}.png`) showing the new Statistics and Skill sections.
- Updated `README.md`, `README.ru.md`, and `README.zh.md` for v1.2.0.

## [1.1.0] - 2026-11-27

A large UX and capability release.

### Added
- Settings modal (gear in the header) for mode thresholds, replacing the old inline section.
- Collapsible sections (API key, Skill config, Skill install, Logs) with click-to-toggle headers.
- API key reveal protected by a local PIN (only a SHA-256 hash is stored); the key is shown read-only with copy and auto-hides after 30 s or on section collapse.
- Encrypted key storage at rest (AES-256-GCM, machine-local derived key); `key.txt` is now only an export for the bash skill.
- Logs: per-level coloring (error / warn / info), Copy and Clear buttons, and auto-scroll to the newest line.
- Instant styled tooltips for sections, inputs and info icons (replacing the slow native `title`).
- Skill install now targets **all** bots (`~/.orca/bots/*/skills`) plus the OpenCode global mirror, exporting `key.txt` to each; uninstall removes from all.
- A real Orca bot-automation ("Quota review") created from `cronMinutes` via the Orca CLI, surviving plugin restarts.
- Collapsible "Skill config" with a compact 2×2 numeric grid, localized labels (EN/RU/ZH), and per-field hints.
- Version badge in the header (left, next to the title).
- `CHANGELOG.md` documenting releases in Keep a Changelog format.

### Changed
- The progress bar now shows the **remaining** share of the quota (not the used share); threshold ticks are on the remaining scale.
- Save buttons (thresholds, skill config) are highlighted only when there are unsaved changes.
- Removed the duplicated per-mode effort/worker settings; those live only in the skill config. Adjacent threshold bounds stay linked without gaps.
- Updated `README.md`, `README.ru.md`, and `README.zh.md` for v1.1.0 and refreshed dark-theme screenshots (`assets/preview-{en,ru,zh}.png`) to match the real Orca UI.
- Plugin version bumped to 1.1.0.

### Fixed
- `setSkillConfig` no longer fails with ENOENT when the skill folder is missing (it creates it first).
- "Install skill" / "Uninstall skill" buttons now appear and refresh correctly.
- Reveal-key and copy no longer use `window.prompt` / `alert` / the blocked Clipboard API (inline forms + `execCommand` fallback).
- The work-window placeholder no longer shows `undefined`.

## [1.0.0] - 2026-11-25

First public release.

### Added
- OpenRouter free-tier daily request (RPD) monitor with a live countdown to the 00:00 UTC reset.
- Auto / Turbo / Balance / Eco modes with editable thresholds.
- Editable per-mode metadata (effort / workers / subagents) as hints for agents.
- Self-contained API key (stored by the plugin, with a `key.txt` fallback).
- Interface in English, Russian and Chinese.
- Public documentation and screenshots; MIT license.

[1.3.1]: https://github.com/sleet1k/orca-quota-panel/releases/tag/v1.3.1
[1.3.0]: https://github.com/sleet1k/orca-quota-panel/releases/tag/v1.3.0
[1.2.1]: https://github.com/sleet1k/orca-quota-panel/releases/tag/v1.2.1
[1.2.0]: https://github.com/sleet1k/orca-quota-panel/releases/tag/v1.2.0
[1.1.0]: https://github.com/sleet1k/orca-quota-panel/releases/tag/v1.1.0
[1.0.0]: https://github.com/sleet1k/orca-quota-panel/releases/tag/v1.0.0
