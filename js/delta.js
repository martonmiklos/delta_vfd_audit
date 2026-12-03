// Delta VFD (EL-W, EL, ME300, MS300, ... ) parameter backup / restore over Modbus.
// Parameter Pr.GG.nn lives at holding register (GG << 8) | nn.  Only 03H (one register at a
// time is the safe common denominator) and 06H are used.

import { ModbusError } from './modbus.js';

export const BAUDS = [9600, 19200, 38400, 4800, 57600, 115200];
export const FORMATS = [
  { mode: 'ascii', dataBits: 7, parity: 'none', stopBits: 2 }, // Delta factory default (09.04 = 0)
  { mode: 'rtu', dataBits: 8, parity: 'none', stopBits: 1 },
  { mode: 'rtu', dataBits: 8, parity: 'none', stopBits: 2 },
  { mode: 'rtu', dataBits: 8, parity: 'even', stopBits: 1 },
  { mode: 'rtu', dataBits: 8, parity: 'odd', stopBits: 1 },
  { mode: 'ascii', dataBits: 7, parity: 'even', stopBits: 1 },
  { mode: 'ascii', dataBits: 7, parity: 'odd', stopBits: 1 },
  { mode: 'rtu', dataBits: 8, parity: 'even', stopBits: 2 },
  { mode: 'rtu', dataBits: 8, parity: 'odd', stopBits: 2 },
  { mode: 'ascii', dataBits: 7, parity: 'none', stopBits: 1 },
  { mode: 'ascii', dataBits: 7, parity: 'even', stopBits: 2 },
  { mode: 'ascii', dataBits: 7, parity: 'odd', stopBits: 2 },
  { mode: 'ascii', dataBits: 8, parity: 'none', stopBits: 1 },
];

export const REG_STATUS = 0x2101;
export const REG_ERROR = 0x2100;
export const ADDR_COMM_ADDRESS = 0x0900;
export const ADDR_COMM_BAUD = 0x0901;
export const ADDR_COMM_PROTO = 0x0904;
export const ADDR_PARAM_RESET = 0x0002;

// Never written on restore by default: identity, rated current, reset(!), versions, passwords.
export const DEFAULT_SKIP = ['00.00', '00.01', '00.02', '00.06', '00.07', '00.08', '00.09'];

export const pname = (a) => `${String(a >> 8).padStart(2, '0')}.${String(a & 0xff).padStart(2, '0')}`;
export function parsePname(s) {
  const m = /^\s*(\d{1,2})[.\-](\d{1,2})\s*$/.exec(s);
  return m ? (parseInt(m[1], 10) << 8) | parseInt(m[2], 10) : null;
}
export const commLabel = (c) =>
  `${c.baudRate} ${c.dataBits},${c.parity[0].toUpperCase()},${c.stopBits} ${c.mode.toUpperCase()} · cím ${c.unit}`;

export class Cancelled extends Error { constructor() { super('Megszakítva'); this.cancelled = true; } }

export class DeltaDrive {
  constructor(master, transport) {
    this.m = master;
    this.t = transport;
    this.comm = null;
    this.cancelFlag = false;
  }
  cancel() { this.cancelFlag = true; }
  _check() { if (this.cancelFlag) { this.cancelFlag = false; throw new Cancelled(); } }

  async applyComm(c) {
    await this.t.configure({ baudRate: c.baudRate, dataBits: c.dataBits, parity: c.parity, stopBits: c.stopBits });
    this.m.mode = c.mode;
    this.m.unit = c.unit;
    this.comm = { ...c };
  }

  // Any well-formed answer (also an exception reply) proves the settings are right.
  async ping(timeout = 250, retries = 0) {
    try { await this.m.readReg(REG_STATUS, { timeout, retries }); return true; }
    catch (e) { if (e.code != null) return true; return false; }
  }

  /** Try the given candidates first, then all baud × format combos for the given unit ids. */
  async autodetect({ preferred = [], units = [1], bauds = BAUDS, formats = FORMATS, onProgress } = {}) {
    const cands = [];
    const key = (c) => `${c.baudRate}|${c.mode}|${c.dataBits}|${c.parity}|${c.stopBits}|${c.unit}`;
    const seen = new Set();
    const push = (c) => { const k = key(c); if (!seen.has(k)) { seen.add(k); cands.push(c); } };
    preferred.filter(Boolean).forEach(push);
    for (const unit of units) for (const baudRate of bauds) for (const f of formats) push({ ...f, baudRate, unit });
    let i = 0;
    for (const c of cands) {
      this._check();
      onProgress?.(++i, cands.length, c);
      await this.applyComm(c);
      if (await this.ping(c === cands[0] ? 400 : 220, c === cands[0] ? 1 : 0)) {
        if (await this.refineComm()) return this.comm;
      }
    }
    return null;
  }

