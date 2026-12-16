import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { test } from 'node:test';
import { ExecuteStatementCommand } from '@aws-sdk/client-rds-data';
import { GetSecretValueCommand, PutSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { DB_USERS_PROPERTIES, dbUsersHelper, identifier, literal, MAINTENANCE_DATABASE, PASSWORD_LENGTH, scramVerifier, SCRAM_ITERATIONS } from '../src/db-users.ts';
import type { DbUsersDeps } from '../src/db-users.ts';
import { lambdaHandler } from '../src/lifecycle.ts';
import type { Action, Request } from '../src/lifecycle.ts';

// One login role and database per application, made through the RDS Data API with the admin secret.
// The fake Data API below is a small model of the PostgreSQL 17 rules the statements depend on (src/backend/commands
// user.c and dbcommands.c, REL_17_STABLE): only a member of a role may make it a database owner, and CREATE DATABASE
// checks CREATEDB before it looks for an existing database.

const CLUSTER = 'arn:aws:rds:eu-central-1:123456789012:cluster:bbb-example';
const ADMIN_SECRET = 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:rds!cluster-0000-AbCdEf';
const GL = 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:greenlight-db-AbCdEf';
const SL = 'arn:aws:secretsmanager:eu-central-1:123456789012:secret:scalelite-db-AbCdEf';
const GL_PASSWORD = 'GreenlightTestPasswordOnly0123456789abcdefghijklmnopqrstuvwxyzAB';
const SL_PASSWORD = 'ScaleliteTestPasswordOnly0123456789abcdefghijklmnopqrstuvwxyzABC';
const USERS = [
  { Role: 'greenlight', Database: 'greenlight', SecretArn: GL, CreateDb: 'false' },
  { Role: 'scalelite', Database: 'scalelite', SecretArn: SL, CreateDb: 'true' },
];
const properties = (rotation = '0', users: unknown = USERS) => ({ ClusterArn: CLUSTER, MasterSecretArn: ADMIN_SECRET, PasswordRotation: rotation, Users: users });
const request = (action: Action, p: Record<string, unknown> = properties(), old?: Record<string, unknown>): Request =>
  ({ action, properties: p, oldProperties: old, deadline: Date.now() + 60_000 });

interface Role { super: boolean; replication: boolean; bypassrls: boolean; createdb: boolean; login: boolean; verifier?: string }
interface World {
  roles: Map<string, Role>;
  members: Set<string>;
  databases: Map<string, { owner: string; publicConnect: boolean }>;
  secrets: Map<string, { value: string; version: number }>;
}

const ADMIN_USER = 'bbbadmin';
function world(): World {
  return {
    roles: new Map([[ADMIN_USER, { super: false, replication: false, bypassrls: false, createdb: true, login: true }]]),
    members: new Set(),
    databases: new Map([[MAINTENANCE_DATABASE, { owner: 'rdsadmin', publicConnect: true }]]),
    secrets: new Map([
      [GL, { value: JSON.stringify({ username: 'greenlight', password: GL_PASSWORD }), version: 1 }],
      [SL, { value: JSON.stringify({ username: 'scalelite', password: SL_PASSWORD }), version: 1 }],
    ]),
  };
}

/** Fake RDS Data API and Secrets Manager over `w`; `fail` makes the statement matching it throw. */
function fake(w: World, fail?: { sql: RegExp; error: (sql: string) => Error }) {
  const sql: string[] = [];
  const lines: string[] = [];
  const secretCalls: string[] = [];
  const pgError = (message: string) => Object.assign(new Error(`ERROR: ${message}`), { name: 'BadRequestException' });
  const rds = {
    send: async (command: any) => {
      assert.ok(command instanceof ExecuteStatementCommand);
      const input = command.input;
      // Every call: this cluster, the admin secret, the maintenance database, no transaction (autocommit).
      assert.equal(input.resourceArn, CLUSTER);
      assert.equal(input.secretArn, ADMIN_SECRET);
      assert.equal(input.database, MAINTENANCE_DATABASE);
      assert.equal(input.transactionId, undefined);
      const s = input.sql ?? '';
      sql.push(s);
      if (fail?.sql.test(s)) throw fail.error(s);
      const param = () => input.parameters?.find((p: any) => p.name === 'name')?.value?.stringValue as string;
      let m: RegExpMatchArray | null;
      if (s === 'SELECT rolsuper, rolreplication, rolbypassrls, rolname = current_user FROM pg_catalog.pg_roles WHERE rolname = :name') {
        const r = w.roles.get(param());
        return { records: r ? [[{ booleanValue: r.super }, { booleanValue: r.replication }, { booleanValue: r.bypassrls }, { booleanValue: param() === ADMIN_USER }]] : [] };
      }
      if ((m = s.match(/^CREATE ROLE "([a-z_]+)" WITH LOGIN NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS (NO)?CREATEDB$/))) {
        if (w.roles.has(m[1])) throw pgError(`role "${m[1]}" already exists`);
        w.roles.set(m[1], { super: false, replication: false, bypassrls: false, createdb: !m[2], login: true });
        return {};
      }
      if ((m = s.match(/^ALTER ROLE "([a-z_]+)" WITH LOGIN NOCREATEROLE (NO)?CREATEDB PASSWORD '([^']+)'$/))) {
        const r = w.roles.get(m[1]);
        if (!r) throw pgError(`role "${m[1]}" does not exist`);
        Object.assign(r, { createdb: !m[2], login: true, verifier: m[3] });
        return {};
      }
      if ((m = s.match(/^GRANT "([a-z_]+)" TO CURRENT_USER$/))) {
        if (!w.roles.has(m[1])) throw pgError(`role "${m[1]}" does not exist`);
        w.members.add(m[1]);
        return {};
      }
      if (s === 'SELECT pg_catalog.pg_get_userbyid(datdba) FROM pg_catalog.pg_database WHERE datname = :name') {
        const d = w.databases.get(param());
        return { records: d ? [[{ stringValue: d.owner }]] : [] };
      }
      if ((m = s.match(/^CREATE DATABASE "([a-z_]+)" OWNER "([a-z_]+)"$/))) {
        if (!w.members.has(m[2])) throw pgError(`must be able to SET ROLE "${m[2]}"`);
        if (w.databases.has(m[1])) throw pgError(`database "${m[1]}" already exists`);
        w.databases.set(m[1], { owner: m[2], publicConnect: true });
        return {};
      }
      if ((m = s.match(/^ALTER DATABASE "([a-z_]+)" OWNER TO "([a-z_]+)"$/))) {
        if (!w.members.has(m[2])) throw pgError(`must be able to SET ROLE "${m[2]}"`);
        w.databases.get(m[1])!.owner = m[2];
        return {};
      }
      if ((m = s.match(/^REVOKE ALL ON DATABASE "([a-z_]+)" FROM PUBLIC$/))) {
        w.databases.get(m[1])!.publicConnect = false;
        return {};
      }
      throw new Error(`unexpected SQL: ${s}`);
    },
  };
  const secrets = {
    send: async (command: any) => {
      const id = command.input.SecretId as string;
      const secret = w.secrets.get(id);
      assert.ok(secret, `unknown secret ${id}`);
      if (command instanceof GetSecretValueCommand) {
        secretCalls.push(`get ${id}`);
        return { SecretString: secret.value, VersionId: `v${secret.version}` };
      }
      if (command instanceof PutSecretValueCommand) {
        secretCalls.push(`put ${id}`);
        w.secrets.set(id, { value: command.input.SecretString!, version: secret.version + 1 });
        return {};
      }
      throw new Error(`unexpected ${command.constructor.name}`);
    },
  };
  const clock = { now: 0, slept: [] as number[] };
  const deps: DbUsersDeps = {
    rds: rds as DbUsersDeps['rds'], secrets: secrets as DbUsersDeps['secrets'], log: (l) => lines.push(l),
    sleep: async (ms) => { clock.slept.push(ms); clock.now += ms; }, now: () => clock.now,
  };
  return { deps, sql, lines, secretCalls, clock };
}

const passwordOf = (w: World, arn: string) => (JSON.parse(w.secrets.get(arn)!.value) as { password: string }).password;
/** True when `verifier` is the SCRAM-SHA-256 verifier of `password` (with the salt and iterations it names). */
function verifies(verifier: string | undefined, password: string): boolean {
  const m = verifier?.match(/^SCRAM-SHA-256\$(\d+):([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+)$/);
  return !!m && scramVerifier(password, Buffer.from(m[2], 'base64'), Number(m[1])) === verifier;
}
const STATEMENTS = (role: string, createDb: boolean) => [
  'SELECT rolsuper, rolreplication, rolbypassrls, rolname = current_user FROM pg_catalog.pg_roles WHERE rolname = :name',
  `CREATE ROLE "${role}" WITH LOGIN NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS ${createDb ? 'CREATEDB' : 'NOCREATEDB'}`,
  `ALTER ROLE "${role}" WITH LOGIN NOCREATEROLE ${createDb ? 'CREATEDB' : 'NOCREATEDB'} PASSWORD '<verifier>'`,
  `GRANT "${role}" TO CURRENT_USER`,
  'SELECT pg_catalog.pg_get_userbyid(datdba) FROM pg_catalog.pg_database WHERE datname = :name',
  `CREATE DATABASE "${role}" OWNER "${role}"`,
  `REVOKE ALL ON DATABASE "${role}" FROM PUBLIC`,
];
const shape = (sql: string[]) => sql.map((s) => s.replace(/PASSWORD '[^']+'/, "PASSWORD '<verifier>'"));

test('SCRAM-SHA-256 verifier: matches the exchange of RFC 7677 section 3 (user "user", password "pencil")', () => {
  const salt = 'W22ZaJ0SNY7soEsUEjb6gQ==';
  const nonce = 'rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0';
  const authMessage = `n=user,r=rOprNGfwEbeRWgbNEkqO,r=${nonce},s=${salt},i=4096,c=biws,r=${nonce}`;
  const verifier = scramVerifier('pencil', Buffer.from(salt, 'base64'), 4096);
  const [, storedKey, serverKey] = verifier.match(/^SCRAM-SHA-256\$4096:W22ZaJ0SNY7soEsUEjb6gQ==\$(.+):(.+)$/)!;
  // The server's proof is HMAC(ServerKey, AuthMessage): the RFC's v=.
  assert.equal(createHmac('sha256', Buffer.from(serverKey, 'base64')).update(authMessage).digest('base64'), '6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=');
  // The client's proof p= XOR HMAC(StoredKey, AuthMessage) is the ClientKey, whose SHA-256 is the StoredKey.
  const proof = Buffer.from('dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=', 'base64');
  const signature = createHmac('sha256', Buffer.from(storedKey, 'base64')).update(authMessage).digest();
  const clientKey = Buffer.from(proof.map((b, i) => b ^ signature[i]));
  assert.equal(createHash('sha256').update(clientKey).digest('base64'), storedKey);
  assert.equal(SCRAM_ITERATIONS, 4096);
  assert.notEqual(scramVerifier('pencil'), scramVerifier('pencil'), 'a fresh salt each time');
});

test('identifiers are checked and quoted, literals escaped', () => {
  assert.equal(identifier('greenlight'), '"greenlight"');
  assert.equal(identifier('scale_lite2'), '"scale_lite2"');
  for (const bad of ['Greenlight', 'green-light', 'x"; DROP DATABASE postgres; --', '', '1abc', 'postgres', 'template1', 'pg_monitor', 'rdsadmin', 'rds_superuser', 'public', 'a'.repeat(64)]) {
    assert.throws(() => identifier(bad), /not a role or database name/, bad);
  }
  assert.equal(literal("it's"), "'it''s'");
});

test('create: per application the statements in order, the roles and databases as asked, no PUBLIC access, version ids', async () => {
  const w = world();
  const f = fake(w);
  const result = await dbUsersHelper(request('create'), f.deps);
  assert.deepEqual(shape(f.sql), [...STATEMENTS('greenlight', false), ...STATEMENTS('scalelite', true)]);
  assert.deepEqual(result, { physicalId: `db-users:${CLUSTER}`, data: { greenlight: 'v1', scalelite: 'v1' } });
  assert.deepEqual(w.roles.get('greenlight'), { super: false, replication: false, bypassrls: false, createdb: false, login: true, verifier: w.roles.get('greenlight')!.verifier });
  assert.equal(w.roles.get('scalelite')!.createdb, true);
  assert.ok(verifies(w.roles.get('greenlight')!.verifier, GL_PASSWORD));
  assert.ok(verifies(w.roles.get('scalelite')!.verifier, SL_PASSWORD));
  assert.deepEqual([...w.databases.entries()].filter(([n]) => n !== MAINTENANCE_DATABASE), [
    ['greenlight', { owner: 'greenlight', publicConnect: false }], ['scalelite', { owner: 'scalelite', publicConnect: false }],
  ]);
  assert.deepEqual(f.secretCalls, [`get ${GL}`, `get ${SL}`], 'no rotation on create');
});

test('a repeated run makes nothing twice and ends in the same state; an update without a new rotation keeps the passwords', async () => {
  const w = world();
  await dbUsersHelper(request('create'), fake(w).deps);
  const before = structuredClone([...w.databases.entries()]);
  const f = fake(w);
  const result = await dbUsersHelper(request('update', properties('0'), properties('0')), f.deps);
  assert.ok(!f.sql.some((s) => /^CREATE /.test(s)), f.sql.join('\n'));
  assert.ok(!f.sql.some((s) => /^ALTER DATABASE/.test(s)));
  assert.equal(f.sql.filter((s) => /^ALTER ROLE/.test(s)).length, 2, 'the password is applied again');
  assert.deepEqual([...w.databases.entries()], before);
  assert.deepEqual(f.secretCalls, [`get ${GL}`, `get ${SL}`]);
  assert.deepEqual(result.data, { greenlight: 'v1', scalelite: 'v1' });
  assert.ok(verifies(w.roles.get('greenlight')!.verifier, GL_PASSWORD));
});

test('a database another role owns (the admin user, from an earlier deploy) is handed to the application role', async () => {
  const w = world();
  w.databases.set('scalelite', { owner: ADMIN_USER, publicConnect: true });
  const f = fake(w);
  await dbUsersHelper(request('create'), f.deps);
  assert.ok(f.sql.includes('ALTER DATABASE "scalelite" OWNER TO "scalelite"'));
  assert.ok(!f.sql.includes('CREATE DATABASE "scalelite" OWNER "scalelite"'));
  assert.deepEqual(w.databases.get('scalelite'), { owner: 'scalelite', publicConnect: false });
});

test('rotation: a new PasswordRotation gives each user a new random password in its secret, applied and versioned', async () => {
  const w = world();
  await dbUsersHelper(request('create'), fake(w).deps);
  const f = fake(w);
  const result = await dbUsersHelper(request('update', properties('1'), properties('0')), f.deps);
  assert.deepEqual(f.secretCalls, [`put ${GL}`, `get ${GL}`, `put ${SL}`, `get ${SL}`]);
  for (const [arn, role, old] of [[GL, 'greenlight', GL_PASSWORD], [SL, 'scalelite', SL_PASSWORD]]) {
    const stored = JSON.parse(w.secrets.get(arn)!.value) as { username: string; password: string };
    assert.equal(stored.username, role);
    assert.match(stored.password, new RegExp(`^[A-Za-z0-9]{${PASSWORD_LENGTH}}$`));
    assert.notEqual(stored.password, old);
    assert.ok(verifies(w.roles.get(role)!.verifier, stored.password));
  }
  assert.notEqual(passwordOf(w, GL), passwordOf(w, SL));
  assert.deepEqual(result.data, { greenlight: 'v2', scalelite: 'v2' });
});

test('no password and no verifier in a log line, a result or the text of any statement but ALTER ROLE', async () => {
  const w = world();
  const f = fake(w);
  const result = await dbUsersHelper(request('create'), f.deps);
  await dbUsersHelper(request('update', properties('7'), properties('0')), f.deps);
  const secrets = [GL_PASSWORD, SL_PASSWORD, passwordOf(w, GL), passwordOf(w, SL), w.roles.get('greenlight')!.verifier!, w.roles.get('scalelite')!.verifier!];
  const verifierPart = /SCRAM-SHA-256\$/;
  for (const line of f.lines) {
    for (const s of secrets) assert.ok(!line.includes(s), line);
    assert.doesNotMatch(line, verifierPart);
  }
  assert.ok(f.lines.some((l) => l.endsWith('PASSWORD <SCRAM-SHA-256 verifier>')));
  for (const s of secrets) assert.ok(!JSON.stringify(result).includes(s));
  for (const statement of f.sql) {
    for (const p of [GL_PASSWORD, SL_PASSWORD, passwordOf(w, GL), passwordOf(w, SL)]) assert.ok(!statement.includes(p), 'a clear password never reaches the database');
    if (!statement.startsWith('ALTER ROLE')) assert.doesNotMatch(statement, verifierPart);
  }
});

test('a failing statement fails the run with its name, cleaned of the verifier and the password', async () => {
  // A worst case: an error message that quotes the whole statement and the password.
  const echo = { sql: /^ALTER ROLE "greenlight"/, error: (sql: string) => Object.assign(new Error(`ERROR: near ${sql} and ${GL_PASSWORD}`), { name: 'BadRequestException' }) };
  const f = fake(world(), echo);
  await assert.rejects(dbUsersHelper(request('create'), f.deps), (e: Error) => {
    assert.match(e.message, /^ALTER ROLE "greenlight" WITH LOGIN NOCREATEROLE NOCREATEDB PASSWORD <SCRAM-SHA-256 verifier> failed: BadRequestException: ERROR: near ALTER ROLE "greenlight" WITH LOGIN NOCREATEROLE NOCREATEDB PASSWORD '<redacted>' and <redacted>$/);
    return true;
  });
  // Through the Lambda handler, the reason CloudFormation gets and the log hold the same cleaned text.
  const answers: string[] = [];
  const logged: string[] = [];
  const g = fake(world(), echo);
  const handler = lambdaHandler('db-users', (r) => dbUsersHelper(r, g.deps), async (_url, body) => { answers.push(body); }, (l) => logged.push(l));
  await handler({ RequestType: 'Create', ResponseURL: 'https://example.com/r', StackId: 's', RequestId: 'r', LogicalResourceId: 'DbUsers', ResourceProperties: properties() }, { getRemainingTimeInMillis: () => 60_000 });
  assert.equal(JSON.parse(answers[0]).Status, 'FAILED');
  for (const out of [answers[0], ...logged, ...g.lines]) assert.ok(!out.includes(GL_PASSWORD) && !/SCRAM-SHA-256\$/.test(out), out);
});

test('a Data API failure stops at that statement; a later run completes what is missing', async () => {
  const w = world();
  const f = fake(w, { sql: /^CREATE DATABASE "scalelite"/, error: () => Object.assign(new Error('ERROR: could not connect'), { name: 'DatabaseErrorException' }) });
  await assert.rejects(dbUsersHelper(request('create'), f.deps), /^Error: CREATE DATABASE "scalelite" OWNER "scalelite" failed: DatabaseErrorException: ERROR: could not connect$/);
  assert.ok(!w.databases.has('scalelite'));
  assert.ok(!f.sql.includes('REVOKE ALL ON DATABASE "scalelite" FROM PUBLIC'));
  await dbUsersHelper(request('update', properties(), properties()), fake(w).deps);
  assert.deepEqual(w.databases.get('scalelite'), { owner: 'scalelite', publicConnect: false });
});

test('refused: an existing role with SUPERUSER, REPLICATION or BYPASSRLS, the admin user itself, a secret for another user, a weak password', async () => {
  for (const flag of ['super', 'replication', 'bypassrls'] as const) {
    const w = world();
    w.roles.set('greenlight', { super: false, replication: false, bypassrls: false, createdb: false, login: true, [flag]: true });
    const f = fake(w);
    await assert.rejects(dbUsersHelper(request('create'), f.deps), /role greenlight exists and is a superuser/);
    assert.ok(!f.sql.some((s) => s.startsWith('ALTER ROLE')), flag);
  }
  const adminRole = [{ Role: ADMIN_USER, Database: 'greenlight', SecretArn: GL, CreateDb: 'false' }];
  const wm = world();
  wm.secrets.set(GL, { value: JSON.stringify({ username: ADMIN_USER, password: GL_PASSWORD }), version: 1 });
  await assert.rejects(dbUsersHelper(request('create', properties('0', adminRole)), fake(wm).deps), /role bbbadmin exists and is .* the admin user; refused/);

  const other = world();
  other.secrets.set(GL, { value: JSON.stringify({ username: 'scalelite', password: GL_PASSWORD }), version: 1 });
  const fo = fake(other);
  await assert.rejects(dbUsersHelper(request('create'), fo.deps), /the secret of greenlight names another user/);
  assert.deepEqual(fo.sql, [], 'nothing reaches the database before the secret is checked');
  for (const password of ['short', 'with space but long enough to pass the length check 123', 'ümlaut-password-long-enough-for-the-check-0123', 42]) {
    const weak = world();
    weak.secrets.set(GL, { value: JSON.stringify({ username: 'greenlight', password }), version: 1 });
    const fw = fake(weak);
    await assert.rejects(dbUsersHelper(request('create'), fw.deps), (e: Error) => /holds no password of at least 32 printable ASCII/.test(e.message) && !e.message.includes(String(password)));
    assert.deepEqual(fw.sql, []);
  }
  const noVersion = fake(world());
  const send = noVersion.deps.secrets.send;
  noVersion.deps.secrets.send = (async (c: any) => ({ ...((await send(c)) as object), VersionId: undefined })) as DbUsersDeps['secrets']['send'];
  await assert.rejects(dbUsersHelper(request('create'), noVersion.deps), /has no version id/);
});

test('properties: checked before any call', async () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ ...properties(), ClusterArn: '' }, /property ClusterArn/],
    [{ ...properties(), MasterSecretArn: undefined }, /property MasterSecretArn/],
    [{ ...properties(), PasswordRotation: 1 }, /property PasswordRotation/],
    [properties('0', []), /property Users must be a non-empty list/],
    [properties('0', 'greenlight'), /property Users must be a non-empty list/],
    [properties('0', [{ ...USERS[0], CreateDb: true }]), /Users\[0\]\.CreateDb must be "true" or "false"/],
    [properties('0', [null]), /Users\[0\]\.CreateDb/],
    [properties('0', [{ ...USERS[0], Role: 'Green"light' }]), /not a role or database name/],
    [properties('0', [{ ...USERS[0], Database: 'template1' }]), /not a role or database name/],
    [properties('0', [{ ...USERS[0], SecretArn: '' }]), /property SecretArn/],
    [properties('0', [USERS[0], { ...USERS[1], Role: 'greenlight' }]), /names a role twice/],
    [properties('0', [USERS[0], { ...USERS[1], Database: 'greenlight' }]), /names a database twice/],
  ];
  for (const [p, error] of cases) {
    const f = fake(world());
    await assert.rejects(dbUsersHelper(request('create', p), f.deps), error, JSON.stringify(p));
    assert.deepEqual([f.sql, f.secretCalls], [[], []]);
  }
});

