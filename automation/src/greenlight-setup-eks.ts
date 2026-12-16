import { DEFAULT_TIMEOUT_SECONDS, POLL_MS } from './greenlight-setup.ts';
import type { K8sClient, K8sObject } from './k8s.ts';

/**
 * The Greenlight setup with platform eks (landing E05), the counterpart of src/greenlight-setup.ts: there the helper runs
 * the one-off ECS task and waits for its exit code; here the applier (src/k8s-apply.ts) runs the Job greenlight-setup
 * of the Frontend layer the same way, with the same container command (src/greenlight-command.ts).
 * - Before the apply, a Job of the same name goes, with its pods, and the applier waits until it is gone: the pod
 *   template of a Job cannot change, and each create or update of the layer runs the setup again, as on ECS.
 * - After the apply it waits until the Job is Complete, or fails with the Job's own reason when it is Failed (its
 *   activeDeadlineSeconds included). The setup's output stays in the pod's log; the applier reads no log.
 */

const JOB = { apiVersion: 'batch/v1', plural: 'jobs' } as const;

export interface JobDeps {
  readonly sleep: (ms: number) => Promise<unknown>;
  readonly now: () => number;
  readonly log: (line: string) => void;
  /** Epoch ms after which nothing more may be waited for (the request's deadline). */
  readonly deadline: number;
}

const ref = (job: K8sObject) => ({ ...JOB, namespace: job.metadata.namespace, name: job.metadata.name });
const label = (job: K8sObject) => `Job ${job.metadata.namespace}/${job.metadata.name}`;

/** Removes the previous run of `job` (and its pods) and waits until the API no longer has it. */
export async function replaceJob(client: K8sClient, job: K8sObject, deps: JobDeps): Promise<void> {
  const r = ref(job);
  const removed = await client.remove(r, 0, 'Background');
  if (removed === 'absent') return;
  deps.log(`k8s-apply: ${label(job)}: the previous run is ${removed === 'deleted' ? 'deleted' : 'being deleted'}; waiting until it is gone`);
  while ((await client.get(r)) !== undefined) {
    if (deps.now() + POLL_MS > deps.deadline) throw new Error(`k8s-apply: ${label(job)}: the previous run was not gone before the deadline`);
    await deps.sleep(POLL_MS);
  }
}

const condition = (o: K8sObject, type: string) => ((o as { status?: { conditions?: { type: string; status: string; reason?: string; message?: string }[] } }).status?.conditions ?? [])
  .find((c) => c.type === type && c.status === 'True');

/** Waits until `job` is Complete; throws when it is Failed, when it disappears, or at its own limit plus one poll. */
export async function waitForJob(client: K8sClient, job: K8sObject, deps: JobDeps): Promise<void> {
  const seconds = Number((job as { spec?: { activeDeadlineSeconds?: unknown } }).spec?.activeDeadlineSeconds ?? DEFAULT_TIMEOUT_SECONDS);
  const until = Math.min(deps.deadline, deps.now() + seconds * 1000 + POLL_MS);
  for (;;) {
    const current = await client.get(ref(job));
    if (current === undefined) throw new Error(`k8s-apply: ${label(job)} disappeared while it ran`);
    if (condition(current, 'Complete')) {
      deps.log(`k8s-apply: ${label(job)}: complete`);
      return;
    }
    const failed = condition(current, 'Failed');
    if (failed) throw new Error(`k8s-apply: ${label(job)} failed: ${[failed.reason, failed.message].filter(Boolean).join(', ') || 'no reason'}; its log is in the pod's log`);
    if (deps.now() + POLL_MS > until) throw new Error(`k8s-apply: ${label(job)} did not finish within ${seconds} s or the deadline`);
    await deps.sleep(POLL_MS);
  }
}
