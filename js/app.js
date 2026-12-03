import { ModbusMaster, EXCEPTION_TEXT } from './modbus.js';
import { WebUsbSerial, WebSerialPort, USB_FILTERS, hasWebUsb, hasWebSerial, isAndroid } from './serial.js';
import {
  DeltaDrive, BAUDS, FORMATS, DEFAULT_SKIP, pname, parsePname, commLabel, makeBackup, parseImport, BUNDLE_FORMAT,
} from './delta.js';
import { listBackups, putBackup, deleteBackup, loadSettings, saveSettings, requestPersist } from './storage.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const S = loadSettings();
const save = () => saveSettings(S);

let transport = null, master = null, drive = null, ident = null, busy = false, usbDevice = null;

// ---------------- logging / ui helpers ----------------
function log(msg) {
  const t = new Date().toLocaleTimeString('hu-HU');
  const el = $('log');
  el.textContent = `${t}  ${msg}\n` + el.textContent.slice(0, 20000);
}
let toastTimer;
function toast(msg, ms = 3500) {
  const el = $('toast'); el.textContent = msg; el.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}
function setConn(state, title, sub) {
  $('connDot').className = 'dot ' + state;
  $('connTitle').textContent = title;
  $('connSub').textContent = sub || '';
}
function refreshButtons() {
  $('btnBackup').disabled = !drive?.comm || busy;
  $('btnConnect').disabled = busy;
  $('btnRedetect').disabled = busy;
  document.querySelectorAll('[data-needs-drive]').forEach((b) => (b.disabled = !drive?.comm || busy));
  $('btnConnect').textContent = transport ? 'Adapter leválasztása' : 'Csatlakozás';
  $('btnRedetect').classList.toggle('hidden', !transport);
}
function progress(title) {
  $('progressCard').classList.remove('hidden');
  $('progTitle').textContent = title;
  $('progBar').style.width = '0%';
  $('progText').textContent = '';
  return (i, n, text) => {
    $('progBar').style.width = `${n ? Math.min(100, (100 * i) / n) : 0}%`;
    $('progText').textContent = text || '';
  };
}
function progressDone() { $('progressCard').classList.add('hidden'); }

let wakeLock = null;
async function runBusy(title, fn) {
  if (busy) return;
  busy = true; refreshButtons();
  if (drive) drive.cancelFlag = false;
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
  const p = progress(title);
  try { return await fn(p); }
  catch (e) {
    if (e.cancelled) { toast('Megszakítva'); log('Megszakítva'); }
    else { log('HIBA: ' + e.message); showError(e.message); }
  } finally {
    busy = false; progressDone(); refreshButtons();
    try { await wakeLock?.release(); } catch {} wakeLock = null;
  }
}
function showError(msg) {
  openModal('Hiba', `<div class="err-box">${esc(msg)}</div>`, [{ label: 'OK', primary: true }]);
}

// ---------------- modal ----------------
function openModal(title, html, buttons = []) {
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = html;
  const foot = $('modalFoot'); foot.innerHTML = '';
  return new Promise((resolve) => {
    const close = (v) => { $('modal').classList.add('hidden'); resolve(v); };
    $('modalClose').onclick = () => close(null);
    for (const b of buttons) {
      const el = document.createElement('button');
      el.className = 'btn' + (b.primary ? ' primary' : '') + (b.danger ? ' danger' : '');
      el.textContent = b.label;
      el.onclick = async () => { if (b.onClick) { const r = await b.onClick(); if (r === false) return; } close(b.value ?? b.label); };
      foot.appendChild(el);
    }
    $('modal').classList.remove('hidden');
  });
}
const confirmDlg = (title, html, ok = 'Igen', danger = false) =>
  openModal(title, html, [{ label: 'Mégse', value: false }, { label: ok, primary: !danger, danger, value: true }]).then((v) => v === true);

// ---------------- connection ----------------
const DEFAULT_COMM = { ...FORMATS[0], baudRate: 9600, unit: 1 };

