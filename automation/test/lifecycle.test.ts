import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ANSWER_MARGIN_MS, lambdaHandler, NOT_CREATED } from '../src/lifecycle.ts';
import type { Request } from '../src/lifecycle.ts';

const context = { getRemainingTimeInMillis: () => 900_000 };
const URL = 'https://cloudformation-custom-resource-response.example/presigned?X-Amz-Signature=do-not-log';
const cfnEvent = (RequestType: string, extra: Record<string, unknown> = {}) => ({
  RequestType, ResponseURL: URL, StackId: 'stack', RequestId: 'request', LogicalResourceId: 'Setup',
  ResourceProperties: { ServiceToken: 'arn:token', ServiceTimeout: '960', Cluster: 'c' }, ...extra,
});

function harness(helper: (r: Request) => Promise<any>) {
  const puts: { url: string; body: any }[] = [];
  const lines: string[] = [];
  const handler = lambdaHandler('test-helper', helper, async (url, body) => { puts.push({ url, body: JSON.parse(body) }); }, (l) => lines.push(l));
  return { handler, puts, lines };
}

test('CloudFormation create: the helper gets its own properties and the answer goes to the ResponseURL', async () => {
  let seen: Request | undefined;
  const { handler, puts, lines } = harness(async (r) => { seen = r; return { physicalId: 'id-1', data: { V: 'x' } }; });
  const before = Date.now();
  assert.equal(await handler(cfnEvent('Create'), context), undefined);
  assert.deepEqual(seen?.properties, { Cluster: 'c' });
  assert.equal(seen?.action, 'create');
  assert.ok(seen!.deadline >= before + 900_000 - ANSWER_MARGIN_MS && seen!.deadline <= Date.now() + 900_000 - ANSWER_MARGIN_MS);
  assert.deepEqual(puts, [{ url: URL, body: { Status: 'SUCCESS', PhysicalResourceId: 'id-1', Data: { V: 'x' }, StackId: 'stack', RequestId: 'request', LogicalResourceId: 'Setup' } }]);
  for (const line of lines) assert.doesNotMatch(line, /do-not-log|presigned|arn:token/);
});

test('CloudFormation: a failing helper answers FAILED with the reason and keeps the physical id', async () => {
  const { handler, puts, lines } = harness(async () => { throw new Error('exit code 1'); });
  await handler(cfnEvent('Update', { PhysicalResourceId: 'old', OldResourceProperties: { Cluster: 'b' } }), context);
  assert.equal(puts.length, 1);
  assert.deepEqual(puts[0].body, { Status: 'FAILED', Reason: 'Error: exit code 1', PhysicalResourceId: 'old', StackId: 'stack', RequestId: 'request', LogicalResourceId: 'Setup' });
  assert.ok(lines.some((l) => l.includes('failed: Error: exit code 1')));
});

test('CloudFormation: a create that fails before it has an id answers with NOT_CREATED', async () => {
  const { handler, puts } = harness(async () => { throw new Error('no'); });
  await handler(cfnEvent('Create'), context);
  assert.equal(puts[0].body.PhysicalResourceId, NOT_CREATED);
});

test('CloudFormation delete passes the physical id and the old properties are not mixed in', async () => {
  let seen: Request | undefined;
  const { handler } = harness(async (r) => { seen = r; return { physicalId: r.physicalId! }; });
  await handler(cfnEvent('Delete', { PhysicalResourceId: 'AKIA' }), context);
  assert.equal(seen?.action, 'delete');
  assert.equal(seen?.physicalId, 'AKIA');
  assert.equal(seen?.oldProperties, undefined);
});

test('direct call (Terraform aws_lambda_invocation): the result is returned, a failure is thrown, nothing is PUT', async () => {
  const ok = harness(async (r) => ({ physicalId: `${r.action}:${String(r.properties.Cluster)}` }));
  assert.deepEqual(await ok.handler({ Cluster: 'c' }, context), { physicalId: 'create:c' });
  assert.deepEqual(await ok.handler({ Cluster: 'c', tf: { action: 'delete', prev_input: { Cluster: 'b' } } }, context), { physicalId: 'delete:c' });
  assert.equal(ok.puts.length, 0);
  const bad = harness(async () => { throw new Error('exit code 2'); });
  await assert.rejects(bad.handler({ Cluster: 'c' }, context), /exit code 2/);
  await assert.rejects(ok.handler({ tf: { action: 'destroy' } }, context), /unknown action/);
});
