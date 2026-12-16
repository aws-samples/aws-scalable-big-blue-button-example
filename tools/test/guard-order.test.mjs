// Tests for tools/guard-order.mjs (landings E15a, E15b): the destroy order of the Terraform generation guard on platform
// eks, on fact lines in the form tools/parity-check.mjs writes them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guardOrderProblems } from '../guard-order.mjs';

const slots = (g) => [1, 2, 3].map((k) => `${g}-${k}`);
const rules = (g) => slots(g).flatMap((s) => [`${s}:InternalListenerRule`, `${s}:ListenerRule`]);
const apply = (g) => `${g}:K8sApply function=k8s:Function input={"Manifests":[]}`;
const main = (...gs) => `guard:HelperGuard function=guard:HelperFunction input={"KubeFunction":"guard:Kube","Project":"scalable-bigbluebutton","Slots":${JSON.stringify(gs.flatMap(slots))},"Stage":"eks"} after=g1:K8sApply`;
const call = (s, after, listed = [s]) => `guard:Slot${s} function=guard:HelperFunction input={"KubeFunction":"guard:Kube","Project":"scalable-bigbluebutton","Slots":${JSON.stringify(listed)},"Stage":"eks"} after=${after.join(',')}`;
// depends_on names whole resources, so each call waits for the rules and calls of every generation.
const all = [...rules('g1'), ...rules('g2'), 'g1:K8sApply', 'g2:K8sApply'];
const calls = (g, after) => slots(g).map((s) => call(s, after));

test('two generations, each slot call waits for every applier call and host rule: no problem', () => {
  assert.deepEqual(guardOrderProblems([apply('g1'), apply('g2'), main('g1', 'g2'), ...calls('g1', all), ...calls('g2', all)]), []);
});

test('mutant P1: depends_on without the host rules', () => {
  const p = guardOrderProblems([apply('g1'), main('g1'), ...calls('g1', ['g1:K8sApply'])]);
  assert.equal(p.length, 3);
  assert.equal(p[0], 'guard order: guard:Slotg1-1 does not wait for g1-1:ListenerRule,g1-1:InternalListenerRule, so Terraform may destroy them before the guard\'s delete checks');
});

test('mutant M3: depends_on without the applier calls', () => {
  const p = guardOrderProblems([apply('g1'), main('g1'), ...calls('g1', rules('g1'))]);
  assert.deepEqual(p, slots('g1').map((s) => `guard order: guard:Slot${s} does not wait for g1:K8sApply, so Terraform may destroy them before the guard's delete checks`));
});

test('the rules of another slot do not stand in for its own', () => {
  const p = guardOrderProblems([apply('g1'), main('g1'), call('g1-1', all), call('g1-2', all), call('g1-3', ['g1:K8sApply', 'g1-1:ListenerRule', 'g1-1:InternalListenerRule'])]);
  assert.deepEqual(p, ['guard order: guard:Slotg1-3 does not wait for g1-3:ListenerRule,g1-3:InternalListenerRule, so Terraform may destroy them before the guard\'s delete checks']);
});

test('a slot of a generation with an applier call and no guard call', () => {
  assert.deepEqual(guardOrderProblems([apply('g1'), main('g1'), call('g1-1', all), call('g1-2', all)]), ['guard order: slot g1-3 has no guard call guard:Slotg1-3']);
});

test('a slot call that lists the whole generation', () => {
  const p = guardOrderProblems([apply('g1'), main('g1'), call('g1-1', all, slots('g1')), call('g1-2', all), call('g1-3', all)]);
  assert.deepEqual(p, ['guard order: guard:Slotg1-1 lists ["g1-1","g1-2","g1-3"], not its slot alone']);
});

test('a generation with an applier call whose slots the guard does not list', () => {
  assert.deepEqual(guardOrderProblems([apply('g1'), apply('g2'), main('g2'), ...calls('g2', all)]), ['guard order: generation g1 has an applier call but the guard lists none of its slots']);
});

