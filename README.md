# ThinkSmart Flash

Flash or update a Lenovo ThinkSmart View (CD-18781Y) to LineageOS 24 from Chromium, then set up
Kiosk Satellite. Plan: [PLAN.md](PLAN.md) · approved mockups: [design/mockups](design/mockups).

**Status: P3, flashing works on a real device.** With a ThinkSmart in EDL, the tool identifies it (Sahara),
loads the Lenovo programmer, checks the partition table, makes a verified backup, checks the image hashes,
writes (boot last) and reads everything back (VERIFY OK), all with its own WebUSB code. Not yet: entering EDL
from LineageOS 24 without buttons, the boot check and Kiosk Satellite setup over ADB (P4). The whole wizard
still runs against the **simulated device** at `?sim=1`.

## Run

Needs Node ≥ 24 (installed user-locally in `~/.local/opt/node`; put `~/.local/opt/node/bin` on your PATH).

```sh
pnpm install       # or: npm install
pnpm dev           # http://localhost:8787  (API + app on one port)
pnpm test          # flow tests against the simulator + P1 tests (zip, GPT, loader checks, Sahara/Firehose)
FLASH_NET=1 pnpm test   # also reads the loader out of the real 1.3 GB Lenovo zip with HTTP range requests
pnpm typecheck
pnpm exec tsx tests/e2e/walkthrough.ts .sim/shots   # simulator: drives the UI in headless Chrome, one screenshot per screen
pnpm exec tsx tests/e2e/real-mode.ts .sim/shots     # real-device mode: home + the "enter EDL" card
```

Real device (Linux): the udev rule for 05c6:9008 (`51-edl.rules`, `TAG+="uaccess"`) must be installed, and
nothing else may hold the device (bkerler edl, QFIL). Open http://localhost:8787, start, and pick
**QUSB__BULK** in Chrome's device list. EDL devices have no USB serial, so Chrome asks again after every
new EDL entry.

Hardware tools (node-usb, same code as the page; only `--flash` writes):

```sh
pnpm exec tsx tools/edl-probe.ts --parts boot,persist --compare <backup dir with SHA256SUMS.rl> [--reset] [--trace]
pnpm exec tsx tools/real-flow.ts --backup --compare <backup dir> --restart   # the app's detect + backup flow, needs pnpm dev
pnpm exec tsx tools/real-flow.ts --flash build37 --restart                   # the app's flash step: image check, write, VERIFY
pnpm exec tsx tools/verify-set.ts build37    # hash a set the way the page does (incl. sparse expansion), needs pnpm dev
```

Simulator URL options: `?sim=1` or `?scenario=<id>&speed=<1|5|10|30>&theme=<light|dark>`. The **Simulator** button in the top bar
switches scenarios: update from b32, clean install from 15.1 (manual EDL), USB claimed, EDL never appears,
two devices, non-stock GPT, wrong loader, untested loader, corrupt image, readback mismatch, unplug while
writing, no boot.

Paths are in `flashtool.config.json` (override in `flashtool.config.local.json`, not tracked). Simulated
backups go to `.sim/backups` and simulated reports to `.sim/reports`, never into your real folders.

## Layout

| Path | What |
|---|---|
| `src/core/` | Device pins (HWID, PK_HASH, partition LBAs, write order), write planning, loader checks + loader files (zip), CRC. No I/O |
| `src/usb/` | WebUSB bulk pipe (timeouts without losing data) and the `UsbGateway` (navigator.usb or node-usb) |
| `src/edl/` | Sahara, Firehose (read-only in P1), GPT parsing, `RealEdlSession` |
| `src/image/` | Streaming sparse expansion and hashing (what is hashed is what gets written) |
| `tools/` | Hardware checks from Node: `edl-probe.ts`, `real-flow.ts` |
| `src/device/gateway.ts` | The device boundary: `AdbSession`, `FastbootSession`, `EdlSession`. P1–P4 implement it over USB |
| `src/sim/` | The simulated ThinkSmart + scenarios + sample sets |
| `src/flows/` | detect → backup → flash → verify → boot → setup, and the `FlashSession` controller (no React) |
| `src/host/` | Files and network via the companion server (later: Electron IPC) |
| `src/ui/` | React screens, built from the D0 mockups |
| `server/` | Companion server: app + `/api` (image sets, backups incl. the skill's legacy layout, loader parse, Kiosk Satellite release) |

The Firehose programmer is never bundled: it's read from `~/ThinkSmartView/image/` (see PLAN.md §10).