async function openTransport(t) {
  const c = S.lastComm || DEFAULT_COMM;
  await t.open({ baudRate: c.baudRate, dataBits: c.dataBits, parity: c.parity, stopBits: c.stopBits });
  transport = t;
  master = new ModbusMaster(t);
  drive = new DeltaDrive(master, t);
  t.onError = (e) => { log('USB hiba: ' + e.message); disconnect(true); };
  setConn('busy', t.label, 'Adapter csatlakoztatva – hajtás keresése…');
  log('Adapter: ' + t.label);
  refreshButtons();
}

async function connectUsb(device) {
  usbDevice = device;
  await openTransport(new WebUsbSerial(device));
}

async function userConnect() {
  if (transport) { await disconnect(); return; }
  try {
    if (hasWebUsb() && (isAndroid() || !hasWebSerial())) {
      const dev = await navigator.usb.requestDevice({ filters: USB_FILTERS });
      await connectUsb(dev);
    } else if (hasWebSerial()) {
      const port = await navigator.serial.requestPort();
      await openTransport(new WebSerialPort(port));
    } else return;
  } catch (e) {
    if (e.name === 'NotFoundError') return; // user closed chooser
    log('Csatlakozási hiba: ' + e.message);
    showError(usbHelp(e));
    return;
  }
  await findDrive();
}

function usbHelp(e) {
  let m = 'Nem sikerült megnyitni az adaptert: ' + e.message;
  if (/claim|Unable|busy|Access denied/i.test(e.message))
    m += '\n\nValószínűleg más alkalmazás vagy rendszer-driver használja. Zárja be a többi USB-soros appot, húzza ki és dugja vissza az adaptert. Asztali gépen használja a Web Serial módot (Chrome/Edge).';
  return m;
}

async function disconnect(silent) {
  try { await transport?.close(); } catch {}
  transport = master = drive = ident = null; usbDevice = null;
  $('driveInfo').classList.add('hidden');
  setConn('off', 'Nincs adapter csatlakoztatva', 'Dugja be az USB-RS485 adaptert, majd érintse meg a Csatlakozás gombot.');
  if (!silent) log('Leválasztva');
  refreshButtons();
}

async function findDrive(opts = {}) {
  if (!drive) return;
  await runBusy('Hajtás keresése…', async (p) => {
    setConn('busy', transport.label, 'Hajtás keresése (sebesség / formátum / cím)…');
    const units = opts.units || [...new Set([S.lastComm?.unit || 1, 1])];
    const found = await drive.autodetect({
      preferred: [opts.preferred, S.lastComm, DEFAULT_COMM].filter(Boolean),
      units, bauds: opts.bauds, formats: opts.formats,
      onProgress: (i, n, c) => p(i, n, commLabel(c)),
    });
    if (!found) {
      setConn('err', transport.label, 'Nem válaszol hajtás. Ellenőrizze a bekötést (A/B, GND), a hajtás tápját, vagy futtasson mélykeresést a beállításokban.');
      log('Hajtás nem található');
      return;
    }
    S.lastComm = found; save();
    log('Hajtás megtalálva: ' + commLabel(found));
    await loadIdentity();
  });
}

async function loadIdentity() {
  ident = await drive.readIdentity();
  setConn('on', 'Hajtás csatlakoztatva', commLabel(drive.comm));
  const d = $('driveInfo');
  d.innerHTML = `
    <dt>Típuskód (00.00)</dt><dd>${esc(ident.identity ?? '–')}</dd>
    <dt>Névl. áram (00.01)</dt><dd>${esc(ident.ratedCurrent ?? '–')}</dd>
    <dt>Szoftver (00.06)</dt><dd>${esc(ident.firmware ?? '–')}</dd>
    <dt>Állapot</dt><dd>${ident.running ? '<span style="color:var(--warn)">JÁR / nem áll</span>' : 'Áll'}${ident.paramReset === 1 ? ' · írásvédett (00.02=1)' : ''}</dd>`;
  d.classList.remove('hidden');
  log(`Azonosító: típuskód ${ident.identity}, áram ${ident.ratedCurrent}, szoftver ${ident.firmware}`);
}

// auto-connect: previously permitted devices
async function autoConnect() {
  try {
    if (hasWebUsb() && (isAndroid() || !hasWebSerial())) {
      const devs = await navigator.usb.getDevices();
      if (devs.length && !transport) { await connectUsb(devs[0]); await findDrive(); }
    } else if (hasWebSerial()) {
      const ports = await navigator.serial.getPorts();
      if (ports.length && !transport) { await openTransport(new WebSerialPort(ports[0])); await findDrive(); }
    }
  } catch (e) { log('Automatikus csatlakozás sikertelen: ' + e.message); }
}

