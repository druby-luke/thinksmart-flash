# ThinkSmart View web flash tool: plan

**Status (2026-11-29):**
- D0 mockups approved (design/mockups).
- **P0 done:** the wizard runs end to end on the simulated device, with the real `flash/` image sets.
- **P1 done (read-only, tested on unit 1):** our own Sahara + Firehose over WebUSB (`src/usb`, `src/edl`), loader option A + B (configured path, or a picked `.mbn` / the stock zip, read with range reads), checks 1–4, GPT read + validation, streaming backup to the companion server (re-hashed on disk).
  - Acceptance: all 51 partitions read by our code = bkerler `edl rl` hashes (30.5 MB/s); the app's backup flow saved 13 files / 2.2 GB in 80 s, each = edl (oem differed only because Android had rewritten it; a fresh edl read matched).
  - A tampered loader needs the typed confirmation, a wrong-key loader is refused (tests/p1.test.ts); the real 1.3 GB stock zip yields the known-good loader with < 8 MB read.
  - Found on the device: the programmer blocks while it has output pending, so the pipe keeps an IN transfer open before every write; `<power value="edl"/>` is not supported, so a programmer left over from an earlier session is reset and the person enters EDL again (`edl-stale` card).
  - The browser needs one chooser pick per EDL entry: 05c6:9008 has no USB serial, so Chrome forgets the permission on re-enumeration. The desktop app (node-usb) doesn't have this.
- **P2 done:** streaming sparse expansion (`src/image/sparse.ts`: RAW, FILL, DONT_CARE → zeros, CRC chunk; headers may straddle input pieces) and streaming hashes in the page (`src/image/stream.ts`, noble sha256 at 170–220 MB/s); the companion server streams image files (Range supported); the flash step's image check now hashes in the page (`StreamingVerifier`).
  - Acceptance: all 6 wipe images in `flash/*-clean` (incl. 2 × 4 GB userdata) reproduce EXPANDED.tsv; our expansion = `simg2img` byte for byte; `tools/verify-set.ts` checks a whole set through the page's code path (build37 + build15-clean all ✓).
  - Hashing stays on the main thread for now: at 200 MB/s it costs ~16 % of a core while writing at 34 MB/s. A worker is an option if the UI stutters.
- **P3 done (update path on unit 1):** `<program>` in 64 MiB regions, 1 MiB payloads each followed by a ZLP, last sector zero-padded; guards before the first byte (WRITABLE only, pinned LBA = live GPT, size fits); the bytes sent are hashed on the way; readback = only the written length.
  - Acceptance: build36 written over build37 and build37 back, both **VERIFY OK** with the SHA256SUMS / flash-summary hashes, 118–119 s for check + write + verify (writes ~29 MB/s, edl 34); both booted in ~42 s with data, Kiosk Satellite and settings kept. The sparse path: cache-wipe.img (build15-clean) written to cache, readback = EXPANDED.tsv, Android mounts it.
  - Not done on hardware: a full clean install (wipes userdata, then USB debugging has to be turned on by hand at the unit). The code path is the same as the cache test.
- **P4 done:** ADB over WebUSB with Tango (`src/adb`: props, shell with exit codes, reboot), our own minimal fastboot (`src/fastboot`: getvar + `oem reboot-edl` only), the gateway for all three modes (ADB device picked by its USB product name, then `ro.product.device` = thinksmart).
  - Acceptance: Android → ADB → bootloader → lk2nd → EDL → identify → check → write → VERIFY OK → reset → ADB → `sys.boot_completed` (40 s) → KS / Shizuku / animations checked, **174 s, no buttons**, all through our code (build37 on unit 1; also build36 from fastboot).
  - Found on hardware: fwupd briefly opens freshly enumerated USB devices (`LIBUSB_ERROR_BUSY` on claim), so claims retry for a few seconds; the Shizuku server needs a moment after its starter returns; `dumpsys device_policy` prints "Device Owner:" even with none (setup would have skipped `dpm set-device-owner`), now checked by KS's admin component; node-usb reports a vanished device as a plain Error, so the Node/Electron adapter turns it into Chrome's `NetworkError`.
  - Browser specifics not yet tried on hardware: the page uses its own ADB key (IndexedDB), so the unit asks "Allow USB debugging?" once per browser (card shown); the chooser is needed once for ADB and lk2nd (they have serials) and after every EDL entry.
  - The companion server now answers only to its own Host/Origin (DNS rebinding), as it serves backups, images and the loader.
- **P5 done (on unit 1, not yet on a fresh unit):** APKs via the companion server (`server/apk.ts`: newest KS arm64-v8a, sha256 = GitHub digest; Shizuku v13.6.0 pinned, as GitHub publishes no digest: the download = the copy on unit 1), cached in `~/ThinkSmartView/{ks,shizuku}/<ver>` like the skill, re-checked in the page, installed with Tango's PackageManager (skipped when that version is already there). Verification now reads back every item: the 14 runtime permissions one by one, each app-op, battery whitelist, accessibility, notification listener, device owner, lock screen, all three animation scales.
  - On unit 1: KS 2026.11.37 (118 MB) and Shizuku installed over WebUSB, setup "kiosk + device owner + no lock + animations off" → **everything checks out**.
  - Found: KS doesn't request SCHEDULE_EXACT_ALARM (it uses USE_EXACT_ALARM, granted), so that app-op can't be set and is reported as "not requested"; MANAGE_EXTERNAL_STORAGE always shows `granted=false` in dumpsys even with its app-op allowed (the skill's "grep granted=false prints nothing" doesn't hold on LOS 24); `grep -m1` on dumpsys adds "Broken pipe" to the output; Android stores animation scale 0 as "0.0".
  - Still open for the P5 acceptance: a clean unit ending in kiosk mode (needs someone at the unit to allow USB debugging after the wipe).
