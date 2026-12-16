import { createHash, createHmac, pbkdf2Sync, randomBytes, randomInt } from 'node:crypto';
import { ExecuteStatementCommand } from '@aws-sdk/client-rds-data';
import type { RDSDataClient, SqlParameter } from '@aws-sdk/client-rds-data';
import { GetSecretValueCommand, PutSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import type { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { UNTIL_DEADLINE_MS, untilAllowed } from './iam-wait.ts';
import type { Waiting } from './iam-wait.ts';
import { errorText, redacted, text } from './lifecycle.ts';
import type { Request, Result } from './lifecycle.ts';

/**
 * Deploy helper db-users: one PostgreSQL login role and one database per application on the Aurora
 * cluster, so that Greenlight and Scalelite no longer use the admin secret, which RDS rotates every 7 days.
 *
 * The helper runs outside the VPC and talks SQL through the RDS Data API (rds-data:ExecuteStatement) with the admin
 * secret; no connection, no NAT, no endpoint. Each statement is its own call without a transaction, so CREATE DATABASE,
 * which PostgreSQL refuses inside a transaction block, runs as it must.
 *
 * Properties (all strings, as CloudFormation passes them; DB_USERS_PROPERTIES is the contract):
 *   ClusterArn, MasterSecretArn, PasswordRotation, Users: a list of { Role, Database, SecretArn, CreateDb ("true"|"false") }.
 *
 * Create and update, per user, each step safe to repeat:
 * 1. Only on an update whose PasswordRotation differs from the previous one: a new random password into the user's
 *    secret (PutSecretValue). This is the only rotation; nothing rotates on its own.
 * 2. The password from the user's secret (JSON username and password; username must equal Role).
 * 3. The role: CREATE ROLE when missing (LOGIN, no SUPERUSER, CREATEROLE, REPLICATION or BYPASSRLS; CREATEDB only where
 *    the application's start needs it), refused when an existing role of that name has any of those or is the admin user.
 *    ALTER ROLE then sets LOGIN, CREATEDB as asked, NOCREATEROLE and the password, as a SCRAM-SHA-256 verifier computed
 *    here: the clear password never reaches the database, so no PostgreSQL log line (a failed statement is logged with
 *    its text) can hold it.
 * 4. GRANT <role> TO CURRENT_USER: since PostgreSQL 16 only a member of a role may make it the owner of a database.
 * 5. The database: CREATE DATABASE ... OWNER <role> when missing, ALTER DATABASE ... OWNER TO <role> when another owns
 *    it; then REVOKE ALL ON DATABASE ... FROM PUBLIC, so only its owner (and members of it, the admin user) may connect.
 * Data: one attribute per role, the version id of its secret; a service puts it into its task definition and so
 * restarts with a rotated password.
 * Delete: nothing. Roles, databases and their data stay; with retainData false the cluster goes with the stack anyway.
 *
 * Every call IAM refuses is repeated until IAM has applied the helper role's policy (src/iam-wait.ts), up to
 * UNTIL_DEADLINE_MS after its first refusal.
 *
 * Never logged, returned or put into a failure reason: a password or a verifier. Every error message is cleaned of
 * both before it leaves this module.
 */

export const DB_USERS_PROPERTIES = {
  ClusterArn: 'ARN of the Aurora PostgreSQL cluster, Data API enabled',
  MasterSecretArn: 'ARN of the admin user secret the Data API logs in with (RDS-managed)',
  PasswordRotation: 'a number as a string; a change on update gives every user a new password (config aurora.passwordRotation, default 0)',
  Users: 'list of { Role, Database, SecretArn, CreateDb: "true" or "false" }: one login role, its secret (JSON username, password) and the database it owns',
} as const;

/** The database the helper connects to; it exists in every PostgreSQL cluster. */
export const MAINTENANCE_DATABASE = 'postgres';
/** PostgreSQL's default scram_iterations. */
export const SCRAM_ITERATIONS = 4096;
/** Length of a password the helper makes on rotation: letters and digits, like the deploy's generated ones. */
export const PASSWORD_LENGTH = 64;
const MIN_PASSWORD_LENGTH = 32;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** A role or database name the helper accepts: lower-case, not a PostgreSQL or RDS name of its own. */
const IDENTIFIER = /^[a-z][a-z0-9_]{0,62}$/;
const RESERVED = /^(pg_|rds)|^(postgres|template0|template1|public|current_user|session_user|current_role|none)$/;

export function identifier(name: string): string {
  if (!IDENTIFIER.test(name) || RESERVED.test(name)) throw new Error(`${JSON.stringify(name)} is not a role or database name this helper manages (lower-case letters, digits and _, not reserved)`);
  return `"${name.replaceAll('"', '""')}"`;
}

/** A SQL string literal; standard_conforming_strings is on (the PostgreSQL default), so only ' needs doubling. */
export const literal = (value: string): string => `'${value.replaceAll("'", "''")}'`;

/**
 * The SCRAM-SHA-256 verifier PostgreSQL stores for a password (RFC 5802, RFC 7677; PostgreSQL scram_build_secret):
 * SCRAM-SHA-256$<iterations>:<salt>$<StoredKey>:<ServerKey>. PostgreSQL stores a password given in this form as it is.
 * The password must be printable ASCII, for which SASLprep changes nothing.
 */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16), iterations = SCRAM_ITERATIONS): string {
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

export const newPassword = (): string => Array.from({ length: PASSWORD_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

export interface DbUser {
  readonly role: string;
  readonly database: string;
  readonly secretArn: string;
  readonly createDb: boolean;
}

export interface DbUsersDeps extends Waiting {
  readonly rds: Pick<RDSDataClient, 'send'>;
  readonly secrets: Pick<SecretsManagerClient, 'send'>;
}

function users(value: unknown): DbUser[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`property Users must be a non-empty list, got ${JSON.stringify(value)}`);
  const list = value.map((u, i) => {
    const entry = (typeof u === 'object' && u !== null ? u : {}) as Record<string, unknown>;
    const createDb = entry.CreateDb;
    if (createDb !== 'true' && createDb !== 'false') throw new Error(`Users[${i}].CreateDb must be "true" or "false", got ${JSON.stringify(createDb)}`);
    const user = { role: text(entry, 'Role'), database: text(entry, 'Database'), secretArn: text(entry, 'SecretArn'), createDb: createDb === 'true' };
    identifier(user.role);
    identifier(user.database);
    return user;
  });
  for (const key of ['role', 'database'] as const) {
    if (new Set(list.map((u) => u[key])).size !== list.length) throw new Error(`property Users names a ${key} twice`);
  }
  return list;
}

/** The error without any of `secrets` in its text, before anyone logs or reports it. */
function cleaned(e: unknown, secrets: readonly string[]): Error {
  return new Error(redacted(e instanceof Error && e.name === 'Error' ? e.message : errorText(e), secrets));
}

type Field = { booleanValue?: boolean; stringValue?: string; isNull?: boolean };

export async function dbUsersHelper(request: Request, deps: DbUsersDeps): Promise<Result> {
  const p = request.properties;
  const clusterArn = text(p, 'ClusterArn');
  const physicalId = `db-users:${clusterArn}`;
  if (request.action === 'delete') {
    deps.log('delete: roles, databases and their data are kept');
    return { physicalId };
  }
  const adminSecretArn = text(p, 'MasterSecretArn');
  const rotation = text(p, 'PasswordRotation');
  const list = users(p.Users);
  const rotate = request.action === 'update' && request.oldProperties?.PasswordRotation !== undefined && request.oldProperties.PasswordRotation !== rotation;

  const hidden: string[] = [];
  // A refusal's log line carries the refusal's text, so it is cleaned like an error.
  const waiting = { ...deps, log: (line: string) => deps.log(redacted(line, hidden)) };
  const allowed = <T>(what: string, call: () => Promise<T>): Promise<T> =>
    untilAllowed(what, call, { deadline: request.deadline, waitMs: UNTIL_DEADLINE_MS }, waiting);
  // `shown` is what the log and a failure name: the statement, with <SCRAM-SHA-256 verifier> for the verifier.
  const sql = async (statement: string, shown: string, parameters?: SqlParameter[]): Promise<Field[][]> => {
    deps.log(`sql: ${shown}`);
    try {
      const { records } = await allowed('ExecuteStatement', () => deps.rds.send(new ExecuteStatementCommand({
        resourceArn: clusterArn, secretArn: adminSecretArn, database: MAINTENANCE_DATABASE, sql: statement, parameters,
      })));
      return (records ?? []) as Field[][];
    } catch (e) {
      throw new Error(`${shown} failed: ${errorText(e)}`);
    }
  };
  const name = (value: string): SqlParameter[] => [{ name: 'name', value: { stringValue: value } }];

  const data: Record<string, string> = {};
  for (const user of list) {
    const role = identifier(user.role);
    const database = identifier(user.database);
    try {
      if (rotate) {
        const password = newPassword();
        hidden.push(password);
        await allowed('PutSecretValue', () => deps.secrets.send(new PutSecretValueCommand({ SecretId: user.secretArn, SecretString: JSON.stringify({ username: user.role, password }) })));
        deps.log(`${user.role}: new password stored (PasswordRotation ${rotation})`);
      }
      const { SecretString, VersionId } = await allowed('GetSecretValue', () => deps.secrets.send(new GetSecretValueCommand({ SecretId: user.secretArn })));
      const stored = JSON.parse(SecretString ?? '{}') as { username?: unknown; password?: unknown };
      if (typeof stored.password === 'string' && stored.password !== '') hidden.push(stored.password);
      if (stored.username !== user.role) throw new Error(`the secret of ${user.role} names another user`);
      if (typeof stored.password !== 'string' || stored.password.length < MIN_PASSWORD_LENGTH || !/^[\x21-\x7e]+$/.test(stored.password)) {
        throw new Error(`the secret of ${user.role} holds no password of at least ${MIN_PASSWORD_LENGTH} printable ASCII characters`);
      }
      if (!VersionId) throw new Error(`the secret of ${user.role} has no version id`);
      const verifier = scramVerifier(stored.password);
      hidden.push(verifier);

      const [existing] = await sql('SELECT rolsuper, rolreplication, rolbypassrls, rolname = current_user FROM pg_catalog.pg_roles WHERE rolname = :name',
        `SELECT ... FROM pg_roles WHERE rolname = '${user.role}'`, name(user.role));
      const createDb = user.createDb ? 'CREATEDB' : 'NOCREATEDB';
      if (existing === undefined) {
        const create = `CREATE ROLE ${role} WITH LOGIN NOSUPERUSER NOCREATEROLE NOREPLICATION NOBYPASSRLS ${createDb}`;
        await sql(create, create);
      } else if (existing.some((f) => f.booleanValue === true)) {
        throw new Error(`role ${user.role} exists and is a superuser, a replication or BYPASSRLS role, or the admin user; refused`);
      }
      await sql(`ALTER ROLE ${role} WITH LOGIN NOCREATEROLE ${createDb} PASSWORD ${literal(verifier)}`,
        `ALTER ROLE ${role} WITH LOGIN NOCREATEROLE ${createDb} PASSWORD <SCRAM-SHA-256 verifier>`);
      const grant = `GRANT ${role} TO CURRENT_USER`;
      await sql(grant, grant);
      const [owner] = await sql('SELECT pg_catalog.pg_get_userbyid(datdba) FROM pg_catalog.pg_database WHERE datname = :name',
        `SELECT owner FROM pg_database WHERE datname = '${user.database}'`, name(user.database));
      if (owner === undefined) {
        const create = `CREATE DATABASE ${database} OWNER ${role}`;
        await sql(create, create);
      } else if (owner[0]?.stringValue !== user.role) {
        const alter = `ALTER DATABASE ${database} OWNER TO ${role}`;
        await sql(alter, alter);
      }
      const revoke = `REVOKE ALL ON DATABASE ${database} FROM PUBLIC`;
      await sql(revoke, revoke);
      data[user.role] = VersionId;
      deps.log(`${user.role}: role, password and database ${user.database} in place`);
    } catch (e) {
      throw cleaned(e, hidden);
    }
  }
  return { physicalId, data };
}
