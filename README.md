# AGY Quota for Orca

An open-source [Orca](https://orca.stably.ai) plugin (`id: "agy-quota"`) that shows your **Antigravity CLI (`agy`)** model quota in Orca's status bar and right sidebar — powered by `agy`'s official `statusLine` hook with **zero background polling**.

## Status Bar Preview

When all four quota windows are present, Orca's status bar displays:

```text
AGY Gemini 99% 5h • 88% W  Claude/GPT 50% 5h • 90% W
```

- **Dynamic color tone** based on the lowest remaining fraction across available buckets:
  - `>= 50%` → green (`success`)
  - `20% – 49%` → amber (`warning`)
  - `< 20%` → red (`danger`)
  - No snapshot yet → `AGY sin lectura` (`neutral`)
- **Rich hover tooltip** with account email, remaining & used percentages, human-readable reset date/time + countdown, and last capture time.
- **Safe click behavior:** clicking the status bar item toggles Orca's right sidebar and **never** runs a quota refresh.

## Why It's Safe

- **100% official `agy` surface:** Uses Antigravity CLI's documented [`statusLine`](https://antigravity.google/docs/cli/statusline) hook (`stack_with_default: true`) so your normal `agy` sessions passively update `~/.gemini/antigravity-cli/quota-snapshot.json`.
- **Zero background polling:** Never runs `agy` on a timer, on Orca startup, when opening the sidebar panel, or when clicking the status bar item.
- **Opt-in manual refresh only:** Clicking **Refrescar** in the sidebar panel (or running `AGY Quota: Refresh` from the command palette) runs a single-shot `scripts/probe-quota.py` capture using `agy --settings <inline-json>` in a temporary PTY, exits cleanly via `Ctrl+D Ctrl+D` as soon as the quota arrives (**zero prompts sent, zero tokens spent, never modifies `settings.json`**), and enforces a **single-flight lock** + **60-second cooldown**.
- **Minimal permissions:** Requests **zero** Orca host capabilities (`capabilities: []`).

## Requirements

- **macOS** or **Linux**
- **Orca** `>= 1.4.248` with plugins enabled (*Settings → Plugins → Turn on plugins*)
- **Antigravity CLI (`agy`)** signed in
- **Python 3** (standard library only — no `pip` or `npm` packages required)

## Install (macOS & Linux)

```bash
git clone https://github.com/<your-org>/orca-agy-quota.git
cd orca-agy-quota
./install.sh
```

### What `install.sh` Does

1. Copies `scripts/agy-quota-capture.sh` to `~/.gemini/antigravity-cli/agy-quota-capture.sh`.
2. Creates a timestamped backup of `~/.gemini/antigravity-cli/settings.json` (`settings.json.bak.<timestamp>`) and merges:
   ```json
   {
     "statusLine": {
       "type": "command",
       "command": "~/.gemini/antigravity-cli/agy-quota-capture.sh",
       "enabled": true,
       "stack_with_default": true
     }
   }
   ```
   - If you already have a **different** custom `statusLine` configured, `install.sh` refuses to overwrite it unless you pass `--force-statusline` (or you can pass `--skip-statusline` to install only the Orca plugin).
3. Runs `orca plugin install <repo-dir> --json`. When Orca returns `approval_required`, the installer prints the exact access Orca reports and either prompts you interactively (`[y/N]`) or prints the exact `--approve <fingerprint>` command to run yourself. It **never** auto-approves silently.

### Installer Flags

| Flag | Description |
| --- | --- |
| `--dry-run` | Preview all planned changes without writing files or running `orca plugin install` |
| `--skip-statusline` | Install only the Orca plugin; do not touch `~/.gemini/antigravity-cli/settings.json` |
| `--skip-plugin` | Configure only the passive `statusLine` capture script |
| `--force-statusline` | Replace an existing custom `statusLine` (always creates a timestamped backup first) |
| `--help` | Show usage |

## Uninstall

```bash
./uninstall.sh
```

- Removes `~/.gemini/antigravity-cli/agy-quota-capture.sh`.
- Removes `statusLine` from `~/.gemini/antigravity-cli/settings.json` **only** if it points to `agy-quota-capture.sh` (preserving any custom `statusLine` you configured).
- Uninstalls the plugin from Orca (`--skip-plugin` to keep the plugin, `--remove-snapshot` to also delete `quota-snapshot.json`).

## Permissions & Privacy

- **Orca execution profile:** `trusted-worker` (required for reading `~/.gemini/antigravity-cli/quota-snapshot.json`, watching for atomic updates, updating the status bar, and running the opt-in manual refresh script).
- **Orca host capabilities requested:** **None (`[]`)**.
- **Data stored on disk:** `agy-quota-capture.sh` strips conversation IDs, titles, working directories, transcript paths, and cost data from `agy`'s `statusLine` payload. It writes **only** non-sensitive quota metadata (`email`, `plan_tier`, `model`, `quota`, `version`, `updatedAt`) atomically (`0600`) to `~/.gemini/antigravity-cli/quota-snapshot.json`.
- **Network access:** **None by default.** All data stays 100% local unless you explicitly opt in to the self-hosted [Watch Bridge](./watch-bridge/README.md).

## Optional: Apple Watch, Shortcuts & Push Alerts (`watch-bridge/`)

Want your AGY quota on **Apple Watch complications** (`JSON Complication`, `ComplicaJSON`, `Widgy`), **Apple Shortcuts / Siri**, or **Pushover / `ntfy` low-quota & reset alerts**?

This repository includes an optional, self-hosted Cloudflare Workers Free Tier bridge under [`watch-bridge/`](./watch-bridge/README.md):

- **100% opt-in:** Zero network requests are ever made unless you explicitly create `~/.gemini/antigravity-cli/watch-sync.json` (`enabled: true`) using `./watch-bridge/setup-sync.sh`.
- **Zero calls to Google:** Only sanitized quota percentages and reset timestamps are pushed to your own Cloudflare Worker (email is omitted by default).
- **Free Tier friendly:** Single KV key (`state_v1`), client + server dedupe, and 0 KV writes on idle Cron runs.

See [`watch-bridge/README.md`](./watch-bridge/README.md) for the complete deployment, complication, Shortcut, and Pushover/`ntfy` setup guide.

## Development & Verification

```bash
orca plugin types . --json
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin inspect . --json
node --test watch-bridge/test/*.test.ts
```

## Troubleshooting

- **Status bar shows `AGY sin lectura`:** Run `agy` in any terminal so the passive `statusLine` hook writes a fresh snapshot, or open the **AGY Quota** sidebar panel and click **Refrescar**.
- **Passive capture shows `Personalizada`:** You already have another `statusLine` command in `~/.gemini/antigravity-cli/settings.json`. You can either keep it and use manual **Refrescar**, pipe into `~/.gemini/antigravity-cli/agy-quota-capture.sh` from your own script, or re-run `./install.sh --force-statusline`.
- **Manual refresh reports `agy` or `python3` not found:** Ensure both `agy` and `python3` are available on the `PATH` inherited by Orca.
- **Plugins disabled in Orca:** Enable *Settings → Plugins → Turn on plugins*, then re-run `./install.sh`.

## License

[MIT](./LICENSE)