- **The page itself on hardware** (`tests/e2e/electron-real.mjs`: the real page in Electron's Chromium, which can answer the WebUSB chooser in code): the whole wizard by clicks on unit 1, navigator.usb throughout: ADB → lk2nd → EDL → Sahara → loader → backup found → flash build37 → **VERIFY OK** → reboot → boot 39 s → kiosk setup verified → report saved, 238 s. The page's own ADB key is put on the unit (root adb, = "Always allow") and removed afterwards.
  - Writes in Chromium were ~20 MB/s vs ~29 MB/s from node-usb (each 1 MiB payload + ZLP awaited in turn); with up to 6 transfers in flight the page's check + write + verify went from 169 s to 138 s (VERIFY OK, twice).
  - Android keeps trusted ADB keys in `adb_temp_keys.xml` and rewrites `adb_keys` from it, so removing a key means: stop the framework, edit `adb_keys`, delete the keystore, start. The harness's own cleanup only edits `adb_keys`; after a run, check the unit (to do).
- **P6 (partly):** production `pnpm start` from a fresh clone works (found and fixed: a folder URL without index.html crashed the server); optional `sessionLog` (one line per real run); config table in the README. Left: the usability run with someone who didn't build it, a clean install on a fresh unit.
- **P8 (first version):** Electron app from the same page and server (`electron/main.ts`, `electron-builder.yml`); rpm, deb and AppImage built and tested (installed in clean Fedora/Debian containers; the udev rule lands in `/usr/lib/udev/rules.d` and is removed on uninstall, not on upgrade); the AppImage offers the rule via pkexec on first start; Settings screen (folders) and "remember the picked loader" for both modes; CI workflow `desktop` (tests → Linux packages + smoke under Xvfb, Windows NSIS + smoke; tag v* → published GitHub release with the packages, install notes and SHA256SUMS; the tag must match package.json).
  - CI (`desktop` workflow, run 46324329734): tests, Linux packages and the Windows installer all green; both smoke tests check that the start screen really renders. The first Windows run "passed" while showing the server's 403: the dist/ path check used `/`, so every page was refused on Windows (fixed, separator-independent).
  - **v0.1.0 released** (GitHub release from tag v0.1.0: rpm 86 MB, deb 96 MB, AppImage 119 MB, exe 115 MB, SHA256SUMS). Two release runs failed first: the Linux smoke test hung intermittently in Chromium's GPU start under Xvfb (CI only); fixed with `--disable-gpu` in CI, a 90 s in-app limit and job timeouts.
  - **v0.1.1** (tag v0.1.1): stable port, MCP server (from Settings or stdio), test-pipeline verdicts and first-minute crash check, update mode on bNN branches, and the fixes from the code review below.
  - **Fixed after v0.1.0: stable port.** The app's server used a random port, so the page's origin changed every launch and with it the browser storage: a new ADB key each time ("Allow USB debugging?" on every start) and lost USB permissions. The app now keeps one port (47878, remembered in `userData/port.json`; another one only when that port is taken). `tests/e2e/app-real.mjs` drives the packaged app over the DevTools protocol: it checks that the key survives a restart and runs the whole update wizard on a real unit. Run on the test unit with the packaged AppImage (Android → EDL → flash → VERIFY OK → boot → setup, about 4 min, no picker, no prompt on the device).
  - **Found by that run:** (1) The GitHub card offered "Update a ThinkSmart to b37" (tsv-dev HEAD) next to the newest local build b48 (from another branch); the run clicked the wrong one and flashed b37. The GitHub card now shows no update button when a newer local set exists. (2) The downgrade guard didn't fire (b48 → b37) because b48 had been flashed by the shell tools, so units.json still said b37. Detection now hashes the boot partition (32 MiB, read-only, about a second) and matches it against the local sets' boot.img (unique per build); that result wins over the registry (`src/flows/installed.ts`). "Flash previous build" confirms its own downgrade.
  - **From the code review against the research project (2026-12-01):** (1) the test pipeline's verdict (`tests/reports/<run>-<tag>/verdict.md`, newest run) is read; a FAIL (b46: 62 app crashes) makes a set untested despite VERIFY OK, with the reasons on the card and in the gate; (2) after boot the tool watches the first minute and counts crashes in `logcat -b crash`; any crash and the install isn't recorded as good; (3) update mode follows the highest `bNN` branch (`updateBranch: auto`, the fork has one branch per build); (4) the build job switches the tree like `tools/host-build.sh` (reset patched projects + kernel, `checkout -B <branch>`, patches from scratch) instead of requiring a fast-forward; (5) the boot "Build check" names the set the readback proved; (6) the hardware scripts restart Shizuku after their `adb root` key cleanup; (7) experiments/variants are grouped and never the default; (8) setup starts animations from the device's value (unset → Off); (9) setup shows the installed KS version and whether the ROM sets the legacy renderer.
  - **MCP server** (`mcp/server.ts`, `pnpm mcp`): status, image sets, units, update mode, start/follow/cancel builds, release download, settings, via the running app's API. No device access.
  - **MCP server from the UI:** Settings → MCP server → Start. The companion server then serves the same tools at `/mcp` (Streamable HTTP, stateless, JSON responses; each tool calls the server's own `/api`), with a request counter and the last client's name on the card, and copyable connect lines. Off by default; the switch is saved (`mcpEnabled`) and survives restarts; off = 503 with a JSON-RPC error that clients show as is, and the stdio server refuses too; same Host/Origin check (foreign Origin → 403). Checked end to end by a separate agent (desktop app + browser mode, `claude -p` against both transports).
  - **Deviation from §12, on purpose:** the app uses Chromium's own WebUSB (as the page does), not node-usb, and runs the companion server in-process instead of a separate IPC host. Reason: the Electron harness already drove the full wizard on unit 1 with exactly this path (VERIFY OK), and both modes now share one code path. The app answers the chooser itself for the pinned IDs only (no picker, also after EDL re-enumeration). node-usb stays the fallback if a kernel driver (qcserial) ever claims the EDL interface.
  - Not yet: the WinUSB driver install on Windows (Zadig for now; libwdi later), app auto-update (`electron-updater`, needs published releases), a device test of the installed app (unit 1 is in a 24 h Wi-Fi soak until 2026-11-30 23:27).
- **P7 part A (update mode):** a "Newest on GitHub" card on the start screen (tsv-dev HEAD vs. the local sets by DEVICE-COMMIT, the commit list since the newest local set), and a build job in the companion server (`server/update.ts`) through the project's own `tools/remote.sh` + `local.env`: check → fetch → sync level → `m` → `make-flash-images.sh <tag> update` → rsync to `flash/` → SHA256SUMS + DEVICE-COMMIT check. Live progress over server-sent events (ninja progress from the build log), reattaches after a reload, notification when done; then the normal update wizard.
  - Guards for the shared build tree (tested with a fake build host, `tests/update.test.ts`): one job at a time (the slot is taken before the first await, so a double click or the UI and MCP together can't start two); no start while soong/ninja/repo runs (the busy check is bracketed so it can't match its own `bash -c`); refuses modified tracked files in the device tree; switches like `tools/host-build.sh` (`checkout -B <branch>` of the exact SHA, patched projects and kernel reset, patches from scratch), after saving any local changes in those projects to `/work/tsf-saved/`; refuses when a local branch of that name has commits GitHub doesn't; never starts a manifest resync without "Allow resync"; Stop also stops the build's container on the build host; repo and branch names are validated before they reach the remote shell. The fetch goes straight to the GitHub URL, as the tree's `origin` is upstream (salaman).
  - Tested on the real setup: status (b37 = HEAD, built as build37); a job for HEAD ("already built", hashes re-checked). Not yet: a real build of a new commit (none exists, and the build PC went offline during testing; the job then says the PC isn't reachable).
- **P7 part B:** units registry `units.json` next to the backups (`server/units.ts`, `src/core/units.ts`): EDL serial → name, role, installed build, history; recorded after every boot (and every boot that never came); the first unit becomes the test unit; one test unit at a time; renamed and re-assigned under Settings → Units. Seeded for this setup: Unit 1 = test unit (b36, b37 via the tool), Units 2/3 from their backups (serials only in the local units.json).
  - **Gate:** a set the test unit hasn't run (VERIFY OK + boot in its history, or the shell pipeline's flash-summary.txt) needs `UNTESTED` typed on any other unit; a set older than what the unit runs needs `DOWNGRADE`. The session refuses as well (`gate` error), not only the button.
  - **Rollback:** on "no boot after 6 minutes", the card offers "Flash previous build (bNN)": the newest set the unit ran fine before, still in flash/; back to EDL (buttons from a boot loop), update set, the same checks and readback.
  - Tests: 5 flow tests (first unit = test unit, untested gate, tested passes, downgrade, boot-timeout → rollback → VERIFY OK) and `tests/e2e/gate.ts` (the flash button unlocks only after both confirmations).
  - Not done: "update all units in a row" (each unit is one wizard run; the gate covers the order), "device ahead of GitHub" beyond the downgrade guard (the device has no commit property; `ro.tsv.device_commit` in tsv-lineage would make it exact).
- **Release source (§5, §12):** `scripts/publish-release.sh <flash-images-TAG>` publishes one set as a GitHub release of druby-luke/thinksmart-view-lineageos24 (tag = set name; images + SHA256SUMS + DEVICE-COMMIT [+ EXPANDED.tsv]; never flash.log or reports). It refuses sets without VERIFY OK + boot on the test unit (unless --force) and any hash mismatch. The tool shows the newest image-set release on the start card and downloads it as a job (progress, stop), checks SHA256SUMS before the set appears in `flash/` (a damaged download leaves nothing behind). Private repo: `GITHUB_TOKEN` or the local `gh` login, only to api.github.com. The desktop app uses this as its default source.
  - Not yet used for real: the publish repo has no releases. Publishing build37 is one command, once you want that.
- **Next:** test the desktop app and the update mode on a real unit (after the Wi-Fi soak); P6 leftovers (need a person at a unit).

Our own browser tool (Chromium, WebUSB) that:
1. flashes or updates a Lenovo ThinkSmart View (CD-18781Y) to the **latest LineageOS 24 build from druby-luke** (clean install or keep data), and
2. optionally sets the device up for **Kiosk Satellite (minimal arm64 APK)**, with **Shizuku**, **permissions** and **animation** options,
3. and looks great while giving clear feedback at every moment (§4).

**It is not a fork of salaman/tsv-flasher.** We write our own tool that does in the browser exactly what our proven scripts do today (§1). tsv-flasher (MIT, tsv.chrs.pw) is only a reference for ideas: device pinning, GPT checks, the fixed-LBA write policy, backup to a folder.

Context: `~/Projects/lenovothinksmart-android-update-ai`. Its rules apply here:
- no write without a verified backup;
- readback after every write;
- never touch aboot, persist, modem or the GPT.

---

## 1. How we flash a unit today (the behaviour the web tool must reproduce)

The chain, from `tools/build-test.sh`, `tools/flash-clean.sh` and `tools/make-flash-images.sh`:

```
make-flash-images.sh <tag> [clean|update]      (build PC, in the tsv-builder container)
  prepare-boot.py: lk2nd + payload + dtb  → boot.img (32 MiB)
  simg2img system/vendor                  → raw system.img (EROFS, ~1.19 GB, smaller than the 1.5 GiB partition), vendor.img (384 MiB)
  clean only: userdata-wipe (FBE+verity tune2fs), cache-wipe, metadata-wipe (sparse) + EXPANDED.tsv (expanded length + sha256)
  size check vs. partition, SHA256SUMS, DEVICE-COMMIT
        │ rsync to flash/flash-images-<tag>/ ; sha256sum -c
        ▼
Get to EDL
  LOS 24:  adb reboot bootloader → wait for lk2nd fastboot (90 s, exactly 1 device) → fastboot oem reboot-edl → wait for 05c6:9008 (60 s)
  else:    the user holds Vol+ and Vol- while plugging in power
        ▼
flash-clean.sh  (bkerler/edl 3.62, loader = stock prog_emmc_firehose_8953_ddr.mbn)
  Sahara v2: HWID 0x000660e160008000, PK_HASH b9eca30d…0c14, serial → upload the loader (32-bit)
  Firehose: configure, eMMC 512 B sectors, 15,269,888 blocks
  write, in order:  system@923648  vendor@4069376  [userdata@6890512  cache@4980736  oem@5307456]  boot@790528 (last)
                    (sparse wipes expanded, DONT_CARE zero-filled)
  readback each partition; sha256 of the first <written length> bytes == SHA256SUMS / EXPANDED.tsv
  → "VERIFY OK", otherwise the device stays in EDL ("do not reboot")
        ▼
edl reset → wait for sys.boot_completed (6 min) → settle 180 s → hwtest / health / buttons / metrics → verdict
        ▼
KS setup (skill thinksmart-lineage-flash §8): install the arm64 APK (sha256 = GitHub digest), pm grant ×14, appops ×8,
  deviceidle whitelist, accessibility, notification listener, [device owner], [lock screen off], animation scales
```

Measured (build33 update): system 35 s, vendor 14 s, boot about 1 s, then the readback. A full update takes about 2 minutes.

What that means for the web tool:
- **Same loader, same pins:**
  - our programmer is the stock-package `prog_emmc_firehose_8953_ddr.mbn`, sha256 `82de7384…0887`, 377,196 bytes;
  - salaman's pinned programmer has a different hash, so we pin our own;
  - pin HWID + PK_HASH as well, and refuse anything else.
- **Same partition table, hard-coded:** the LBAs and sizes above, checked against the GPT the device reports before any write.
- **Same write order** (boot last), the **same expansion of sparse images** (DONT_CARE zero-filled, as FLASHING.md requires) and the **same readback rule**.
  - Improvement: read back **only the written length** and hash while streaming. Today edl dumps the whole partition (all 4 GiB for userdata) and `head -c` cuts it.
- **Same EDL entry from LOS 24** (adb → lk2nd fastboot → `oem reboot-edl`), with the same timeouts and the "exactly one device" check.
- **The same image-set layout as input:** a `flash/flash-images-<tag>` folder (SHA256SUMS, EXPANDED.tsv, DEVICE-COMMIT) works directly as a local source. The hosted catalog is just that folder plus a JSON index.
- **Golden test:** for the same set, the tool's readback hashes must equal `flash-clean.sh` / `flash-summary.txt`.

## 2. Our own implementation

| Layer | What we write | Notes |
|---|---|---|
| `usb/` | WebUSB wrapper: claim, bulk in/out, timeouts, disconnect events, re-enumeration (re-request the device after a reboot) | One shared transport for EDL, fastboot and ADB |
| `edl/sahara.ts` | Sahara v2: hello, read HWID/PK_HASH/serial (command mode), image transfer of the programmer | Written from the protocol, checked against bkerler/edl's behaviour and logs. **No code copied** (edl is GPL-3) |
| `edl/firehose.ts` | XML commands: configure, `program`, `read`, `getstorageinfo`, `power reset`; ACK/NAK + log parsing; bounded payloads | The payload size is negotiated in configure; streaming with backpressure |
| `edl/gpt.ts` | Read + validate the primary and backup GPT, compare with the pinned stock table | Read-only: there is no GPT write API at all |
| `image/sparse.ts` | Android sparse parser, streaming expansion (RAW, FILL, DONT_CARE → zeros, CRC) | Unit-tested against `simg2img` output and the EXPANDED.tsv hashes |
| `image/hash.ts` | Incremental SHA-256 in a Web Worker (WebCrypto has no streaming digest, so a small audited library or WASM) | Hashes overlap with download and write |
| `fastboot/` | Minimal fastboot: `getvar`, `oem reboot-edl` | Only these commands |
| `adb/` | ADB over WebUSB. Use a library (`@yume-chan/adb`, MIT); writing ADB auth ourselves isn't worth it | shell, push, streamed `pm install` |
| `flows/` | Plain state machines: `detect`, `backup`, `flash`, `verify`, `boot`, `setup` | No React in this layer; it emits events the UI renders, and the same flows run in the fake-device simulator |
| `catalog/` | Lists the image sets from the companion server (local `flash/` folders) | One format (§5) |
| `edl/loader.ts` | Loads the programmer (configured path via the server, or a dropped `.mbn` / stock zip with in-browser unzip) and runs checks 1–4 from §10 before any Sahara upload | `known-loaders.json` allowlist, starts with `82de7384…` only |

Licence for our code: Apache-2.0 (matches the publish repo). Stack: Vite + TypeScript + React + Tailwind for the app, plus a small Node companion server for local files (§9).

## 3. Wizard flow

**Step 0: Detect.** The user picks a USB device. The tool recognises:
- **ADB (LOS 24 running):** reads the release, `ro.lineage.build.version`, the abi and the build tag. It offers **Update** (keep data) or **Clean**, then goes to EDL by itself (§1); the user re-selects `05c6:9008`.
- **LOS 15.1 / stock / unknown:** the button instructions are shown. Clean install only.
- **EDL already:** HWID + PK_HASH must match and both GPTs must equal the pinned table, otherwise the tool refuses.

**Step 1: Backup (a gate).**
- Reads all OS partitions + GPT **plus the unit-unique partitions** `persist, modemst1, modemst2, fsg, fsc, devinfo, config, oem`. A full 7.3 GB eMMC dump (= `edl rf`) is optional.
- Saved to a folder per serial; each file is hash-verified after saving, and `persist` must not be all zeros.
- Flash stays locked until a complete backup exists for **this serial** (or the user types an explicit override). An update can reuse an earlier backup.

**Step 2: Flash.** Order and policy exactly as in §1.
- The image set is verified (SHA256SUMS) before the first write.
- An update set never writes userdata/cache/oem. A clean set is never used for an update without an explicit choice.

**Step 3: Verify (required).**
- Stream the readback of the written length, hash it, and compare with SHA256SUMS or EXPANDED.tsv.
- Only `VERIFY OK` enables Reboot. A mismatch means the device stays in EDL and the tool offers to rewrite that partition.

**Step 4: Boot.**
- Firehose reset, then wait for ADB / `sys.boot_completed` (6 min, as build-test).
- After a clean install the user has to enable USB debugging (illustrated steps). Rooted debugging is only for the optional health check.

**Step 5: Setup profiles (WebADB, every item a checkbox):**

| Option | Default | Commands (from skill §8) |
|---|---|---|
| **Kiosk Satellite (minimal)** | on | latest release via `api.github.com/repos/jxlarrea/kiosk-satellite/releases/latest`, pick `*.arm64-v8a.apk` (refuse if the abi isn't arm64), download, sha256 = asset `digest`, streamed `pm install -r` |
| Runtime permissions | on | `pm grant` RECORD_AUDIO, CAMERA, READ_MEDIA_*, LOCATION, ACCESS_LOCAL_NETWORK, BLUETOOTH_SCAN/CONNECT, NEARBY_WIFI_DEVICES, POST_NOTIFICATIONS, READ_LOGS |
| App-ops | on | `cmd appops set` SYSTEM_ALERT_WINDOW, WRITE_SETTINGS, GET_USAGE_STATS, REQUEST_INSTALL_PACKAGES, RUN_(ANY_)IN_BACKGROUND, MANAGE_EXTERNAL_STORAGE, SCHEDULE_EXACT_ALARM |
| Battery / doze whitelist | on | `dumpsys deviceidle whitelist +me.jxl.kiosk_satellite` |
| Accessibility service | on | `settings put secure enabled_accessibility_services …/.KioskAccessibilityService` + `accessibility_enabled 1` |
| Notification listener | on | `cmd notification allow_listener …/.MediaSessionListener` |
| **Device owner** | only shown when KS is being installed; off until the user opts in | `dpm set-device-owner …/.KioskAdminReceiver` (only removable by a factory reset; needs no accounts on the device; enables restart + silent self-update) |
| No lock screen | off, with a warning | `locksettings set-disabled true` |
| **Animations** | Off / 0.5× (build default) / 1× | `settings put global window_animation_scale`, `transition_animation_scale`, `animator_duration_scale` |
| **Shizuku for Kiosk Satellite** | off (sub-option of KS) | Install the pinned APK (v13.6.0 has no published digest, so we pin it after the first download) and start it via `pm path moe.shizuku.privileged.api` → `lib/arm64/libshizuku.so`. Then enable Shizuku in KS: the tool opens the KS setting, and the user taps **Allow** on the Shizuku prompt; the tool detects the grant. To check in P5: whether the grant can be pre-set, and how Shizuku comes back after a reboot (the adb-started service doesn't persist; options are re-start from the tool, wireless-debugging start, or root start on userdebug). The UI shows the real state ("running / stops after reboot") |
| Legacy renderer | info | check `ro.kiosk_satellite.legacy_renderer=1` (b31+) |

Then the verification pass:
- no `granted=false`;
- the accessibility services, notification listeners, animation scales and `isKeyguardShowing`.

Everything ends in a saved JSON report; the serial can be removed if the report is shared.

Out of scope: entering the HA URL or token; the LOS 15.1 rollback (stays native EDL + the skill, and the tool links to it).

## 4. Design and user feedback (a requirement, not polish)

The person in front of the page holds a device that can lose its calibration data. They should always know **what is happening, whether it's safe, and what they must do next**.

### Visual direction
- **Theme:** our own, a calm "appliance" look that suits a Home Assistant audience.
  - Neutral surfaces and one accent colour. Status colours keep a single meaning: green = verified, amber = waiting for you, red = stop.
  - Light and dark mode follow the system, both at WCAG AA contrast.
  - System font, tabular numbers for sizes and speeds, mono for hashes (`a182df…91e4`, copy on click).
- **Layout (1024 px and up):**
  - a vertical stepper on the left (Detect → Backup → Flash → Verify → Boot → Setup → Done);
  - **the one thing to do now** in the centre, with one primary button; destructive actions look destructive and never have default focus;
  - a device status pill always at the top (not connected / ADB · LOS 24 b33 / fastboot · lk2nd / EDL · …1234) plus the selected build;
  - a collapsible log drawer at the bottom.
- **Illustrations:** line drawings of the ThinkSmart for each physical step: the rubber foot and USB-C port, both volume keys plus power, the Developer options taps. They are short loops and respect `prefers-reduced-motion`.

### Feedback per state
| Situation | What the user sees |
|---|---|
| Waiting for a physical action | An amber card, the illustration and live detection. It **moves on by itself** when `05c6:9008` appears |
| Waiting too long | After 20 s: another USB 2.0 port or cable, unplug other phones, `adb kill-server` on Linux |
| Download | Per file: a bar, MB/s, time left, then "hash verified ✓"; plus one overall bar |
| Write / readback | A per-partition list (system, vendor, …): written → read back → verified. The current one shows a bar, speed and time left, with an overall time estimate (about 2 min for an update, longer for a clean install) |
| Step done | A short confirmation ("Backup of …1234 saved and verified, 9 files, 7.4 GB"), then on to the next step |
| Busy | "Do not unplug" in the top bar, a screen wake lock, and a confirm on close/reload |
| Done | A summary card (build, what was written, verify results, setup items, report), plus a system notification and a sound (opt-out) if the tab is in the background |

### Errors: plain language plus the next action
Each one says what happened, whether the device is safe, and gives one useful button. The raw error stays under "Details".
- *USB claim failed* → "Another program has the device." Then the `adb kill-server` / qcserial hint, and Retry.
- *HWID / PK_HASH / GPT mismatch* → "This isn't a stock-layout CD-18781Y. Nothing was written."
- *Image hash mismatch* → "Download corrupted. Nothing was written." Re-download.
- *Readback mismatch* → **red, blocking**: "Do not reboot." Rewrite that partition, or save the report.
- *Disconnect during a write* → a recovery card: what may be partial, the native EDL recovery steps, and the path to your backup.
- *A setup grant the app doesn't request* → "skipped (not requested by app)", not a failure.

### Safety UX
- A clean install needs typing "ERASE" or a hold-to-confirm, with the device and what gets erased named.
- Device owner and no lock screen show their consequences inline.
- "Stop" during a write warns that partitions will be left partial.

### Setup screen
- Preset cards: **Kiosk (recommended)**, **Minimal**, **Custom** (custom expands to the list in §3).
- A live checklist during apply, and pass/fail per item from the verification pass.

### Quality bar
- Keyboard-only use, visible focus, `aria-live` progress, and nothing conveyed by colour alone.
- Short, consistent copy; strings live in one file (English first, Dutch is easy later).
- A **fake-device simulator** (the `flows/` layer on a recorded or scripted transport, including errors and disconnects) shows and tests every screen without a ThinkSmart.

## 5. Release pipeline ("latest build from my repo")

1. `make-flash-images.sh <tag>-clean clean` (unchanged) for every release. Wipe images may be shared between builds.
2. New `tools/publish-release.sh <tag>`:
   - runs `sha256sum -c`;
   - uploads to content-addressed storage `builds/<tag>/<sha>/<file>`;
   - writes `index.json` (builds newest first: tag, DEVICE-COMMIT, date, channel `stable|test`, files with length + sha256, wipe images with expanded length + sha256);
   - creates a GitHub Release on `druby-luke/thinksmart-view-lineageos24` with the same files + SHA256SUMS.
3. Gate: only builds with `build-test.sh` VERIFY OK, 21/21 and a PASS/known-WARN verdict are published.
4. Hosting is local (§9): the companion server reads `flash/` directly, so for the tool itself steps 2–3 shrink to "a set that passed build-test shows up as latest". `publish-release.sh` (GitHub Release with SHA256SUMS) is optional, for people who flash by hand.

## 6. Phases

| # | Work | Done when |
|---|---|---|
| D0 | Design: clickable mockups of every screen and state from §4 (happy path + each error card), light and dark, plus the illustrations | You approve them |
| P0 | Skeleton: Vite/TS app, `usb/` + `flows/` + the fake-device simulator, catalog from a local `flash/` folder | The UI runs end to end on the simulator |
| P1 | Loader module (§10: path + drop zone + stock-zip extraction, checks 1–4, UI status line), then Sahara + Firehose (read-only): identify, upload the loader, storage info, GPT read + validation, **backup** | A wrong-PK test file and a tampered copy are refused; the backup of unit 1 matches `edl rl` hashes for the same partitions |
| P2 | Sparse expansion + hashing (unit tests vs. simg2img / EXPANDED.tsv) | All wipe images in `flash/*-clean` reproduce their EXPANDED.tsv hashes |
| P3 | Write + streaming readback verify | build33 update on unit 1: VERIFY OK and the hashes equal `flash-summary.txt`; then a clean build15 on a unit with a fresh backup |
| P4 | fastboot + ADB transport: detect + software EDL entry + boot wait | LOS 24 → EDL → flash → booted without buttons, as build-test does |
| P5 | Setup profiles + verification pass, then Shizuku | A clean unit ends in KS kiosk mode, and the checks equal the skill's manual result |
| P6 | Companion-server polish (config, "latest" detection from build-test verdicts, report + SESSION-LOG line), docs, optional `publish-release.sh`, a usability run with someone who didn't build it | `pnpm start` on a fresh checkout + Chromium completes a clean install |
| P7 | **Update mode** (§11): GitHub check + commit diff, the build-host job runner (fetch/sync/build/images), the test-unit gate, update flash + post-update checks, the units registry, rollback | b(N+1) pushed to tsv-dev → one click → built, tested on unit 1, flashed on unit 2, KS + Shizuku back up, without a terminal |
| P8 | **Desktop app** (§12): Electron shell, a node-usb transport backend, the IPC host, packaging (rpm, deb, AppImage, exe), udev/WinUSB install, auto-update, CI | The Fedora rpm and the Windows exe each install on a clean VM/PC and complete a clean install and an update on a real unit with the same VERIFY OK hashes as the browser version |

Each phase ships its UI states together with the logic.

Test matrix:
- update and clean install, compared with flash-clean.sh;
- a wrong device or a GPT mismatch is refused;
- unplugging during `system`, then recovery with native edl;
- a corrupted download (flipped byte) is caught before any write;
- `build-test.sh <tag>-check --skip-build --skip-flash` after each real run.

## 7. Platform notes and risks
- **Linux (Fedora):** udev rules for `05c6:9008`, lk2nd fastboot and adb. Run `adb kill-server` first (host adb claims the interface) and release `qcserial` if bound. Use the RPM Chromium, not the Flatpak.
- **Windows:** WinUSB through Zadig for 9008.
- Our own Sahara/Firehose is the riskiest part. So P1 is read-only, P3 only writes `system/vendor/boot` on a unit with a fresh full backup, and native edl stays the recovery path.
- Firehose payload limits and timeouts must handle the 1.2 GB system write without stalls. Measure the throughput against edl (about 34 MB/s).
- Interrupted writes leave partial partitions; there is no auto-resume. The UI says so before the first write.
- A clean install stages about 6 GB (OPFS), so check the quota first. A local-folder source needs no staging.
- Only one ThinkSmart on USB during EDL. The backup is keyed to the Sahara serial.

## 8. Decisions (user, 2026-11-29; desktop app decisions in §12)
1. **Hosting: local.** A small local companion server plus the static app on `http://localhost` (§9). No cloud, no CORS host, no Pages.
2. **Shizuku: for Kiosk Satellite.** The option sits under KS: install + start Shizuku, then let KS use it (§3).
3. **Device owner:** offered in the Kiosk preset **only when KS is being installed**. It's an explicit opt-in with the consequences shown, never on silently.
4. **UI: React** (+ TypeScript, Vite, Tailwind).
5. **Firehose programmer: A + B with checks 1–4** (§10). By default from the configured path, with a fallback drop zone for the `.mbn` or the stock zip. It's verified against the device PK_HASH and the known-good list, and **never bundled** in the repo or app.

## 9. Local hosting: the companion server

`pnpm start` → one Node process on `127.0.0.1` (WebUSB needs a secure context, and localhost counts as one). It does only what a browser page can't:

| Job | Detail |
|---|---|
| Serve the app | The built React app; Chromium opens `http://localhost:<port>` |
| Image sets | Lists and streams `~/Projects/lenovothinksmart-android-update-ai/flash/flash-images-*` (configurable) with SHA256SUMS / EXPANDED.tsv / DEVICE-COMMIT. "Latest" = the newest set that passed build-test (from `flash-summary.txt` + the report verdict). Clean vs. update is detected by the `*-wipe.img` files |
| Backups | The browser streams the backup over HTTP to the server, which writes `backups/<date>-<serial>-edl-<what>/` in the **same layout as today** (gpt.txt, parts/, SHA256SUMS) and re-hashes on disk |
| APK fetch | Downloads the KS and Shizuku releases from GitHub server-side (so there's no CORS issue). It's allowlisted to `jxlarrea/kiosk-satellite` and `RikkaApps/Shizuku`, caches in `~/ThinkSmartView/ks/<ver>/` like the skill does, and the browser re-verifies the hash |
| Loader | Reads the configured programmer path (§10) |
| Reports + logs | Writes the run report next to the image set (like `flash-summary.txt`), and appends a line for SESSION-LOG |

The server never talks to the device; all USB traffic stays in the browser (WebUSB). Config lives in one file, `flashtool.config.json` (paths, port), with the same defaults as `tools/local.env`.

## 10. The Firehose programmer (loader), explained

**What it is.** The ThinkSmart's boot ROM (PBL) can't write eMMC itself. In EDL it only speaks Sahara, a protocol whose single job is receiving a program into RAM and running it.
- That program is the Firehose programmer `prog_emmc_firehose_8953_ddr.mbn`: a 32-bit ARM ELF of 377,196 bytes. It does all the actual reads and writes.
- It lives **only in RAM**. Nothing is written to the device, and it's gone after a reset.
- **The boot ROM only runs it if it's signed with the key whose hash is burned into the SoC**: the `PK_HASH` from your flash log, `b9eca30d…0c14`. A generic Qualcomm programmer or one from another vendor is rejected. So the tool needs the Lenovo-signed one for this device.

**What I checked on our files:**
- Ours, from the stock package CD-18781Y.200628.084: sha256 `82de7384…0887`.
  - It has 9 ELF segments and a 3-certificate chain.
  - Its **root certificate's sha256 is exactly the device PK_HASH**.
- salaman's hosted `programmer.bin`: sha256 `04e7f2f9…f5c6`, same size.
  - Its **code segments are byte-identical** to ours, and it has the same CA and root certificate.
  - Only the hash/signature segment and the leaf (attestation) certificate differ: 782 bytes, all in that segment.
  - So it's the **same programmer, signed in a different signing run** (probably from another stock firmware release; his catalog names firmware 210507.111). Both should be accepted by the boot ROM.

**Why it's a question at all: copyright.** The programmer is proprietary Qualcomm code, signed by Lenovo, with no licence to redistribute.
- Putting it in a public repo or release counts as redistribution. Many people do it (bkerler's loader collection, salaman's blob), but it's a grey area, and Lenovo or Qualcomm could send a takedown that also hits your repo.
- With **local hosting this mostly disappears**: the tool reads the copy that's already on your disk. It only matters if you share the tool or the repo.

**The options:**

| Option | How | Pros | Cons |
|---|---|---|---|
| **A. Configured path (recommended default)** | The companion server reads `~/ThinkSmartView/image/prog_emmc_firehose_8953_ddr.mbn` (the same default as `TSV_LOADER` in flash-clean.sh) | Zero clicks, the same file as the scripts use | Only works on a machine that has the stock package |
| **B. Pick a file (fallback)** | A drop zone: the `.mbn`, or **the stock zip itself** (the tool extracts the mbn from `CD-18781Y.*/image/`) | Works on any PC; you just say "download the Lenovo package" | One extra step for other users |
| C. Bundle it | Ship it in the repo or app | Easiest for others | Redistribution: don't |

**How the tool trusts a loader** (both A and B):
1. **Structural check:** it's a 32-bit ARM ELF with a hash segment and a certificate chain.
2. **Device match:** the root certificate's sha256 must equal the `PK_HASH` the device reports in Sahara. That guarantees the boot ROM will accept it, and it's checked *before* upload, so there's no "upload failed" mystery.
3. **Known-good list:** sha256 in an allowlist of programmers we have actually flashed with: `82de7384…` (ours, used for every build so far). `04e7f2f9…` (salaman's) can be added once we've tested it, since the code is identical.
   - An unknown hash with a matching root cert gets a **warning plus a typed confirmation**, not a hard block.
   - A non-matching root cert is a hard block.
4. Show the result in the UI: "Loader: Lenovo-signed, matches this device, known-good ✓".

**Why pin it at all if it only lives in RAM?** A wrong loader can't brick the device (the worst case is that Sahara rejects it or Firehose doesn't respond, and a power cycle recovers). But all our safety, the write behaviour, payload sizes, the readback, comes from the loader. **A tested loader means tested write behaviour.** That's the reason for the known-good list.

**Decided (2026-11-29): A + B with checks 1–4**, nothing bundled. The allowlist starts with only `82de7384…`; salaman's `04e7f2f9…` is added after a read-only test on a unit. `.gitignore` blocks `*.mbn`, `*.elf` and `programmer*.bin`. If you later make the tool public, the README explains where to get the stock package (the same link the skill uses).

## 11. Update mode: newest code from GitHub → device

The goal is one button: **"Update to the newest tsv-dev"**. The tool finds the newest commit of `druby-luke/tsv-lineage` (branch `tsv-dev`), gets or builds an image set for exactly that commit, and flashes it as an **update** (boot/system/vendor, data kept). It's the web version of what `build-test.sh` does today. The build33 run took about 13 minutes end to end: 3 min incremental build, 2 min flash + readback, 4 min boot, 6 min tests.

### What exists now (2026-11-29)
- GitHub `tsv-dev` HEAD = **b32 `3f27bc3`**. The local tree (`thinksmart-release-staging/tsv-lineage`) and unit 1 are already on **b33 `8dde5d4`**, which isn't pushed. The tool has to handle "device is ahead of GitHub".
- The build host: the `tsv-builder` container on the build PC over SSH (`tools/remote.sh`, settings in `tools/local.env`). Its source tree is `android-tsv/`, the device tree `device/lenovo/thinksmart`; `resync-upstream.sh` handles manifest changes, and `apply-patches.sh` the patch queues.
- The device doesn't report its commit. It has to be matched through the fingerprint or build date.

### Flow
```
1 Check     companion server: GitHub API tsv-dev HEAD + compare(installed..HEAD) commit list
            device (ADB): ro.tsv.device_commit (new prop) | fallback ro.build.fingerprint → BUILD-INFO of local sets
2 Decide    up to date | update available (N commits, listed) | device ahead of GitHub (no downgrade without typed confirm)
3 Images    a) local flash/flash-images-* with that DEVICE-COMMIT → use it
            b) otherwise build on the build host (job, see below)
4 Gate      build-test on the test unit (unit 1) must give VERIFY OK + 21/21 + PASS/known-WARN
            before another unit gets it (setting; bypass = typed confirm, shown as "untested")
5 Flash     the update set only: adb → lk2nd → EDL → system, vendor, boot → readback VERIFY OK → reset
6 After     boot_completed → post-update checks → KS restored → Shizuku restarted → report
```

### The build job (companion server → build host, over the existing SSH settings)
1. `git -C device/lenovo/thinksmart fetch origin tsv-dev`, then check out the exact SHA from step 1 (not a moving branch name). The build tree's `origin` must be `druby-luke/tsv-lineage`; checked first.
2. **Choose the sync level from the diff** between the tree's current SHA and the target:
   - `manifests/locked.xml` changed → `resync-upstream.sh` (long, could be an hour; the UI says so);
   - `patches/` changed → reset the patched projects + `apply-patches.sh`;
   - otherwise → nothing.
3. `m bootimage recoveryimage systemimage vendorimage` → `make-flash-images.sh <tag> update` → rsync to `flash/` → `sha256sum -c`.
4. Tag name: `gh-<shortsha>`, or the `bNN` from the commit subject if there is one (`b32: …` → `build32`).

This is a **job** with streamed progress (server-sent events): the current stage, the last log lines, elapsed time, and the ETA from previous runs. It keeps running when the tab closes; reopening the page reattaches. The device doesn't need to be connected while it builds. When it's done, a system notification says "build32 ready, connect a ThinkSmart".

Build failure → a card with the failing stage, the last 30 log lines and the log path on the build host. Nothing gets flashed.

### Supporting changes outside the tool
- **`ro.tsv.device_commit`** in tsv-dev `device.mk`, set at build time to the device-tree SHA, label `build_prop` (as `ro.kiosk_satellite.legacy_renderer` is). Then "what's installed" is exact. Until then the fallback is the fingerprint plus a `BUILD-INFO` file.
- **`BUILD-INFO`** from `make-flash-images.sh`: full SHA, `ro.build.fingerprint`, `ro.build.date.utc`, the manifest hash.
- A reminder in the tool when local `tsv-dev` is ahead of GitHub ("b33 is local only, push first?"). The tool never pushes by itself.

### After the update (KS + Shizuku)
- Updates keep userdata, so KS, its permissions and device owner stay. The tool still **verifies** them: the same checks as setup, and it only re-applies what's missing.
- **Shizuku stops on every reboot**, including the one after the flash. Update mode restarts it automatically and checks that KS sees it again.
- The animation scales are kept (they live in settings); this is verified.

### Several units
- A **units registry** (`units.json`, local): serial → name, backup path, last installed commit, role (`test` / `normal`).
- "Update all": one unit after another. It always starts with the test unit; the others are enabled once it passes the gate. Each unit gets its own report.
- During EDL only one unit may be connected. The UI asks "connect unit 2 now" and checks the serial before writing.

### Rollback
- The previous set stays in `flash/`. If the new build doesn't boot (no `boot_completed` within 6 min) or the gate fails: **"Flash previous build"** (update set, the same readback), offered on the error card.
- The worst case stays the native EDL path + backup, as in §7.

### UI
- A home card: "**Installed** b31 `9399ad6` → **Available** b32 `3f27bc3`", with the commit list (subject, date, link), a size estimate and an ETA.
- One primary button: "Build & update" or "Update" (when a set already exists).
- A job timeline: Fetch → Sync → Build → Images → Test unit → Flash → Verify → Boot → KS/Shizuku. Same styling as the wizard stepper, live log drawer, notifications.

## 12. Installable desktop app (rpm, deb, AppImage, exe)

Yes. It's a natural fit, because the tool is already "a React app + a local helper". The desktop app is the **same React app and the same `flows/`**, with the companion server replaced by the Electron main process.

### Why Electron (and not Tauri)
| | Electron | Tauri |
|---|---|---|
| Browser engine | Bundled Chromium, so the **same WebUSB behaviour** we test in Chromium | System WebView: WebKitGTK on Linux and WKWebView on macOS have **no WebUSB**, so everything USB would need a Rust rewrite |
| Code reuse | ~100 %: the React app plus `usb/`, `edl/`, `adb/`, `flows/` as is | The UI only; the transport and protocols in Rust |
| Size | ~100 MB installer | ~10 MB |
| Verdict | **Chosen** | Not worth a second protocol implementation |

### Architecture: two "hosts", one app
```
React app + flows/ + edl/ + adb/ + fastboot/          (identical in both)
        │  Host interface: images, backups, loader, APK fetch, build jobs, units, reports
        ├─ BrowserHost  → HTTP/SSE to the companion server   (pnpm start, development + power use)
        └─ ElectronHost → IPC to the Electron main process   (installed app)
        │  Transport interface
        ├─ WebUSB (browser)
        └─ node-usb (Electron): libusb, with the same WebUSB-shaped API (`usb` npm has a WebUSB-compatible class)
```
Why node-usb in the app instead of Electron's own WebUSB:
- it can **detach a kernel driver** that grabbed the interface (qcserial on 9008), which WebUSB can't;
- there's no device chooser on every re-enumeration (EDL → reset → ADB → lk2nd → EDL), only an internal filter on the pinned IDs;
- it's the same libusb that bkerler/edl uses today.

The Electron main process also does the GitHub/APK downloads directly, so there's no CORS issue and no proxy. It runs the SSH build jobs too, and they keep running in the tray when the window is closed.

Electron security: `contextIsolation` on, `nodeIntegration` off, a narrow preload API (no raw fs or shell, only the Host functions), a strict CSP, an allowlist of network hosts (api.github.com, the release CDN, your build host), and USB access only for the pinned IDs:
- `05c6:9008` (EDL);
- `18d1:d00d` (lk2nd fastboot);
- the LOS 24 ADB ID.

### Packages (electron-builder)
| Format | Platform | Notes |
|---|---|---|
| **.rpm** | Fedora (you) | `%post` installs `/usr/lib/udev/rules.d/60-thinksmart-flashtool.rules` (`TAG+="uaccess"` for the three IDs, like your existing `51-edl.rules`) + `udevadm control --reload && udevadm trigger` |
| **.deb** | Debian/Ubuntu/Raspberry Pi OS (x64/arm64) | The same udev rule in `postinst` |
| **AppImage** | Any Linux | No install step. On first run it detects the missing udev rule and offers to install it via `pkexec` (one password prompt) |
| **.exe** (NSIS installer) | Windows 10/11 | The installer (admin) installs the **WinUSB driver** for `05c6:9008`, `18d1:d00d` and the ADB interface through bundled libwdi (`wdi-simple`), so there's no Zadig step for the user. Optionally a portable .exe |
| ~~Flatpak / Snap~~ | | Skipped: the USB sandbox and udev rules make them painful for a flasher |

The installers **never contain the Firehose programmer** (§10: it's loaded from disk or from the stock zip on first use, then remembered). Also not included: Lenovo firmware, KS or Shizuku APKs (downloaded and hash-checked at runtime), and image sets (from `flash/`, or from GitHub Releases).

### What changes for people other than you
The installed app will run on PCs without your build PC, so:
- **Update mode gets two sources:**
  - **"Release" (default for everyone):** the newest GitHub Release of `druby-luke/thinksmart-view-lineageos24` (needs `publish-release.sh` from §5, so that becomes required for the app).
  - **"Build from tsv-dev" (developer setting):** the §11 build job over SSH, only visible when a build host is configured.
- **Settings screen:**
  - paths (`flash/`, `backups/`, the loader);
  - the build host (SSH host, key, root, the same fields as `tools/local.env`; it can import that file);
  - the units registry;
  - notifications.
- **First-run wizard:**
  - USB permissions (udev/WinUSB) status;
  - choose or download the stock package for the loader;
  - choose a backup folder.

### App updates
- `electron-updater` against the GitHub Releases of the flash tool repo: the AppImage and exe update themselves; rpm/deb show "new version available" with a download link (or a dnf/apt repo later).
- **An app update never starts while a flash or backup is running.**

### Code signing
- **Linux:** SHA256SUMS in the release; GPG signing of the rpm/deb is optional later.
- **Windows:** unsigned (decided). There's a SmartScreen warning on first run; SHA256SUMS are in the release.

### CI
GitHub Actions matrix on each tag of the flash tool repo:
- `ubuntu-latest` → AppImage + deb (x64, arm64);
- `fedora` container → rpm;
- `windows-latest` → exe.

Every build runs the unit tests (sparse, hashing, the loader checks) and the simulator e2e suite (Playwright drives the Electron app against the fake device). Artefacts plus SHA256SUMS go to a draft release; you publish by hand after a real-unit test.

### Decisions (user, 2026-11-29)
1. **Targets: rpm, deb, AppImage, exe.** No macOS (no .dmg, no notarisation, no macOS CI runner).
2. **Unsigned.** Windows shows a SmartScreen warning on first run. The README and the release notes explain "More info → Run anyway", and SHA256SUMS sit in every release so people can check the download. Linux packages: SHA256SUMS too, with GPG signing of the rpm/deb optional later.
3. **Browser mode stays** (`pnpm start` + the companion server) next to the desktop app, from the same code. CI builds and tests both.
