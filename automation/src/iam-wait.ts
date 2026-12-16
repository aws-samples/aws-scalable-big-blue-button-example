import { errorText } from './lifecycle.ts';

/**
 * A deploy helper's first calls come seconds after its role got its policy: Terraform creates aws_iam_role_policy, then
 * the function, then calls it through aws_lambda_invocation; CloudFormation keeps the same order. IAM applies a policy
 * change eventually, so for a while it can refuse a call the policy allows. On stage test1 (Terraform form, 8.0.0-rc.6)
 * GetSecretValue of db-users was refused 8 s and again 5 min 37 s after PutRolePolicy, in the same Lambda session.
 *
 * In apply #3 the same call was allowed between 11 min 25 s and 12 min 32 s after PutRolePolicy (TF-FIX1-verify).
 *
 * untilAllowed repeats a call that IAM refused, with waits doubling from FIRST_WAIT_MS to WAIT_CAP_MS, for at most the
 * caller's waitMs after the first refusal and never past the request's deadline (the Lambda timeout less the answer
 * margin). Any other error goes through at once. A call IAM refuses has not run, so repeating it changes nothing twice.
 * Each refusal is logged with its time (UTC, ms), the first one with the refusal's text; an answer after refusals is
 * logged with the number of attempts and the seconds since the first refusal, so a stage run can read the real delay.
 */

/**
 * The wait of a helper that has only a few short calls left after the refused one (db-users, smtp-password,
 * generation-guard): every helper's Lambda timeout is 900 s (terraform/modules/frontend/helpers.tf and
 * modules/media/{guard,presentation}.tf; HELPER_TIMEOUT in cdk/lib/deploy-helpers.ts), the request deadline comes
 * ANSWER_MARGIN_MS (30 s) before it, at 870 s; this bound keeps 30 s more for the calls after the wait.
 * CloudFormation waits for the custom resource's answer up to its ServiceTimeout (16 min); Terraform's
 * aws_lambda_invocation (provider 6.72.0) is one synchronous Invoke with no timeout of its own.
 */
export const UNTIL_DEADLINE_MS = 840_000;
export const FIRST_WAIT_MS = 1_000;
export const WAIT_CAP_MS = 30_000;

export interface Waiting {
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  readonly log: (line: string) => void;
}

/** An IAM refusal: the AWS SDK's AccessDeniedException (JSON services) or AccessDenied (IAM), or IAM's own wording. */
export function isDenied(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  return e.name === 'AccessDeniedException' || e.name === 'AccessDenied' || /\bis not authorized to perform\b/.test(e.message);
}

/**
 * A Kubernetes refusal of a kube function's call (landing F6): EKS answers 401 until it has applied the caller's access
 * entry and 403 until its access policy or RBAC binding applies. The kube function throws the client's K8sError ("HTTP 403
 * Forbidden: ..."); its invoker (handlers/scaler-eks.ts kubeInvoker) prefixes "kube <op>: ". In PE1d the applier's
 * access entry answered 39 s after CREATE_COMPLETE.
 */
export function isKubeDenied(e: unknown): boolean {
  return e instanceof Error && /^(?:kube [a-z]+: )?HTTP 40[13]\b/.test(e.message);
}

export interface Bound {
  /** The request's deadline (epoch ms): no wait ends after it. */
  readonly deadline: number;
  /** The longest time after the first refusal, in ms, that a wait may end at. */
  readonly waitMs: number;
}

const utc = (ms: number): string => new Date(ms).toISOString();

/** The result of `call`, repeated while IAM refuses it (or what `denied` names a refusal), within `bound`. */
export async function untilAllowed<T>(what: string, call: () => Promise<T>, bound: Bound, deps: Waiting, denied: (e: unknown) => boolean = isDenied): Promise<T> {
  let first: number | undefined;
  for (let attempt = 1; ; attempt++) {
    let result: T;
    try {
      result = await call();
    } catch (e) {
      if (!denied(e)) throw e;
      const now = deps.now();
      first ??= now;
      const wait = Math.min(WAIT_CAP_MS, FIRST_WAIT_MS * 2 ** (attempt - 1));
      if (now + wait > Math.min(first + bound.waitMs, bound.deadline)) {
        throw new Error(`${what} still refused after ${attempt} attempt(s) over ${Math.round((now - first) / 1000)} s (first refusal ${utc(first)}, last ${utc(now)}): either IAM has not applied the role's policy yet or the policy lacks this right; ${errorText(e)}`);
      }
      // The first refusal carries IAM's text (the caller, the action, the resource; no request value), later ones only their time.
      deps.log(`${what} refused (attempt ${attempt}, ${utc(now)})${attempt === 1 ? `: ${errorText(e)};` : ';'} IAM may not have applied the role's policy yet, next attempt in ${wait / 1000} s`);
      await deps.sleep(wait);
      continue;
    }
    if (first !== undefined) {
      const now = deps.now();
      deps.log(`${what} allowed after ${attempt} attempts, ${((now - first) / 1000).toFixed(3)} s after the first refusal (${utc(first)} to ${utc(now)})`);
    }
    return result;
  }
}