// ---------------- backup ----------------
function skipSet() {
  const list = S.skip ?? DEFAULT_SKIP;
  return new Set(list.map(parsePname).filter((x) => x != null));
}

async function doBackup() {
  const name = $('inpName').value.trim();
  S.lastName = name; save();
  await runBusy('Paraméterek olvasása…', async (p) => {
    if (!ident) await loadIdentity();
    const mapKey = ident.key;
    const known = !S.fullScan ? S.addrMaps[mapKey] : null;
    log(known ? `Ismert paraméterlista (${known.length} db) olvasása…` : 'Teljes paraméter-letapogatás…');
    const t0 = performance.now();
    const r = await drive.readAll({ knownAddrs: known, onProgress: (i, n, a) => p(i, n, a != null ? `Pr. ${pname(a)}` : '') });
    if (!r.params.length) throw new Error('Egyetlen paramétert sem sikerült kiolvasni.');
    if (r.scanned) { S.addrMaps[mapKey] = r.params.map((x) => x.a).concat(r.errors.map((x) => x.a)).sort((a, b) => a - b); save(); }
    const date = new Date();
    const autoName = `${name || 'VFD ' + (ident.identity ?? '')} · ${date.toLocaleDateString('hu-HU')} ${date.toLocaleTimeString('hu-HU', { hour: '2-digit', minute: '2-digit' })}`;
    const b = makeBackup({ name: autoName, identity: ident, comm: drive.comm, params: r.params, errors: r.errors });
    b.label = name;
    await putBackup(b);
    log(`Mentve: ${b.params.length} paraméter, ${((performance.now() - t0) / 1000).toFixed(1)} s${r.errors.length ? `, ${r.errors.length} nem olvasható` : ''}`);
    if (S.autoDownload) downloadJson([b], fileName(b));
    toast(`Mentve: ${b.params.length} paraméter`);
    await renderList();
  });
}

