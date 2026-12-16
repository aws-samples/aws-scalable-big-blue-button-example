#!/usr/bin/env node
// The load generator, an app of its own: `cdk deploy --all` of the product (bin/app.ts) never contains it.
//   npx cdk deploy -a "npx tsx bin/loadtest.ts" -o cdk.out.loadtest -c target=<name>
import { App } from 'aws-cdk-lib';
import { buildLoadtestApp } from '../lib/loadtest-stack';
import { loadTarget } from '../lib/loadtest-target';

const app = new App();
buildLoadtestApp(app, loadTarget(app.node.tryGetContext('target')));
