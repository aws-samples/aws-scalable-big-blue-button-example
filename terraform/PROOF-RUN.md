# Proof run recipe: deploy and remove a stage from Terraform

The recipe of a Terraform proof run: bootstrap, plan, ingress check, apply, checks, teardown, leftover check, removal
of the state bucket. Commands only, run one by one from the repository root. Every step that writes into the AWS
account is listed with its write actions in the table at the end, so that each step can be approved by name before it
runs.

## Ground rules

- One stage at a time, and never beside a CDK deployment of the same stage: both want the same names in the same zone.
- Every command uses the credentials of the account the configuration names, without `--profile`, in
  `eu-central-1`. `<stage>` is the stage's name, `config/<stage>.json` its configuration (git-ignored), `<domain>` its
  `domain`, `<run>` a folder outside the repository for the run's outputs.
- A plan file, `terraform show` output and the state hold values in clear text (account, zone, endpoints; no secret
  value). They stay in `<run>`, never in the repository and never in a CI artifact.
- `allowedIngressCidrs` of a test stage names the operator's addresses only, each as `/32`; the ingress check below
  refuses an apply that opens a port to the whole internet.
- Those addresses must be all the operator's machine really leaves from, before the first plan. In CDK proof runs
  `checkip.amazonaws.com` showed only two of them, while the connections to the ALB came from other addresses of the
  same company network, found in the VPC flow log. The first checks ran into timeouts, and Network had to be deployed
  again. From such a network, read the flow log `/bbb/<stage>/vpc-flow-log` at the minute of the first timeout, add
  each source address that reached the load balancers as `/32` and apply again; the schema allows 30 entries. Each
  address adds 6 ingress rules to the plan (3 without TURN hosts).
- Tear the stage down right after its checks, also after a successful run.

## Expected durations

Measured with the CDK app and with Terraform on the same resources in the same account. Terraform's parts overlap, so
they do not add up to its total.

| Part | CDK create | CDK delete | Terraform create | Terraform delete |
|---|---|---|---|---|
| Network | 0.6 min | 0.4 min | not timed | 0.2 min |
| Data (Aurora, Valkey, EFS) | 17.3 min | 20.4 min | Valkey 11.2 to 12.2 min; Aurora writer 8.0, then reader 7.0 to 7.3 | 18.3 to 19.0 min (reader, then writer) |
| Registry, Cluster | 1.1 min | 1.0 min | not timed | not timed |
| Frontend (ALBs, certificates, helpers, services) | 6.8 min | 10.5 min | ALBs 2.2 to 2.4 min, greenlight-setup 73 s | 9.3 to 10.2 min |
| Media (TURN, slots, warm pool, guard) | 8.7 min | 6.1 min | slot groups 2 s (no wait for the warm pool) | 3.1 to 3.5 min |
| Scaler (functions in the VPC: their network interfaces) | 4.5 min | 20.1 min | up to 4.7 min | 0.2 min |
| **All** | **40.7 min** | **59 min** | **27.5 and 27.6 min** | **33.5 and 33.8 min** |

Terraform creates in parallel where CloudFormation goes stack by stack. The 20 minutes AWS needs to release the
Scaler functions' network interfaces run beside the delete of Data, so the Scaler's own delete takes 0.2 min.

A BigBlueButton host is online in Scalelite 2 to 4 minutes after the scaler raised its desired capacity (120 to 240 s,
measured with the CDK app). Most of it is ECS task creation and image pulls, and a warm pool host pulls its images at
its first start too ([../documentation/known-limits.md](../documentation/known-limits.md)).

## 1. Bootstrap: the state bucket (write step B1)

Once per stage. Local state in `terraform/bootstrap/` (git-ignored `*.tfstate`); keep it until step 8.

```
terraform -chdir=terraform/bootstrap init -input=false
terraform -chdir=terraform/bootstrap plan -input=false -var config=<stage> -var deploy_role_arn=arn:aws:iam::<account>:role/<role> -out=<run>/bootstrap.tfplan
terraform -chdir=terraform/bootstrap apply -input=false <run>/bootstrap.tfplan
terraform -chdir=terraform/bootstrap output -raw backend_config > config/<stage>.s3.tfbackend
```

The plan must show 17 to add: a KMS key with rotation and its alias; the state bucket with owner-enforced objects,
all four Block Public Access settings, versioning, SSE-KMS with that key, expiry of old versions after 90 days, access
logs into the second bucket, and a policy that denies plain HTTP and every principal but `deploy_role_arn`; the log
bucket with the same protections. `config/<stage>.s3.tfbackend` has the form of `config/example.s3.tfbackend.example`.

Check, read only:

```
aws s3api get-public-access-block --bucket "$(terraform -chdir=terraform/bootstrap output -raw state_bucket)"
aws s3api get-bucket-versioning --bucket "$(terraform -chdir=terraform/bootstrap output -raw state_bucket)"
aws s3api get-bucket-encryption --bucket "$(terraform -chdir=terraform/bootstrap output -raw state_bucket)"
```

## 2. Init and plan (write step P1: the state lock only)