test('delete keeps roles, databases and data: no SQL, no secret read, the same physical id', async () => {
  const w = world();
  await dbUsersHelper(request('create'), fake(w).deps);
  const f = fake(w);
  const result = await dbUsersHelper({ ...request('delete'), physicalId: `db-users:${CLUSTER}` }, f.deps);
  assert.deepEqual(result, { physicalId: `db-users:${CLUSTER}` });
  assert.deepEqual([f.sql, f.secretCalls], [[], []]);
  assert.deepEqual(f.lines, ['delete: roles, databases and their data are kept']);
  assert.ok(w.roles.has('greenlight') && w.databases.has('scalelite'));
});

test('the properties contract names exactly what the helper reads', () => {
  assert.deepEqual(Object.keys(DB_USERS_PROPERTIES).sort(), Object.keys(properties()).sort());
});

/** `send` that throws IAM's refusal of `action` for the first `times` commands of class `type` (all of them when Infinity). */
function refusing(send: (c: any) => Promise<unknown>, type: Function, action: string, times: number) {
  let refused = 0;
  return (async (c: any) => {
    if (c instanceof type && refused < times) {
      refused++;
      throw Object.assign(new Error(`User: arn:aws:sts::123456789012:assumed-role/bbb-example-helper-0000/bbb-example-db-users is not authorized to perform: ${action} on resource: x because no identity-based policy allows the ${action} action`), { name: 'AccessDeniedException' });
    }
    return send(c);
  }) as any;
}

