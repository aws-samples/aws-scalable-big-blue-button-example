# Deploy with the CDK

This file walks through a deployment of one stage with the CDK app: what to do once per account, the deploy, the
checks after it, and the teardown. Write `config/<stage>.json` first ([configuration.md](configuration.md)) and read
its [Before you deploy](configuration.md#before-you-deploy) list. The commands alone are in
[cdk/README.md](../cdk/README.md).

One stage is seven CloudFormation stacks ([architecture.md, Stacks and their order](architecture.md#stacks-and-their-order)).
A deployment costs money in the account of the configuration ([costs.md](costs.md)).

## Once per account and region

- Bootstrap the CDK: `npx cdk bootstrap aws://<account>/eu-central-1`. The helper and scaler functions are file
  assets, so the app needs the bootstrap bucket.
- The Amazon ECS service-linked role `AWSServiceRoleForECS` must exist before the first deploy. The stage key's policy
  names it, because Container Insights writes its log group with that role. KMS refuses a key policy that names a role
  which does not exist, so the Data stack would fail. ECS creates the role with the first cluster in an account. Read
  first, and create it only if the read fails:

  ```
  aws iam get-role --role-name AWSServiceRoleForECS
  aws iam create-service-linked-role --aws-service-name ecs.amazonaws.com
  ```

- Read the Lambda account limit (read only): `aws lambda get-account-settings --region eu-central-1`. It must be at
  least 115, or 122 with `recording.offHost`. [cdk/README.md, Lambda concurrency](../cdk/README.md#lambda-concurrency)
  gives the sum.
- Optional: the Docker Hub token ([Docker Hub credentials](configuration.md#docker-hub-credentials-you-create-them-once-per-account)).

## Deploy

From `cdk/`, after the automation build:

```
cd ../automation && npm ci && npm run build && cd ../cdk
npm ci
npx cdk deploy --all -c config=<stage>
```

Synth fetches Scalelite's `scalelite_post_publish.rb` once from GitHub. It checks the file against the SHA-256 in
`images.lock.json` (`files`) and caches it in `.cache/upstream/` (git-ignored). A first deploy of a stage took about
41 minutes in a test run, of them 17 for the Data stack and 9 for the Media stack. If your terminal session ends
during a deploy, CloudFormation goes on. Read the stack status before you start again.

### VPC Block Public Access

Read whether the account has VPC Block Public Access on (read only):
`aws ec2 describe-vpc-block-public-access-options --region eu-central-1`. When it shows `InternetGatewayBlockMode`
`block-ingress` or `block-bidirectional`, the stage reaches nothing through its internet gateway. No user reaches the
load balancers, and hosts and Fargate tasks reach no AWS API, because the VPC has no NAT gateway. The Greenlight setup
task then fails on Secrets Manager (`context deadline exceeded`), and the Frontend stack rolls back. On platform eks
see [platform-eks.md](platform-eks.md).

The stage needs one exclusion in mode `allow-bidirectional` for each of its two public subnets, never for the data
subnets or the whole VPC. An exclusion lets traffic past a guardrail of the account, so whoever owns the account
decides it. When the owner agrees, set `"vpcBlockPublicAccessExclusion": true` in `config/<stage>.json`. The Network
stack then creates the two exclusions (`AWS::EC2::VPCBlockPublicAccessExclusion`), and every other stack waits for it.
That one deploy then finishes the whole stage is not measured yet. A running stage may still have exclusions made by
hand on its public subnets (`aws ec2 describe-vpc-block-public-access-exclusions --region eu-central-1`). Delete those
before you turn the field on, then deploy:

```
npx cdk deploy --all -c config=<stage>
```

The teardown deletes the exclusions with the Network stack. Without the field, or with `false`, the stage creates
none.

## Checks after the deploy

Run these checks in order after a deploy. Several of them read logs, and
[security.md, What the services log](security.md#what-the-services-log) says what each service would log and which
setting keeps it out.

On a test stage with a short `allowedIngressCidrs` list, the first check may run into a timeout. From some networks,
such as a company's outbound proxy, the address that reaches the load balancers is not the one
`checkip.amazonaws.com` shows. Read the VPC flow log `/bbb/<stage>/vpc-flow-log` for packets to the load balancers
that were rejected in that minute. Add each source address as `/32` (at most 30 entries in total) and deploy the
Network stack again.

The log commands below read the last hour. `<gN-k>` is a host that served, such as `g1-1`, and `<gN>` is its
generation. Run them for each host that served.

1. **Alarm mail.** Confirm the subscription mail SNS sends to `alertEmail`. Without the confirmation no alarm reaches
   you.
2. **Greenlight sign-in.** Sign in at `https://conference.<domain>/` as `adminEmail`. The first password is in the
   Frontend stack's secret `GreenlightAdmin...` (key `password`). Change it in Greenlight, because anyone who can
   read the secret knows the first one.
3. **Scalelite.** `curl -sS https://scalelite.<domain>/bigbluebutton/api` must print
   `<returncode>SUCCESS</returncode>`. This shows that the public ALB reaches Scalelite.
4. **What the public ALB refuses.** Each of these must answer `HTTP 404` with the body `Not found`. That is the ALB's
   fixed answer, not Scalelite's or BigBlueButton's, so Scalelite's management API stays closed from outside:

   ```
   curl -sS -w '\nHTTP %{http_code}\n' --path-as-is 'https://scalelite.<domain>//scalelite/api/getServers'
   curl -sS -w '\nHTTP %{http_code}\n' https://scalelite.<domain>/scalelite/api/getServers
   ```

   Then start a test meeting through Greenlight and join it in a browser. The client must open the meeting. It reads
   `https://gN-k.bbb.<domain>/bigbluebutton/api`, which must answer `HTTP 200` with XML. The log group
   `/bbb/<stage>/scalelite-nginx` must hold no request line from after the deploy: no access line (`GET /...`) and no
   error line with `checksum=`. A request line there would carry the API checksum.
5. **TURN relay** (with TURN hosts). coturn does not log its external address, so the proof is a TURN Allocate
   request. Take credentials from bbb-web's `/bigbluebutton/api/stuns` answer of a joined meeting. Or compute them
   from the TURN shared secret as in the TURN REST API: the user name is `<expiry>:<name>`, and the password is the
   base64 HMAC-SHA1 of the user name. Allocate a relay at `turn.<domain>` over TLS on 443. `curl` cannot do this. Use an
   ordinary TURN client, such as `turnutils_uclient` of a `coturn/coturn` image on your own machine. This repository
   has no script for it. The results must be:

   - The answer's `XOR-RELAYED-ADDRESS` is the public IPv4 of a TURN host (`aws ec2 describe-instances`), and its
     port lies in `turn.relayPorts`. A private address there would give browsers no media.
   - coturn's log `/bbb/<stage>/turn` does not say "no public IPv4 from the instance metadata".
   - With `debugAccess: true`, `sysctl net.ipv4.ip_local_port_range` on each TURN host (Session Manager) prints
     `32768` and `49151`, so the host's own connections stay below the relay ports.
   - The prefix list of own hosts holds exactly the public IPv4 of the running hosts. The scaler log
     `/bbb/<stage>/scaler` has no line `step(s) failed` that names `own hosts` or `ModifyManagedPrefixList`. TURN
     relays only to hosts in the list ([turn.md, The prefix list of own hosts](turn.md#the-prefix-list-of-own-hosts)).

   ```
   aws ec2 describe-managed-prefix-lists --filters Name=prefix-list-name,Values=bbb-<stage>-own-hosts --query 'PrefixLists[].[PrefixListId,MaxEntries,State]' --output text --region eu-central-1
   aws ec2 get-managed-prefix-list-entries --prefix-list-id <pl-id> --query 'Entries[].[Cidr,Description]' --output text --region eu-central-1
   aws ec2 describe-instances --filters Name=tag:stage,Values=<stage> Name=instance-state-name,Values=running --query 'Reservations[].Instances[].PublicIpAddress' --output text --region eu-central-1
   ```

   With a narrowed `allowedIngressCidrs`, three more results show that the relay passes the list. TURN-2 passes. The
   VPC flow log shows the relay from a TURN host to a BigBlueButton host's media port accepted, and none rejected once
   both are listed. A host out of the warm pool is in the list within 60 s of its start.
6. **The meet task's first start.** `aws ecs list-tasks --desired-status STOPPED` on the cluster must show no stopped
   `bbb-<stage>-meet-*` task whose `graphql-server` ended with code 2 (psql's exit code for a failed connection). The
   meet task's `wait-for-base` container ends with 0 once the base task's redis and postgres accept connections. After
   180 s it ends with 1, the task stops, and ECS starts a new one.
7. **No secret in the logs.** Run this after the test meeting of step 4. bbb-web's log must hold no API checksum, query
   string, session token or meeting password. apps-akka's log must hold no token and no analytics line, and the host
   nginx's log no checksum. Each `grep -c` must print 0:

   ```
   for p in CHECKSUM= 'SHA256 ' checksum= sessionToken 'Validating password'; do aws logs filter-log-events --log-group-name /bbb/<stage>/bbb-meet-<gN> --log-stream-name-prefix <gN-k>/bbb-web/ --start-time $(( $(date +%s) * 1000 - 3600000 )) --filter-pattern "\"$p\"" --query 'events[].message' --output text --region eu-central-1 | grep -c -F "$p"; done
   for p in authToken sessionToken token; do aws logs filter-log-events --log-group-name /bbb/<stage>/bbb-meet-<gN> --log-stream-name-prefix <gN-k>/apps-akka/ --start-time $(( $(date +%s) * 1000 - 3600000 )) --filter-pattern "\"$p\"" --query 'events[].message' --output text --region eu-central-1 | grep -c -F "\"$p\""; done
   aws logs filter-log-events --log-group-name /bbb/<stage>/bbb-meet-<gN> --log-stream-name-prefix <gN-k>/apps-akka/ --start-time $(( $(date +%s) * 1000 - 3600000 )) --filter-pattern '"-- analytics --"' --query 'events[].message' --output text --region eu-central-1 | grep -c -F -- '-- analytics --'
   aws logs filter-log-events --log-group-name /bbb/<stage>/bbb-base-<gN> --start-time $(( $(date +%s) * 1000 - 3600000 )) --filter-pattern '"checksum="' --query 'events[].message' --output text --region eu-central-1 | grep -c checksum=
   ```

   The apps-akka `grep` counts the field name with its quotes (`"sessionToken"`), the form in which a value would
   appear. CloudWatch matches the terms case-sensitively and also returns lines that only name a token, such as the
   warning "token mint timed out" or the reason "Session token replaced.". Those hold no value, and `grep` does not
   count them.

   After the meeting has ended, count bbb-web's meeting-end callback line and Greenlight's API request lines. Each
   `grep -c` must print 0. bbb-web's `callback_success` line would carry the callback URL with the meeting-end token
   (JSON-escaped `token\u003d`). Greenlight's request lines of its BigBlueButton API client would carry the checksum:

   ```
   aws logs filter-log-events --log-group-name /bbb/<stage>/bbb-meet-<gN> --log-stream-name-prefix <gN-k>/bbb-web/ --start-time $(( $(date +%s) * 1000 - 3600000 )) --filter-pattern '"callback_success"' --query 'events[].message' --output text --region eu-central-1 | grep -c callback_success
   for p in 'BigBlueButtonAPI: request=' checksum=; do aws logs filter-log-events --log-group-name /bbb/<stage>/greenlight --start-time $(( $(date +%s) * 1000 - 3600000 )) --filter-pattern "\"$p\"" --query 'events[].message' --output text --region eu-central-1 | grep -c -F "$p"; done
   ```

   graphql-middleware and export-annotations need a meeting joined with a browser, with a presenter.
   graphql-middleware's log must hold no session token, also after a host was replaced under an open meeting. After
   an annotated-PDF export (the presenter's "Save annotations" in the client), export-annotations' `Received job` line
   must show `"presentationUploadToken":"[redacted]"` and no other value. Each `grep -c` must print 0:

   ```
   aws logs filter-log-events --log-group-name /bbb/<stage>/bbb-meet-<gN> --log-stream-name-prefix <gN-k>/graphql-middleware/ --start-time $(( $(date +%s) * 1000 - 3600000 )) --filter-pattern '"sessionToken"' --query 'events[].message' --output text --region eu-central-1 | grep -c sessionToken
   aws logs filter-log-events --log-group-name /bbb/<stage>/bbb-base-<gN> --log-stream-name-prefix <gN-k>/export-annotations/ --start-time $(( $(date +%s) * 1000 - 3600000 )) --filter-pattern '"presentationUploadToken"' --query 'events[].message' --output text --region eu-central-1 | grep -F '"presentationUploadToken":"' | grep -c -v -F '"presentationUploadToken":"[redacted]"'
   ```

   After a host was replaced under an open meeting, count `sessionToken` in the stream prefix `<gN-k>/apps-akka/` of
   the ending host the same way. It must be 0 too.

8. **Default presentation.** Each host loads `https://gN-k.bbb.<domain>/default.pdf` from its own nginx, which serves
   the stage's copy of BigBlueButton's `default.pdf`
   ([The stage's copy of default.pdf](architecture.md#the-stages-copy-of-defaultpdf)). The meet task's one-off
   container `default-presentation` must have logged `/www/default.pdf written`. `/bbb/<stage>/bbb-meet-<gN>` must
   hold no line `Failed to download presentation=[…default.pdf]`, so the first command prints 0:

   ```
   aws logs filter-log-events --log-group-name /bbb/<stage>/bbb-meet-<gN> --start-time $(( $(date +%s) * 1000 - 3600000 )) --filter-pattern '"Failed to download presentation"' --query 'events[].message' --output text --region eu-central-1 | grep -c default.pdf
   aws logs filter-log-events --log-group-name /bbb/<stage>/bbb-meet-<gN> --log-stream-name-prefix <gN-k>/default-presentation/ --start-time $(( $(date +%s) * 1000 - 3600000 )) --query 'events[].message' --output text --region eu-central-1
   ```

## Tear down

```
npx cdk destroy --all -c config=<stage>
```

It deletes Scaler, Media, Frontend, Cluster, Registry, Data and Network, in that order. A teardown took about 59
minutes in a test run. The Scaler stack took 20 of them, while AWS released the network interfaces of the functions in
the VPC, and the Data stack 20.

- With `retainData: false` everything goes: the database without a final snapshot, Valkey, EFS, the ECR repositories,
  the secrets, and the key after a waiting period of 7 days.
- With `retainData: true` the load balancers have deletion protection, the Data stack termination protection and the
  database deletion protection. So `cdk destroy` stops on purpose.

Two things can stay after a teardown:

- The ACM validation records in the hosted zone. CloudFormation does not delete them. They are free, and the next
  deployment of the same names in the same account uses the same records.
- The Container Insights log group `/aws/ecs/containerinsights/bbb-<stage>/performance`. ECS can still write to it
  after the cluster is gone and then creates it again, outside any stack. The Cluster stack deletes the group only
  after the cluster and the namespace, about 40 s later, so that this write lands before. Not shown with the CDK app.
  With Terraform, which deletes in the same order, the group did not come back within 30 minutes. Check and delete it
  by hand:

  ```
  aws logs describe-log-groups --log-group-name-prefix /aws/ecs/containerinsights/bbb-<stage>/ --region eu-central-1
  aws logs delete-log-group --log-group-name /aws/ecs/containerinsights/bbb-<stage>/performance --region eu-central-1
  ```

The resource tagging API lists deleted resources for some hours after a teardown. To check for leftovers, ask each
service (EC2, ECS, RDS, Lambda), not only the tagging API. After the teardown no prefix list `bbb-<stage>-own-hosts`
may be left.

On platform eks the teardown leaves other things to check. [platform-eks.md](platform-eks.md) lists them.
