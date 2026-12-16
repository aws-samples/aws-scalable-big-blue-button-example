// The entry points of src/index.ts as Lambda calls them. Landing T15 (E12a verifier mutant D04): the applier's refused
// delete reaches console.error, the line Lambda's text log format marks ERROR, and not console.log. A direct call
// (Terraform's form): no answer to CloudFormation, and the guard refuses the list before any request to the cluster.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { k8sApply } from '../src/index.ts';

const PEM = Buffer.from('-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n').toString('base64');
const TG = 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:targetgroup/g1-1/0123456789abcdef';

test('index.k8sApply: a refused delete is logged with console.error, not console.log', async (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const logs = t.mock.method(console, 'log', () => {});
  // A ConfigMap in kube-system that SYSTEM_ALLOWED does not name: the guard refuses it.
  const refused = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'not-allowed', namespace: 'kube-system' }, data: { a: '1' } };
  const result = await k8sApply({
    tf: { action: 'delete' }, ClusterName: 'bbb-test', Region: 'eu-central-1', Endpoint: 'https://127.0.0.1:9', CaData: PEM,
    Manifests: JSON.stringify([refused]), TargetGroups: JSON.stringify([TG]), OnDelete: 'delete',
  }, { getRemainingTimeInMillis: () => 600_000 });
  assert.deepEqual(result, { physicalId: 'k8s-apply', data: { Deleted: '0' } });
  const errorLines = errors.mock.calls.map((c) => String(c.arguments[0]));
  assert.equal(errorLines.length, 1);
  assert.match(errorLines[0], /^k8s-apply: delete: 1 manifest\(s\) refused, nothing deleted/);
  // lambdaHandler took console.log when the module loaded, so its own line is not in the mock; no line of the applier is.
  assert.deepEqual(logs.mock.calls.map((c) => String(c.arguments[0])), []);
});
