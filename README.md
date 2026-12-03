# Delta VFD Konfig – parameter backup / restore from a phone

An installable web app (PWA) for backing up and restoring the parameters of Delta variable frequency drives
using an **Android phone + USB-OTG + USB-RS485 adapter**, straight from Chrome. No native app required.

**Live app:** https://martonmiklos.github.io/delta_vfd_audit/

Primary target: **VFD-EL-W** (e.g. VFD040EL43W-1). Other Delta series (VFD-EL, ME300, MS300, C200, …) should work
too, because the parameter list is discovered from the drive itself rather than taken from a hard-coded table.

The user interface is in Hungarian.

## How it works
- **USB access:** on Android, Chrome reaches the adapter through **WebUSB**; the USB-serial drivers are implemented
  in JavaScript (`js/serial.js`): CH340/CH341, FTDI, CP210x, PL2303, CDC-ACM (CH9102, CH343, …).
  On desktop Chrome/Edge the Web Serial API is used instead.
- **Auto-detection:** first tries the last working settings and the Delta factory default (9600 baud, 7,N,2 ASCII,
  address 1), then every baud rate × frame format combination (ASCII and RTU).
  Baud rates tried, in order: 9600, 19200, 38400, 4800, 57600, 115200. The settings found are remembered.
- **Backup:** parameter Pr.GG.nn is holding register `0xGGnn`. The first backup scans groups 00–14 (the EL-W only
  allows reading one parameter per request). The discovered address list is cached per identity code + firmware
  version, so later backups are faster. Backups are stored on the phone (IndexedDB), and by default a `.json` file
  is also downloaded to the Downloads folder.
- **Restore:** refuses to write while the drive is running, compares the backup with the drive and **writes only the
  values that differ**. It writes in up to three passes (e.g. when a value is rejected at first because of the
  max. frequency) and verifies by reading everything back at the end. It warns on identity code mismatch and offers
  to unlock a write-protected drive (00.02 = 1). Communication settings (09.00 / 09.01 / 09.04) are written last,
  after which the drive is located again automatically.
- **Never written** (configurable in settings): 00.00 identity code, 00.01 rated current, **00.02 parameter reset**
  (9/10 = factory reset!), 00.06–00.07 versions, 00.08–00.09 password.
- **Files:** one backup = one `.json` file. Backups can be imported from files (several at once), shared via the
  Android share sheet (e-mail, Drive, messengers, …), and all of them can be exported into a single bundle file.

## Usage (on site)
1. Wiring: RS485 **A(+) → drive RS485 +**, **B(−) → RS485 −**, plus GND/SG if available. On the VFD-EL-W this is
   the RJ45 socket.
2. Plug the adapter into the phone via OTG and open the app in Chrome (or from the installed icon).
3. First time only: tap **Csatlakozás** (Connect) and pick the adapter (permission prompt). Afterwards this is
   automatic: the app connects when the adapter is plugged in and searches for the drive.
4. Tap **Konfig mentése** (Save config), optionally entering a name first. Takes about 10–30 s.
5. To restore: in the list tap **Visszatöltés** (Restore) → review the differences → **Visszaírás** (Write).
6. Recommended afterwards: power-cycle the drive, then run **Összehasonlítás** (Compare).

## Deployment
WebUSB only works over **HTTPS**, so the folder has to be served from a static host such as GitHub Pages
(this repo: Settings → Pages → branch `main`, folder `/`), Netlify, Cloudflare Pages or any HTTPS web server.
There is no build step. After opening it on the phone, use Chrome's menu → **Install app / Add to Home screen**;
it then works offline as well. The `test/` folder does not need to be deployed.
After changing any file, bump `VERSION` in `sw.js` so installed clients pick up the update.

## Tests
- `node test/sim.test.mjs` – Modbus RTU/ASCII, auto-detection, full backup/restore against a simulated EL-W drive
  (with and without RS485 echo, write protection, parameter dependencies, communication settings change).
- `test/ui.html` – end-to-end browser test with a simulated CH340 adapter (open it from an HTTP server).

## Known limitations / to do
- **Not yet tested on real hardware.** The protocol follows the VFD-EL-W manual; the USB drivers follow the logic of
  the Linux kernel drivers. Do the first real test on a non-critical drive.
- The manual does not state whether parameters written over Modbus are stored in non-volatile memory, hence the
  power-cycle + compare recommendation above.
- Values are stored raw (e.g. 60.00 Hz = 6000); there are no parameter names.
- If the drive is password protected, writes fail – unlock it on the keypad first.
- If WebUSB does not work on a particular phone, the code can be wrapped into a native Android app
  (Capacitor / TWA) without changes.
