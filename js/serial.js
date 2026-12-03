// Serial transports for the browser:
//  - WebUsbSerial: drives common USB-serial chips directly over WebUSB (works in Chrome on Android)
//      CH340/CH341, FTDI FT232/FT-X, Silabs CP210x, Prolific PL2303(HX), generic CDC-ACM
//  - WebSerialPort: Web Serial API (desktop Chrome/Edge, Android Chrome where supported)
// Common interface: open(cfg), configure(cfg), write(bytes), onData(cb), close(), label

export const USB_FILTERS = [
  { vendorId: 0x1a86 }, // WCH CH340/CH341/CH9102
  { vendorId: 0x0403 }, // FTDI
  { vendorId: 0x10c4 }, // Silicon Labs CP210x
  { vendorId: 0x067b }, // Prolific PL2303
  { classCode: 0x02 },  // CDC (CH9102, CH343, many others)
  { vendorId: 0x2341 }, { vendorId: 0x239a }, { vendorId: 0x2e8a }, // misc CDC
];

export function detectChip(dev) {
  const v = dev.vendorId, p = dev.productId;
  if (v === 0x1a86 && [0x7523, 0x5523, 0x7522, 0x5512].includes(p)) return 'ch34x';
  if (v === 0x0403) return 'ftdi';
  if (v === 0x10c4 && [0xea60, 0xea70, 0xea71, 0xea63, 0xea80].includes(p)) return 'cp210x';
  if (v === 0x067b) return 'pl2303';
  return 'cdc'; // CH9102 (1a86:55d4), CH343, generic CDC-ACM
}

// ---------- Baud divisor helpers (exported for tests) ----------
export function ch341Divisor(baud) {
  const CLK = 48000000;
  const clkDiv = (ps, fact) => 1 << (12 - 3 * ps - fact);
  const minRate = (ps) => CLK / (clkDiv(ps, 1) * 512);
  let ps;
  for (ps = 3; ps >= 0; ps--) if (baud > minRate(ps)) break;
  if (ps < 0) throw new Error('baud too low');
  let fact = 1;
  let cd = clkDiv(ps, fact);
  let div = Math.floor(CLK / (cd * baud));
  if (div < 9 || div > 255) { div = Math.floor(div / 2); cd *= 2; fact = 0; }
  if (div < 2) throw new Error('baud too high');
  if (Math.floor(16 * CLK / (cd * div)) - 16 * baud >= 16 * baud - Math.floor(16 * CLK / (cd * (div + 1)))) div++;
  if (fact === 1 && div % 2 === 0) { div /= 2; fact = 0; }
  return ((0x100 - div) << 8) | (fact << 2) | ps;
}

export function ftdiDivisor(baud) {
  // FT232R/FT-X style (3 MHz base, 1/8 fractional)
  const eighths = Math.round((3000000 * 8) / baud);
  let int = eighths >> 3;
  const frac = eighths & 7;
  const fracCode = [0, 3, 2, 4, 1, 5, 6, 7][frac];
  if (int === 1 && frac === 0) int = 0; // 3 Mbaud special case (not used here)
  return { value: (int & 0x3fff) | ((fracCode & 3) << 14), index: fracCode >> 2 };
}

const PARITY_CODE = { none: 0, odd: 1, even: 2 };

// ---------- WebUSB serial ----------
export class WebUsbSerial {
  constructor(device) {
    this.dev = device;
    this.chip = detectChip(device);
    this.cbs = [];
    this.reading = false;
    this.label = `${device.productName || 'USB soros'} (${this.chip.toUpperCase()})`;
  }
  onData(cb) { this.cbs.push(cb); }