```
cd automation && npm ci && npm run build && cd ..
terraform -chdir=terraform init -input=false -lockfile=readonly -backend-config=../config/<stage>.s3.tfbackend
terraform -chdir=terraform plan -input=false -var config=<stage> -out=<run>/stage.tfplan
```

The plan reads `scalelite_post_publish.rb` from `raw.githubusercontent.com` (no AWS call) and stops unless its SHA-256
is the one in `images.lock.json`. A first plan of an empty stage reads nothing in AWS: it also runs offline, with
every endpoint closed. Each `/32` address in `allowedIngressCidrs` adds 6 ingress rules to the count. The plan writes
and removes the lock object `<key>.tflock` in the state bucket (`use_lockfile`).

## 3. Ingress check on the plan (no write)

Export the planned resources, one per line with their resolved values:

```
mkdir -p <run>/scan
terraform -chdir=terraform show -json <run>/stage.tfplan | jq -c '[.planned_values.root_module, (.planned_values.root_module.child_modules // [])[]] | map(.resources // []) | add | .[] | {address, values}' > <run>/scan/plan-<stage>.json
```

List every ingress rule from an address range, with its protocol and ports:

```
jq -r 'select(.address | test("aws_vpc_security_group_ingress_rule")) | select(.values.cidr_ipv4 != null) | [.values.cidr_ipv4, .values.ip_protocol, .values.from_port, .values.to_port] | @tsv' <run>/scan/plan-<stage>.json | sort | uniq -c
```

For a test stage, every range must be one of the operator's `/32` addresses, and no line may show `0.0.0.0/0`.
Otherwise there is no apply: fix `config/<stage>.json` (usually `allowedIngressCidrs`) and plan again. Run your
account's own security precheck on the same file as well, if it has one. `node tools/parity-check.mjs --plan-out <dir>`
writes the planned resources in a similar form, but only for the documentation configuration `config/example.json`
and its variants, whose ingress is always open: it shows that a change adds no opening, not that a stage may be
applied.

## 4. Apply (write step A1)

```
terraform -chdir=terraform apply -input=false <run>/stage.tfplan
```

About 30 minutes. The SNS topic's e-mail subscription sends one confirmation mail to `alertEmail`; confirm it before
step 5, or the alarms reach nobody. In the proof runs it was already confirmed when read (by the recipient or a mail
scanner that opens links).

If the apply stops at `ephemeral.aws_secretsmanager_secret_version` with "couldn't find resource" (Secrets Manager did
not yet return a version written in the same apply), plan and apply again once. It should not happen with the current
modules, so record it in the report.

## 5. Checks (read only, plus one test meeting)

The second plan must be empty:

```
terraform -chdir=terraform plan -input=false -var config=<stage> -detailed-exitcode
```

Exit 0: the second plan is empty. It must stay empty after the scaler has set its tags on the slot groups. Exit 2
needs reading: keep the plan's diff in `<run>`, and do not go on to step 6 before it is read.

Scalelite API through the public ALB, with a valid chain:

```
curl -sS --max-time 15 -w '\nHTTP %{http_code} ssl_verify=%{ssl_verify_result}\n' https://scalelite.<domain>/bigbluebutton/api
```

What the public ALB refuses: the management API, also behind a double slash. Each must print `Not found` and
`HTTP 404`, the ALB's fixed answer; a Scalelite answer (XML) is an error. The BigBlueButton hosts' API index is not
refused: the HTML5 client reads it, so `https://g1-1.bbb.<domain>/bigbluebutton/api` must answer `HTTP 200` with XML:

```
curl -sS --max-time 15 -w '\nHTTP %{http_code}\n' --path-as-is 'https://scalelite.<domain>//scalelite/api/getServers'
curl -sS --max-time 15 -w '\nHTTP %{http_code}\n' https://scalelite.<domain>/scalelite/api/getServers
curl -sS --max-time 15 -o /dev/null -w 'HTTP %{http_code}\n' https://g1-1.bbb.<domain>/bigbluebutton/api
```

`getServers` through the probe (the management API answers only at the internal ALB), with no secret key in the
response. `SEC` holds the Scalelite API secret only in this shell; the last command of the meeting check unsets it.

```
SEC=$(aws secretsmanager get-secret-value --secret-id "$(aws secretsmanager list-secrets --filters Key=name,Values=bbb-<stage>-scaleliteApiSecret- --query 'SecretList[0].ARN' --output text)" --query SecretString --output text)
aws lambda invoke --function-name bbb-<stage>-scaler-probe --cli-binary-format raw-in-base64-out --payload "$(jq -cn --arg u "https://scalelite.<domain>/scalelite/api/getServers?checksum=$(printf 'getServers%s' "$SEC" | sha256sum | cut -d' ' -f1)" '{url:$u,method:"GET"}')" <run>/getservers.json
grep -ci secret <run>/getservers.json
```

`grep` must print 0. Then a meeting: create, join (302 to `gN-k.bbb.<domain>`), getMeetings lists it, end:

