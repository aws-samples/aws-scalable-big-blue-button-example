import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { buildApp } from '../lib/app';
import { CONFIG_DIR, loadConfig } from '../lib/config';
import { RECORDINGS_ENTRY_POINT } from '../lib/bbb-slot-generation';
import { configKey } from '../lib/k8s-slots';

// owner-order: 2026-12-02 ("mach EKS und Collabora fertig"; EKS landing plan, proof run PE1)
// regression: PE1e finding F8, apps-akka could not bind 0.0.0.0:8901 on an EKS Auto Mode node
// Landing F8 (stage pe1, 2026-12-05). The slot pod runs with hostNetwork, so its containers share the node's ports.
// The Auto Mode network policy agent holds 127.0.0.1:8901, apps-akka's bind on 0.0.0.0:8901 failed, its container
// stayed ready, and Hasura's auth hook and graphql-middleware's userInfo call found no listener. Offline no test knew
// the node's ports. Here every listener of the slot containers and of coturn is derived from what the stage runs (the
// synthesized ECS task definitions and Kubernetes objects, the host files they mount, and the listener defaults of the
// pinned images, each read from the image and cited) and checked three ways:
//   1. on eks, none may share a port with a socket of the measured Auto Mode node (fixtures/auto-mode-node-listeners.json)
//      in a way Linux refuses (a wildcard on either side, or the same address);
//   2. on both platforms, each address a container calls on lo is served by a listener of the container meant;
//   3. the model explains every line of the PE1e measurement that is not the node's, and names each listener the
//      measurement could not show; a setting that may open or move a listener and is not modelled fails.
// The fixture knows only what PE1e measured on one node (its limits field).

const fixture = require('./fixtures/auto-mode-node-listeners.json') as { measured: string[]; node: { listen: string; owner: string; evidence: string }[] };
type Obj = Record<string, any>;
type Proto = 'tcp' | 'udp';
interface Listener { container: string; proto: Proto; address: string; port: number; source: string }
interface Range { container: string; proto: Proto; from: number; to: number; source: string }
interface Container { env: Record<string, string>; command?: string[]; args?: string[] }
interface Pod { platform: 'ecs' | 'eks'; containers: Record<string, Container>; files: Record<string, string>; aliases: Record<string, string>; hostNetwork: boolean }

const text = (v: any): string => (typeof v === 'string' ? v : v['Fn::Join'] ? v['Fn::Join'][1].map(text).join(v['Fn::Join'][0]) : `<${Object.keys(v)[0]}>`);
const isV4 = (a: string) => /^\d+\.\d+\.\d+\.\d+$/.test(a);
const expand = (a: string) => (a === 'localhost' ? ['127.0.0.1', '::1'] : [a]);
/** Whether Linux refuses the second of two binds on the same port and protocol (wildcards on :: taken as dual-stack). */
const conflict = (a: string, b: string): boolean => expand(a).some((x) => expand(b).some((y) =>
  x === y || x === '::' || y === '::' || (x === '0.0.0.0' && isV4(y)) || (y === '0.0.0.0' && isV4(x))));
/** Whether a listener on `bound` answers a call to `target` (the same address, or a wildcard of its family). */
const serves = (bound: string, target: string): boolean => expand(bound).includes(target) || bound === '::' || (bound === '0.0.0.0' && isV4(target));
/** Whether a listener is a measured one: the model writes each address as netstat prints it (a JVM or Go wildcard as ::). */
const same = (model: string, measured: string): boolean => expand(model).includes(measured);
const parseListen = (l: string): { proto: Proto; address: string; port: number } => {
  const m = /^(tcp|udp)6? (.*):(\d+)$/.exec(l)!;
  return { proto: m[1] as Proto, address: m[2], port: Number(m[3]) };
};

