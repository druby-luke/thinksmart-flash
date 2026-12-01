# ThinkSmart Flash: install LineageOS 24 on the Lenovo ThinkSmart View from your browser

**ThinkSmart Flash** is a free, open-source flash tool for the **Lenovo ThinkSmart View (CD-18781Y)**. It installs
or updates **LineageOS 24 (Android 17)** over USB from Chrome or Edge, with nothing to install but a small
local server. Afterwards it sets the unit up as a **Home Assistant wall panel** with
[Kiosk Satellite](https://github.com/jxlarrea/kiosk-satellite), [Shizuku](https://github.com/RikkaApps/Shizuku),
the right permissions and animations off.

No QFIL, no Python edl scripts, no fastboot commands: the tool speaks Qualcomm **EDL (Sahara + Firehose)**,
**fastboot** and **ADB** itself over **WebUSB**, makes a verified backup first, writes only the Android
partitions, and reads every byte back before it lets the device reboot.

![ThinkSmart Flash start screen: newest LineageOS 24 build for the Lenovo ThinkSmart View, loader check and install options](docs/images/home.png)

## Features

- **One-click update** of a ThinkSmart View that already runs LineageOS 24: the tool reboots it into EDL by
  itself (ADB → lk2nd fastboot → EDL), flashes system, vendor and boot, verifies and boots it again. Data,
  Wi-Fi and Kiosk Satellite stay. About 4 minutes.
- **Update mode**: the start screen shows the newest commit of the LineageOS device tree on GitHub, builds it on
  your build PC over SSH with one click (live progress, safe with a shared build tree), or, without a build PC,
  downloads the newest published image set and checks it; then updates a ThinkSmart with the result.
- **Several units**: a small registry knows each ThinkSmart by its EDL serial (name, installed build). New builds go
  to the test unit first; other units, and downgrades, need a typed confirmation. If a new build doesn't boot,
  one click flashes the previous good build.
- **Clean install** from stock Lenovo firmware or LineageOS 15.1 (enter EDL with the volume buttons; the tool
  shows how).
- **Verified backup first.** Before anything is written, the unit-specific partitions (persist, modem data,
  devinfo, …) plus boot, system and vendor are saved and hash-checked. Flashing stays locked without one.
- **Readback verification.** Every written partition is read back from the eMMC and compared with the
  image set's SHA-256 (`VERIFY OK`). A mismatch keeps the device in EDL so it can be fixed on the spot.
- **Safe by design.** The bootloader (aboot), persist, modem, TrustZone and the partition table can't be
  written at all, the device's HWID and signing key are checked, and the partition table must match the
  stock layout before the first byte is written.
- **Loader check.** The Lenovo-signed Firehose programmer is never bundled: point the tool at the stock
  firmware zip (or the `.mbn`) and it checks the signature chain against the device before using it.
- **Kiosk setup** for Home Assistant: installs the newest Kiosk Satellite (sha256 checked against the
  GitHub release) and Shizuku, grants permissions and special access, sets the accessibility service,
  notification listener, battery whitelist, optional device owner and no lock screen, turns animations
  off, then checks every item.
- **Clear feedback**: progress, speed and time left per partition, plain-language error cards that say
  whether anything was written and what to do next, light and dark theme.
- **Simulator** with 12 scenarios (unplugged cable, wrong loader, readback mismatch, …) to try the whole
  wizard without a device.

## Screenshots

| Detect: ADB → fastboot → EDL, identity and partition table | Flashing with per-partition progress |
|---|---|
| ![Detect step: the ThinkSmart View is switched from Android to EDL, HWID and PK_HASH checked, both GPT copies match the stock layout](docs/images/detect.png) | ![Flash step: system, vendor and boot written over USB with speed and time left; aboot, persist, modem and GPT can never be written](docs/images/flash.png) |
| **Readback: VERIFY OK** | **A mismatch keeps the device safe in EDL** |
| ![Verify step: every partition read back and hashed, VERIFY OK before reboot is allowed](docs/images/verify.png) | ![Error card: readback mismatch on vendor, reboot locked, one click rewrites the partition](docs/images/error-readback.png) |
| **Kiosk Satellite setup, every item checked** | **Entering EDL by hand (dark theme)** |
| ![Setup step: Kiosk Satellite, permissions, special access, accessibility, Shizuku, device owner, lock screen and animations, all verified](docs/images/setup.png) | ![Dark theme: instructions to put the ThinkSmart View in EDL mode with the volume buttons](docs/images/dark-enter-edl.png) |

## Quick start

1. Install [Node.js](https://nodejs.org) 24+ and [pnpm](https://pnpm.io), then:
   ```sh
   git clone https://github.com/druby-luke/thinksmart-flash.git
   cd thinksmart-flash
   pnpm install
   pnpm start          # opens on http://localhost:8787
   ```
2. Get the Lenovo stock firmware `CD-18781Y.200628.084.zip`; the tool only reads the Firehose loader from it.
3. Put a LineageOS 24 image set in the flash folder (see *Settings* below).
4. Open http://localhost:8787 in **Chrome, Edge or another Chromium browser** (WebUSB), connect the ThinkSmart
   with USB-C to a USB 2.0 port, and click **Update** or **Clean install**.

On Linux, give your user access to the device with udev rules for `05c6:9008` (EDL) and Android/fastboot
devices, and stop a running adb server (`adb kill-server`) so it doesn't hold the USB interface.

## Desktop app (Linux and Windows)

The same tool as an installable app, no Node.js or browser needed. **Download it from
[Releases](https://github.com/druby-luke/thinksmart-flash/releases/latest)** (built by GitHub Actions from each
version tag, with `SHA256SUMS`).

| Package | For | USB access |
|---|---|---|
| `.rpm` | Fedora, RHEL, openSUSE | Installs the udev rule `60-thinksmart-flash.rules` automatically |
| `.deb` | Debian, Ubuntu, Raspberry Pi OS (x64) | Same udev rule, installed automatically |
| `.AppImage` | Any Linux | Offers to install the udev rule on first start (one password prompt) |
| `.exe` (installer) | Windows 10/11 | For now: install the WinUSB driver for the device once with [Zadig](https://zadig.akeo.ie/) |

The packages are **not code-signed**. Windows shows a SmartScreen warning on first start ("More info → Run
anyway"); compare the download with `SHA256SUMS` from the release. The Firehose loader and the APKs are never
in the package: the app asks for the Lenovo stock zip once and downloads Kiosk Satellite and Shizuku itself.

In the app, the device chooser is answered automatically, but only for the ThinkSmart's own USB IDs (EDL,
lk2nd fastboot, LineageOS ADB). Folders for image sets, backups, the loader and downloads are under
**Settings** (default `~/ThinkSmartFlash`).

Build locally: `pnpm app` (run), `pnpm dist:linux` (AppImage; deb/rpm need `fpm`'s Ruby, which wants
`libxcrypt-compat` and `rpm-build`), `pnpm dist:win` (needs Wine on Linux; CI uses a Windows runner).

## MCP server (for Claude and other assistants)

ThinkSmart Flash has a [Model Context Protocol](https://modelcontextprotocol.io) server (tools in `mcp/tools.ts`). An assistant can then answer "which build is newest and did it pass the tests?", "what runs on each unit?", or start and follow a build, by talking to the running app (desktop app on `127.0.0.1:47878`, or browser mode on `:8787`; override with `THINKSMART_FLASH_URL`).

| Tool | What |
|---|---|
| `status` | Overview: newest tested set, update mode, running job, units |
| `list_image_sets` | Sets with kind, commit, test-unit result and test-pipeline verdict (experiments optional) |
| `list_units` | Units registry: role, installed build, recent history (boot time, first-minute crashes) |
| `update_status` | Newest commit of the build branch (`auto` = highest `bNN`) vs. the local sets; newest release |
| `start_build`, `build_job`, `cancel_build` | Build an update set on the build PC and follow it |
| `download_release` | Fetch the newest image-set release (checked against SHA256SUMS) |
| `get_settings` | Folders and update-mode settings |

It can't flash, back up or touch a device: USB stays in the app window, behind the person's clicks and confirmations.

**From the app (easiest):** Settings → **MCP server** → **Start MCP server**. The app then serves the tools itself at `http://127.0.0.1:47878/mcp` (browser mode: `:8787`), shows how many requests came in and from which client, and gives the line to connect:

```bash
claude mcp add -s user --transport http thinksmart-flash http://127.0.0.1:47878/mcp
```

It stays on across restarts until you stop it there. While it's off, `/mcp` answers 503 with "The MCP server is off…", which Claude shows as is, and the stdio server below refuses too: the switch is the one place to let assistants in. Only programs on this computer can reach it (127.0.0.1, with the same Host/Origin check as the rest of the app).

**Over stdio** (for clients that start the server themselves; the app must be running, with the switch on):

```bash
pnpm mcp
claude mcp add thinksmart-flash -- pnpm --dir /path/to/thinksmart-flash --silent mcp
```

This repository also has a `.mcp.json`, so Claude Code opened here offers the stdio server.

## Supported devices

| Device | Status |
|---|---|
| Lenovo ThinkSmart View **CD-18781Y** (MSM8953 / Snapdragon 624, 2 GB) | Supported: update and clean install tested |
| Other ThinkSmart models or other Qualcomm devices | Refused on purpose (HWID and signing key are pinned) |

## How it works

| Step | What happens |
|---|---|
| Detect | ADB → `reboot bootloader` → lk2nd fastboot → `oem reboot-edl` → EDL (05c6:9008). Sahara reads HWID, PK_HASH and serial |
| Loader | The Lenovo-signed `prog_emmc_firehose_8953_ddr.mbn` is checked (ARM ELF, root certificate = device PK_HASH, known-good hash) and sent into RAM |
| Backup | Firehose reads the unit-only partitions and the Android partitions; the local server saves and re-hashes them |
| Flash | Sparse images are expanded on the fly; system and vendor first, boot last |
| Verify | Every partition is read back (only the written length) and hashed against `SHA256SUMS` / `EXPANDED.tsv` |
| Boot | Firehose reset, wait for ADB and `sys.boot_completed`, check that the update kept the apps and settings |
| Setup | Kiosk Satellite + Shizuku over ADB, then a read-back of every setting |

Built with TypeScript, React and Vite; ADB over WebUSB uses [Tango](https://github.com/yume-chan/ya-webadb).
Sahara, Firehose, fastboot, GPT and the Android sparse format are implemented in this repo.
The full design and status are in [PLAN.md](PLAN.md).

## FAQ

**Does it work without a ThinkSmart connected?** Yes: open `http://localhost:8787/?sim=1` for the simulator.

**Can it brick my ThinkSmart View?** It never writes the bootloader, TrustZone, modem, persist or the partition
table, so EDL mode (volume buttons) always stays reachable, and a backup is required before flashing.
As with any flashing tool: use at your own risk.

**Why is the Firehose loader not included?** It's Qualcomm/Lenovo code without a redistribution licence. The tool
reads it from the official stock firmware zip.

**Which browsers work?** Chromium-based browsers with WebUSB: Chrome, Edge, Brave, Opera. Not Firefox or Safari.
Or use the desktop app (rpm, deb, AppImage, exe), which brings its own Chromium.

## Status

Update, setup and the browser wizard are tested end to end on a real ThinkSmart View (VERIFY OK, boot in ~40 s).
The desktop app builds and starts on Linux (rpm, deb, AppImage tested in containers); the Windows installer is
built in CI. A clean install on a fresh unit is next; see [PLAN.md](PLAN.md).

## Licence

Apache-2.0. Not affiliated with Lenovo, Qualcomm, LineageOS or Home Assistant.

---

## Run it

Needs Node ≥ 24 (installed user-locally in `~/.local/opt/node`; put `~/.local/opt/node/bin` on your PATH).

```sh
pnpm install       # or: npm install
pnpm dev           # http://localhost:8787  (API + app on one port)
pnpm test          # flow tests against the simulator + P1 tests (zip, GPT, loader checks, Sahara/Firehose)
FLASH_NET=1 pnpm test   # also reads the loader out of the real 1.3 GB Lenovo zip with HTTP range requests
pnpm typecheck
pnpm exec tsx tests/e2e/walkthrough.ts .sim/shots   # simulator: drives the UI in headless Chrome, one screenshot per screen
pnpm exec tsx tests/e2e/real-mode.ts .sim/shots     # real-device mode: home + the "enter EDL" card
pnpm exec tsx tests/e2e/update-card.ts .sim/shots   # update mode card states with a mocked API
pnpm exec tsx tests/e2e/gate.ts .sim/shots          # the update gate on the flash screen (simulator)
ANDROID_SERIAL=<serial> pnpm exec electron tests/e2e/electron-real.mjs .sim/electron   # WRITES: the whole wizard on a real test unit via the page's WebUSB
```

Real device (Linux): udev rules for 05c6:9008 (`51-edl.rules`) and Android devices (`51-android.rules`)
with `TAG+="uaccess"`, and nothing else may hold the device: **stop the adb server (`adb kill-server`)**,
close edl/QFIL. Open http://localhost:8787 and start; pick the ThinkSmart in Chrome's device list
(ThinkView Smart, the lk2nd fastboot device, or QUSB__BULK). Chrome remembers ADB and fastboot; EDL devices
have no USB serial, so it asks again after every EDL entry. The first time, the unit asks
"Allow USB debugging?" for this browser.

Hardware tools (node-usb, same code as the page; only `--flash` writes):

```sh
pnpm exec tsx tools/edl-probe.ts --parts boot,persist --compare <backup dir with SHA256SUMS.rl> [--reset] [--trace]
pnpm exec tsx tools/real-flow.ts --backup --compare <backup dir> --restart   # the app's detect + backup flow, needs pnpm dev
pnpm exec tsx tools/real-flow.ts --flash build37 --boot                      # from Android/fastboot/EDL: detect, check, write, VERIFY, boot check
pnpm exec tsx tools/real-flow.ts --setup '{"preset":"kiosk","owner":true,"lock":true,"anim":"0"}'   # setup only, over ADB
pnpm exec tsx tools/verify-set.ts build37    # hash a set the way the page does (incl. sparse expansion), needs pnpm dev
scripts/publish-release.sh <flash/flash-images-TAG>   # PUBLISHES: one tested set as a GitHub release (release source)
```

Simulator URL options: `?sim=1` or `?scenario=<id>&speed=<1|5|10|30>&theme=<light|dark>`. The **Simulator** button in the top bar
switches scenarios: update from b32, clean install from 15.1 (manual EDL), USB claimed, EDL never appears,
two devices, non-stock GPT, wrong loader, untested loader, corrupt image, readback mismatch, unplug while
writing, no boot.

Settings are in `flashtool.config.json`; override any of them in `flashtool.config.local.json` (not tracked):

| Key | Default | What |
|---|---|---|
| `port` | 8787 | The local server (127.0.0.1 only; it answers only to its own address) |
| `flashDir` | `~/Projects/lenovothinksmart-android-update-ai/flash` | Image sets (`flash-images-<tag>/` with SHA256SUMS); reports are saved next to them |
| `backupsDir` | `…/backups` | Backups per unit (also reads the skill's older layout) |
| `loaderPath` | `~/ThinkSmartView/image/prog_emmc_firehose_8953_ddr.mbn` | The Firehose programmer (never bundled; the page can also take the stock zip) |
| `apkDir` | `~/ThinkSmartView` | Downloaded Kiosk Satellite / Shizuku APKs (`ks/<ver>`, `shizuku/<ver>`), shared with the skill |
| `sessionLog` | off | A Markdown file that gets one line per real run (e.g. the project's `SESSION-LOG.md`) |
| `updateRepo`, `updateBranch` | `druby-luke/tsv-lineage`, `auto` | Update mode: the device tree, and the branch whose newest commit is offered (`auto` = the highest `bNN` branch) |
| `buildTools` | the project's `tools/` | Update mode: folder with `remote.sh` + `local.env` (build PC over SSH); empty = no building |
| `releaseRepo` | `druby-luke/thinksmart-view-lineageos24` | Update mode without a build PC: image sets as GitHub releases (`scripts/publish-release.sh`) |

Simulated backups go to `.sim/backups` and simulated reports to `.sim/reports`, never into your real folders.

## Code layout

| Path | What |
|---|---|
| `src/core/` | Device pins (HWID, PK_HASH, partition LBAs, write order), write planning, loader checks + loader files (zip), CRC. No I/O |
| `src/usb/` | WebUSB bulk pipe (timeouts without losing data) and the `UsbGateway` (navigator.usb or node-usb) |
| `src/adb/`, `src/fastboot/` | ADB over WebUSB (Tango), minimal fastboot (getvar, `oem reboot-edl` only) |
| `src/edl/` | Sahara, Firehose (read, program, reset), GPT parsing, `RealEdlSession` |
| `src/image/` | Streaming sparse expansion and hashing (what is hashed is what gets written) |
| `tools/` | Hardware checks from Node: `edl-probe.ts`, `real-flow.ts`, `verify-set.ts` |
| `src/device/gateway.ts` | The device boundary: `AdbSession`, `FastbootSession`, `EdlSession`, implemented over WebUSB and by the simulator |
| `src/sim/` | The simulated ThinkSmart + scenarios + sample sets |
| `src/flows/` | detect → backup → flash → verify → boot → setup, and the `FlashSession` controller (no React) |
| `src/host/` | Files and network via the companion server (later: Electron IPC) |
| `src/ui/` | React screens, built from the D0 mockups |
| `server/` | Companion server: app + `/api` (image sets, backups incl. the skill's legacy layout, loader, APKs, settings); `cli.ts` for browser mode |
| `electron/` | The desktop app: runs the same server in-process, answers the USB chooser for the pinned IDs only |
| `mcp/` | MCP tools (image sets, units, update mode, builds; no device access): served by the app at `/mcp` when switched on, or over stdio (`pnpm mcp`) |
| `build/` | App icon, udev rule, rpm/deb install scripts (electron-builder config: `electron-builder.yml`) |

The Firehose programmer is never bundled: it's read from `~/ThinkSmartView/image/` (see PLAN.md §10).
