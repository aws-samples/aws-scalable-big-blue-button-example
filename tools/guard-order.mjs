// The destroy order of the Terraform generation guard on platform eks (landing E15a, mutant P1 of the E14
// verification; landing E15b: one call per slot), checked by tools/parity-check.mjs on the Terraform facts of every eks
// variant. A rule of its own, not a known difference: Terraform destroys a slot's guard call
// (aws_lambda_invocation.guard_slot) before what that call depends on, so its delete can refuse while the slot runs
// (terraform/README.md, Guard order). That holds only while the call waits for its generation's applier call and both
// host rules of its slot. Platform ecs (landing E15b, verifier mutant V04): the call waits for its slot's group, drain
// hook, both services and both host rules, and for its generation's instance and execution role policies.

/**
 * Problems with the guard order in one variant's Terraform facts (the fact lines of tools/parity-check.mjs).
 * Every slot that the guard lists (`guard:HelperGuard ... input=`) of a generation with an applier call
 * (`gN:K8sApply function=...`) needs a guard call `guard:Slot<gN-k>` with that slot alone, and that call's after= must
 * name `gN:K8sApply` and both host rules of the slot. A generation with an applier call needs at least one such slot.
 * @param {Iterable<string>} facts
 * @returns {string[]}
 */
export function guardOrderProblems(facts) {
  const problems = [];
  const lines = [...facts];
  const calls = new Map();
  const hidden = new Map();
  for (const f of lines) {
    const m = f.match(/^guard:Slot(g\d+-\d+) .* input=(\{.*\}) after=(\S+)$/);
    if (m) calls.set(m[1], { slots: JSON.parse(m[2]).Slots ?? [], after: new Set(m[3].split(',')) });
    const h = f.match(/^guard:Slot(g\d+-\d+) after hooks and policies=(\S+)$/);
    if (h) hidden.set(h[1], new Set(h[2].split(',')));
  }
  const listed = lines.map((f) => f.match(/^guard:HelperGuard function=\S+ input=(\{.*\}) after=\S+$/)?.[1]).filter(Boolean).flatMap((i) => JSON.parse(i).Slots ?? []);
  const generations = [...new Set(lines.map((f) => f.match(/^(g\d+):K8sApply function=/)?.[1]).filter(Boolean))].sort();
  for (const g of generations) {
    const slots = listed.filter((s) => s.startsWith(`${g}-`));
    if (slots.length === 0) problems.push(`guard order: generation ${g} has an applier call but the guard lists none of its slots`);
    for (const s of slots) {
      const call = calls.get(s);
      if (!call) {
        problems.push(`guard order: slot ${s} has no guard call guard:Slot${s}`);
        continue;
      }
      if (call.slots.length !== 1 || call.slots[0] !== s) problems.push(`guard order: guard:Slot${s} lists ${JSON.stringify(call.slots)}, not its slot alone`);
      const lacking = [`${g}:K8sApply`, `${s}:ListenerRule`, `${s}:InternalListenerRule`].filter((x) => !call.after.has(x));
      if (lacking.length) problems.push(`guard order: guard:Slot${s} does not wait for ${lacking.join(',')}, so Terraform may destroy them before the guard's delete checks`);
    }
  }
  // Platform ecs: the generations without an applier call whose slots the guard lists.
  for (const s of listed.filter((x) => !generations.includes(x.split('-')[0]))) {
    const g = s.split('-')[0];
    const call = calls.get(s);
    if (!call) {
      problems.push(`guard order: slot ${s} has no guard call guard:Slot${s}`);
      continue;
    }
    if (call.slots.length !== 1 || call.slots[0] !== s) problems.push(`guard order: guard:Slot${s} lists ${JSON.stringify(call.slots)}, not its slot alone`);
    const tf = (a) => `tf:module.media.${a}`;
    const lacking = [
      ...[`${s}:AutoScalingGroup`, `${s}:baseService`, `${s}:meetService`, `${s}:ListenerRule`, `${s}:InternalListenerRule`].filter((x) => !call.after.has(x)),
      ...[tf(`aws_autoscaling_lifecycle_hook.slot["${s}/bbb-drain"]`), tf(`aws_iam_role_policy.slot_instance["${g}"]`), tf(`aws_iam_role_policy.slot_execution["${g}/base"]`), tf(`aws_iam_role_policy.slot_execution["${g}/meet"]`)]
        .filter((x) => !(hidden.get(s) ?? new Set()).has(x)),
    ];
    if (lacking.length) problems.push(`guard order: guard:Slot${s} does not wait for ${lacking.join(',')}, so Terraform may destroy them before the guard's delete checks`);
  }
  return problems;
}