  // Stability check after detection (a lucky single answer is not enough).
  async refineComm() {
    let ok = 0;
    for (let k = 0; k < 3; k++) if (await this.ping(300, 1)) ok++;
    return ok >= 2;
  }

  async readIdentity() {
    const rd = async (a) => { try { return await this.m.readReg(a); } catch { return null; } };
    const id = {
      identity: await rd(0x0000),
      ratedCurrent: await rd(0x0001),
      firmware: await rd(0x0006),
      status: await rd(REG_STATUS),
      paramReset: await rd(ADDR_PARAM_RESET),
    };
    id.running = id.status != null && (id.status & 0x3) !== 0;
    id.key = `${id.identity}/${id.firmware}`;
    return id;
  }

  async isRunning() {
    const s = await this.m.readReg(REG_STATUS);
    return (s & 0x3) !== 0; // 00b = stopped; 01b decel, 10b standby, 11b running
  }

  /** Read one parameter. Returns number, or null if the address does not exist. */
  async readParam(a) {
    try { return await this.m.readReg(a); }
    catch (e) {
      if (e.code === 2) return null;
      if (e.code != null) return { error: e.code };
      // timeout: is the drive still there?  If yes, the address just isn't answered.
      if (await this.ping(400, 2)) return null;
      throw new ModbusError('A kapcsolat megszakadt a hajtással (nincs válasz).');
    }
  }

  /**
   * Read all parameters.
   * knownAddrs: list of register addresses from an earlier full scan (fast path), or null.
   */
  async readAll({ knownAddrs = null, maxGroup = 14, maxIndex = 99, missLimit = 10, onProgress } = {}) {
    const params = [];
    const errors = [];
    if (knownAddrs && knownAddrs.length) {
      let i = 0;
      for (const a of knownAddrs) {
        this._check();
        onProgress?.(++i, knownAddrs.length, a);
        const v = await this.readParam(a);
        if (v == null) continue;
        if (typeof v === 'object') { errors.push({ a, code: v.error }); continue; }
        params.push({ a, v });
      }
      return { params, errors, scanned: false };
    }
    const total = (maxGroup + 1) * (maxIndex + 1);
    for (let g = 0; g <= maxGroup; g++) {
      let miss = 0;
      for (let n = 0; n <= maxIndex; n++) {
        this._check();
        const a = (g << 8) | n;
        onProgress?.(g * (maxIndex + 1) + n, total, a);
        const v = await this.readParam(a);
        if (v == null) { if (++miss >= missLimit) break; continue; }
        miss = 0;
        if (typeof v === 'object') { errors.push({ a, code: v.error }); continue; }
        params.push({ a, v });
      }
    }
    onProgress?.(total, total, null);
    return { params, errors, scanned: true };
  }

  /** Compare a backup with the drive. Returns [{a, want, have}] incl. unreadable (have=null). */
  async diff(backup, { onProgress, skip = new Set() } = {}) {
    const out = [];
    let i = 0;
    for (const { a, v } of backup.params) {
      this._check();
      onProgress?.(++i, backup.params.length, a);
      const have = await this.readParam(a);
      const h = typeof have === 'number' ? have : null;
      if (h !== v) out.push({ a, want: v, have: h, skipped: skip.has(a), missing: have == null });
    }
    return out;
  }