/** The few keys read from a host file in YAML: `a.b` of a two-level mapping, or a top-level list. */
function yaml(content: string): { get: (key: string) => string | undefined; list: (key: string) => string[]; keys: (parent?: string) => string[] } {
  const values = new Map<string, string>();
  const lists = new Map<string, string[]>();
  const children = new Map<string, string[]>();
  let parent = '';
  for (const raw of content.split('\n')) {
    const line = raw.replace(/\s+#.*$/, '');
    if (/^\s*(#|$)/.test(line)) continue;
    const top = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    const sub = /^ {2}([A-Za-z_-]+):\s*(.*)$/.exec(line);
    const item = /^ {2}- (.*)$/.exec(line);
    if (top) { parent = top[1]; children.set('', [...(children.get('') ?? []), parent]); if (top[2]) values.set(parent, top[2]); }
    else if (sub) { children.set(parent, [...(children.get(parent) ?? []), sub[1]]); if (sub[2]) values.set(`${parent}.${sub[1]}`, sub[2]); }
    else if (item) lists.set(parent, [...(lists.get(parent) ?? []), item[1]]);
  }
  return { get: (k) => values.get(k), list: (k) => lists.get(k) ?? [], keys: (p = '') => children.get(p) ?? [] };
}
const url = (u: string): { host: string; port: number } => { const x = new URL(u); return { host: x.hostname.replace(/^\[|\]$/g, ''), port: Number(x.port) }; };

/** The host files a slot mounts (assets/bbb-host/host-files.json), by host path. */
const FILE = {
  caddy: '/etc/bbb/caddy/Caddyfile', livekit: '/etc/bbb/livekit/livekit.yaml', middleware: '/etc/bbb/graphql-middleware/bbb-graphql-middleware.yml',
  nginxConf: '/etc/bbb/nginx/no-access-log.nginx',
};

/**
 * Environment variables that set no listener, per container: any other variable fails as not modelled, so a new one is
 * looked at before it lands. Values that could still open one are parsed below (JAVA_OPTS, NODE_OPTIONS,
 * SPRING_APPLICATION_JSON).
 */
const ENV: Record<string, readonly string[]> = {
  'init-lo': [], 'wait-for-base': [], 'default-presentation': ['DEFAULT_PRESENTATION'], redis: [], postgres: ['POSTGRES_USER', 'POSTGRES_PASSWORD'],
  caddy: [], nginx: [], livekit: ['LIVEKIT_KEYS'], 'shared-notes': ['POSTGRES_PASSWORD'], 'export-annotations': ['NODE_OPTIONS'],
  recordings: ['DOMAIN', 'HANDOFF_STAGE', 'SHARED_SECRET'],
  'webrtc-recorder': ['BBBRECORDER_LIVEKIT_APIKEY', 'BBBRECORDER_LIVEKIT_HOST', 'BBBRECORDER_LOG_LEVEL', 'BBBRECORDER_LIVEKIT_APISECRET'],
  'bbb-web': ['DOMAIN', 'ENABLE_RECORDING', 'ENABLE_LEARNING_DASHBOARD', 'IGNORE_TLS_CERT_ERRORS', 'STUN_SERVER', 'TURN_HOST', 'WELCOME_MESSAGE',
    'WELCOME_FOOTER', 'DEFAULT_DIAL_ACCESS_NUMBER', 'SPRING_APPLICATION_JSON', 'COLLABORA_URL', 'SHARED_SECRET', 'TURN_SECRET'],
  'apps-akka': ['DOMAIN', 'JAVA_OPTS', 'SHARED_SECRET', 'POSTGRES_PASSWORD'],
  'graphql-server': ['POSTGRES_USER', 'POSTGRES_PASSWORD', 'HASURA_GRAPHQL_ADMIN_SECRET'],
  'graphql-middleware': [], 'graphql-actions': [], 'webrtc-sfu': ['MEDIA_SERVER_ADAPTERS', 'LIVEKIT_SECRET'], coturn: ['TURN_SECRET'],
};
/** coturn arguments that open no listener (turn-service.ts coturnArguments, COTURN_START's --external-ip). */
const COTURN_QUIET = ['--log-file', '--use-auth-secret', '--static-auth-secret', '--realm', '--fingerprint', '--no-tls', '--no-tcp-relay', '--no-multicast-peers', '--denied-peer-ip', '--external-ip'];

/** The listeners of one container: its image's defaults (cited) and what the stage's configuration changes of them. */
function listenersOf(name: string, c: Container, files: Record<string, string>): { fixed: Listener[]; ranges: Range[]; problems: string[] } {
  const fixed: Listener[] = [];
  const ranges: Range[] = [];
  const problems: string[] = [];
  const add = (proto: Proto, address: string, port: number, source: string) => fixed.push({ container: name, proto, address, port, source });
  const unmodelled = (what: string) => problems.push(`${name}: ${what} is not modelled (it may open or move a listener)`);
  for (const k of Object.keys(c.env)) if (!(ENV[name] ?? []).includes(k)) unmodelled(`environment variable ${k}`);
  const args = c.args ?? [];
  switch (name) {
    case 'init-lo': case 'wait-for-base': case 'default-presentation': break; // one-off shells: ip addr, nc -z, base64
    case 'redis': {
      // valkey/valkey 8.1: without --bind it listens on * and -::*, port 6379.
      let bind = ['::'];
      let port = 6379;
      for (let i = 1; i < args.length; i++) {
        if (args[i] === '--bind') { bind = []; while (args[i + 1] && !args[i + 1].startsWith('--')) bind.push(args[++i]); }
        else if (args[i] === '--port') port = Number(args[++i]);
        else if (['--protected-mode', '--dir', '--appendonly'].includes(args[i])) i++;
        else unmodelled(`argument ${args[i]}`);
      }
      for (const a of bind) add('tcp', a, port, 'valkey-server arguments');
      break;
    }
    case 'postgres': {
      // postgres:16-alpine: listen_addresses '*' (set in the image's postgresql.conf), port 5432.
      let addresses = ['::'];
      let port = 5432;
      for (let i = 1; i < args.length; i++) {
        const kv = args[i] === '-c' ? /^([a-z_]+)=(.*)$/.exec(args[++i] ?? '') : null;
        if (kv?.[1] === 'listen_addresses') addresses = kv[2].split(',').map((x) => x.trim()).map((x) => (x === '*' ? '::' : x));
        else if (kv?.[1] === 'port') port = Number(kv[2]);
        // Landings F13 and F16: logging settings, no listener.
        else if (kv?.[1] === 'log_min_error_statement' || kv?.[1] === 'log_error_verbosity') continue;
        else unmodelled(`argument ${args[i]}`);
      }
      for (const a of addresses) add('tcp', a, port, 'postgres -c listen_addresses');
      break;
    }
    case 'caddy': {
      // bbb-caddy 2.11: the admin API on localhost:2019 unless the global block says admin off; https sites on TCP and
      // UDP (HTTP/3) of every address of the port unless a bind directive narrows them.
      const caddyfile = files[FILE.caddy] ?? '';
      if (!/^\{[^}]*\n\s*admin off\s*\n/m.test(caddyfile)) add('tcp', 'localhost', 2019, 'Caddy admin API (no admin off)');
      if (/^\s*bind\s/m.test(caddyfile)) unmodelled('Caddyfile directive bind');
      for (const m of caddyfile.matchAll(/^(\S*?):(\d+)\s*\{/gm)) { add('tcp', '::', Number(m[2]), `Caddyfile site ${m[1]}:${m[2]}`); add('udp', '::', Number(m[2]), `Caddyfile site ${m[1]}:${m[2]} (HTTP/3)`); }
      break;
    }
    case 'nginx':
      // bbb-docker-nginx v4.0.2-v5.4.8-1.31: /etc/nginx/conf.d/default.conf:11,14,15,18,87 and nginx.conf:40.
      for (const p of [48081, 48082, 48083, 48087, 8185]) add('tcp', '0.0.0.0', p, 'image /etc/nginx/conf.d/default.conf, nginx.conf');
      add('tcp', '::', 48087, 'image /etc/nginx/conf.d/default.conf:15');
      if (/\blisten\b/.test(files[FILE.nginxConf] ?? '')) unmodelled(`listen in ${FILE.nginxConf}`);
      break;
    case 'livekit': {
      if (JSON.stringify(args) !== JSON.stringify(['--config', '/etc/livekit/livekit.yaml'])) unmodelled(`arguments ${JSON.stringify(args)}`);
      const y = yaml(files[FILE.livekit] ?? '');
      for (const k of y.keys()) if (!['port', 'bind_addresses', 'logging', 'rtc', 'redis', 'webhook', 'room'].includes(k)) unmodelled(`livekit.yaml key ${k}`);
      for (const k of y.keys('rtc')) if (!['port_range_start', 'port_range_end', 'use_external_ip', 'stun_servers', 'tcp_port', 'udp_port', 'allow_tcp_fallback', 'interfaces'].includes(k)) unmodelled(`livekit.yaml key rtc.${k}`);
      const binds = y.list('bind_addresses').length ? y.list('bind_addresses') : ['::'];
      for (const a of binds) add('tcp', a, Number(y.get('port') ?? 7880), 'livekit.yaml port, bind_addresses');
      const tcp = Number(y.get('rtc.tcp_port') ?? 7881);
      if (tcp) add('tcp', '::', tcp, 'livekit.yaml rtc.tcp_port');
      if (y.get('rtc.udp_port')) add('udp', '::', Number(y.get('rtc.udp_port')), 'livekit.yaml rtc.udp_port');
      ranges.push({ container: name, proto: 'udp', from: Number(y.get('rtc.port_range_start') ?? 50000), to: Number(y.get('rtc.port_range_end') ?? 60000), source: 'livekit.yaml rtc.port_range (ICE, per allocation)' });
      break;
    }
    case 'shared-notes':
      // bbb-shared-notes-server v4.0.2: host 0.0.0.0 in /etc/bigbluebutton/bbb-shared-notes-server.yml, ports 8787 and
      // 9001 of config/default.yml (expressServer, hocuspocusServer).
      add('tcp', '0.0.0.0', 8787, 'image bbb-shared-notes-server.yml, default.yml expressServer');
      add('tcp', '0.0.0.0', 9001, 'image bbb-shared-notes-server.yml, default.yml hocuspocusServer');
      break;
    case 'export-annotations':
      // Redis workers, no server socket. Node's inspector would open one.
      for (const t of (c.env.NODE_OPTIONS ?? '').split(/\s+/).filter(Boolean)) if (!t.startsWith('--import=')) unmodelled(`NODE_OPTIONS ${t}`);
      break;
    case 'recordings':
      // supervisord on a unix socket, resque workers (image /etc/supervisor). Landing F15: our entry point only creates
      // directories (mkdir -p), then runs the image's /entrypoint.sh; any other command is not modelled.
      if (c.command !== undefined && JSON.stringify(c.command) !== JSON.stringify(RECORDINGS_ENTRY_POINT)) unmodelled(`command ${JSON.stringify(c.command)}`);
      break;
    case 'webrtc-recorder':
      // v0.18.0 /etc/bbb-webrtc-recorder/bbb-webrtc-recorder.yml: http (8080) and prometheus (127.0.0.1:3200) off.
      ranges.push({ container: name, proto: 'udp', from: 24577, to: 32768, source: 'image bbb-webrtc-recorder.yml webrtc.rtcMinPort..rtcMaxPort' });
      break;
    case 'bbb-web': {
      // bbb-docker-web v4.0.2 /entrypoint.sh:36: java -Dserver.address=0.0.0.0 -Dserver.port=8090 (the JVM binds ::).
      add('tcp', '::', 8090, 'image /entrypoint.sh -Dserver.address -Dserver.port');
      const json = c.env.SPRING_APPLICATION_JSON;
      if (json !== undefined && Object.keys(JSON.parse(json)).some((k) => k !== 'logging')) unmodelled('SPRING_APPLICATION_JSON beyond logging');
      break;
    }
    case 'apps-akka': {
      // bbb-docker-apps-akka v4.0.2: Boot binds http.interface and http.port of ConfigFactory.load(); conf/application.conf
      // has port 8901 (or ${?PORT}), /etc/bigbluebutton/bbb-apps-akka.conf.tmpl sets interface "0.0.0.0" after the line
      // that reads ${?INTERFACE}. A system property in JAVA_OPTS overrides both.
      let address = '0.0.0.0';
      let port = c.env.PORT === undefined ? 8901 : Number(c.env.PORT);
      for (const t of (c.env.JAVA_OPTS ?? '').split(/\s+/).filter(Boolean)) {
        const d = /^-D([^=]+)=(.*)$/.exec(t);
        if (d?.[1] === 'http.interface') address = d[2];
        else if (d?.[1] === 'http.port') port = Number(d[2]);
        else if (d?.[1] !== 'pekko.loglevel') unmodelled(`JAVA_OPTS ${t}`);
      }
      add('tcp', address, port, 'JAVA_OPTS -Dhttp.interface, image http.port');
      break;
    }
    case 'graphql-server':
      // bbb-docker-graphql-server v4.0.2 /entrypoint.sh:18 exports HASURA_GRAPHQL_SERVER_PORT=8085; Hasura's host '*'.
      add('tcp', '0.0.0.0', 8085, 'image /entrypoint.sh HASURA_GRAPHQL_SERVER_PORT, Hasura default host');
      break;
    case 'graphql-middleware': {
      // The image's config.yml: server.listen_host 127.0.0.1, listen_port 8378; our host file is merged over it.
      const y = yaml(files[FILE.middleware] ?? '');
      add('tcp', y.get('server.listen_host') ?? '127.0.0.1', Number(y.get('server.listen_port') ?? 8378), 'bbb-graphql-middleware.yml server');
      break;
    }
    case 'graphql-actions':
      // bbb-docker-graphql-actions v4.0.2: image environment SERVER_HOST=0.0.0.0, config.js SERVER_PORT 8093.
      add('tcp', '0.0.0.0', 8093, 'image environment SERVER_HOST, config.js SERVER_PORT');
      break;
    case 'webrtc-sfu':
      // bbb-docker-webrtc-sfu v2.25.0-beta.3: clientHost 0.0.0.0 (/etc/bigbluebutton/bbb-webrtc-sfu/production.yml),
      // clientPort 3008, mcs 127.0.0.1:3010, the prometheus endpoints on localhost, the LiveKit webhook on 3040 without
      // a host (/app/config/production.yml).
      add('tcp', '0.0.0.0', 3008, 'image production.yml clientHost, clientPort');
      add('tcp', '127.0.0.1', 3010, 'image production.yml mcs-host, mcs-port');
      for (const p of [3014, 3016, 3022, 3024, 3026, 6759]) add('tcp', 'localhost', p, 'image production.yml prometheus');
      add('tcp', '::', 3040, 'image production.yml livekit.webhook.port');
      break;
    case 'coturn': {
      // coturn/coturn 4.19.1 without --listening-ip binds every address of the host: TCP and UDP on the listening port
      // and its alternate port (+1); relays over UDP between --min-port and --max-port; TLS, CLI and web admin off.
      let port = 3478;
      let from = 49152;
      let to = 65535;
      for (const a of args) {
        const [k, v] = a.split(/=(.*)/s);
        if (k === '--listening-port') port = Number(v);
        else if (k === '--min-port') from = Number(v);
        else if (k === '--max-port') to = Number(v);
        else if (!COTURN_QUIET.includes(k)) unmodelled(`argument ${k}`);
      }
      for (const p of [port, port + 1]) for (const proto of ['tcp', 'udp'] as const) add(proto, '::', p, p === port ? 'coturn --listening-port' : 'coturn alternate port');
      ranges.push({ container: name, proto: 'udp', from, to, source: 'coturn --min-port..--max-port (relays, per allocation)' });
      break;
    }
    default: unmodelled('the container');
  }
  if (!['redis', 'postgres', 'livekit', 'coturn', 'init-lo', 'wait-for-base', 'default-presentation', 'bbb-web'].includes(name) && !(name === 'recordings' && c.args === undefined) && (c.command || c.args)) unmodelled(`command ${JSON.stringify([c.command, c.args])}`);
  return { fixed, ranges, problems };
}

/**
 * The addresses on lo the containers call, with the container meant to answer: from our host files and environment, and
 * from the images where we change nothing (cited).
 */
function callsOf(pod: Pod): { from: string; host: string; port: number; to: string }[] {
  const calls: { from: string; host: string; port: number; to: string }[] = [];
  const call = (from: string, u: string, to: string) => calls.push({ from, ...url(u), to });
  const mw = yaml(pod.files[FILE.middleware] ?? '');
  call('graphql-middleware session_vars_hook', mw.get('session_vars_hook.url')!, 'apps-akka');
  call('graphql-middleware auth_hook', mw.get('auth_hook.url')!, 'bbb-web');
  call('graphql-middleware graphql-actions', mw.get('graphql-actions.url')!, 'graphql-actions');
  call('graphql-middleware hasura', mw.get('hasura.url')!, 'nginx');
  call('graphql-middleware redis', `redis://${mw.get('redis.host')}:6379`, 'redis');
  // bbb-docker-graphql-server /entrypoint.sh:21-22.
  call('graphql-server HASURA_GRAPHQL_AUTH_HOOK', 'http://apps-akka:8901/userInfo', 'apps-akka');
  call('graphql-server actions adapter', 'http://bbb-graphql-actions:8093', 'graphql-actions');
  // bbb-docker-apps-akka /etc/bigbluebutton/bbb-apps-akka.conf.tmpl services.graphqlMiddlewareAPI.
  call('apps-akka graphqlMiddlewareAPI', 'http://10.7.7.32:8378', 'graphql-middleware');
  const proxy = /reverse_proxy\s+(\S+)/.exec(pod.files[FILE.caddy] ?? '');
  call('caddy reverse_proxy', `http://${proxy?.[1]}`, 'nginx');
  const lk = yaml(pod.files[FILE.livekit] ?? '');
  call('livekit redis', `redis://${lk.get('redis.address')}`, 'redis');
  // webhook.urls is a list one level deeper than yaml() reads.
  for (const u of (pod.files[FILE.livekit] ?? '').match(/^ {4}- (http:\/\/\S+)$/gm) ?? []) call('livekit webhook', u.trim().slice(2), 'webrtc-sfu');
  if (pod.containers['webrtc-recorder']) call('webrtc-recorder BBBRECORDER_LIVEKIT_HOST', pod.containers['webrtc-recorder'].env.BBBRECORDER_LIVEKIT_HOST, 'livekit');
  // bbb-docker-webrtc-sfu /etc/bigbluebutton/bbb-webrtc-sfu/production.yml livekit.host.
  call('webrtc-sfu livekit.host', 'http://10.7.7.1:7880', 'livekit');
  const wait = pod.containers['wait-for-base']?.command?.join(' ') ?? '';
  for (const m of wait.matchAll(/nc -z -w 1 (\S+) (\d+)/g)) call('wait-for-base', `tcp://${m[1]}:${m[2]}`, m[2] === '5432' ? 'postgres' : 'redis');
  return calls;
}

/** The listeners the PE1e measurement could not show, with the reason. Each is proven only on a stage. */
const NOT_MEASURED: Record<string, string> = {
  'apps-akka tcp 10.7.7.15:8901': 'F8: PE1e ran the image\'s 0.0.0.0:8901, whose bind failed',
  'shared-notes tcp 0.0.0.0:9001': 'hocuspocusServer port of the image\'s default.yml; not open in PE1e, not read why',
  'coturn tcp :::3478': 'coturn runs on a TURN node', 'coturn udp :::3478': 'coturn runs on a TURN node',
  'coturn tcp :::3479': 'coturn runs on a TURN node', 'coturn udp :::3479': 'coturn runs on a TURN node',
};

function synth(file: string, dir: string, eks: boolean): Record<string, Obj>[] {
  const app = new App({ context: { ...require('../cdk.json').context, ...(eks ? { eksPreview: 'true' } : {}) }, analyticsReporting: true });
  const stacks = buildApp(app, loadConfig(file, dir));
  app.synth();
  return Object.values(stacks).map((s) => (Template.fromStack(s as any).toJSON() as { Resources: Record<string, Obj> }).Resources);
}
const envOf = (list: Obj[] | undefined, n: string, v: string): Record<string, string> => Object.fromEntries((list ?? []).map((e) => [e[n], e[v] === undefined ? '<secret>' : text(e[v])]));

/** Slot g1-1 and coturn as ECS runs them (config/example.json). */
function ecsPods(): Pod[] {
  const res = synth('example', CONFIG_DIR, false).flatMap((r) => Object.values(r));
  const slot: Pod = { platform: 'ecs', containers: {}, files: {}, aliases: {}, hostNetwork: true };
  const turn: Pod = { platform: 'ecs', containers: {}, files: {}, aliases: {}, hostNetwork: true };
  for (const r of res.filter((x) => x.Type === 'AWS::ECS::TaskDefinition')) {
    const target = String(JSON.stringify(r.Properties.Family)).includes('-g1-1') ? slot : r.Properties.ContainerDefinitions.some((c: Obj) => c.Name === 'coturn') ? turn : undefined;
    if (!target) continue;
    expect(r.Properties.NetworkMode).toBe('host');
    for (const c of r.Properties.ContainerDefinitions) {
      target.containers[c.Name] = { env: { ...envOf(c.Environment, 'Name', 'Value'), ...envOf(c.Secrets, 'Name', 'ValueFrom') }, command: c.EntryPoint?.map(text), args: c.Command?.map(text) };
      for (const h of c.ExtraHosts ?? []) target.aliases[h.Hostname] = h.IpAddress;
    }
  }
  const lt = res.find((x) => x.Type === 'AWS::EC2::LaunchTemplate' && x.Properties.LaunchTemplateData.TagSpecifications?.[0]?.Tags?.some((t: Obj) => t.Key === 'bbb:slot' && t.Value === 'g1-1'))!;
  const lines = zlib.gunzipSync(Buffer.from(lt.Properties.LaunchTemplateData.UserData, 'base64')).toString('utf8').split('\n');
  lines.forEach((l, i) => { const m = /^ {2}- path: (\/etc\/bbb\/\S+)$/.exec(l); if (m) slot.files[m[1]] = JSON.parse(lines[i + 2].replace(/^ {4}content: /, '')); });
  return [slot, turn];
}

/** Slot g1-1 and coturn as eks runs them (config/valid/eks.json), from the objects the Custom::K8sApply resources apply. */
function eksPods(): Pod[] {
  const manifests: Obj[] = synth('eks', path.join(CONFIG_DIR, 'valid'), true).flatMap((r) => Object.values(r).filter((x) => x.Type === 'Custom::K8sApply').flatMap((x) => JSON.parse(text(x.Properties.Manifests))));
  const configMap = manifests.find((o) => o.kind === 'ConfigMap' && o.metadata.name === 'bbb-g1-host-files')!;
  const pod = (d: Obj, files: Record<string, string>): Pod => {
    const spec = d.spec.template.spec;
    const containers: Record<string, Container> = {};
    for (const c of [...(spec.initContainers ?? []), ...spec.containers]) containers[c.name] = { env: Object.fromEntries((c.env ?? []).map((e: Obj) => [e.name, e.value ?? '<secret>'])), command: c.command, args: c.args };
    const aliases = Object.fromEntries((spec.hostAliases ?? []).flatMap((a: Obj) => a.hostnames.map((h: string) => [h, a.ip])));
    return { platform: 'eks', containers, files, aliases, hostNetwork: spec.hostNetwork === true };
  };
  const files = Object.fromEntries(Object.values(FILE).map((f) => [f, configMap.data[configKey(f)]]));
  const slot = manifests.find((o) => o.kind === 'Deployment' && o.metadata.name === 'slot-g1-1')!;
  const coturn = manifests.find((o) => o.kind === 'Deployment' && o.metadata.name === 'coturn')!;
  return [pod(slot, files), pod(coturn, {})];
}

const model = (pods: Pod[]) => pods.map((p) => ({ pod: p, ...Object.entries(p.containers).reduce((acc, [n, c]) => {
  const r = listenersOf(n, c, p.files);
  return { fixed: [...acc.fixed, ...r.fixed], ranges: [...acc.ranges, ...r.ranges], problems: [...acc.problems, ...r.problems] };
}, { fixed: [] as Listener[], ranges: [] as Range[], problems: [] as string[] }) }));
const show = (l: Listener) => `${l.container} ${l.proto} ${l.address}:${l.port}`;

describe.each([['ecs', ecsPods], ['eks', eksPods]] as const)('node ports and lo addresses, platform %s (F8)', (platform, pods) => {
  const all = model(pods());
  const [slot, turn] = all;
  const fixed = all.flatMap((m) => m.fixed);

  test('every container\'s listeners are modelled: no unknown environment variable, argument or listener setting', () => {
    expect(all.flatMap((m) => m.problems)).toEqual([]);
    expect(Object.keys(slot.pod.containers).length).toBeGreaterThanOrEqual(15);
    expect(Object.keys(turn.pod.containers)).toEqual(['coturn']);
    expect(all.every((m) => m.pod.hostNetwork)).toBe(true);
  });

  test('apps-akka listens on its own address on lo, 10.7.7.15:8901, not on a wildcard or a loopback address', () => {
    expect(slot.fixed.filter((l) => l.container === 'apps-akka').map(show)).toEqual(['apps-akka tcp 10.7.7.15:8901']);
  });

  test('every address a container calls on lo is answered by the container meant', () => {
    const missing = callsOf(slot.pod).flatMap((c) => {
      const ip = slot.pod.aliases[c.host] ?? c.host;
      const by = slot.fixed.filter((l) => l.proto === 'tcp' && l.port === c.port && serves(l.address, ip));
      const node = platform === 'eks' ? fixture.node.find((n) => { const x = parseListen(n.listen); return x.proto === 'tcp' && x.port === c.port && serves(x.address, ip); }) : undefined;
      return by.some((l) => l.container === c.to) ? [] : [`${c.from} calls ${c.host}:${c.port} (${ip}); ${c.to} does not listen there${by.length ? `, ${by.map((l) => l.container).join(', ')} does` : ''}${node ? `; on the node it reaches ${node.owner}` : ''}`];
    });
    expect(missing).toEqual([]);
  });

  if (platform === 'eks') {
    test('no listener of a slot container or of coturn shares a port with the measured Auto Mode node in a way Linux refuses', () => {
      const collisions = fixed.flatMap((l) => fixture.node.filter((n) => { const x = parseListen(n.listen); return x.proto === l.proto && x.port === l.port && conflict(l.address, x.address); })
        .map((n) => `${show(l)} (${l.source}) collides with the node's ${n.listen}: ${n.owner} [${n.evidence}]`));
      expect(collisions).toEqual([]);
    });

    test('the dynamic port ranges leave free ports beside the node\'s sockets', () => {
      for (const r of all.flatMap((m) => m.ranges)) {
        const held = fixture.node.map((n) => parseListen(n.listen)).filter((x) => x.proto === r.proto && x.port >= r.from && x.port <= r.to);
        expect([`${r.container} ${r.source}`, r.to - r.from + 1 - held.length > 0]).toEqual([`${r.container} ${r.source}`, true]);
      }
    });

    test('the model explains every measured socket that is not the node\'s, and names each listener PE1e could not show', () => {
      const nodeHeld = new Set(fixture.node.map((n) => n.listen));
      const slotLines = fixture.measured.filter((m) => !nodeHeld.has(m)).map((m) => ({ line: m, ...parseListen(m) }));
      const unexplained = slotLines.filter((m) => slot.fixed.filter((l) => l.proto === m.proto && l.port === m.port && same(l.address, m.address)).length !== 1).map((m) => m.line);
      expect(unexplained).toEqual([]);
      const unmeasured = fixed.filter((l) => !slotLines.some((m) => l.proto === m.proto && l.port === m.port && same(l.address, m.address))).map(show);
      expect(unmeasured.filter((u) => NOT_MEASURED[u] === undefined)).toEqual([]);
      expect(Object.keys(NOT_MEASURED).filter((k) => !unmeasured.includes(k))).toEqual([]);
    });
  }
});

test('the fixture: every node line is a measured line, once, with its owner and evidence', () => {
  const lines = fixture.node.map((n) => n.listen);
  expect(lines.filter((l) => !fixture.measured.includes(l))).toEqual([]);
  expect(new Set(lines).size).toBe(lines.length);
  expect(fixture.node.filter((n) => !n.owner || !n.evidence)).toEqual([]);
  expect(fixture.node.find((n) => n.listen === 'tcp 127.0.0.1:8901')?.evidence).toMatch(/^measured in PE1e/);
});

test('the bind rule follows Linux for the cases F8 turns on', () => {
  expect(conflict('0.0.0.0', '127.0.0.1')).toBe(true); // F8 itself
  expect(conflict('10.7.7.15', '127.0.0.1')).toBe(false); // the fix
  expect(conflict('10.7.7.15', '::')).toBe(true); // a dual-stack wildcard of the node takes the port on every address
  expect(conflict('::1', '127.0.0.1')).toBe(false);
  expect(conflict('localhost', '127.0.0.1')).toBe(true);
  expect(conflict('0.0.0.0', '::1')).toBe(false);
});