// ---------------- restore ----------------
async function startRestore(b) {
  if (!drive?.comm) return toast('Előbb csatlakozzon a hajtáshoz');
  let diff;
  const skip = skipSet();
  await runBusy('Összehasonlítás a hajtással…', async (p) => {
    await loadIdentity();
    diff = await drive.diff(b, { skip, onProgress: (i, n, a) => p(i, n, `Pr. ${pname(a)}`) });
  });
  if (!diff) return;
  const toWrite = diff.filter((d) => !d.skipped && !d.missing);
  const missing = diff.filter((d) => d.missing);
  const skippedDiff = diff.filter((d) => d.skipped && !d.missing);
  const commAddrs = new Set([0x0900, 0x0901, 0x0904]);
  const commDiff = toWrite.filter((d) => commAddrs.has(d.a));
  const warnings = [];
  if (b.device?.identity != null && ident.identity != null && b.device.identity !== ident.identity)
    warnings.push(`Eltérő típuskód! Mentés: ${b.device.identity}, hajtás: ${ident.identity}. Más teljesítményű / típusú hajtásra töltene vissza.`);
  if (b.device?.firmware != null && ident.firmware != null && b.device.firmware !== ident.firmware)
    warnings.push(`Eltérő szoftververzió (mentés: ${b.device.firmware}, hajtás: ${ident.firmware}). Általában nem gond, de ellenőrizze az eredményt.`);
  if (ident.running) warnings.push('A hajtás nem áll! Állítsa le a visszatöltés előtt.');
  if (missing.length) warnings.push(`${missing.length} paraméter a hajtásban nem létezik / nem olvasható (kihagyva).`);

  if (!toWrite.length) {
    await openModal('Nincs eltérés', `<div class="ok-box">A hajtás paraméterei megegyeznek a mentéssel (${b.params.length} paraméter).</div>${skippedDiff.length ? `<p class="small muted">Eltér, de védett (nem írandó): ${skippedDiff.map((d) => pname(d.a)).join(', ')}</p>` : ''}`, [{ label: 'OK', primary: true }]);
    return;
  }
  const rows = toWrite.map((d) => `<tr><td class="mono">${pname(d.a)}${commAddrs.has(d.a) ? '<span class="tag w">komm.</span>' : ''}</td><td class="num">${d.have ?? '–'}</td><td class="num"><b>${d.want}</b></td></tr>`).join('');
  const html = `
    <p><b>${esc(b.name)}</b></p>
    ${warnings.map((w) => `<div class="warn">${esc(w)}</div>`).join('')}
    <p>${toWrite.length} paraméter eltér és visszaíródik. A hajtás álljon!</p>
    <label class="check"><input type="checkbox" id="chkComm" ${S.includeComm ? 'checked' : ''} ${commDiff.length ? '' : 'disabled'}>
      <span>Kommunikációs beállítások (09.00 cím, 09.01 sebesség, 09.04 formátum) visszaírása is${commDiff.length ? ` – ${commDiff.length} eltér` : ' – nincs eltérés'}<br><span class="small muted">A végén íródnak, utána az app automatikusan újra megkeresi a hajtást.</span></span></label>
    ${ident.paramReset === 1 ? '<label class="check"><input type="checkbox" id="chkUnlock" checked><span>A hajtás írásvédett (00.02 = 1). Feloldás az írás idejére.</span></label>' : ''}
    <details><summary>Eltérések (${toWrite.length})</summary>
      <table><thead><tr><th>Param.</th><th class="num">Hajtásban</th><th class="num">Mentésben</th></tr></thead><tbody>${rows}</tbody></table>
    </details>
    ${skippedDiff.length ? `<p class="small muted">Eltér, de védett paraméter, nem íródik: ${skippedDiff.map((d) => pname(d.a)).join(', ')}</p>` : ''}`;
  let includeComm = S.includeComm, unlock = ident.paramReset === 1;
  const ok = await openModal('Visszatöltés', html, [
    { label: 'Mégse', value: false },
    { label: `Visszaírás (${toWrite.length})`, primary: true, value: true, onClick: () => {
      includeComm = !!$('chkComm')?.checked; unlock = !!$('chkUnlock')?.checked;
      if (commDiff.length) { S.includeComm = includeComm; save(); }
    } },
  ]);
  if (ok !== true) return;

  await runBusy('Visszatöltés…', async (p) => {
    const rep = await drive.restore(b, {
      skip, includeComm, unlock, log,
      onProgress: (phase, i, n, a, round) => p(i, n, `${round}. kör · ${phase === 'read' ? 'olvasás' : 'írás'} · Pr. ${pname(a)}`),
    });
    S.lastComm = drive.comm; save();
    // final verification
    p(0, 1, 'Ellenőrzés…');
    const remaining = (await drive.diff(b, { skip, onProgress: (i, n, a) => p(i, n, `Ellenőrzés · Pr. ${pname(a)}`) }))
      .filter((d) => !d.skipped && !d.missing && (includeComm || !commAddrs.has(d.a)));
    log(`Visszatöltés kész: ${rep.written.length} írás, ${rep.rounds} kör, ${rep.failed.length} hiba, maradék eltérés: ${remaining.length}`);
    await loadIdentity();
    const failRows = rep.failed.map((f) => `<tr><td class="mono">${pname(f.a)}</td><td>${esc(EXCEPTION_TEXT[f.code] || f.code)}</td></tr>`).join('');
    const remRows = remaining.map((d) => `<tr><td class="mono">${pname(d.a)}</td><td class="num">${d.have ?? '–'}</td><td class="num">${d.want}</td></tr>`).join('');
    await openModal('Visszatöltés kész', `
      ${remaining.length ? `<div class="warn">${remaining.length} paraméter a végén is eltér a mentéstől.</div>` : '<div class="ok-box">Sikeres: a hajtás paraméterei megegyeznek a mentéssel.</div>'}
      <p class="small">${rep.written.length} írás · ${rep.rounds} kör${rep.comm.length ? ` · kommunikáció átállítva: ${esc(commLabel(drive.comm))}` : ''}</p>
      ${failRows ? `<details open><summary>Nem írható (${rep.failed.length})</summary><table><tbody>${failRows}</tbody></table></details>` : ''}
      ${remRows ? `<details><summary>Maradék eltérések</summary><table><thead><tr><th>Param.</th><th class="num">Hajtásban</th><th class="num">Mentésben</th></tr></thead><tbody>${remRows}</tbody></table></details>` : ''}
      <p class="small muted">Javasolt: kapcsolja ki-be a hajtást, majd az „Összehasonlítás” gombbal ellenőrizze, hogy az értékek megmaradtak.</p>`,
      [{ label: 'OK', primary: true }]);
  });
}

