import {
  CompleteLifecycleActionCommand, CreateOrUpdateTagsCommand, DeleteTagsCommand, RecordLifecycleActionHeartbeatCommand, SetDesiredCapacityCommand,
} from '@aws-sdk/client-auto-scaling';
import { act } from './act.ts';
import type { ActDeps, ActResult, ActSettings } from './act.ts';
import { ANNOTATION_PREFIX } from './kube.ts';
import type { KubeRequest, KubeResponse } from './kube.ts';
import { TAG_PREFIX } from './observe.ts';
import { nobodyOn } from './observe-eks.ts';
import type { EksWorld } from './observe-eks.ts';
import type { Action } from './scaler-types.ts';

/**
 * act() of platform eks (landing E07, eks-design.md 4.2): decide()'s steps carried out by act.ts itself, unchanged, with
 * its Auto Scaling calls turned into Kubernetes calls of the kube function (src/kube.ts). Scalelite, the probe, SNS and
 * CloudWatch go as on ECS.
 *
 * | act.ts step (Auto Scaling) | here |
 * | --- | --- |
 * | SetDesiredCapacity 1 | replicas 1 of slot-gN-k (scale subresource) |
 * | SetDesiredCapacity 0 | replicas 0; before it, the slot's pod is deleted ONCE with the short grace when nobody can be on it (observe-eks.ts nobodyOn), so that its node goes within a minute; otherwise the Deployment deletes it with its own grace (eks.forcedDrainHours) and its preStop keeps it running. Landing F16: not while the pod, not yet deleted, sits on a node Karpenter is ending and holds people; replicas 0 would delete it and take it out of its target groups, so the call waits for a later run (the pod's one DELETE after the last meeting comes first) |
 * | CreateOrUpdateTags, DeleteTags bbb:scaler:<key> | annotation bbb-scaler/<key> of the slot's Deployment (the marks: of the first slot's) |
 * | RecordLifecycleActionHeartbeat | nothing: no hook holds a pod; its grace does |
 * | CompleteLifecycleAction CONTINUE | the pod's one DELETE with the short grace; a pod already being deleted keeps the grace of that first DELETE (spike E00 F-3: a second DELETE does not shorten a running preStop) |
 *
 * Why the DELETE goes before replicas 0: replicas 0 makes the Deployment delete the pod with its full grace, and that
 * grace can then no longer be shortened (F-3). The ReplicaSet may create a replacement pod between the two calls; replicas
 * 0 deletes it at once, as it has no node yet (an unscheduled pod is deleted without grace).
 * shortcut: two calls back to back, not atomic; if replicas 0 fails after the DELETE, the next run sees the replacement
 * pod Pending with desired 1 and decide() goes on from there. Measure on a real cluster in E10.
 */

export interface ActEksDeps extends Omit<ActDeps, 'autoscaling'> {
  readonly kube: (request: KubeRequest) => Promise<KubeResponse>;
}
export type ActEksSettings = Omit<ActSettings, 'hookName' | 'launchHookName'>;

type Tag = { ResourceId: string; Key: string; Value?: string };

/** The Auto Scaling client act.ts calls, as Kubernetes calls for `world`. */
export function eksAutoscaling(world: EksWorld, deps: Pick<ActEksDeps, 'kube' | 'log'>): ActDeps['autoscaling'] {
  const observed = new Map(world.observation.slots.map((o) => [o.slot, o]));
  const release = async (slot: string, why: string) => {
    const pod = world.pods[slot];
    if (pod === undefined) return;
    const answer = await deps.kube({ op: 'release', slot, pod: pod.name, uid: pod.uid }) as { done?: string };
    deps.log(`${slot}: pod ${pod.name} ${answer.done ?? '?'} (${why})`);
  };
  const annotate = async (tags: readonly Tag[], remove: boolean) => {
    const bySlot = new Map<string, Record<string, string | null>>();
    for (const t of tags) {
      if (!t.Key.startsWith(TAG_PREFIX)) throw new Error(`tag ${t.Key} is not one of the scaler's`);
      bySlot.set(t.ResourceId, { ...bySlot.get(t.ResourceId), [ANNOTATION_PREFIX + t.Key.slice(TAG_PREFIX.length)]: remove ? null : t.Value ?? '' });
    }
    for (const [slot, annotations] of bySlot) await deps.kube({ op: 'annotate', slot, annotations });
  };
  // Each call by its class, never by its name: the bundle renames the classes (SetDesiredCapacityCommand2, landing F9),
  // as src/smtp-password.ts says for its calls.
  return {
    send: async (command: Parameters<ActDeps['autoscaling']['send']>[0]): Promise<unknown> => {
      if (command instanceof SetDesiredCapacityCommand) {
        const slot = command.input.AutoScalingGroupName!;
        const replicas = command.input.DesiredCapacity as 0 | 1;
        const pod = world.pods[slot];
        const nobody = nobodyOn(observed.get(slot), world.observation.scaleliteReachable);
        if (replicas === 0 && pod?.onDisruptedNode && !nobody) {
          deps.log(`${slot}: replicas 0 waits: pod ${pod.name} on a node being ended still holds people, and replicas 0 would delete it with its targets`);
          return {};
        }
        if (replicas === 0 && pod && !pod.deleting && nobody) await release(slot, 'nobody on it, before replicas 0');
        await deps.kube({ op: 'scale', slot, replicas });
        return {};
      }
      if (command instanceof CreateOrUpdateTagsCommand) {
        await annotate(command.input.Tags as Tag[], false);
        return {};
      }
      if (command instanceof DeleteTagsCommand) {
        await annotate(command.input.Tags as Tag[], true);
        return {};
      }
      if (command instanceof RecordLifecycleActionHeartbeatCommand) return {};
      if (command instanceof CompleteLifecycleActionCommand) {
        const slot = command.input.AutoScalingGroupName!;
        if (world.pods[slot]?.uid !== command.input.InstanceId) throw new Error(`${slot}: ${String(command.input.InstanceId)} is not its pod`);
        await release(slot, 'idle or gone');
        return {};
      }
      throw new Error(`platform eks has no ${(command as object).constructor.name}`);
    },
  };
}

export async function actEks(actions: readonly Action[], world: EksWorld, deps: ActEksDeps, s: ActEksSettings, now: number): Promise<ActResult> {
  return act(actions, world, { ...deps, autoscaling: eksAutoscaling(world, deps) }, { ...s, hookName: 'none', launchHookName: 'none' }, now);
}