test('IAM refuses calls until it has applied the role\'s policy (stage test1, rc.6): the helper waits and completes', async () => {
  const w = world();
  await dbUsersHelper(request('create'), fake(w).deps);
  const f = fake(w);
  f.deps.secrets.send = refusing(refusing(f.deps.secrets.send, GetSecretValueCommand, 'secretsmanager:GetSecretValue', 2), PutSecretValueCommand, 'secretsmanager:PutSecretValue', 1);
  f.deps.rds.send = refusing(f.deps.rds.send, ExecuteStatementCommand, 'rds-data:ExecuteStatement', 1);
  const result = await dbUsersHelper(request('update', properties('1'), properties('0')), f.deps);
  assert.deepEqual(Object.keys(result.data ?? {}).sort(), ['greenlight', 'scalelite']);
  assert.ok(verifies(w.roles.get('greenlight')?.verifier, passwordOf(w, GL)));
  // Put once, Get twice, ExecuteStatement once refused: four waits of 1, 1, 2 and 1 s.
  assert.deepEqual(f.clock.slept, [1000, 1000, 2000, 1000]);
  assert.deepEqual(f.lines.filter((l) => l.includes('refused')).map((l) => l.split(' ')[0]), ['PutSecretValue', 'GetSecretValue', 'GetSecretValue', 'ExecuteStatement']);
  assert.deepEqual(f.lines.filter((l) => l.includes(' allowed after ')).map((l) => l.replace(/ \(.*/, '')),
    ['PutSecretValue allowed after 2 attempts, 1.000 s after the first refusal', 'GetSecretValue allowed after 3 attempts, 3.000 s after the first refusal', 'ExecuteStatement allowed after 2 attempts, 1.000 s after the first refusal']);
});

test('IAM refuses for good: the run fails after the bound with the refusal, no SQL ran, no password in the text', async () => {
  const f = fake(world());
  f.deps.secrets.send = refusing(f.deps.secrets.send, GetSecretValueCommand, 'secretsmanager:GetSecretValue', Infinity);
  await assert.rejects(dbUsersHelper(request('create'), f.deps), (e: Error) => {
    // The bound of db-users is UNTIL_DEADLINE_MS (840 s): waits of 1, 2, 4, 8, 16 s, then 26 times 30 s.
    assert.match(e.message, /^GetSecretValue still refused after 32 attempt\(s\) over 811 s \(first refusal 1970-01-01T00:00:00\.000Z, last 1970-01-01T00:13:31\.000Z\): .*AccessDeniedException: User: .* is not authorized to perform: secretsmanager:GetSecretValue/);
    assert.ok(!e.message.includes(GL_PASSWORD));
    return true;
  });
  assert.deepEqual(f.sql, []);
  // The deadline ends the waiting when it comes first (the fake clock starts at 0).
  const late = fake(world());
  late.deps.rds.send = refusing(late.deps.rds.send, ExecuteStatementCommand, 'rds-data:ExecuteStatement', Infinity);
  await assert.rejects(dbUsersHelper({ ...request('create'), deadline: 20_000 }, late.deps), /^Error: SELECT \.\.\. FROM pg_roles WHERE rolname = 'greenlight' failed: Error: ExecuteStatement still refused after 5 attempt\(s\) over 15 s/);
});

test('a refusal\'s log line carries its text, cleaned of the new password and the verifier, even when the text echoed the request (canary)', async () => {
  const w = world();
  await dbUsersHelper(request('create'), fake(w).deps);
  const f = fake(w);
  // Worst case: the refusal repeats the request, with the new password (PutSecretValue) and the verifier (ALTER ROLE).
  const echo = (c: any) => Object.assign(new Error(`User: r is not authorized to perform: x; request ${JSON.stringify(c.input)}`), { name: 'AccessDeniedException' });
  const secretsSend = f.deps.secrets.send;
  const rdsSend = f.deps.rds.send;
  let puts = 0;
  let alters = 0;
  f.deps.secrets.send = (async (c: any) => { if (c instanceof PutSecretValueCommand && puts++ === 0) throw echo(c); return (secretsSend as any)(c); }) as any;
  f.deps.rds.send = (async (c: any) => { if (String(c.input.sql).startsWith('ALTER ROLE') && alters++ === 0) throw echo(c); return (rdsSend as any)(c); }) as any;
  await dbUsersHelper(request('update', properties('1'), properties('0')), f.deps);
  const first = f.lines.filter((l) => / refused \(attempt 1, .*\): /.test(l));
  assert.equal(first.length, 2);
  for (const l of first) assert.match(l, /is not authorized to perform: x; request .*<redacted>/);
  for (const secret of [passwordOf(w, GL), passwordOf(w, SL), w.roles.get('greenlight')!.verifier!]) {
    assert.ok(!f.lines.some((l) => l.includes(secret)), 'a secret in the log');
  }
});