  async open(cfg) {
    const d = this.dev;
    if (!d.opened) await d.open();
    if (d.configuration === null) await d.selectConfiguration(1);
    // find interfaces/endpoints
    let dataIf = null, ctrlIf = null;
    for (const intf of d.configuration.interfaces) {
      const alt = intf.alternates[0];
      const hasBulkIn = alt.endpoints.some((e) => e.type === 'bulk' && e.direction === 'in');
      const hasBulkOut = alt.endpoints.some((e) => e.type === 'bulk' && e.direction === 'out');
      if (alt.interfaceClass === 0x02 && ctrlIf === null) ctrlIf = intf.interfaceNumber;
      if (hasBulkIn && hasBulkOut && dataIf === null) dataIf = intf;
    }
    if (!dataIf) throw new Error('Nem található adat interfész az USB eszközön');
    this.ifNum = dataIf.interfaceNumber;
    this.ctrlIfNum = ctrlIf ?? this.ifNum;
    const alt = dataIf.alternates[0];
    const epIn = alt.endpoints.find((e) => e.type === 'bulk' && e.direction === 'in');
    const epOut = alt.endpoints.find((e) => e.type === 'bulk' && e.direction === 'out');
    this.epIn = epIn.endpointNumber; this.epOut = epOut.endpointNumber;
    this.inPacket = epIn.packetSize || 64;
    if (ctrlIf !== null && ctrlIf !== this.ifNum) {
      try { await d.claimInterface(ctrlIf); } catch (e) { /* some phones: ok without */ }
    }
    await d.claimInterface(this.ifNum);
    await this._init();
    await this.configure(cfg);
    this._startReading();
  }

  _out(request, value, index, data, type = 'vendor', recipient = 'device') {
    return this.dev.controlTransferOut({ requestType: type, recipient, request, value, index }, data);
  }
  _in(request, value, index, length, type = 'vendor', recipient = 'device') {
    return this.dev.controlTransferIn({ requestType: type, recipient, request, value, index }, length);
  }

  async _init() {
    switch (this.chip) {
      case 'ch34x': {
        const r = await this._in(0x5f, 0, 0, 2);
        this.chVersion = r.data && r.data.byteLength ? r.data.getUint8(0) : 0x30;
        await this._out(0xa1, 0, 0);
        break;
      }
      case 'ftdi':
        await this._out(0x00, 0, this._ftdiPort()); // reset
        await this._out(0x02, 0, this._ftdiPort()); // no flow control
        await this._out(0x09, 2, this._ftdiPort()); // latency timer 2 ms
        break;
      case 'cp210x':
        await this._out(0x00, 0x0001, this.ifNum, undefined, 'vendor', 'interface'); // IFC_ENABLE
        break;
      case 'pl2303': {
        const vi = (v, i) => this._in(0x01, v, i, 1);
        const vo = (v, i) => this._out(0x01, v, i);
        await vi(0x8484, 0); await vo(0x0404, 0); await vi(0x8484, 0); await vi(0x8383, 0);
        await vi(0x8484, 0); await vo(0x0404, 1); await vi(0x8484, 0); await vi(0x8383, 0);
        await vo(0, 1); await vo(1, 0); await vo(2, 0x44);
        break;
      }
      default: break;
    }
  }

  _ftdiPort() {
    // multi-port chips: interface index + 1; single port: 0 (also accepted as 1)
    return this.dev.configuration.interfaces.length > 1 ? this.ifNum + 1 : 0;
  }

  async configure({ baudRate, dataBits = 8, parity = 'none', stopBits = 1 }) {
    this.cfg = { baudRate, dataBits, parity, stopBits };
    const pc = PARITY_CODE[parity];
    switch (this.chip) {
      case 'ch34x': {
        let lcr = 0xc0 | (dataBits - 5);
        if (pc) lcr |= 0x08 | (parity === 'even' ? 0x10 : 0);
        if (stopBits === 2) lcr |= 0x04;
        let val = ch341Divisor(baudRate);
        if (this.chVersion > 0x27) val |= 0x80;
        await this._out(0x9a, 0x1312, val);
        await this._out(0x9a, 0x2518, lcr);
        await this._out(0xa4, ~(0x20 | 0x40) & 0xff, 0); // DTR+RTS on
        break;
      }
      case 'ftdi': {
        const { value, index } = ftdiDivisor(baudRate);
        const port = this._ftdiPort();
        await this._out(0x03, value, port ? (index << 8) | port : index);
        await this._out(0x04, dataBits | (pc << 8) | ((stopBits === 2 ? 2 : 0) << 11), port);
        await this._out(0x01, 0x0303, port); // DTR+RTS
        break;
      }
      case 'cp210x': {
        const b = new ArrayBuffer(4); new DataView(b).setUint32(0, baudRate, true);
        await this._out(0x1e, 0, this.ifNum, b, 'vendor', 'interface');
        await this._out(0x03, (stopBits === 2 ? 2 : 0) | (pc << 4) | (dataBits << 8), this.ifNum, undefined, 'vendor', 'interface');
        await this._out(0x07, 0x0303, this.ifNum, undefined, 'vendor', 'interface');
        break;
      }
      default: { // CDC-ACM and PL2303 use the CDC line coding request
        const b = new ArrayBuffer(7); const v = new DataView(b);
        v.setUint32(0, baudRate, true);
        v.setUint8(4, stopBits === 2 ? 2 : 0);
        v.setUint8(5, pc);
        v.setUint8(6, dataBits);
        const idx = this.chip === 'pl2303' ? 0 : this.ctrlIfNum;
        await this._out(0x20, 0, idx, b, 'class', 'interface');
        try { await this._out(0x22, 0x03, idx, undefined, 'class', 'interface'); } catch { /* optional */ }
      }
    }
  }

