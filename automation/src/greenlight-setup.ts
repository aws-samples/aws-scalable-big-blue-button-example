import { DescribeTasksCommand, RunTaskCommand, StopTaskCommand } from '@aws-sdk/client-ecs';
import type { ECSClient, Task } from '@aws-sdk/client-ecs';
import { untilAllowed } from './iam-wait.ts';
import { list, text } from './lifecycle.ts';
import type { Request, Result } from './lifecycle.ts';

/**
 * Deploy helper greenlight-setup: runs the one-off Greenlight setup task (src/greenlight-command.ts) on Fargate,
 * waits until it has stopped and fails unless its container ended with exit code 0.
 *
 * Properties (CloudFormation custom resource or Terraform input):
 *   Cluster, TaskDefinition (ARNs), ContainerName, Subnets, SecurityGroups (lists), AssignPublicIp (ENABLED|DISABLED),
 *   TimeoutSeconds (optional, default DEFAULT_TIMEOUT_SECONDS). Any other property only makes CloudFormation run it again.
 * Delete does nothing: the administrator and the settings live in Greenlight's database, which outlives this resource.
 * The helper never sees the administrator's password and passes no overrides, so nothing secret reaches RunTask,
 * DescribeTasks or CloudTrail.
 */

export const STARTED_BY = 'greenlight-setup';
export const POLL_MS = 10_000;
/**
 * Greenlight's bin/start needs about 2 minutes for assets and migrations (frontend-stack.ts); Fargate start and image
 * pull come on top. shortcut: not measured in an account; a proof run reads the real duration and may lower it.
 */
export const DEFAULT_TIMEOUT_SECONDS = 780;
/**
 * How long RunTask may wait for IAM after its first refusal: shorter than the other helpers' wait (UNTIL_DEADLINE_MS),
 * because the setup task still needs its time after RunTask; after a 571 s wait 299 s are left until the deadline.
 */
export const RUNTASK_WAIT_MS = 600_000;

export interface SetupDeps {
  readonly ecs: Pick<ECSClient, 'send'>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  readonly log: (line: string) => void;
}

export async function greenlightSetup(request: Request, deps: SetupDeps): Promise<Result> {
  const physicalId = request.physicalId ?? STARTED_BY;
  if (request.action === 'delete') {
    deps.log('delete: nothing to undo, the administrator and the site settings stay in the database');
    return { physicalId };
  }
  const p = request.properties;
  const cluster = text(p, 'Cluster');
  const containerName = text(p, 'ContainerName');
  const assignPublicIp = text(p, 'AssignPublicIp');
  if (assignPublicIp !== 'ENABLED' && assignPublicIp !== 'DISABLED') throw new Error(`property AssignPublicIp must be ENABLED or DISABLED, got ${JSON.stringify(assignPublicIp)}`);
  const timeoutSeconds = p.TimeoutSeconds === undefined ? DEFAULT_TIMEOUT_SECONDS : Number(p.TimeoutSeconds);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds <= 0) throw new Error(`property TimeoutSeconds must be a positive whole number, got ${JSON.stringify(p.TimeoutSeconds)}`);

  // RunTask is the first call; IAM refuses it (or the iam:PassRole in it) until it has applied the role's policy.
  const run = await untilAllowed('RunTask', () => deps.ecs.send(new RunTaskCommand({
    cluster,
    taskDefinition: text(p, 'TaskDefinition'),
    count: 1,
    capacityProviderStrategy: [{ capacityProvider: 'FARGATE', weight: 1 }],
    platformVersion: '1.4.0',
    networkConfiguration: { awsvpcConfiguration: { subnets: list(p, 'Subnets'), securityGroups: list(p, 'SecurityGroups'), assignPublicIp } },
    startedBy: STARTED_BY,
    propagateTags: 'TASK_DEFINITION',
    enableECSManagedTags: true,
  })), { deadline: request.deadline, waitMs: RUNTASK_WAIT_MS }, deps);
  const taskArn = run.tasks?.[0]?.taskArn;
  if (!taskArn || (run.failures ?? []).length > 0) {
    const why = (run.failures ?? []).map((f) => `${f.arn ?? ''} ${f.reason ?? ''} ${f.detail ?? ''}`.trim()).join('; ') || 'no task in the answer';
    throw new Error(`RunTask started no setup task: ${why}`);
  }
  deps.log(`started ${taskArn}`);

  const until = Math.min(request.deadline, deps.now() + timeoutSeconds * 1000);
  let status = '';
  for (;;) {
    const described = await deps.ecs.send(new DescribeTasksCommand({ cluster, tasks: [taskArn] }));
    const task = described.tasks?.[0];
    if (!task) throw new Error(`DescribeTasks does not know ${taskArn}: ${JSON.stringify(described.failures ?? [])}`);
    if (task.lastStatus !== status) {
      status = task.lastStatus ?? '';
      deps.log(`${taskArn}: ${status}`);
    }
    if (status === 'STOPPED') return finish(task, containerName, physicalId, deps);
    if (deps.now() + POLL_MS > until) {
      await deps.ecs.send(new StopTaskCommand({ cluster, task: taskArn, reason: `${STARTED_BY}: no result within ${timeoutSeconds} s` }));
      throw new Error(`setup task ${taskArn} did not stop in time (limit ${timeoutSeconds} s or the Lambda timeout); stopped it`);
    }
    await deps.sleep(POLL_MS);
  }
}

function finish(task: Task, containerName: string, physicalId: string, deps: SetupDeps): Result {
  const container = task.containers?.find((c) => c.name === containerName);
  if (container?.exitCode === 0) {
    deps.log(`${task.taskArn}: ${containerName} exit code 0`);
    return { physicalId };
  }
  const exit = container?.exitCode === undefined ? 'no exit code (it never ran)' : `exit code ${container.exitCode}`;
  const detail = [container?.reason, task.stopCode, task.stoppedReason].filter(Boolean).join(', ');
  throw new Error(`setup task ${task.taskArn} failed: ${containerName} ${exit}${detail ? ` (${detail})` : ''}; its log is in the task's log group`);
}
