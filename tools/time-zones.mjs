#!/usr/bin/env node
// The time zone names the CDK loader (cdk/lib/config.ts) and the scaler accept: every name for which
// new Intl.DateTimeFormat('en', { timeZone }) does not throw in this Node.js, canonical names and aliases alike
// (Europe/Kyiv and Europe/Kiev, Asia/Kolkata and Asia/Calcutta). Terraform has no time zone database, so
// terraform/modules/config/time-zones.json holds this list, and tools/config-parity.mjs fails when it differs.
//
//   node tools/time-zones.mjs           writes terraform/modules/config/time-zones.json
//   node tools/time-zones.mjs --check   exit 1 when the committed file differs from what this Node.js gives
//
// Intl.supportedValuesOf('timeZone') lists only ICU's canonical names, often the old ones. The aliases come from the
// time zone database that ships inside this Node.js binary: ICU's resource bundle zoneinfo64, array "Names" (every ID
// ICU knows), read from the ICU common data package embedded in process.execPath. Each ID is kept only when
// Intl.DateTimeFormat accepts it. Node.js compares names without regard to case (europe/kyiv works), so
// Terraform compares lower-cased. The same Node.js version (CI image and cdk/ engines: Node 24) gives the same list.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'terraform', 'modules', 'config', 'time-zones.json');

/** The rule of the CDK loader and the scaler. */
export const accepted = (timeZone) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone });
    return true;
  } catch {
    return false;
  }
};

/** The bytes of `name` (e.g. zoneinfo64.res) inside the ICU common data package ("CmnD") embedded in `binary`. */
function icuItem(binary, name) {
  const want = `icudt${process.versions.icu.split('.')[0]}l/${name}`;
  for (let at = binary.indexOf('CmnD'); at >= 0; at = binary.indexOf('CmnD', at + 1)) {
    const start = at - 12;
    if (start < 0 || binary[start + 2] !== 0xda || binary[start + 3] !== 0x27) continue;
    const toc = start + binary.readUInt16LE(start);
    const count = binary.readUInt32LE(toc);
    for (let i = 0; i < count; i++) {
      const nameAt = toc + binary.readUInt32LE(toc + 4 + 8 * i);
      if (binary.toString('latin1', nameAt, binary.indexOf(0, nameAt)) !== want) continue;
      const item = toc + binary.readUInt32LE(toc + 8 + 8 * i);
      if (binary.toString('latin1', item + 12, item + 16) !== 'ResB') throw new Error(`${want} is not a resource bundle`);
      return binary.subarray(item + binary.readUInt16LE(item));
    }
  }
  throw new Error(`${want} not found in ${process.execPath}; this reader needs an official Node.js build with full ICU`);
}

/**
 * The strings of the array `key` at the root table of an ICU resource bundle (format 2 or 3, little-endian, no pool
 * bundle). Layout after ICU's uresdata.h: root Resource, indexes, keys, 16-bit units, 32-bit resources.
 */
export function bundleStrings(b, key) {
  const indexLength = b.readUInt32LE(4) & 0xff;
  const keysTop = b.readUInt32LE(8) * 4;
  const u16 = (unit) => b.readUInt16LE(keysTop + 2 * unit);
  const keyAt = (offset) => b.toString('latin1', offset, b.indexOf(0, offset));
  const string16 = (unit) => {
    const first = u16(unit);
    if (first < 0xdc00) {
      let end = unit;
      while (u16(end) !== 0) end++;
      return b.toString('utf16le', keysTop + 2 * unit, keysTop + 2 * end);
    }
    const [length, skip] = first < 0xdfef ? [first & 0x3ff, 1] : first < 0xdfff ? [((first - 0xdfef) << 16) | u16(unit + 1), 2] : [(u16(unit + 1) << 16) | u16(unit + 2), 3];
    return b.toString('utf16le', keysTop + 2 * (unit + skip), keysTop + 2 * (unit + skip + length));
  };
  const string = (res) => {
    const type = res >>> 28;
    const offset = res & 0x0fffffff;
    if (type === 6) return string16(offset);
    if (type === 0) return offset === 0 ? '' : b.toString('utf16le', offset * 4 + 4, offset * 4 + 4 + 2 * b.readInt32LE(offset * 4));
    throw new Error(`resource type ${type} is not a string`);
  };
  const root = b.readUInt32LE(0);
  if (indexLength < 5 || (root >>> 28) !== 2) throw new Error('the root of the bundle is not a 16-bit-key table');
  const table = (root & 0x0fffffff) * 4;
  const count = b.readUInt16LE(table);
  const items = table + 2 + 2 * count + (count % 2 === 0 ? 2 : 0);
  for (let i = 0; i < count; i++) {
    if (keyAt(b.readUInt16LE(table + 2 + 2 * i)) !== key) continue;
    const res = b.readUInt32LE(items + 4 * i);
    const type = res >>> 28;
    const offset = res & 0x0fffffff;
    if (type === 9) return Array.from({ length: u16(offset) }, (_, j) => string16(u16(offset + 1 + j)));
    if (type === 8) return Array.from({ length: b.readInt32LE(offset * 4) }, (_, j) => string(b.readUInt32LE(offset * 4 + 4 + 4 * j)));
    throw new Error(`${key} is resource type ${type}, not an array`);
  }
  throw new Error(`${key} not found at the root of the bundle`);
}

/** Every name this Node.js accepts, sorted; Intl.supportedValuesOf('timeZone') included. */
export function timeZones() {
  const icu = bundleStrings(icuItem(fs.readFileSync(process.execPath), 'zoneinfo64.res'), 'Names');
  const names = [...new Set([...icu, ...Intl.supportedValuesOf('timeZone')])].filter(accepted).sort();
  const lower = new Set(names.map((n) => n.toLowerCase()));
  if (lower.size !== names.length) throw new Error('two names differ only in case');
  return names;
}

export const render = (names) => `${JSON.stringify(names, null, 2)}\n`;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const text = render(timeZones());
  if (process.argv.includes('--check')) {
    const same = fs.existsSync(FILE) && fs.readFileSync(FILE, 'utf8') === text;
    if (!same) console.log(`${path.relative(process.cwd(), FILE)} differs from the time zones of Node.js ${process.version}; write it again with: node tools/time-zones.mjs`);
    process.exitCode = same ? 0 : 1;
  } else {
    fs.writeFileSync(FILE, text);
    console.error(`${path.relative(process.cwd(), FILE)}: ${JSON.parse(text).length} names, Node.js ${process.version}, ICU ${process.versions.icu}, tz ${process.versions.tz}`);
  }
}