  /**
   * Write a backup to the drive.
   *  opts.skip:        Set of addresses never written
   *  opts.includeComm: also write 09.00/09.01/09.04 (as the very last step, then re-detect)
   *  opts.unlock:      drive is in read-only mode (00.02 = 1): set 00.02 = 0 first
   * Returns a report.
   */
  async restore(backup, { skip = new Set(), includeComm = true, unlock = false, onProgress, log = () => {} } = {}) {
    if (await this.isRunning()) throw new Error('A hajtás jár! Visszatöltés csak álló hajtáson lehetséges.');
    const commAddrs = [ADDR_COMM_ADDRESS, ADDR_COMM_PROTO, ADDR_COMM_BAUD];
    const want = new Map(backup.params.map((p) => [p.a, p.v]));
    const writable = (a) => !skip.has(a) && !commAddrs.includes(a);
    const report = { written: [], failed: new Map(), notExisting: [], comm: [], rounds: 0 };

    if (unlock) {
      log('Írásvédelem feloldása (00.02 = 0)');
      await this.m.writeReg(ADDR_PARAM_RESET, 0);
    }

    for (let round = 1; round <= 3; round++) {
      report.rounds = round;
      log(`${round}. kör: aktuális értékek olvasása…`);
      const todo = [];
      const addrs = [...want.keys()].filter(writable);
      let i = 0;
      for (const a of addrs) {
        this._check();
        onProgress?.('read', ++i, addrs.length, a, round);
        const have = await this.readParam(a);
        if (have == null) { if (!report.notExisting.includes(a)) report.notExisting.push(a); continue; }
        if (typeof have === 'number' && have === want.get(a)) { report.failed.delete(a); continue; }
        todo.push(a);
      }
      if (!todo.length) break;
      log(`${round}. kör: ${todo.length} eltérő paraméter írása…`);
      i = 0;
      for (const a of todo) {
        this._check();
        onProgress?.('write', ++i, todo.length, a, round);
        try {
          await this.m.writeReg(a, want.get(a));
          report.written.push(a);
          report.failed.delete(a);
        } catch (e) {
          report.failed.set(a, e.code ?? 'timeout');
          if (e.code === 2) { want.delete(a); report.notExisting.push(a); }
          if (e.code == null && !(await this.ping(500, 2))) throw e;
        }
      }
    }

    // restore 00.02 only when the original was a lock mode (never 9/10 = factory reset)
    const pr = want.get(ADDR_PARAM_RESET);
    if (unlock && (pr === 1 || pr === 8)) {
      try { await this.m.writeReg(ADDR_PARAM_RESET, pr); } catch {}
    }

    if (includeComm) {
      const tgt = {};
      for (const a of commAddrs) if (want.has(a) && !skip.has(a)) tgt[a] = want.get(a);
      for (const a of commAddrs) {
        if (tgt[a] == null) continue;
        let have = null;
        try { have = await this.m.readReg(a); } catch {}
        if (have === tgt[a]) continue;
        log(`Kommunikációs paraméter ${pname(a)}: ${have} → ${tgt[a]}`);
        await this.m.writeRegNoWait(a, tgt[a]);
        report.comm.push(a);
        if (a === ADDR_COMM_ADDRESS) this.m.unit = tgt[a];
        await new Promise((r) => setTimeout(r, 150));
        if (!(await this.ping(400, 2))) {
          log('Kommunikációs beállítás megváltozott, újrakeresés…');
          const unit = a === ADDR_COMM_ADDRESS ? tgt[a] : this.m.unit;
          const found = await this.autodetect({ preferred: [{ ...this.comm, unit }], units: [unit] });
          if (!found) throw new Error('A kommunikációs paraméterek írása után nem található a hajtás. Ellenőrizze a beállításokat.');
          log(`Új kapcsolat: ${commLabel(found)}`);
        } else {
          this.comm.unit = this.m.unit;
        }
      }
    }
    report.failed = [...report.failed.entries()].map(([a, code]) => ({ a, code }));
    return report;
  }
}

// ---------- Backup file format ----------
export const FILE_FORMAT = 'delta-vfd-backup';
export const BUNDLE_FORMAT = 'delta-vfd-backup-bundle';

export function makeBackup({ name, identity, comm, params, errors }) {
  return {
    format: FILE_FORMAT,
    version: 1,
    id: (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2)),
    name,
    created: new Date().toISOString(),
    device: {
      identity: identity?.identity ?? null,
      ratedCurrent: identity?.ratedCurrent ?? null,
      firmware: identity?.firmware ?? null,
    },
    comm: comm ? { ...comm } : null,
    params: params.map((p) => ({ p: pname(p.a), a: p.a, v: p.v })),
    unreadable: (errors || []).map((e) => ({ p: pname(e.a), a: e.a, code: e.code })),
  };
}

export function validateBackup(o) {
  if (!o || o.format !== FILE_FORMAT || !Array.isArray(o.params)) return false;
  for (const p of o.params) {
    if (typeof p.a !== 'number' && typeof p.p === 'string') p.a = parsePname(p.p);
    if (typeof p.a !== 'number' || !Number.isInteger(p.v) || p.v < 0 || p.v > 0xffff) return false;
  }
  return true;
}

/** Parse a .json file (single backup, bundle, or array) → array of backups */
export function parseImport(text) {
  const o = JSON.parse(text);
  let list;
  if (Array.isArray(o)) list = o;
  else if (o.format === BUNDLE_FORMAT) list = o.backups;
  else list = [o];
  const ok = list.filter(validateBackup);
  if (!ok.length) throw new Error('A fájl nem tartalmaz érvényes Delta konfig mentést.');
  return ok;
}
