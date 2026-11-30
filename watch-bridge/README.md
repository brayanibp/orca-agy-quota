# AGY Quota Watch Bridge (Cloudflare Worker + KV)

An **optional, 100% opt-in, self-hosted** Cloudflare Worker + KV bridge for [`orca-agy-quota`](../README.md) that brings your Antigravity CLI (`agy`) quota to:

- **Option B — Apple Watch Complications** (`JSON Complication`, `ComplicaJSON`, `Widgy`) via `GET /quota`
- **Option C — Apple Shortcuts & Siri** (iPhone & Apple Watch) via `GET /quota?format=text`
- **Option D — Push Notifications** (low-quota thresholds + reset/recovery alerts) via **Pushover** (first-class) and **`ntfy`** ($0 open-source fallback)

> **Zero calls to Google. 100% local by default.**
> The Worker never talks to Google or stores credentials. Your Mac/Linux machine only pushes sanitized quota percentages when you explicitly opt in by creating `~/.gemini/antigravity-cli/watch-sync.json`.

---

## 1. Deploy to Cloudflare Workers Free Tier

Requirements: a free [Cloudflare](https://dash.cloudflare.com/) account and Node.js 18+ (`npx wrangler`, or `pnpm dlx wrangler` if you use pnpm).

```bash
cd watch-bridge
cp wrangler.toml.example wrangler.toml
```

### Authenticate Wrangler (first time only)

```bash
npx wrangler login
npx wrangler whoami
```

### Create the KV namespace

```bash
npx wrangler kv namespace create QUOTA_KV
```

Copy the returned `id` into `watch-bridge/wrangler.toml`:

```toml
[[kv_namespaces]]
binding = "QUOTA_KV"
id = "<your-kv-namespace-id>"
```

*(Note: `watch-bridge/wrangler.toml` is gitignored so you will not accidentally commit your KV namespace ID.)*

### Configure Secrets

Generate strong random tokens (e.g. `openssl rand -hex 24`):

```bash
# Required: Bearer token used by your Mac/Linux sync script (POST /quota, POST /test-alert)
npx wrangler secret put SYNC_TOKEN

# Optional (recommended): separate read-only token for Apple Watch apps & Shortcuts (GET /quota)
# If omitted, GET /quota falls back to SYNC_TOKEN.
npx wrangler secret put READ_TOKEN
```

### Configure Push Alerts (Optional — Option D)

Configure **Pushover** (first-class iOS/WatchOS push notifications), **`ntfy`** ($0 open-source alternative), or both:

```bash
# Option 1: Pushover
npx wrangler secret put PUSHOVER_TOKEN
npx wrangler secret put PUSHOVER_USER

# Option 2: ntfy ($0 OSS fallback)
npx wrangler secret put NTFY_URL    # e.g. https://ntfy.sh/agy-quota-<random-secret>
npx wrangler secret put NTFY_TOKEN  # optional, if your ntfy topic requires auth
```

Customize thresholds & behavior in `watch-bridge/wrangler.toml` under `[vars]`:

| Variable | Default | Description |
| --- | --- | --- |
| `ALERT_THRESHOLDS` | `"20,10"` | Comma-separated integer percentages `1..99` (e.g. `"30,15,5"`, `"25"`, or `""` to disable threshold alerts). Each threshold fires **at most once per `reset_time` window**. |
| `ALERT_ON_RESET` | `"true"` | Notify when a bucket that dropped to/below the highest threshold reaches its `reset_time` (via the `*/10 * * * *` Cron) or recovers to `>= 95%`. |
| `ALERT_BUCKETS` | `"gemini-5h,gemini-weekly,3p-5h,3p-weekly"` | Comma-separated subset of buckets to monitor. |
| `PUSHOVER_DEVICE` | *(unset)* | Optional Pushover device name. |
| `PUSHOVER_PRIORITY` | `"0"` | Optional Pushover priority (`-2` to `2`). |
| `PUSHOVER_SOUND` | *(unset)* | Optional Pushover notification sound. |

### Deploy

```bash
npx wrangler deploy
```

Verify the health endpoint (no auth required):

```bash
curl -s https://agy-quota-watch-bridge.<your-subdomain>.workers.dev/health
# {"ok":true,"service":"agy-quota-watch-bridge"}
```

---

## 2. Connect Mac / Linux Opt-In Sync

From the repository root, run the interactive setup script:

```bash
./watch-bridge/setup-sync.sh
```

It prompts for your Worker URL, reads `SYNC_TOKEN` silently (never echoed), asks whether to include your account email (default: **No**), and writes `~/.gemini/antigravity-cli/watch-sync.json` with `chmod 600`.

Verify end-to-end connectivity:

```bash
./watch-bridge/setup-sync.sh --test
```

Disable sync at any time (returns immediately to zero network traffic):

```bash
./watch-bridge/setup-sync.sh --disable
```

Once enabled:
- `agy`'s passive `statusLine` hook (`agy-quota-capture.sh`) spawns `sync-watch-bridge.py` detached in the background (`<50ms`, never blocks `agy`).
- Orca's `agy-quota` plugin also triggers `sync-watch-bridge.py` asynchronously after snapshot updates / manual Refresh and displays a subtle **Watch Bridge** status card in the sidebar.
- Client-side dedupe + advisory file locking guarantee no duplicate `POST /quota` requests.

---

## 3. Option B — Apple Watch Complications (`GET /quota`)

`GET /quota` returns flat, complication-friendly JSON with dynamic `staleMinutes`, `resetInSeconds`, and `resetPassed` computed on every read:

```json
{
  "status": "ok",
  "gemini5h": 98,
  "geminiWeekly": 86,
  "claude5h": 98,
  "claudeWeekly": 98,
  "gemini5hText": "98%",
  "geminiWeeklyText": "86%",
  "claude5hText": "98%",
  "claudeWeeklyText": "98%",
  "line1": "G  98% 5h • 86% W",
  "line2": "3P 98% 5h • 98% W",
  "compact": "G 98/86 · 3P 98/98",
  "singleLine": "AGY Gemini 98% 5h • 86% W  Claude/GPT 98% 5h • 98% W",
  "minPercent": 86,
  "tone": "success",
  "updatedAt": 1796038233109,
  "updatedAtIso": "2026-11-30T11:30:33.109Z",
  "staleMinutes": 12,
  "buckets": { "..." : "..." }
}
```

### Authentication for Watch Apps

`GET /quota` accepts any of:
1. `Authorization: Bearer <READ_TOKEN>` (preferred when the app supports custom headers)
2. `X-API-Token: <READ_TOKEN>`
3. `?token=<READ_TOKEN>` query parameter (for Watch apps that only accept a URL)

### Recommended Apps & Field Mappings

- **Complica** *(recommended for native Apple Watch complications — Free tier gives 1 JSON source + 2 native complications + 15m refresh; Pro is a one-time unlock, no subscription)*:
  - URL: `https://agy-quota-watch-bridge.<subdomain>.workers.dev/quota?token=<READ_TOKEN>` (use a dedicated `READ_TOKEN`, never `SYNC_TOKEN`!)
  - **Rectangular / Modular Large:** Line 1 → `line1`, Line 2 → `line2`
  - **Inline / Corner:** `compact` (e.g. `G 98/86 · 3P 98/98`)
  - **Circular Gauge:** `minPercent` (`0..100`)
- **Widgy** *(recommended for iPhone Home / Lock Screen widgets — 1 active slot per iPhone category is free, one-time unlocks for extra slots; note that Widgy's Apple Watch mode uses its full-screen Watchy app rather than native watch-face complications, and `Inline Widgy Slot` is for the iPhone Lock Screen)*:
  - Data source → **JSON Endpoint** → `https://agy-quota-watch-bridge.<subdomain>.workers.dev/quota?token=<READ_TOKEN>`
  - Map `line1` + `line2` (Small/Medium widget), `compact` (Lock Screen `Inline`), or individual `gemini5hText` / `geminiWeeklyText` / `claude5hText` / `claudeWeeklyText` fields.
- **ComplicaJSON / JSON Complication** *(alternative dedicated Watch apps; note that `JSON Complication` supports `Authorization: Bearer <READ_TOKEN>` and free iPhone Test Feed, but requires an annual subscription for live Apple Watch complications — set Data Type to **Text** for `compact`/`line1`/`line2`, or **Number** with `%` and range `0..100` for `minPercent`/`gemini5h`)*

---

## 4. Option C — Apple Shortcuts & Siri (`GET /quota?format=text`)

Build a 2-step Shortcut named **"AGY Quota"** (easiest to build in the **macOS Shortcuts** app — iCloud syncs it automatically to iPhone & Apple Watch):

1. **Get Contents of URL**
   - URL: `https://agy-quota-watch-bridge.<subdomain>.workers.dev/quota?format=text`
   - Method: `GET`
   - Headers: `Authorization` → `Bearer <READ_TOKEN>`
2. **Show Content** *(called **Show Result** on older macOS/iOS, or use **Show Alert** / **Speak Text**)* → *Contents of URL*
3. Open the Shortcut details icon **`(i)`** and enable **Show on Apple Watch**.

Output returned by `GET /quota?format=text`:

```text
AGY Quota
Gemini: 98% (5h, reset 4h 20m) · 86% (W, reset 6d 12h)
Claude/GPT: 98% (5h, reset 4h 10m) · 98% (W, reset 2d 18h)
Actualizado hace 12m
```

Now say *"Hey Siri, AGY Quota"* on iPhone or Apple Watch!

---

## 5. Option D — Pushover / ntfy Alerts & Testing

Send a real test alert to your configured provider(s):

```bash
curl -s -X POST \
  -H "Authorization: Bearer <SYNC_TOKEN>" \
  https://agy-quota-watch-bridge.<subdomain>.workers.dev/test-alert
```

Expected response:

```json
{"ok":true,"providers":["pushover"]}
```

### Anti-Spam Guarantees

- Thresholds are tracked per bucket + `reset_time` window. Dropping from `25% → 8%` with `ALERT_THRESHOLDS="20,10"` fires **one** alert (for `10%`) and marks both `20` and `10` notified for that window.
- Repeat snapshots inside the same threshold band send **0** alerts.
- When `ALERT_ON_RESET="true"`, the `*/10 * * * *` Cron sends **one** reset notification once `now >= reset_time` for any bucket that dropped to/below the highest threshold (and skips duplicates if the bucket already recovered via `POST /quota`).

---

## 6. Cloudflare Free Tier Math & Privacy

### Free Tier Budget

All state (`snapshot` + `alertState`) is stored in a **single KV key (`state_v1`)**:

| Operation | Cloudflare Free Limit | Typical Daily Usage |
| --- | --- | --- |
| Worker requests | 100,000 / day | ~50–300 / day (Watch + sync) |
| Cron Triggers | 5 crons | 1 cron (`*/10 * * * *` = 144 runs/day) |
| KV reads | 100,000 / day | ~200–450 / day (1 read per request/cron) |
| KV writes | 1,000 / day | ~5–50 / day (client + server dedupe; **0 writes on idle Cron**) |

### Privacy & Security

- **Opt-in only:** Without `~/.gemini/antigravity-cli/watch-sync.json` (`enabled: true`), zero network calls ever happen.
- **Email omitted by default:** `sync-watch-bridge.py` strips `email`, `plan_tier`, `cwd`, conversation IDs, and transcripts before syncing (set `"includeEmail": true` in `watch-sync.json` only if you want email stored).
- **Strict server validation:** `POST /quota` whitelists only quota fractions, `reset_time`, `updatedAt`, `model.display_name`, `version`, and optional `email`.
- **Constant-time auth:** Tokens are compared using SHA-256 + constant-time XOR. `POST /quota` and `POST /test-alert` require `Authorization: Bearer <SYNC_TOKEN>` (never query params).
- **Local tests:** Run the unit & integration test suite locally without deploying:

```bash
node --test watch-bridge/test/*.test.ts
```
