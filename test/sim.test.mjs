// Node test: simulated Delta VFD-EL-W on a fake serial line.
// Run: node test/sim.test.mjs
import assert from 'node:assert/strict';
import { ModbusMaster, encodeRtu, encodeAscii, decodeRtu, decodeAscii, crc16 } from '../js/modbus.js';
import { DeltaDrive, makeBackup, parseImport, DEFAULT_SKIP, parsePname, pname } from '../js/delta.js';
import { ch341Divisor, ftdiDivisor } from '../js/serial.js';

import { SimDrive, FakeTransport } from './simdrive.mjs';

globalThis.performance ??= { now: () => Date.now() };

async function run() {
  // divisor sanity (known-good values from Linux drivers)
  assert.equal(ch341Divisor(9600), 0xb202);
  assert.equal(ftdiDivisor(9600).value, 0x4138);
  assert.equal(ftdiDivisor(19200).value, 0x809c);
  assert.equal(ftdiDivisor(38400).value, 0xc04e);
  // manual example RTU frame "01 03 21 02 00 02 6F F7"
  const ex = encodeRtu(1, [0x03, 0x21, 0x02, 0x00, 0x02]);
  assert.deepEqual([...ex.slice(-2)], [0x6f, 0xf7]);
  assert.equal(parsePname('09.04'), 0x0904); assert.equal(pname(0x010a), '01.10');

  for (const echo of [false, true]) {
    // ---- source drive: non-default settings to exercise autodetect ----
    const src = new SimDrive({ unit: 3, baud: 19200, fmt: { mode: 'rtu', dataBits: 8, parity: 'none', stopBits: 1 }, echo });
    src.regs.set(0x0901, 2); src.regs.set(0x0904, 6);
    const t1 = new FakeTransport(src);
    const m1 = new ModbusMaster(t1); m1.gap = 1;
    const d1 = new DeltaDrive(m1, t1);
    const found = await d1.autodetect({ units: [1, 3] });
    assert.ok(found, 'autodetect'); assert.equal(found.unit, 3); assert.equal(found.baudRate, 19200);
    const id = await d1.readIdentity();
    assert.equal(id.identity, 11);
    const r = await d1.readAll({});
    assert.equal(r.params.length, src.regs.size, 'all params read incl. after reserved gap');
    const bk = makeBackup({ name: 't', identity: id, comm: found, params: r.params, errors: r.errors });
    const [bk2] = parseImport(JSON.stringify(bk));

    // fast path with known addresses
    const r2 = await d1.readAll({ knownAddrs: r.params.map((p) => p.a) });
    assert.equal(r2.params.length, r.params.length);

    // ---- target drive: factory defaults, read-only mode, different values ----
    const dst = new SimDrive({ echo });
    for (const k of dst.regs.keys()) if (k !== 0x0000 && k !== 0x0900 && k !== 0x0901 && k !== 0x0904) dst.regs.set(k, 0);
    dst.regs.set(0x0100, 5000); dst.regs.set(0x0002, 1);
    const t2 = new FakeTransport(dst);
    const m2 = new ModbusMaster(t2); m2.gap = 1;
    const d2 = new DeltaDrive(m2, t2);
    assert.ok(await d2.autodetect({ preferred: [found] }));
    assert.equal(d2.comm.mode, 'ascii');
    // make 01.01 depend on 01.00 ordering problem: want 01.01 > current max
    bk2.params.find((p) => p.a === 0x0101).v = 5500; bk2.params.find((p) => p.a === 0x0100).v = 6000;
    const skip = new Set(DEFAULT_SKIP.map(parsePname));
    dst.status = 3;
    await assert.rejects(d2.restore(bk2, { skip }), /jár/);
    dst.status = 0;
    console.log("restore start", echo); const rep = await d2.restore(bk2, { skip, unlock: true, includeComm: true, log: () => {} });
    assert.equal(rep.failed.length, 0, JSON.stringify(rep.failed));
    assert.equal(dst.unit, 3); assert.equal(dst.baud, 19200); assert.equal(dst.fmt.mode, 'rtu');
    assert.equal(d2.comm.unit, 3); assert.equal(d2.comm.baudRate, 19200);
    const diff = await d2.diff(bk2, { skip });
    const real = diff.filter((x) => !x.skipped);
    assert.equal(real.length, 0, 'no differences after restore: ' + JSON.stringify(real.map((x) => pname(x.a))));
    console.log(`ok (echo=${echo}): ${r.params.length} params, written ${rep.written.length}, rounds ${rep.rounds}, comm ${rep.comm.map(pname)}`);
  }
}
run().then(() => console.log('ALL TESTS PASSED'), (e) => { console.error(e); process.exit(1); });
