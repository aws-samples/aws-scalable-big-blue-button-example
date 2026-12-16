/**
 * One calling convention for every deploy helper, whoever calls it:
 *
 * - CloudFormation, with the helper's function as the service token of a custom resource: the event carries
 *   RequestType and ResponseURL. The helper answers with an HTTPS PUT to that URL, also when its work fails,
 *   so that a stack never waits for an answer that does not come.
 * - Terraform, through aws_lambda_invocation: the input is the properties themselves. With lifecycle_scope CRUD
 *   Terraform adds tf.action (create, update, delete) and tf.prev_input. The result is the return value; a
 *   failure is a thrown error, which Terraform reports as a failed apply.
 *
 * The event is never logged: a ResponseURL is a presigned URL that lets anyone holding it answer for the stack.
 */

export type Action = 'create' | 'update' | 'delete';

export interface Request {
  readonly action: Action;
  readonly properties: Record<string, unknown>;
  readonly oldProperties?: Record<string, unknown>;
  /** The id CloudFormation knows the resource by; absent on create and in a Terraform call. */
  readonly physicalId?: string;
  /** The ARN of the stack that sent the request; absent in a Terraform call. */
  readonly stackId?: string;
  /** Epoch milliseconds by which the work must have ended, so that the answer still goes out. */
  readonly deadline: number;
}

export interface Result {
  readonly physicalId: string;
  /** Values CloudFormation offers as Fn::GetAtt; never a secret. */
  readonly data?: Record<string, string>;
}

export type Helper = (request: Request) => Promise<Result>;

export interface LambdaContext {
  getRemainingTimeInMillis(): number;
}

interface CfnEvent {
  readonly RequestType: 'Create' | 'Update' | 'Delete';
  readonly ResponseURL: string;
  readonly StackId: string;
  readonly RequestId: string;
  readonly LogicalResourceId: string;
  readonly PhysicalResourceId?: string;
  readonly ResourceProperties: Record<string, unknown>;
  readonly OldResourceProperties?: Record<string, unknown>;
}

/** Time kept back from the Lambda timeout for the answer to CloudFormation. */
export const ANSWER_MARGIN_MS = 30_000;

/** The physical id of a resource whose create failed before it had one. */
export const NOT_CREATED = 'not-created';

/** CloudFormation shows at most this much of a failure reason. */
const MAX_REASON = 1000;

const isCfn = (event: unknown): event is CfnEvent =>
  typeof event === 'object' && event !== null && 'RequestType' in event && 'ResponseURL' in event;

/** Properties without what CloudFormation adds for itself. */
function own(properties: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!properties) return undefined;
  const { ServiceToken: _token, ServiceTimeout: _timeout, ...rest } = properties;
  return rest;
}

export async function putResponse(url: string, body: string): Promise<void> {
  // The presigned URL signs no content type, so none is sent.
  const response = await fetch(url, { method: 'PUT', body, headers: { 'content-type': '' } });
  if (!response.ok) throw new Error(`CloudFormation did not take the answer: HTTP ${response.status}`);
}

export const errorText = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

/** `line` with each of `secrets` replaced by <redacted>. */
export function redacted(line: string, secrets: readonly string[]): string {
  for (const s of secrets) line = line.replaceAll(s, '<redacted>');
  return line;
}

/** The Lambda handler of a helper: one entry point for CloudFormation and Terraform. */
export function lambdaHandler(name: string, helper: Helper, put: typeof putResponse = putResponse, log = console.log) {
  return async (event: unknown, context: LambdaContext): Promise<Result | undefined> => {
    const deadline = Date.now() + context.getRemainingTimeInMillis() - ANSWER_MARGIN_MS;
    if (!isCfn(event)) {
      const { tf, ...properties } = (event ?? {}) as { tf?: { action?: Action; prev_input?: Record<string, unknown> } } & Record<string, unknown>;
      const action = tf?.action ?? 'create';
      if (!['create', 'update', 'delete'].includes(action)) throw new Error(`${name}: unknown action ${JSON.stringify(action)}`);
      log(`${name}: ${action} (direct call)`);
      return helper({ action, properties, oldProperties: tf?.prev_input, deadline });
    }
    log(`${name}: ${event.RequestType} ${event.LogicalResourceId}`);
    let answer: Record<string, unknown>;
    try {
      const result = await helper({
        action: event.RequestType.toLowerCase() as Action,
        properties: own(event.ResourceProperties) ?? {},
        oldProperties: own(event.OldResourceProperties),
        physicalId: event.PhysicalResourceId,
        stackId: event.StackId,
        deadline,
      });
      answer = { Status: 'SUCCESS', PhysicalResourceId: result.physicalId, Data: result.data };
      log(`${name}: ${event.RequestType} done`);
    } catch (e) {
      const reason = errorText(e).slice(0, MAX_REASON);
      log(`${name}: ${event.RequestType} failed: ${reason}`);
      answer = { Status: 'FAILED', Reason: reason, PhysicalResourceId: event.PhysicalResourceId ?? NOT_CREATED };
    }
    await put(event.ResponseURL, JSON.stringify({ ...answer, StackId: event.StackId, RequestId: event.RequestId, LogicalResourceId: event.LogicalResourceId }));
    return undefined;
  };
}

/** A property that must be a non-empty string. */
export function text(properties: Record<string, unknown>, name: string): string {
  const value = properties[name];
  if (typeof value !== 'string' || value === '') throw new Error(`property ${name} must be a non-empty string, got ${JSON.stringify(value)}`);
  return value;
}

/** A property that must be a non-empty list of non-empty strings. */
export function list(properties: Record<string, unknown>, name: string): string[] {
  const value = properties[name];
  if (!Array.isArray(value) || value.length === 0 || !value.every((v) => typeof v === 'string' && v !== '')) {
    throw new Error(`property ${name} must be a non-empty list of strings, got ${JSON.stringify(value)}`);
  }
  return value;
}
