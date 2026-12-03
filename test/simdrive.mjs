// Simulated Delta VFD-EL-W slave + fake transport (used by node and browser tests)
import { encodeRtu, encodeAscii, decodeAscii, crc16 } from '../js/modbus.js';
// ---------- simulated drive ----------
export class SimDrive {
  constructor({ unit = 1, baud = 9600, fmt = { mode: 'ascii', dataBits: 7, parity: 'none', stopBits: 2 }, echo = false } = {}) {
    this.unit = unit; this.baud = baud; this.fmt = fmt; this.echo = echo;
    this.regs = new Map();
    const groups = { 0: 15, 1: 25, 2: 20, 3: 18, 4: 22, 5: 16, 6: 30, 7: 12, 8: 30, 9: 8, 10: 13 };
    for (const [g, n] of Object.entries(groups)) for (let i = 0; i < n; i++) {
      if (+g === 9 && (i === 5 || i === 6)) continue; // reserved gap
      this.regs.set((+g << 8) | i, (i * 7 + +g) % 300);
    }
    this.regs.set(0x0000, 11); this.regs.set(0x0001, 90); this.regs.set(0x0006, 104); this.regs.set(0x0002, 0);
    this.regs.set(0x0900, unit); this.regs.set(0x0901, 1); this.regs.set(0x0904, 0);
    this.regs.set(0x0100, 6000); // max freq
    this.status = 0;
    this.writes = 0;
  }
  matches(cfg) {
    return cfg.baudRate === this.baud && cfg.dataBits === this.fmt.dataBits && cfg.parity === this.fmt.parity && cfg.stopBits === this.fmt.stopBits;
  }
  handle(frame) {
    const [fc, ah, al, vh, vl] = frame.pdu;
    const a = (ah << 8) | al;
    if (frame.unit !== this.unit) return null;
    if (fc === 0x03) {
      if (a === 0x2101) return [0x03, 2, this.status >> 8, this.status & 0xff];
      const cnt = (vh << 8) | vl;
      if (cnt !== 1) return [0x83, 2];
      if (!this.regs.has(a)) return [0x83, 2];
      const v = this.regs.get(a);
      return [0x03, 2, v >> 8, v & 0xff];
    }
    if (fc === 0x06) {
      const v = (vh << 8) | vl;
      if (!this.regs.has(a) || a === 0x0000 || a === 0x0001 || a === 0x0006) return [0x86, 2];
      if (this.regs.get(0x0002) === 1 && a !== 0x0002) return [0x86, 4];
      // dependency: 01.01 must be <= 01.00
      if (a === 0x0101 && v > this.regs.get(0x0100)) return [0x86, 3];
      this.regs.set(a, v); this.writes++;
      const reply = [0x06, ah, al, vh, vl];
      this.after = () => {
        if (a === 0x0900) this.unit = v;
        if (a === 0x0904) this.fmt = v === 6 ? { mode: 'rtu', dataBits: 8, parity: 'none', stopBits: 1 } : { mode: 'ascii', dataBits: 7, parity: 'none', stopBits: 2 };
        if (a === 0x0901) this.baud = [4800, 9600, 19200, 38400][v];
      };
      return reply;
    }
    return [fc | 0x80, 1];
  }
}

export class FakeTransport {
  constructor(sim) { this.sim = sim; this.cbs = []; this.cfg = null; }
  onData(cb) { this.cbs.push(cb); }
  async configure(cfg) { this.cfg = { ...cfg }; }
  async write(bytes) {
    const sim = this.sim;
    const emit = (b, d) => setTimeout(() => this.cbs.forEach((cb) => cb(Uint8Array.from(b))), d);
    if (sim.echo) emit(bytes, 1);
    if (!sim.matches(this.cfg)) { // garbage on wrong settings sometimes
      if (Math.random() < 0.3) emit([0xff, 0x00, 0x13], 2);
      return;
    }
    const isAscii = sim.fmt.mode === 'ascii';
    // slave side: requests (03/06) are always 8 bytes in RTU
    const r = isAscii ? decodeAscii(bytes)
      : (bytes.length === 8 && crc16(bytes.slice(0, 6)) === (bytes[6] | (bytes[7] << 8)) ? { frame: { unit: bytes[0], pdu: [...bytes.slice(1, 6)] } } : {});
    if (!r.frame) return;
    // drive in ASCII mode does not understand RTU and vice versa
    if (isAscii !== (bytes[0] === 0x3a)) return;
    const resp = sim.handle(r.frame);
    if (!resp) return;
    const out = isAscii ? encodeAscii(sim.unit, resp) : encodeRtu(sim.unit, resp);
    // deliver in two chunks to exercise reassembly
    const cut = Math.max(1, out.length >> 1);
    emit(out.slice(0, cut), 3); emit(out.slice(cut), 5);
    if (sim.after) { const f = sim.after; sim.after = null; setTimeout(f, 6); }
  }
}

