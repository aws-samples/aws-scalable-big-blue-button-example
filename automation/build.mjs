// Builds what the CDK app and the Terraform version both deploy, without Docker:
//   dist/automation.zip          the Lambda code: index.js (esbuild bundle of src/index.ts with the pinned AWS SDK
//                                clients) and index.js.LEGAL.txt (the licence comments of the bundled packages)
//   dist/greenlight-setup.json   entryPoint, command and variable names of the Greenlight setup task (src/greenlight-command.ts)
//   dist/environment.json        the environment variables of the scaler, probe, retention, recording files, recording
//                                hand-off and hand-off files functions,
//                                with their meaning
//                                (src/handlers/*.ts): the whole configuration contract of both, for CDK and Terraform;
//                                and under dbUsers the properties of the db-users helper (src/db-users.ts), which has
//                                no environment: what the custom resource (CDK) or the invocation input (Terraform) holds;
//                                under generationGuard the same for the generation-guard helper (src/generation-guard.ts);
//                                under k8sApply the same for the k8s-apply helper (src/k8s-apply.ts, platform eks);
//                                under scalerEks, kube and generationGuardEks those of platform eks (landing E07);
//                                under defaultPresentation the pinned default.pdf the default-presentation helper
//                                fetches at deploy time (src/default-presentation.ts) and the hosts check;
//                                under scalerProbeCalls the probe calls the scaler has in flight at most (hosts asked
//                                at once, calls per host), against which both layers check the probe's concurrency
// The zip is byte-for-byte reproducible (fixed order, times and modes), so both layers can compare it by hash.
//
//   node build.mjs [<out dir>]      default: dist

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { DB_USERS_PROPERTIES } from './src/db-users.ts';
import { DEFAULT_PRESENTATION } from './src/default-presentation.ts';
import { GENERATION_GUARD_EKS_PROPERTIES, GENERATION_GUARD_PROPERTIES } from './src/generation-guard.ts';
import { SCALER_EKS_ENV } from './src/handlers/scaler-eks.ts';
import { KUBE_ENV } from './src/kube.ts';
import { K8S_APPLY_PROPERTIES } from './src/k8s-apply.ts';
import { QUIET_API_LOG, SETUP_COMMAND, SETUP_ENV } from './src/greenlight-command.ts';
import { PROBE_ENV } from './src/handlers/probe.ts';
import { RECORDING_FILES_ENV } from './src/handlers/recording-files.ts';
import { RETENTION_ENV } from './src/handlers/retention.ts';
import { HANDOFF_FILES_ENV, RECORDING_HANDOFF_ENV } from './src/recording-handoff.ts';
import { PROBE_HOST_CALLS, PROBE_PARALLEL, SCALER_ENV } from './src/handlers/scaler.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

/** A zip of `files` (name -> content), deflated, with the DOS time 1980-01-01 00:00 and mode 0644 for every entry. */
export function zip(files) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const data = zlib.deflateRawSync(content, { level: 9 });
    const fileName = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(content);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4); // version needed
    head.writeUInt16LE(0x0800, 6); // UTF-8 names
    head.writeUInt16LE(8, 8); // deflate
    head.writeUInt16LE(0, 10); // time 00:00
    head.writeUInt16LE(0x21, 12); // date 1980-01-01
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt32LE(content.length, 22);
    head.writeUInt16LE(fileName.length, 26);
    head.writeUInt16LE(0, 28);
    local.push(head, fileName, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, so that the mode below counts
    head.copy(entry, 6, 4, 30); // version needed .. name length
    entry.writeUInt16LE(0, 30); // extra
    entry.writeUInt16LE(0, 32); // comment
    entry.writeUInt16LE(0, 34); // disk
    entry.writeUInt16LE(0, 36); // internal attributes
    entry.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, fileName);
    offset += head.length + fileName.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

async function main(out) {
  const bundle = await build({
    entryPoints: [path.join(here, 'src', 'index.ts')],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    outfile: 'index.js',
    write: false,
    minifyWhitespace: true,
    minifySyntax: true,
    legalComments: 'external',
    logLevel: 'warning',
  });
  const files = Object.fromEntries(bundle.outputFiles.map((f) => [path.basename(f.path), Buffer.from(f.contents)]));
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'automation.zip'), zip(files));
  fs.writeFileSync(path.join(out, 'greenlight-setup.json'), `${JSON.stringify({ ...SETUP_COMMAND, variables: SETUP_ENV, quietApiLog: QUIET_API_LOG }, null, 2)}\n`);
  fs.writeFileSync(path.join(out, 'environment.json'), `${JSON.stringify({ scaler: SCALER_ENV, probe: PROBE_ENV, retention: RETENTION_ENV, recordingFiles: RECORDING_FILES_ENV, recordingHandoff: RECORDING_HANDOFF_ENV, handoffFiles: HANDOFF_FILES_ENV, dbUsers: DB_USERS_PROPERTIES, generationGuard: GENERATION_GUARD_PROPERTIES, k8sApply: K8S_APPLY_PROPERTIES, scalerEks: SCALER_EKS_ENV, kube: KUBE_ENV, generationGuardEks: GENERATION_GUARD_EKS_PROPERTIES, defaultPresentation: DEFAULT_PRESENTATION, scalerProbeCalls: { hostsAtOnce: PROBE_PARALLEL, callsPerHost: PROBE_HOST_CALLS } }, null, 2)}\n`);
  console.log(`automation: ${out}/automation.zip (${Object.keys(files).sort().join(', ')}), ${out}/greenlight-setup.json, ${out}/environment.json`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(path.resolve(process.argv[2] ?? path.join(here, 'dist')));
}
