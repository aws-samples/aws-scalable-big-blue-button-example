// The zip reader of test/build.test.ts and test/scaler/bundle.test.ts.
// regression: F9 (PE2), the eks scaler fails every step on Lambda: platform eks has no SetDesiredCapacityCommand2
import assert from 'node:assert/strict';
import zlib from 'node:zlib';

/** The entries of a zip, read back from its central directory and inflated. */
export function unzip(buf: Buffer): Record<string, { data: Buffer; mode: number; date: number }> {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const out: Record<string, { data: Buffer; mode: number; date: number }> = {};
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(at), 0x02014b50);
    const nameLength = buf.readUInt16LE(at + 28);
    const name = buf.subarray(at + 46, at + 46 + nameLength).toString();
    const local = buf.readUInt32LE(at + 42);
    const size = buf.readUInt32LE(at + 20);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = zlib.inflateRawSync(buf.subarray(start, start + size));
    assert.equal(zlib.crc32(data), buf.readUInt32LE(at + 16), `crc of ${name}`);
    out[name] = { data, mode: buf.readUInt32LE(at + 38) >>> 16, date: buf.readUInt16LE(at + 14) };
    at += 46 + nameLength;
  }
  return out;
}