async function compare(b) {
  if (!drive?.comm) return toast('Előbb csatlakozzon a hajtáshoz');
  let diff;
  await runBusy('Összehasonlítás…', async (p) => {
    diff = await drive.diff(b, { onProgress: (i, n, a) => p(i, n, `Pr. ${pname(a)}`) });
  });
  if (!diff) return;
  const rows = diff.map((d) => `<tr><td class="mono">${pname(d.a)}</td><td class="num">${d.have ?? '–'}</td><td class="num">${d.want}</td></tr>`).join('');
  await openModal('Összehasonlítás', diff.length
    ? `<p>${diff.length} eltérés a(z) <b>${esc(b.name)}</b> mentéshez képest:</p><table><thead><tr><th>Param.</th><th class="num">Hajtásban</th><th class="num">Mentésben</th></tr></thead><tbody>${rows}</tbody></table>`
    : `<div class="ok-box">Nincs eltérés (${b.params.length} paraméter).</div>`, [{ label: 'OK', primary: true }]);
}

// ---------------- library ----------------
function fileName(b) {
  const base = (b.label || b.name || 'vfd').replace(/[^\p{L}\p{N}\-_. ]+/gu, '').replace(/\s+/g, '_').slice(0, 60);
  return `${base}_${b.created.slice(0, 16).replace(/[:T]/g, '-')}.json`;
}
function downloadJson(list, name) {
  const data = list.length === 1 ? list[0] : { format: BUNDLE_FORMAT, version: 1, exported: new Date().toISOString(), backups: list };
  const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
async function share(b) {
  const file = new File([JSON.stringify(b, null, 1)], fileName(b), { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: b.name }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  downloadJson([b], fileName(b));
}

async function renderList() {
  const list = await listBackups();
  $('emptyList').classList.toggle('hidden', list.length > 0);
  $('btnExportAll').disabled = !list.length;
  const el = $('list'); el.innerHTML = '';
  for (const b of list) {
    const div = document.createElement('div');
    div.className = 'item';
    const dt = new Date(b.created);
    div.innerHTML = `
      <div class="item-title">${esc(b.name)}</div>
      <div class="item-meta">${dt.toLocaleString('hu-HU')} · ${b.params.length} param. · típuskód ${esc(b.device?.identity ?? '–')} · sw ${esc(b.device?.firmware ?? '–')}</div>
      <div class="row gap">
        <button class="btn small primary" data-act="restore" data-needs-drive>⬆ Visszatöltés</button>
        <button class="btn small" data-act="compare" data-needs-drive>Összehasonlítás</button>
        <button class="btn small" data-act="share">Megosztás</button>
        <button class="btn small" data-act="view">Részletek</button>
        <button class="btn small danger" data-act="delete">Törlés</button>
      </div>`;
    div.querySelectorAll('button').forEach((btn) => (btn.onclick = () => itemAction(btn.dataset.act, b)));
    el.appendChild(div);
  }
  refreshButtons();
}

async function itemAction(act, b) {
  if (act === 'restore') return startRestore(b);
  if (act === 'compare') return compare(b);
  if (act === 'share') return share(b);
  if (act === 'delete') {
    if (await confirmDlg('Törlés', `Törli a(z) <b>${esc(b.name)}</b> mentést a telefonról?`, 'Törlés', true)) {
      await deleteBackup(b.id); await renderList(); toast('Törölve');
    }
    return;
  }
  if (act === 'view') {
    const rows = b.params.map((p) => `<tr><td class="mono">${pname(p.a)}</td><td class="num">${p.v}</td></tr>`).join('');
    const r = await openModal('Részletek', `
      <label class="field"><span class="small muted">Név</span><input type="text" id="inpRename" value="${esc(b.name)}"></label>
      <p class="small muted">Létrehozva: ${new Date(b.created).toLocaleString('hu-HU')}<br>
      Típuskód: ${esc(b.device?.identity ?? '–')} · névl. áram: ${esc(b.device?.ratedCurrent ?? '–')} · szoftver: ${esc(b.device?.firmware ?? '–')}<br>
      Kommunikáció mentéskor: ${b.comm ? esc(commLabel(b.comm)) : '–'}</p>
      <table><thead><tr><th>Paraméter</th><th class="num">Érték (nyers)</th></tr></thead><tbody>${rows}</tbody></table>`,
    [{ label: 'Bezárás', value: false }, { label: 'Mentés', primary: true, value: true }]);
    if (r === true) {
      const nn = $('inpRename').value.trim();
      if (nn && nn !== b.name) { b.name = nn; await putBackup(b); await renderList(); }
    }
  }
}

async function importFiles(files) {
  let n = 0;
  const existing = new Set((await listBackups()).map((b) => b.id));
  for (const f of files) {
    try {
      const list = parseImport(await f.text());
      for (const b of list) {
        if (!b.id) b.id = crypto.randomUUID?.() || String(Date.now() + Math.random()); // same id = same backup → overwritten, no duplicates
        b.name ??= f.name.replace(/\.json$/i, '');
        b.created ??= new Date().toISOString();
        await putBackup(b); existing.add(b.id); n++;
      }
    } catch (e) { showError(`${f.name}: ${e.message}`); }
  }
  if (n) { toast(`${n} mentés betöltve`); log(`Import: ${n} mentés`); await renderList(); }
}

// ---------------- settings ----------------
function fmtLabel(f) { return `${f.dataBits},${f.parity[0].toUpperCase()},${f.stopBits} ${f.mode.toUpperCase()}`; }
async function openSettings() {
  const c = drive?.comm || S.lastComm || DEFAULT_COMM;
  const fi = Math.max(0, FORMATS.findIndex((f) => f.mode === c.mode && f.dataBits === c.dataBits && f.parity === c.parity && f.stopBits === c.stopBits));
  const html = `
    <h3>Kommunikáció kézzel</h3>
    <p class="small muted">Normál esetben nem kell: az app automatikusan megkeresi a hajtást. Gyári Delta beállítás: 9600, 7,N,2 ASCII, cím 1.</p>
    <div class="grid2">
      <label class="field"><span class="small muted">Sebesség</span><select id="sBaud">${BAUDS.map((b) => `<option ${b === c.baudRate ? 'selected' : ''}>${b}</option>`).join('')}</select></label>
      <label class="field"><span class="small muted">Cím (09.00)</span><input id="sUnit" type="number" min="1" max="254" value="${c.unit}"></label>
    </div>
    <label class="field" style="margin-top:8px"><span class="small muted">Formátum (09.04)</span><select id="sFmt">${FORMATS.map((f, i) => `<option value="${i}" ${i === fi ? 'selected' : ''}>${fmtLabel(f)}</option>`).join('')}</select></label>
    <div class="row gap" style="margin-top:10px">
      <button class="btn small" id="sTry" data-needs-transport>Kapcsolódás ezekkel</button>
      <button class="btn small" id="sDeep" data-needs-transport>Mélykeresés (minden cím 1–254)</button>
    </div>
    <h3>Mentés</h3>
    <label class="check"><input type="checkbox" id="sAuto" ${S.autoDownload ? 'checked' : ''}><span>Mentéskor fájl automatikus letöltése is (Letöltések mappa)</span></label>
    <label class="check"><input type="checkbox" id="sFull" ${S.fullScan ? 'checked' : ''}><span>Mindig teljes letapogatás (lassabb; ismeretlen típusnál / szoftverfrissítés után ajánlott)</span></label>
    <h3>Visszatöltés</h3>
    <label class="field"><span class="small muted">Soha nem írt (védett) paraméterek, vesszővel</span>
      <input type="text" id="sSkip" value="${esc((S.skip ?? DEFAULT_SKIP).join(', '))}"></label>
    <p class="small muted">Alapértelmezés: ${DEFAULT_SKIP.join(', ')} (típuskód, névleges áram, gyári reset, szoftververzió, jelszó). A 00.02-t soha ne vegye ki – 9/10 érték gyári alaphelyzetbe állít!</p>
    <p class="small muted">Böngésző: WebUSB ${hasWebUsb() ? '✔' : '✘'} · Web Serial ${hasWebSerial() ? '✔' : '✘'}</p>`;
  const getComm = () => ({ ...FORMATS[+$('sFmt').value], baudRate: +$('sBaud').value, unit: Math.min(254, Math.max(1, +$('sUnit').value || 1)) });
  const p = openModal('Beállítások', html, [{ label: 'Kész', primary: true, value: true, onClick: () => {
    S.autoDownload = $('sAuto').checked; S.fullScan = $('sFull').checked;
    const sk = $('sSkip').value.split(/[,;\s]+/).filter(Boolean).map(parsePname).filter((x) => x != null).map(pname);
    S.skip = sk; if (!S.skip.includes('00.02')) S.skip.push('00.02');
    save();
  } }]);
  document.querySelectorAll('[data-needs-transport]').forEach((b) => (b.disabled = !transport));
  $('sTry').onclick = async () => { const cm = getComm(); $('modal').classList.add('hidden'); await findDrive({ preferred: cm, units: [cm.unit], bauds: [cm.baudRate], formats: [FORMATS[+$('sFmt').value]] }); };
  $('sDeep').onclick = async () => {
    const units = Array.from({ length: 254 }, (_, i) => i + 1);
    $('modal').classList.add('hidden');
    // common settings only, otherwise it would take hours
    await findDrive({ units, bauds: [+$('sBaud').value], formats: [FORMATS[+$('sFmt').value]] });
  };
  await p;
}

// ---------------- init ----------------
function init() {
  $('inpName').value = S.lastName || '';
  $('btnConnect').onclick = userConnect;
  $('btnRedetect').onclick = () => findDrive();
  $('btnBackup').onclick = doBackup;
  $('btnImport').onclick = () => $('fileImport').click();
  $('fileImport').onchange = (e) => { importFiles([...e.target.files]); e.target.value = ''; };
  $('btnExportAll').onclick = async () => { const l = await listBackups(); if (l.length) downloadJson(l, `delta_vfd_mentesek_${new Date().toISOString().slice(0, 10)}.json`); };
  $('btnCancel').onclick = () => drive?.cancel();
  $('btnSettings').onclick = openSettings;

  if (!hasWebUsb() && !hasWebSerial()) {
    const w = $('unsupported');
    w.textContent = 'Ez a böngésző nem támogatja az USB eléréshez szükséges WebUSB / Web Serial funkciót. Androidon használja a Chrome-ot (vagy Edge/Samsung Internet helyett Chrome-ot), asztali gépen Chrome-ot vagy Edge-et. Az oldalt HTTPS-en kell megnyitni.';
    w.classList.remove('hidden');
    $('btnConnect').disabled = true;
  }
  if (hasWebUsb()) {
    navigator.usb.addEventListener('connect', async (e) => {
      if (transport) return;
      log('USB eszköz csatlakoztatva');
      if (isAndroid() || !hasWebSerial()) { try { await connectUsb(e.device); await findDrive(); } catch (err) { log(err.message); } }
    });
    navigator.usb.addEventListener('disconnect', (e) => {
      if (usbDevice && e.device === usbDevice) { log('USB adapter kihúzva'); disconnect(true); }
    });
  }
  if (hasWebSerial() && !(isAndroid() && hasWebUsb())) {
    navigator.serial.addEventListener('connect', async (e) => {
      if (transport) return;
      try { await openTransport(new WebSerialPort(e.target)); await findDrive(); } catch (err) { log(err.message); }
    });
    navigator.serial.addEventListener('disconnect', () => { if (transport instanceof WebSerialPort) disconnect(true); });
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  requestPersist();
  renderList();
  refreshButtons();
  autoConnect();

  // launched from "open with" / file handler (installed PWA)
  if ('launchQueue' in window) {
    window.launchQueue.setConsumer(async (params) => {
      if (params.files?.length) importFiles(await Promise.all(params.files.map((h) => h.getFile())));
    });
  }
}
init();