```
B=https://scalelite.<domain>/bigbluebutton/api; Q="name=PT1&meetingID=pt1-$(date +%s)&attendeePW=ap&moderatorPW=mp&record=false"; M=${Q#*meetingID=}; M=${M%%&*}
curl -sS "$B/create?$Q&checksum=$(printf 'create%s%s' "$Q" "$SEC" | sha256sum | cut -d' ' -f1)"
J="fullName=PT1&meetingID=$M&password=mp&redirect=true"; curl -sS -o /dev/null -w 'HTTP %{http_code} %{redirect_url}\n' "$B/join?$J&checksum=$(printf 'join%s%s' "$J" "$SEC" | sha256sum | cut -d' ' -f1)" | cut -d/ -f1-3
curl -sS "$B/getMeetings?checksum=$(printf 'getMeetings%s' "$SEC" | sha256sum | cut -d' ' -f1)" | grep -c "<meetingID>$M</meetingID>"
E="meetingID=$M&password=mp"; curl -sS "$B/end?$E&checksum=$(printf 'end%s%s' "$E" "$SEC" | sha256sum | cut -d' ' -f1)"
unset SEC
```

Scalelite's nginx keeps no request line: after the meeting above, its log group holds neither an access line
(`<address> - - [<time>] "GET ...`) nor an error line with the request's checksum. Both `grep -c` must print 0:

```
aws logs filter-log-events --log-group-name /bbb/<stage>/scalelite-nginx --start-time $(( $(date +%s) * 1000 - 3600000 )) --filter-pattern '"HTTP/1.1"' --query 'events[].message' --output text --region eu-central-1 | grep -cE '\] "(GET|POST) '
aws logs filter-log-events --log-group-name /bbb/<stage>/scalelite-nginx --start-time $(( $(date +%s) * 1000 - 3600000 )) --filter-pattern '"checksum="' --query 'events[].message' --output text --region eu-central-1 | grep -c checksum=
```

