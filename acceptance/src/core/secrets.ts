// Secret references of the target: a Secrets Manager secret by ARN, or environment variables. Every value read here
// goes into the redactor before anything else sees it; an environment variable is removed after it is read.
import type { Redactor } from './redact.ts';
import type { AdminRef, SecretRef } from './target.ts';

export type ReadSecret = (arn: string) => Promise<string>;

/** Reads a secret by ARN with the AWS SDK (installed with the package's development dependencies). */
export const awsReadSecret: ReadSecret = async (arn) => {
  const { SecretsManagerClient, GetSecretValueCommand } = await import('@aws-sdk/client-secrets-manager');
  const region = arn.split(':')[3];
  const r = await new SecretsManagerClient({ region }).send(new GetSecretValueCommand({ SecretId: arn }));
  return r.SecretString ?? '';
};

function fromEnv(name: string, env: NodeJS.ProcessEnv): string {
  const v = env[name];
  delete env[name];
  if (!v) throw new Error(`environment variable ${name} is not set`);
  return v;
}

export async function resolveSecret(ref: SecretRef, redactor: Redactor, read: ReadSecret = awsReadSecret, env = process.env): Promise<string> {
  const v = 'env' in ref ? fromEnv(ref.env, env) : await read(ref.secretArn);
  redactor.add(v);
  return v;
}

export async function resolveAdmin(ref: AdminRef, redactor: Redactor, read: ReadSecret = awsReadSecret, env = process.env): Promise<{ email: string; password: string }> {
  const parse = (raw: string) => {
    redactor.add(raw); // before anything can echo it
    try {
      return JSON.parse(raw) as { email: string; password: string };
    } catch {
      // JSON.parse quotes the start of its input in its message: never pass that on.
      throw new Error('the Greenlight administrator secret is not JSON with email and password');
    }
  };
  const admin = 'secretArn' in ref ? parse(await read(ref.secretArn)) : { email: fromEnv(ref.emailEnv, env), password: fromEnv(ref.passwordEnv, env) };
  if (!admin.email || !admin.password) throw new Error('the Greenlight administrator secret has no email or no password');
  redactor.add(admin.password);
  redactor.add(admin.email);
  return admin;
}
