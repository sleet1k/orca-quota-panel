# Quota Panel

English | [Русский](README.ru.md) | [简体中文](README.zh.md)

![Quota Panel for Orca](assets/cover.png)

A standalone right-sidebar panel for [Orca](https://orca.com) that monitors both your free
[OpenRouter](https://openrouter.ai) daily request limit (RPD) and your paid USD balance, spend rate, and runway — **no bots or agents required**.

## Screenshots

![OpenRouter Quota panel in English](assets/preview-en.png)

## What it does

- **Remaining requests (rpd)** — shows `remaining / limit` for the current UTC day with a
  remaining-quota progress bar, threshold ticks, and a live countdown to the 00:00 UTC reset
  (hover to see the reset time in **your local timezone**).
- **Three modes + Auto** — **Turbo**, **Balance**, and **Eco**, plus **Auto** which picks a mode
  from your remaining quota thresholds. The header also shows the current version badge (`v1.4.0`).
- **Orca Status Bar widget (customizable)** — compact bottom status-bar pill (`OR 900/1k` or `OR 524/1k · 4.2/m` for free-tier, `OR $1.42 · $42.60` for paid-heavy keys, `OR —` when unconfigured) color-coded by mode (`Turbo` green, `Balance` amber, `Eco` red), with 7 display modes (`Auto`, `RPD`, `%`, `Bar`, `Spend $`, `Balance $`, `RPD + $`), `"OR"` prefix & live pace toggles, visibility toggle, configurable click action (**Open panel & refresh** or **Refresh only** via `Quota Panel: Open Panel` / `Quota Panel: Refresh Quota`), localized hover tooltips, and 60-second background polling.
- **Statistics (Tier 1 + Tier 2)** — collapsible **Statistics** section with manual refresh, instant `ⓘ` metric tooltips on every KPI tile, token/cost chip, model/provider block, and time-series chart, designed for **both** free-tier (`$0.00`) request/rate monitoring and paid-balance USD analytics:
  - **Tier 1 (out of the box, no Management Key needed)** — dual-mode **`Requests (RPD)` | `Spend ($)`** toggle in the sub-header (persisted in `localStorage`, auto-defaults to `Requests (RPD)` for free-tier keys and `Spend ($)` when monthly spend >= `$1.00`):
    - **`Requests (RPD)`**: live **Rate** (`req/min`, `req/s`, utilization bar against `rpmCap`), **Burn (1h)** (`req/h` + today's peak RPM), **Safe pace** (`req/h` until 00:00 UTC reset), and **Forecast** (`~Xh Ym` until empty / `Lasts to reset` / `Idle`), plus a compact USD spend line.
    - **`Spend ($)`**: 4 USD KPI tiles — **Today** (`usage_daily` + live `~$X.XX/h` burn rate), **Week** (`usage_weekly` + `avg $X.XX/d` over elapsed UTC week days), **Month** (`usage_monthly` + all-time total), and **Key limit / Balance runway** (`$remaining / $limit` with utilization bar & runway, or account balance runway, or `No key limit`), plus a compact live RPD status line.
  - **Tier 2 (optional Management Key)** — create a **Management Key** with **Access level: Read only** at `openrouter.ai/settings/management-keys` and paste it in **API keys**. As defense-in-depth, the plugin also enforces a **strict read-only allowlist** (`GET /api/v1/credits`, `GET /api/v1/activity`, `GET /api/v1/analytics/meta`, and `POST /api/v1/analytics/query` only — all other URLs and mutating methods are blocked before `fetch`), encrypts the key at rest (AES-256-GCM), and never exports it to `key.txt`. Includes a **`30m | 1h | 6h | 24h | 48h | 7d | 30d`** time-range pill bar (persisted in `localStorage`, per-range caching, with automatic fallback to `/api/v1/activity` if `/analytics/query` is unavailable), a **`Requests | Tokens | USD`** toggle, 4 KPI tiles (including **Balance / Spend** with active-day runway `~Xd`), token breakdown (`Prompt`, `Completion`, `Cached %`, `Reasoning`) plus **cost efficiency chips** (`$/req` and `$/1M tok` when `spend > 0`), Top-8 models and Top-5 providers dynamically sorted and formatted by the active metric, and a dynamic minute/hour/day SVG bar chart.
- **Settings modal (Thresholds & Status bar)** — click the gear icon in the header for a 2-tab settings modal: **Thresholds** (visual 3-zone editor with live proportional bar, boundary sliders + number inputs, **Reset defaults**, and **Save thresholds**) and **Status bar** (live miniature dark status-bar preview, 7 format pills, visibility/prefix/pace toggles, and click-action switcher that updates Orca's bottom bar immediately).
- **Built-in Quick Links & inline key links** — one-click external links to OpenRouter (`Activity`, `Credits`, `API Keys`, `Mgmt Keys`), inline **Get key ↗** buttons in **API keys**, plus a non-intrusive periodic & permanently dismissible **★ Star on GitHub ↗** CTA.
- **API keys (API key + Management Key + Cross-Install Vault)** — unified collapsible **API keys** section with `API ●` / `Mgmt ●` header status badges:
  - **OpenRouter API key** (or `key.txt`) encrypted at rest (AES-256-GCM, machine-local derived key), hidden until revealed with a local PIN (SHA-256 hash), with one-click copy, auto-hide after 30 s or on collapse, **Replace**, and **Unlink**.
  - **Management Key** (`orMgmtKeyEnc`, AES-256-GCM) with inline **Show key** (using the same PIN flow + 30 s auto-hide), **Replace**, and **Unlink**.
  - **Cross-install encrypted vault** (`~/.orca/quota-panel/vault.enc`, mode `0o600` on POSIX) — automatically backs up and re-hydrates your encrypted API key, Management Key, and PIN hash across reinstalls or switching between `local.quota-panel` and `sleet1k.quota-panel`.
- **Skill (installation & `config.json`)** — unified collapsible **Skill** section (with `✓ Installed` header badge) combining:
  - **Installation & targets** — one-click install to all Orca bots (`~/.orca/bots/*/skills/quota-aware-planning`) and the OpenCode global mirror (`~/.config/opencode/skills/quota-aware-planning`, preserving existing config, key, and mode files), with live per-target status (`Bots: X/Y`, `OpenCode`), sync, and one-click uninstall.
  - **Skill config (`config.json`)** — compact 2×2 numeric form (`cronMinutes`, `maxWorkers`, `perWorkerRpm`, `rpmCap`) plus `defaultEffort`, `timezone`, and `workWindowHours`, with instant styled tooltips. Saving creates or updates a `Quota review` Orca bot automation via the Orca CLI.
- **Logs** — collapsible persistent log viewer with per-level coloring (`info` / `warn` / `error`),
  Copy and Clear buttons, and auto-scroll.
- **Three languages** — English, Russian, and Chinese, auto-detected from your locale with a
  compact dropdown switcher in the header (persisted across restarts).

## Install

### 1-Click Marketplace Install (Recommended)

Click **Open in Orca** on [onorca.dev/plugins/sleet1k/orca-quota-panel](https://onorca.dev/plugins/sleet1k/orca-quota-panel) — or in Orca go to **Settings → Plugins → Community**, search **`Quota Panel`**, and click **Install** (approve when prompted).

### Alternative (Git URL)

In Orca: **Settings → Plugins → Add Plugin → From Git URL** → paste:

```
https://github.com/sleet1k/orca-quota-panel.git
```

Orca asks for approval the first time (the plugin runs a small worker and stores its own data), then **Quota Panel** appears in the right sidebar.

## Quick Start (Standalone — No Bots or Agents Required)

1. Open **Quota Panel** in Orca's right sidebar.
2. Expand **API keys**, paste any OpenRouter API key (`sk-or-v1-...`, free or paid), and click **Save** — live RPD/RPM and USD spend appear immediately.
3. *(Optional)* Add an OpenRouter Management Key in **API keys** to unlock 30-day model/provider analytics.
4. *(Optional — for Orca bots / OpenCode users only)* Expand **Skill** if you want your AI agents to read quota status and pace workers automatically; regular users can ignore this section completely.

## Data & privacy

- The API key is encrypted at rest (AES-256-GCM with a machine-local derived key) in the plugin's
  own storage, exported to `key.txt` for the bash skill, and is **never** committed.
- Key reveal is protected by a local PIN (only its SHA-256 hash is stored); a revealed key is
  read-only and automatically hides after 30 seconds or when collapsing the section.
- Thresholds, language choice, automation ID, and recent logs live in the plugin's storage and
  survive restarts.

## Develop

```sh
orca plugin validate .        # validate the manifest and assets
orca plugin check .           # render the panel once per scenario
orca plugin dev watch .       # load this folder into Orca with live reload (Ctrl-C unloads)
```

The panel is a single `src/panel.html` (HTML/CSS/JS, no build step). The worker is `src/worker.ts`;
`src/protocol.ts` types the request contract between them, and `skill/quota-aware-planning/` holds
the bundled skill. Orca transpiles the worker on load.

## Changelog

See [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE).