// Platform ecs (landing E15b, verifier mutant V04): group, drain hook, services, host rules and role policies.
const ecsAfter = (s) => [`${s}:AutoScalingGroup`, `${s}:InternalListenerRule`, `${s}:ListenerRule`, `${s}:baseService`, `${s}:meetService`];
const ecsHidden = (s) => `guard:Slot${s} after hooks and policies=${[`aws_autoscaling_lifecycle_hook.slot["${s}/bbb-drain"]`, 'aws_iam_role_policy.slot_execution["g1/base"]', 'aws_iam_role_policy.slot_execution["g1/meet"]', 'aws_iam_role_policy.slot_instance["g1"]'].map((a) => `tf:module.media.${a}`).join(',')}`;
const ecsCall = (s) => `guard:Slot${s} function=guard:HelperFunction input={"Project":"scalable-bigbluebutton","Slots":["${s}"],"Stage":"example"} after=${slots('g1').flatMap(ecsAfter).join(',')}`;
const ecsMain = 'guard:HelperGuard function=guard:HelperFunction input={"HookName":"bbb-drain","Project":"scalable-bigbluebutton","Slots":["g1-1","g1-2","g1-3"],"Stage":"example"} after=g1-1:baseService';

test('platform ecs, each slot call waits for its group, hook, services, host rules and role policies: no problem', () => {
  assert.deepEqual(guardOrderProblems([ecsMain, ...slots('g1').flatMap((s) => [ecsCall(s), ecsHidden(s)])]), []);
});

test('mutant V04: platform ecs, depends_on without the lifecycle hooks', () => {
  const facts = [ecsMain, ...slots('g1').flatMap((s) => [ecsCall(s), ecsHidden(s).replace(/tf:module\.media\.aws_autoscaling_lifecycle_hook\.slot\["g1-\d\/bbb-drain"\],/, '')])];
  const p = guardOrderProblems(facts);
  assert.equal(p.length, 3);
  assert.match(p[0], /^guard order: guard:Slotg1-1 does not wait for tf:module\.media\.aws_autoscaling_lifecycle_hook\.slot\["g1-1\/bbb-drain"\],/);
});

test('platform ecs, a slot call without its group and services', () => {
  const p = guardOrderProblems([ecsMain, ecsCall('g1-1'), ecsHidden('g1-1'), ecsCall('g1-2'), ecsHidden('g1-2'),
    ecsCall('g1-3').replace(/g1-3:AutoScalingGroup,/, '').replace(/,g1-3:baseService,g1-3:meetService/, ''), ecsHidden('g1-3')]);
  assert.deepEqual(p, ['guard order: guard:Slotg1-3 does not wait for g1-3:AutoScalingGroup,g1-3:baseService,g1-3:meetService, so Terraform may destroy them before the guard\'s delete checks']);
});

test('platform ecs, a listed slot without a guard call', () => {
  assert.deepEqual(guardOrderProblems([ecsMain, ecsCall('g1-1'), ecsHidden('g1-1'), ecsCall('g1-2'), ecsHidden('g1-2')]), ['guard order: slot g1-3 has no guard call guard:Slotg1-3']);
});

// Landing E15b (verifier mutants V05, M11): E14's call per eks generation leaves the state without a delete call, or an
// upgrade of a running eks stage would ask the guard about every slot and refuse.
test('modules/media/guard.tf forgets guard_generation without destroying it', async () => {
  const fs = await import('node:fs');
  const tf = fs.readFileSync(new URL('../../terraform/modules/media/guard.tf', import.meta.url), 'utf8');
  assert.match(tf, /^removed \{\n  from = aws_lambda_invocation\.guard_generation\n  lifecycle \{\n    destroy = false\n  \}\n\}$/m);
  assert.doesNotMatch(tf, /^resource "aws_lambda_invocation" "guard_generation"/m);
});
