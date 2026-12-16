import { CfnResource, Validations } from 'aws-cdk-lib';
import { IConstruct } from 'constructs';

/**
 * Adds an inline checkov skip with its reason to the CloudFormation resource behind `scope`
 * (its `Metadata: checkov: skip:` entry, the form project.md asks for).
 */
export function checkovSkip(scope: IConstruct, id: string, comment: string): void {
  const resource = (CfnResource.isCfnResource(scope) ? scope : scope.node.defaultChild) as CfnResource;
  const current = (resource.getMetadata('checkov') as { skip: { id: string; comment: string }[] } | undefined) ?? { skip: [] };
  resource.addMetadata('checkov', { skip: [...current.skip, { id, comment }] });
}

/** Acknowledges a cdk-nag rule, with its reason, on each scope and everything below it (cdk-nag 3). */
export function nagAcknowledge(scopes: IConstruct | IConstruct[], id: string, reason: string): void {
  for (const scope of [scopes].flat()) Validations.of(scope).acknowledge({ id, reason });
}

/**
 * Reason for AwsSolutions-L1 on each Lambda function. shortcut: cdk-nag counts nodejs26.x (aws-cdk-lib 2.278.0 and later)
 * as the latest runtime; move all functions (CDK and Terraform) to it in a change of its own with a stage proof, before
 * nodejs24.x is deprecated on 2028-04-30, and drop this acknowledgement then.
 */
export const NODE24_RUNTIME = 'nodejs24.x is the runtime the automation code is built for (esbuild target node24) and tested on (Node 24); Lambda supports it until 2028-04-30 (Lambda runtimes table). The move to nodejs26.x is a change of its own, with a stage proof.';

/**
 * Resource types that get no tags in the template. shortcut: ALB listeners and listener rules, whose Tags property the
 * pinned cfn-lint 1.46.0 does not know (E3002); CloudFormation still tags them from the stack tags. Drop the exclusion
 * with the cfn-lint update. The dashboard likewise (cfn-lint 1.46.0 knows no Tags on
 * AWS::CloudWatch::Dashboard, and aws_cloudwatch_dashboard of the Terraform form takes none).
 */
export const UNTAGGED_IN_TEMPLATE = ['AWS::ElasticLoadBalancingV2::Listener', 'AWS::ElasticLoadBalancingV2::ListenerRule', 'AWS::CloudWatch::Dashboard'];
