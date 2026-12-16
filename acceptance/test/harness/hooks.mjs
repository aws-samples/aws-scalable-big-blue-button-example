// Resolve hook of the orchestrator harness (register.mjs): the orchestrator's outside world goes to the fakes.
const here = new URL('./', import.meta.url).href;
export async function resolve(specifier, context, next) {
  const fromOrch = (context.parentURL ?? '').endsWith('/src/load/orchestrate.ts');
  if (specifier.startsWith('@aws-sdk/')) return { url: here + 'fake-aws.mjs', shortCircuit: true };
  if (specifier === 'playwright') return { url: here + 'fake-pw.mjs', shortCircuit: true };
  if (fromOrch && specifier === '../core/greenlight.ts') return { url: here + 'fake-gl.mjs', shortCircuit: true };
  if (fromOrch && specifier === '../core/bbb-api.ts') return { url: here + 'fake-bbb.mjs', shortCircuit: true };
  if (fromOrch && specifier === '../core/secrets.ts') return { url: here + 'fake-secrets.mjs', shortCircuit: true };
  if (fromOrch && specifier === '../core/target.ts') return { url: here + 'fake-target.mjs', shortCircuit: true };
  return next(specifier, context);
}
