// Every @aws-sdk client and command the orchestrator imports; send() goes to the simulator of register.mjs.
class Client { constructor(config = {}) { this.region = config.region; } async send(c) { return globalThis.__sim.handle(c.constructor.name, c.input, this.region); } }
const cmd = (name) => ({ [name]: class { constructor(input) { this.input = input; } } })[name];
export class AutoScalingClient extends Client {}
export class CloudFormationClient extends Client {}
export class CloudWatchClient extends Client {}
export class CloudWatchLogsClient extends Client {}
export class EC2Client extends Client {}
export class ECSClient extends Client {}
export class SecretsManagerClient extends Client {}
export class ServiceQuotasClient extends Client {}
export const DescribeAutoScalingInstancesCommand = cmd('DescribeAutoScalingInstancesCommand');
export const DescribeStacksCommand = cmd('DescribeStacksCommand');
export const GetMetricDataCommand = cmd('GetMetricDataCommand');
export const FilterLogEventsCommand = cmd('FilterLogEventsCommand');
export const DescribeInstancesCommand = cmd('DescribeInstancesCommand');
export const DescribeManagedPrefixListsCommand = cmd('DescribeManagedPrefixListsCommand');
export const DescribeNetworkInterfacesCommand = cmd('DescribeNetworkInterfacesCommand');
export const DescribeSecurityGroupRulesCommand = cmd('DescribeSecurityGroupRulesCommand');
export const GetManagedPrefixListEntriesCommand = cmd('GetManagedPrefixListEntriesCommand');
export const ModifyManagedPrefixListCommand = cmd('ModifyManagedPrefixListCommand');
export const DescribeTasksCommand = cmd('DescribeTasksCommand');
export const ListTasksCommand = cmd('ListTasksCommand');
export const RunTaskCommand = cmd('RunTaskCommand');
export const StopTaskCommand = cmd('StopTaskCommand');
export const GetSecretValueCommand = cmd('GetSecretValueCommand');
export const GetServiceQuotaCommand = cmd('GetServiceQuotaCommand');
export const GetAWSDefaultServiceQuotaCommand = cmd('GetAWSDefaultServiceQuotaCommand');
