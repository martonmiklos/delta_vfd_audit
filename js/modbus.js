// Modbus RTU / ASCII framing + master (transport-agnostic).
// A transport must provide: write(Uint8Array) -> Promise, onData(cb) registration,
// and configure({baudRate, dataBits, parity, stopBits}) -> Promise.

export class ModbusError extends Error {
  constructor(message, code = null) {
    super(message);
    this.code = code; // Modbus exception code (1..4, ...) or null for timeouts/framing
  }
}
export class TimeoutError extends ModbusError {
  constructor(msg = 'Nincs válasz (timeout)') { super(msg, null); this.timeout = true; }
}

export function crc16(bytes) {
  let crc = 0xffff;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
  }
  return crc;
}

export function lrc(bytes) {
  let s = 0;
  for (const b of bytes) s = (s + b) & 0xff;
  return (-s) & 0xff;
}

const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, '0');

// ---- PDU builders -----------------------------------------------------------
export function pduRead(addr, count = 1) {
  return [0x03, addr >> 8, addr & 0xff, count >> 8, count & 0xff];
}
export function pduWrite(addr, value) {
  value &= 0xffff;
  return [0x06, addr >> 8, addr & 0xff, value >> 8, value & 0xff];
}

// ---- Encoders ---------------------------------------------------------------
export function encodeRtu(unit, pdu) {
  const body = [unit, ...pdu];
  const c = crc16(body);
  return Uint8Array.from([...body, c & 0xff, c >> 8]);
}
export function encodeAscii(unit, pdu) {
  const body = [unit, ...pdu];
  const s = ':' + body.map(hex2).join('') + hex2(lrc(body)) + '\r\n';
  return new TextEncoder().encode(s);
}

// ---- Decoders (incremental) -------------------------------------------------
// Each returns {frame: {unit, pdu:[...]}, consumed} or {need:true} or {skip:n}

// Expected RTU PDU length given the first bytes (after unit id).
function rtuFrameLen(buf, i) {
  if (buf.length < i + 2) return -1;
  const fc = buf[i + 1];
  if (fc & 0x80) return 5;
  if (fc === 0x03 || fc === 0x04) {
    if (buf.length < i + 3) return -1;
    return 5 + buf[i + 2];
  }
  if (fc === 0x06 || fc === 0x10 || fc === 0x05) return 8;
  if (fc === 0x08) return 8;
  return 0; // unknown
}

export function decodeRtu(buf, expectUnit) {
  // find a valid frame anywhere in buf (resync on garbage / echo)
  for (let i = 0; i < buf.length; i++) {
    if (expectUnit != null && buf[i] !== expectUnit) continue;
    const len = rtuFrameLen(buf, i);
    if (len <= 0 || buf.length < i + len) continue; // incomplete or unknown: try later offsets
    const frame = buf.slice(i, i + len);
    const c = crc16(frame.slice(0, len - 2));
    if ((c & 0xff) === frame[len - 2] && c >> 8 === frame[len - 1]) {
      return { frame: { unit: frame[0], pdu: Array.from(frame.slice(1, len - 2)) }, consumed: i + len, start: i };
    }
  }
  return { need: true };
}

