# ThinkSmart Flash

Flash or update a Lenovo ThinkSmart View (CD-18781Y) to LineageOS 24 from Chromium, then set up
Kiosk Satellite. Plan: [PLAN.md](PLAN.md) · approved mockups: [design/mockups](design/mockups).

**Status: P0.** The whole wizard runs against a **simulated device**. The image sets are real (read from
your `flash/` folder), the device isn't: nothing talks to USB yet. Real EDL (Sahara/Firehose) is P1.

## Run

Needs Node ≥ 24 (installed user-locally in `~/.local/opt/node`; put `~/.local/opt/node/bin` on your PATH).

```sh
pnpm install       # or: npm install
pnpm dev           # http://localhost:8787  (API + app on one port)
pnpm test          # 22 flow tests against the simulator (every scenario)
pnpm typecheck
pnpm exec tsx tests/e2e/walkthrough.ts .sim/shots   # drives the UI in headless Chrome, one screenshot per screen
```

URL options: `?scenario=<id>&speed=<1|5|10|30>&theme=<light|dark>`. The **Simulator** button in the top bar
switches scenarios: update from b32, clean install from 15.1 (manual EDL), USB claimed, EDL never appears,
two devices, non-stock GPT, wrong loader, untested loader, corrupt image, readback mismatch, unplug while
writing, no boot.

Paths are in `flashtool.config.json` (override in `flashtool.config.local.json`, not tracked). Simulated
backups go to `.sim/backups` and simulated reports to `.sim/reports`, never into your real folders.

## Layout

| Path | What |
|---|---|
| `src/core/` | Device pins (HWID, PK_HASH, partition LBAs, write order), write planning, GPT and loader checks. No I/O |
| `src/device/gateway.ts` | The device boundary: `AdbSession`, `FastbootSession`, `EdlSession`. P1–P4 implement it over USB |
| `src/sim/` | The simulated ThinkSmart + scenarios + sample sets |
| `src/flows/` | detect → backup → flash → verify → boot → setup, and the `FlashSession` controller (no React) |
| `src/host/` | Files and network via the companion server (later: Electron IPC) |
| `src/ui/` | React screens, built from the D0 mockups |
| `server/` | Companion server: app + `/api` (image sets, backups incl. the skill's legacy layout, loader parse, Kiosk Satellite release) |

The Firehose programmer is never bundled: it's read from `~/ThinkSmartView/image/` (see PLAN.md §10).