Each host's first meet task started: no stopped `bbb-<stage>-meet-*` task whose `graphql-server` ended with code 2
(`psql: ... Connection refused`, the base task's postgres not up yet). List the stopped tasks of the cluster with
`aws ecs list-tasks --cluster bbb-<stage> --desired-status STOPPED` and read each with `aws ecs describe-tasks`; the
meet task's `wait-for-base` container must have ended with 0.

The hosts keep no API checksum in their logs: after the meeting above, bbb-web's log of each host that served
(`<gN-k>`, such as `g1-2`) holds no `CHECKSUM=`, `SHA256 `, `checksum=` or `sessionToken`, and the host nginx's error
log no `checksum=`. Each `grep -c` must print 0:

```
for p in CHECKSUM= 'SHA256 ' checksum= sessionToken; do aws logs filter-log-events --log-group-name /bbb/<stage>/bbb-meet-<gN> --log-stream-name-prefix <gN-k>/bbb-web/ --start-time $(( $(date +%s) * 1000 - 3600000 )) --filter-pattern "\"$p\"" --query 'events[].message' --output text --region eu-central-1 | grep -c -F "$p"; done
aws logs filter-log-events --log-group-name /bbb/<stage>/bbb-base-<gN> --start-time $(( $(date +%s) * 1000 - 3600000 )) --filter-pattern '"checksum="' --query 'events[].message' --output text --region eu-central-1 | grep -c checksum=
```

apps-akka keeps no token in its log. Its Pekko logging runs at `warning`, so its analytics actor writes no
`-- analytics --` line, and with it no `"authToken"`, `"sessionToken"` or LiveKit `"token"` field. The logger of its
database batch writer (`org.bigbluebutton.core.db.DatabaseConnection$`) is off, so a slot that ends under an open
meeting writes no failed statement with a `"sessionToken"` value. Each `grep -c` must print 0 for each host that
served:

```
for p in authToken sessionToken token; do aws logs filter-log-events --log-group-name /bbb/<stage>/bbb-meet-<gN> --log-stream-name-prefix <gN-k>/apps-akka/ --start-time $(( $(date +%s) * 1000 - 3600000 )) --filter-pattern "\"$p\"" --query 'events[].message' --output text --region eu-central-1 | grep -c -F "\"$p\""; done
aws logs filter-log-events --log-group-name /bbb/<stage>/bbb-meet-<gN> --log-stream-name-prefix <gN-k>/apps-akka/ --start-time $(( $(date +%s) * 1000 - 3600000 )) --filter-pattern '"-- analytics --"' --query 'events[].message' --output text --region eu-central-1 | grep -c -F -- '-- analytics --'
```

The `grep` counts the field name with its quotes: apps-akka writes a token only as such a JSON field. CloudWatch
also returns lines that only name a token, such as the warning "token mint timed out"; they hold no value and are
not counted. graphql-middleware and export-annotations are checked with a browser meeting
([../documentation/deploy-cdk.md, Checks after the deploy](../documentation/deploy-cdk.md#checks-after-the-deploy));
this step does not count them.

The default presentation: each host serves the stage's copy of BigBlueButton's `default.pdf` from its own nginx
([../documentation/architecture.md, The stage's copy of default.pdf](../documentation/architecture.md#the-stages-copy-of-defaultpdf)).
The count of `Failed to download presentation` lines must be 0:

```
aws logs filter-log-events --log-group-name /bbb/<stage>/bbb-meet-<gN> --start-time $(( $(date +%s) * 1000 - 3600000 )) --filter-pattern '"Failed to download presentation"' --query 'events[].message' --output text --region eu-central-1 | grep -c default.pdf
```

TURN relay address (with TURN hosts). coturn 4.19.1 writes no log line with its external address. The proof is a
TURN Allocate request to `turn.<domain>` over TLS on 443, with TURN REST API credentials. Take them from bbb-web's
`/stuns` answer of a joined meeting, or use the user name `<expiry>:<name>` and as password the base64 HMAC-SHA1 of it
under the TURN shared secret. The answer's `XOR-RELAYED-ADDRESS` must equal the TURN host's public IPv4
(`aws ec2 describe-instances --filters Name=tag:stage,Values=<stage> Name=tag:bbb:role,Values=turn`), and the log `/bbb/<stage>/turn` must not hold "no public IPv4 from the instance metadata". `curl`
cannot send an Allocate; use an ordinary TURN client, such as `turnutils_uclient` of a `coturn/coturn` image on the
operator's machine. No script for it lives in this repository. UDP 3478 may be blocked by a company network. The port
of `XOR-RELAYED-ADDRESS` must lie in `turn.relayPorts`. With `debugAccess: true`, `sysctl net.ipv4.ip_local_port_range`
on each TURN host (Session Manager) must print `32768` and `49151`.

Prefix list of own hosts: `bbb-<stage>-own-hosts` must hold exactly the public IPv4 of the stage's running
BigBlueButton and TURN hosts, as in
[../documentation/deploy-cdk.md, Checks after the deploy](../documentation/deploy-cdk.md#checks-after-the-deploy).
`terraform plan` after the apply must show no change to `module.network.aws_ec2_managed_prefix_list.own_hosts` (the
scaler's entries are ignored). After the teardown no list of that name may be left.

Greenlight answers 200 over a valid chain:

```
curl -sS -o /dev/null -w 'HTTP %{http_code} ssl_verify=%{ssl_verify_result}\n' https://conference.<domain>/
echo | openssl s_client -connect conference.<domain>:443 -servername conference.<domain> -verify_return_error 2>&1 | grep -E 'depth=|Verify return code'
```

Scaler and alarms: invocations without errors since the apply, no alarm in ALARM, the absence alarm
`heartbeat-missing` without an action in its history:

```
for f in scaler scaler-probe scaler-retention scaler-retention-probe scaler-recording-files; do aws cloudwatch get-metric-statistics --namespace AWS/Lambda --metric-name Errors --dimensions Name=FunctionName,Value=bbb-<stage>-$f --start-time <apply start, UTC> --end-time "$(date -u +%FT%TZ)" --period 86400 --statistics Sum --query 'Datapoints[0].Sum' --output text; done
aws cloudwatch describe-alarms --alarm-name-prefix bbb-<stage>- --state-value ALARM --query 'MetricAlarms[].AlarmName' --output text
aws cloudwatch describe-alarm-history --alarm-name bbb-<stage>-scaler-heartbeat-missing --history-item-type Action --query 'AlarmHistoryItems[].Timestamp' --output text
```

The stage key: no `AccessDenied` in CloudTrail since the apply. `DryRunOperationException` entries are the services
probing their rights, with the answer "allowed".

```
aws cloudtrail lookup-events --lookup-attributes AttributeKey=ResourceName,AttributeValue="$(aws kms describe-key --key-id alias/bbb-<stage> --query KeyMetadata.Arn --output text)" --start-time <apply start, UTC> --query 'length(Events[?contains(CloudTrailEvent, `AccessDenied`)])'
```

Warm pool: the first `bbb.warmPool` slots have one `Warmed:Stopped` instance; the slot group names begin with
`Bbb-<stage>-Media-`, the prefix of the scaler's lifecycle rule:

```
aws autoscaling describe-auto-scaling-groups --filters Name=tag:stage,Values=<stage> Name=tag-key,Values=bbb:slot --query 'AutoScalingGroups[].[AutoScalingGroupName,DesiredCapacity,length(Instances)]' --output text
aws autoscaling describe-warm-pool --auto-scaling-group-name <name of g1-1's group> --query 'Instances[].[InstanceId,LifecycleState]' --output text
```

## 6. Teardown (write steps D1 and D2)

This section, as the whole recipe, describes platform ecs, the default. On platform eks (preview) the targeted apply
plans the same count. The termination hooks and their CloudTrail proof do not exist there, and the `destroy` below
runs without `-target` ([README.md, Teardown](README.md#teardown)).

The generation guard refuses to delete a running slot unless a teardown time was written into its input first
([README.md, Teardown](README.md#teardown)). Take a time in UTC at most 24 hours ahead, for example two hours from now:

```
terraform -chdir=terraform apply -input=false -var config=<stage> -var teardown_until=<YYYY-MM-DDThh:mm:ssZ> -target=module.media.aws_lambda_invocation.guard
```

The plan must show 1 change for the guard and 1 for the guard call of each slot (generations times `bbb.maxHosts`),
each input gaining `TeardownUntil`, and nothing else. The guard refuses a time that has passed or is more than 24
hours ahead. `-target` also carries every pending change of the resources the guard depends on: on a stage whose
second plan was not empty, the targeted plan showed `2 to add, 6 to change, 2 to destroy`. So the rule holds only
after an empty second plan (step 5, exit 0). If the targeted plan shows more than that, answer `no`, read the plan,
and run step 5 again. Then:

```
terraform -chdir=terraform destroy -input=false -var config=<stage>
```

Order: the Scaler first (`depends_on`), then the guard, which lets the delete through and drops the termination hook
of every slot group, then each slot's guard call, then slots, TURN, Frontend, Cluster, Registry, Data, Network. About
35 minutes. If the destroy stops at the guard (the time has passed), the Scaler is already gone: repeat the targeted
apply above with a new time (it creates nothing else) and the destroy.

The proof that the guard confirmed the teardown is CloudTrail: one `DeleteLifecycleHook` of `bbb-drain` without an
error code for every slot group, by the guard's role `bbb-<stage>-guard-…`, in the same minute as the guard's delete.
CloudTrail delivers events within about 15 minutes, so read it after the destroy:

```
aws cloudtrail lookup-events --lookup-attributes AttributeKey=EventName,AttributeValue=DeleteLifecycleHook --start-time <destroy start, UTC> --query 'Events[].CloudTrailEvent' --output json | jq -r '.[] | fromjson | [.eventTime, (.errorCode // "ok"), ((.userIdentity.sessionContext.sessionIssuer.arn // .userIdentity.arn // "") | split(":") | last), (.requestParameters | tojson)] | @tsv'
```

The guard's log line `delete: teardown confirmed by TeardownUntil …` in `/bbb/<stage>/generation-guard-helper` is
best effort only: the destroy deletes that log group about 8 s after the guard's delete. The proof runs did not
capture the line, also when they read the log group every 10 s (they saw only `create` and `update`).

Expected on the way: with `retainData` the ALBs' deletion protection stops the destroy as in the CDK app (not for a
test stage). The ACM validation records stay in the zone (`destroy = false`), as CloudFormation leaves them: the same
name and value come back for these names in this account. An unconfirmed e-mail subscription has not been seen at a
destroy yet (every one was confirmed).

## 7. After the teardown (read only)

```
terraform -chdir=terraform plan -input=false -var config=<stage> -detailed-exitcode
terraform -chdir=terraform state list
```

`state list` prints nothing; the plan wants to add everything again (exit 2) and must not fail on a leftover name.
Leftovers by tag and name:

```
aws resourcegroupstaggingapi get-resources --tag-filters Key=stage,Values=<stage> Key=project,Values=scalable-bigbluebutton --query 'ResourceTagMappingList[].ResourceARN' --output text
aws ec2 describe-instances --filters Name=tag:stage,Values=<stage> Name=instance-state-name,Values=pending,running,stopping,stopped --query 'Reservations[].Instances[].InstanceId' --output text
aws ec2 describe-network-interfaces --filters Name=description,Values='AWS Lambda VPC ENI*' --query 'NetworkInterfaces[].[NetworkInterfaceId,Status]' --output text
aws logs describe-log-groups --log-group-name-prefix /bbb/<stage> --query 'logGroups[].logGroupName' --output text
aws route53 list-resource-record-sets --hosted-zone-id <zone> --query 'length(ResourceRecordSets)'
aws kms describe-key --key-id alias/bbb-<stage>
```

Expected: no instance, interface or log group; the zone has as many records as before step 4, plus each ACM
validation record that was not there before; the stage key in `PendingDeletion` (7 days). The tagging API lists
deleted security group rules, ECS services, tasks, task definitions and instances for some hours after a delete; ask
the service itself before you count one as a leftover.

## 8. Remove the state bucket (write step D3)

Only after step 7 is clean. Both buckets are versioned and have no `force_destroy`: empty them first (at most 1,000
versions per call; repeat until `list-object-versions` is empty), then destroy. Access logs of the last calls can
arrive in the log bucket after it was emptied; then empty it again and repeat the destroy.

```
S=$(terraform -chdir=terraform/bootstrap output -raw state_bucket)
aws s3api delete-objects --bucket "$S" --delete "$(aws s3api list-object-versions --bucket "$S" --output json --query '{Objects: [Versions, DeleteMarkers][][].{Key: Key, VersionId: VersionId}, Quiet: `true`}')"
L=${S/-tfstate-/-tfstate-logs-}
aws s3api delete-objects --bucket "$L" --delete "$(aws s3api list-object-versions --bucket "$L" --output json --query '{Objects: [Versions, DeleteMarkers][][].{Key: Key, VersionId: VersionId}, Quiet: `true`}')"
terraform -chdir=terraform/bootstrap destroy -input=false -var config=<stage> -var deploy_role_arn=arn:aws:iam::<account>:role/<role>
rm config/<stage>.s3.tfbackend
```

The state key stays 30 days in `PendingDeletion`. In the proof runs the bootstrap destroy removed its 17 resources in
its first attempt.

## AWS write actions by step

"Through" marks calls that AWS services or the stage's own functions make with their roles, not the operator's
session.

| Step | Write actions |
|---|---|
| B1 bootstrap | kms:CreateKey, EnableKeyRotation, CreateAlias, TagResource; s3:CreateBucket (2), PutBucketOwnershipControls, PutBucketPublicAccessBlock, PutBucketVersioning, PutEncryptionConfiguration, PutLifecycleConfiguration, PutBucketLogging, PutBucketPolicy, PutBucketTagging |
| P1 plan, and every later plan or apply | s3:PutObject and s3:DeleteObject of the lock object `<key>.tflock`; an apply also s3:PutObject of the state |
| A1 apply | ec2: CreateVpc, ModifyVpcAttribute, CreateSubnet, CreateInternetGateway, AttachInternetGateway, CreateRouteTable, CreateRoute, AssociateRouteTable, CreateManagedPrefixList, CreateSecurityGroup, AuthorizeSecurityGroupIngress/Egress, RevokeSecurityGroupEgress, CreateVpcEndpoint, CreateFlowLogs, CreateLaunchTemplate, CreateTags; kms: CreateKey, CreateAlias, EnableKeyRotation, TagResource; logs: CreateLogGroup, PutRetentionPolicy, AssociateKmsKey, TagResource; iam: CreateRole, PutRolePolicy, AttachRolePolicy, CreateInstanceProfile, AddRoleToInstanceProfile, CreateUser, CreateGroup, PutGroupPolicy, AddUserToGroup, TagRole, TagUser, PassRole; rds: CreateDBSubnetGroup, CreateDBClusterParameterGroup, ModifyDBClusterParameterGroup, CreateDBCluster, CreateDBInstance, AddTagsToResource; elasticache: CreateCacheSubnetGroup, CreateReplicationGroup; elasticfilesystem: CreateFileSystem, PutBackupPolicy, PutFileSystemPolicy, CreateMountTarget, CreateAccessPoint, TagResource; secretsmanager: CreateSecret, PutSecretValue, TagResource; ecr: CreatePullThroughCacheRule, CreateRepository, PutLifecyclePolicy, CreateRepositoryCreationTemplate; ecs: CreateCluster, PutClusterCapacityProviders, RegisterTaskDefinition, CreateService, TagResource; servicediscovery: CreatePrivateDnsNamespace; acm: RequestCertificate, AddTagsToCertificate; route53: ChangeResourceRecordSets, CreateHostedZone (2 private), ChangeTagsForResource; elasticloadbalancing: CreateLoadBalancer, ModifyLoadBalancerAttributes, CreateTargetGroup, ModifyTargetGroupAttributes, CreateListener, ModifyListenerAttributes, AddListenerCertificates, CreateRule, AddTags; ses: CreateEmailIdentity, PutEmailIdentityDkimSigningAttributes, TagResource; autoscaling: CreateAutoScalingGroup, PutLifecycleHook, PutWarmPool, CreateOrUpdateTags; lambda: CreateFunction, PutFunctionConcurrency, PutFunctionEventInvokeConfig, AddPermission, InvokeFunction (db-users, smtp-password, greenlight-setup, generation-guard); sns: CreateTopic, SetTopicAttributes, Subscribe (one mail to `alertEmail`); events: PutRule, PutTargets; scheduler: CreateScheduleGroup, CreateSchedule; cloudwatch: PutMetricAlarm; with `waf` wafv2: CreateWebACL, AssociateWebACL; with `albAccessLogs` s3 as in B1 for the log bucket. Through: rds-data:ExecuteStatement and secretsmanager:PutSecretValue (db-users), iam:CreateAccessKey and secretsmanager:PutSecretValue (smtp-password), ecs:RunTask (greenlight-setup), Auto Scaling ec2:RunInstances and StopInstances (slots, warm pool, TURN), ECR CreateRepository (pull-through cache) |
| checks (step 5) | lambda:InvokeFunction of the probe; one test meeting through the public Scalelite API (create, join, end); through: the scaler's autoscaling:SetDesiredCapacity and CompleteLifecycleAction as load and schedule demand |
| D1 targeted apply | lambda:InvokeFunction of the generation guard (update of its input); state and lock objects |
| D2 destroy | the Delete, Deregister, Detach, Disassociate, Revoke and Remove counterparts of A1, but no route53 delete of the ACM validation records; kms:ScheduleKeyDeletion (7 days); secretsmanager:DeleteSecret without recovery window; rds:DeleteDBCluster without final snapshot (no `retainData`); lambda:InvokeFunction of the helpers' delete and of the guard; through: autoscaling:DeleteLifecycleHook (the guard, on this stage's slot groups only), iam:DeleteAccessKey (smtp-password), ec2:TerminateInstances (Auto Scaling) |
| D3 state bucket | s3:DeleteObjectVersion (both buckets), s3:DeleteBucketPolicy, PutBucketLogging, DeleteBucket (2) and their settings; kms:DeleteAlias, ScheduleKeyDeletion (30 days) |

## Cost

Estimates at list prices, not bills. The example stage costs about 720 USD a month while idle, about 1 USD per hour
([README, Costs](../README.md#costs)). Apply about 30 minutes, checks about 1 hour, teardown about 35 minutes: about 2
hours, about 2 USD. A proof run that kept its stage 1.4 hours cost about 1.5 USD. Beside that: two KMS keys (stage key,
state key) at 1 USD per month each, prorated by the hour (whether a key in `PendingDeletion` is billed was not read);
the state bucket costs cents.

## What no offline check proves

The points the proof runs were to settle, and where they stand. Each point names the form it was shown with.

1. ACM validates the names in the real zone (TURN, `conference.`, `scalelite.`, `*.bbb.`); both HTTPS listeners serve
   the wildcard for `gN-k.bbb.<domain>` by SNI; SES verifies the domain through the three DKIM records. **Proven.**
2. `aws_lambda_invocation` with lifecycle scope CRUD against the real functions: create, update when an input changes,
   delete at the teardown, and the shape of the helpers' results. **Proven.**
3. A hook event of a slot group starts an extra scaler run, and the scaler completes the drain and warm-up hooks.
   **Proven** with Terraform: after `SetDesired` 0 on a host being scaled in, the run the hook event started
   completed the drain hook 40 s later. A start from the warm pool was released by `ProceedHook` 16 s after
   `SetDesired`. The rule's prefix `Bbb-<stage>-Media-` matches the group names.
4. EC2 resolves the ECS-optimized AMI at each launch (`resolve:ssm:`). **Proven** for the launch; a newer AMI on a
   running generation is **open**.
5. An unconfirmed SNS e-mail subscription at the destroy goes with its topic. **Open:** every subscription of the
   proof runs was confirmed. The topic and its subscription were gone after the destroy.
6. The teardown: the targeted apply changes only the guard's input, the guard drops the hooks, and the slot groups go
   without a host waiting the hook's 3,600 s. **Proven** with Terraform.
7. The second plan is empty after the apply, and the stage's reserved Lambda concurrency fits the account limit.
   **Proven** with Terraform.
8. WAF and ALB access logs. **Proven** with Terraform on a stage with `waf: true` and `albAccessLogs: true`: the web
   ACL on the public ALB with its three rules, and access log objects of the public ALB in the log bucket.
9. coturn refuses a peer in a denied range, and a scale-in keeps a host with a participant. **Proven** with
   Terraform: `CreatePermission` got 403 for a private address, the loopback address, the instance metadata address
   and the Docker bridge, and succeeded for a public one. A scale-in cordoned one host and kept the other, which held
   a participant, until the test ended. The CDK app was not measured for this.
10. The meet task's start wait (`wait-for-base`) and Scalelite nginx's `crit` error log on the real images.
    **Proven** with the CDK app: no meet task stopped, `wait-for-base` ended with 0 on both hosts (when, on the
    newly launched host, is not visible), and 0 `checksum=` lines in `/bbb/<stage>/scalelite-nginx`.
11. bbb-web's loggers at `warn` and the host nginx's `crit` error log. **Proven** with the CDK app: 0
    `callback_success`, 0 `meeting_ended?token`, 0 Greenlight request lines, and 0 `authzToken` of the two
    presentation loggers, also after a recorded meeting of the load test and after a full-tier meeting. **Proven**
    with Terraform: 0 `CHECKSUM=`, `SHA256 `, `checksum=` and `sessionToken` in bbb-web, 0 `checksum=` in the host
    nginx.
12. apps-akka's Pekko logging at `warning`, no token in its log. **Proven** with Terraform and with the CDK app, each
    after a meeting joined with a browser: 0 `"authToken"`, 0 `"sessionToken"`, 0 `"token"` and 0 `-- analytics --`
    lines each time.
13. graphql-middleware writes no session token while a presenter is in a meeting, and export-annotations writes the
    upload token as `[redacted]`
    ([../documentation/deploy-cdk.md, Checks after the deploy](../documentation/deploy-cdk.md#checks-after-the-deploy)).
    The export-annotations half is **proven** with the CDK app, in a full-tier meeting with a presenter, a whiteboard
    and an annotated-PDF export: one `presentationUploadToken` line, with the value `[redacted]`. At `warn`,
    graphql-middleware wrote error lines with `sessionToken` on platform eks, so it runs at `FATAL`
    (`assets/bbb-host/bbb-graphql-middleware.yml`). **Proven** on platform eks with Terraform: 0 `sessionToken` lines
    from graphql-middleware in 240 minutes, and in 135 minutes over 4 slot pods, slot pods replaced under an open
    meeting included. With the `DatabaseConnection` logger off, apps-akka wrote 0 `sessionToken` and 0
    `DatabaseConnection` lines in `<gN-k>/apps-akka/` after a slot pod was deleted under an open meeting.
14. The recording-ready callback, recordings that arrive with Greenlight's default visibility, the stage's own
    `default.pdf`, the TURN group's desired capacity from `turn.hosts`, and LiveKit's node IP from the instance
    metadata. **Proven** with the CDK app and with Terraform. The full acceptance tier passed its recording, callback
    and TURN checks, and `default.pdf` answered 200 with no failed download. The TURN group's desired capacity equalled
    `turn.hosts`, and LiveKit took its node IP from the instance metadata.
15. The relay range 49152-65535 and the TURN hosts' source ports 32768-49151: TURN-1 and TURN-2 pass, the relay port
    of an Allocate lies in `turn.relayPorts`, and `sysctl net.ipv4.ip_local_port_range` prints `32768 49151` on a
    host. **Open:** no stage has run it yet.
16. The prefix list of own hosts, on a stage with a narrowed `allowedIngressCidrs` and a raised security group rule
    quota. TURN-2 passes. Once both hosts are listed, the flow log shows the relay from a TURN host to a BigBlueButton
    host's media port accepted and none rejected. A host out of the warm pool is in the list within 60 s of its start.
    The TURN hosts reach no other address over UDP. On the Terraform form, a `terraform plan` after the scaler filled
    the list shows no change to `aws_ec2_managed_prefix_list.own_hosts` (`ignore_changes = [entry]`). Neither
    terraform test nor tools/parity-check.mjs can see that. Nothing of the list is left after the teardown.
    **Open:** no stage has run it yet, and no account has the higher quota.
17. The recording hand-off and the recording worker (`recording.offHost`). After a recorded meeting ends, the
    `recordings` container of the host runs archive and sanity only, and `recording-handoff.rb` leaves the recording
    complete in `ready/<id>` of the access point `/handoff`, with nothing in `tmp/` and no `.fail`. Within a minute the
    recording hand-off function moves it to `queued/<id>` and starts one worker task, which ends with 0, writes
    `done/<id>` and removes `queued/<id>`. Scalelite imports it and Greenlight shows it: the recording checks of the
    acceptance suite pass with the recording processed off the host. The dead-letter queue stays empty, and the task's
    log holds no secret. Measure the task's run time per hour of meeting and its peak memory and storage against
    `recording.worker`. Also:
    - The cordoned host leaves only after `ready/<id>` exists (the scaler log shows the key handed off,
      `HandoffHoldExpired` stays 0). Measure the time from the meeting's end to `ready/<id>` against
      `recording.handoffHoldMin`, and how long a recordable meeting without a recording holds its host.
    - A recordable meeting nobody recorded leaves `norecord/<id>` on `/handoff` after its archive step (the container
      log shows `recording-handoff: <id>: archived without recording marks`), and its host leaves without waiting
      `recording.handoffHoldMin`.
    - The queue's messages reach the start function (`/bbb/<stage>/recording-start`), `StaleRecordings` is 0, and no
      alarm `recording-queued-stale` or `recording-handoff-failed` fires. Measure the copy time of
      `recording-handoff.rb` against its 30-minute deadline.
    - `HandoffSlow` stays 0 and the alarm `recording-handoff-slow` stays OK while the hand-off works.
    - `recording-scan-missing` goes from INSUFFICIENT_DATA to OK after the first scan, without an action in its
      history.

    **Proven** with the CDK app and with Terraform: the full acceptance tier passed with the recording processed off
    the host, and a recording reached the player through the worker. The proof runs of the recording hand-off are in
    [CHANGELOG.md](../CHANGELOG.md), 8.0.0-rc.5 (CDK app) and 8.0.0-rc.6 (Terraform).
    [../documentation/recordings.md](../documentation/recordings.md#the-recording-worker) gives the measured times and
    peaks. **Open:** a hand-off that fails (a drained host held until `recording.handoffHoldMin`), and more than 3
    cameras. The run records do not say whether the task's log held no secret, or when `recording-scan-missing` first
    went to OK.
18. Platform eks with Terraform, with `eks.nodeMaxAgeHours` 360 and `eks.forcedDrainHours` 72. **Proven:** Auto Mode
    accepts the media NodePool with `expireAfter` 360h and `terminationGracePeriod` 144h. A slot node's NodeClaim was
    deleted by hand under an open meeting (the state of an expiry). The scaler cordons the slot 8 s after the
    deletion, the meeting runs on without a failed probe, and the scaler deletes the empty pod 10 min after the last
    meeting (`scaler.quietMin`), 71.5 hours before Karpenter's deadline. PostgreSQL writes 0 `DETAIL` lines to
    CloudWatch after a duplicate key, and apps-akka writes 0 `DatabaseConnection` lines after a pod end under an open
    meeting. MEET-1 passed in 6 of 6 suite runs, up to 113 min after the apply. The full tier passed 24 checks with 0
    failed in 4 of 5 runs (2 skipped each). In the fourth, TURN-1 erred (`Target page, context or browser has been
    closed`), most likely because the run's process was cut off from outside, and its unchanged repeat passed.
    **Open:** Karpenter's own expiry path after 360 hours, the scaler with a meeting still open at the deadline, and
    the cause of earlier MEET-1 failures on platform eks. The suite has not yet written its evidence files for a real
    MEET-1 failure.