export function decodeAscii(buf) {
  // 7-bit data: mask high bit (parity junk on some chips)
  let start = -1;
  for (let i = 0; i < buf.length; i++) {
    const ch = buf[i] & 0x7f;
    if (ch === 0x3a) start = i;
    else if (ch === 0x0a && start >= 0) {
      let s = '';
      for (let j = start + 1; j < i; j++) s += String.fromCharCode(buf[j] & 0x7f);
      s = s.replace(/\r$/, '');
      if (!/^([0-9A-Fa-f]{2})+$/.test(s) || s.length < 6) { start = -1; continue; }
      const bytes = [];
      for (let k = 0; k < s.length; k += 2) bytes.push(parseInt(s.substr(k, 2), 16));
      const body = bytes.slice(0, -1);
      if (lrc(body) !== bytes[bytes.length - 1]) { start = -1; continue; }
      return { frame: { unit: body[0], pdu: body.slice(1) }, consumed: i + 1, start };
    }
  }
  return { need: true };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const EXCEPTION_TEXT = {
  1: 'Érvénytelen funkciókód',
  2: 'Érvénytelen regisztercím (nem létező paraméter)',
  3: 'Érvénytelen érték (tartományon kívül / nem írható)',
  4: 'Eszközhiba / művelet most nem engedélyezett',
  10: 'Kommunikációs időtúllépés',
};

// ---- Master -----------------------------------------------------------------
export class ModbusMaster {
  constructor(transport) {
    this.t = transport;
    this.buf = new Uint8Array(0);
    this.mode = 'rtu'; // 'rtu' | 'ascii'
    this.unit = 1;
    this.timeout = 500;
    this.retries = 2;
    this.gap = 12; // ms silent interval (manual: >10 ms)
    this.lastTx = 0;
    this.waiter = null;
    this.busy = Promise.resolve();
    this.stats = { tx: 0, rx: 0, timeouts: 0 };
    transport.onData((chunk) => this._onData(chunk));
  }

  _onData(chunk) {
    const n = new Uint8Array(this.buf.length + chunk.length);
    n.set(this.buf); n.set(chunk, this.buf.length);
    this.buf = n.length > 4096 ? n.slice(-1024) : n;
    if (this.waiter) this.waiter();
  }

  // Serialize transactions.
  _lock(fn) {
    const p = this.busy.then(fn, fn);
    this.busy = p.catch(() => {});
    return p;
  }

  async _transactOnce(pdu, timeout, expectReply = true) {
    const req = this.mode === 'ascii' ? encodeAscii(this.unit, pdu) : encodeRtu(this.unit, pdu);
    const wait = this.gap - (performance.now() - this.lastTx);
    if (wait > 0) await sleep(wait);
    this.buf = new Uint8Array(0);
    await this.t.write(req);
    this.stats.tx++;
    if (!expectReply) { this.lastTx = performance.now(); return null; }
    const deadline = performance.now() + timeout;
    try {
      for (;;) {
        // strip local echo (some RS485 adapters echo their own TX)
        // (for 06 the genuine reply is identical to the request, so only strip if more follows)
        if ((pdu[0] !== 0x06 ? this.buf.length >= req.length : this.buf.length > req.length) && req.every((b, i) => (this.buf[i] & (this.mode === 'ascii' ? 0x7f : 0xff)) === b)) {
          this.buf = this.buf.slice(req.length);
        }
        const r = this.mode === 'ascii' ? decodeAscii(this.buf) : decodeRtu(this.buf, this.unit);
        if (r.frame) {
          // ignore the echoed request if it decodes as a valid frame
          const same = r.frame.unit === this.unit && r.frame.pdu.length === pdu.length && r.frame.pdu.every((b, i) => b === pdu[i]);
          if (same && pdu[0] !== 0x06) { this.buf = this.buf.slice(r.consumed); continue; }
          if (same && pdu[0] === 0x06) {
            // for 06 the normal reply equals the request; if more data follows it was an echo
            const rest = this.buf.slice(r.consumed);
            if (rest.length > 0) { this.buf = rest; continue; }
            // wait briefly for a possible real reply after echo
            const more = await this._waitData(Math.min(60, deadline - performance.now()));
            if (more && this.buf.length > r.consumed) { this.buf = this.buf.slice(r.consumed); continue; }
          }
          if (r.frame.unit !== this.unit) { this.buf = this.buf.slice(r.consumed); continue; }
          this.stats.rx++;
          return r.frame.pdu;
        }
        const left = deadline - performance.now();
        if (left <= 0) throw new TimeoutError();
        await this._waitData(left);
      }
    } finally {
      this.lastTx = performance.now();
    }
  }

  _waitData(ms) {
    return new Promise((resolve) => {
      const len = this.buf.length;
      const to = setTimeout(() => { this.waiter = null; resolve(false); }, Math.max(1, ms));
      this.waiter = () => { if (this.buf.length !== len) { clearTimeout(to); this.waiter = null; resolve(true); } };
    });
  }

  transact(pdu, { timeout = this.timeout, retries = this.retries } = {}) {
    return this._lock(async () => {
      let lastErr;
      for (let a = 0; a <= retries; a++) {
        try {
          const resp = await this._transactOnce(pdu, timeout);
          if (resp[0] === (pdu[0] | 0x80)) {
            const code = resp[1];
            throw new ModbusError(`Modbus kivétel ${code}: ${EXCEPTION_TEXT[code] || ''}`, code);
          }
          if (resp[0] !== pdu[0]) throw new ModbusError('Váratlan válasz funkciókód');
          return resp;
        } catch (e) {
          lastErr = e;
          if (e.code != null) throw e; // real exception reply → no retry
          if (e.timeout) this.stats.timeouts++;
          await sleep(30);
        }
      }
      throw lastErr;
    });
  }

  async readRegs(addr, count = 1, opts) {
    const r = await this.transact(pduRead(addr, count), opts);
    const n = r[1] / 2;
    if (n !== count) throw new ModbusError('Hibás válaszhossz');
    const out = [];
    for (let i = 0; i < n; i++) out.push((r[2 + i * 2] << 8) | r[3 + i * 2]);
    return out;
  }
  async readReg(addr, opts) { return (await this.readRegs(addr, 1, opts))[0]; }

  async writeReg(addr, value, opts) {
    const r = await this.transact(pduWrite(addr, value), opts);
    const a = (r[1] << 8) | r[2];
    if (a !== addr) throw new ModbusError('Írás visszaigazolás eltér');
    return (r[3] << 8) | r[4];
  }

  // Fire a write that may legitimately get no answer (e.g. after changing comm settings).
  writeRegNoWait(addr, value, waitMs = 300) {
    return this._lock(async () => {
      try { return await this._transactOnce(pduWrite(addr, value), waitMs); } catch { return null; }
    });
  }
}