  async _startReading() {
    this.reading = true;
    const size = this.inPacket * 4;
    while (this.reading) {
      let r;
      try {
        r = await this.dev.transferIn(this.epIn, size);
      } catch (e) {
        if (this.reading) { this.reading = false; this.onError?.(e); }
        return;
      }
      if (r.status === 'stall') { try { await this.dev.clearHalt('in', this.epIn); } catch {} continue; }
      if (!r.data || !r.data.byteLength) continue;
      let bytes = new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
      if (this.chip === 'ftdi') {
        // each max-packet chunk starts with 2 modem-status bytes
        const out = [];
        for (let i = 0; i < bytes.length; i += this.inPacket) {
          const chunk = bytes.subarray(i + 2, Math.min(i + this.inPacket, bytes.length));
          for (const c of chunk) out.push(c);
        }
        bytes = Uint8Array.from(out);
        if (!bytes.length) continue;
      } else {
        bytes = bytes.slice();
      }
      for (const cb of this.cbs) cb(bytes);
    }
  }

  async write(bytes) {
    await this.dev.transferOut(this.epOut, bytes);
  }

  async close() {
    this.reading = false;
    try { await this.dev.releaseInterface(this.ifNum); } catch {}
    try { await this.dev.close(); } catch {}
  }
}

// ---------- Web Serial ----------
export class WebSerialPort {
  constructor(port) {
    this.port = port;
    this.cbs = [];
    const i = port.getInfo ? port.getInfo() : {};
    this.label = i.usbVendorId ? `Soros port ${i.usbVendorId.toString(16)}:${(i.usbProductId || 0).toString(16)}` : 'Soros port';
  }
  onData(cb) { this.cbs.push(cb); }
  async open(cfg) { await this._open(cfg); }
  async _open({ baudRate, dataBits = 8, parity = 'none', stopBits = 1 }) {
    this.cfg = { baudRate, dataBits, parity, stopBits };
    await this.port.open({ baudRate, dataBits, parity, stopBits, bufferSize: 4096 });
    this.writer = this.port.writable.getWriter();
    this._loop();
  }
  async _loop() {
    this.closing = false;
    while (this.port.readable && !this.closing) {
      this.reader = this.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          if (value) for (const cb of this.cbs) cb(value);
        }
      } catch (e) {
        // framing/parity errors are non-fatal; the stream is recreated
      } finally {
        try { this.reader.releaseLock(); } catch {}
      }
    }
    this.loopDone?.();
  }
  async configure(cfg) {
    const c = this.cfg;
    if (c && c.baudRate === cfg.baudRate && c.dataBits === cfg.dataBits && c.parity === cfg.parity && c.stopBits === cfg.stopBits) return;
    await this.close(true);
    await this._open(cfg);
  }
  async write(bytes) { await this.writer.write(bytes); }
  async close() {
    this.closing = true;
    const done = new Promise((r) => (this.loopDone = r));
    try { await this.reader?.cancel(); } catch {}
    await Promise.race([done, new Promise((r) => setTimeout(r, 300))]);
    try { this.writer?.releaseLock(); } catch {}
    try { await this.port.close(); } catch {}
  }
}

export const isAndroid = () => /Android/i.test(navigator.userAgent);
export const hasWebUsb = () => 'usb' in navigator;
export const hasWebSerial = () => 'serial' in navigator;
