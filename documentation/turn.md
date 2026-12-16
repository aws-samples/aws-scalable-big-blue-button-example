# TURN

![Network and traffic](diagrams/network-and-traffic.svg)

The diagram's draw.io file is [diagrams/network-and-traffic.drawio](diagrams/network-and-traffic.drawio).

TURN serves participants whose network blocks UDP or direct media. This file describes TURN on platform ecs. On
platform eks see [platform-eks.md](platform-eks.md).

The Media stack runs coturn (image `coturn/coturn`, pinned in `images.lock.json`) on `turn.hosts` EC2 hosts of their
own in the stage's ECS cluster. Each host runs one coturn daemon task in host network mode. An internet-facing Network
Load Balancer at `<turn.label>.<domain>` carries two listeners, both to coturn on port 3478:

- TURN over TLS on 443. The NLB ends TLS with an ACM certificate of the TURN name, TLS 1.3 and 1.2 (`TLS_POLICY` in
  `cdk/lib/frontend-stack.ts`).
- TURN over UDP on 3478.

coturn reads the host's public IPv4 from the instance metadata (IMDSv2) at each start and passes it as
`--external-ip`. Without a public IPv4 it does not start (`COTURN_START` in `cdk/lib/turn-service.ts`).

**Relay.** The relayed media leaves each TURN host on its own public IPv4 and the UDP ports `turn.relayPorts`. Each
participant holds up to four of them. The TURN hosts' security group admits the whole range from each network of
`allowedIngressCidrs` in one UDP rule per network. coturn relays only to public addresses. It refuses private ranges
(the VPC and the images' 10.7.7.0/24 among them), loopback, link-local (with the instance metadata service) and the
other special-purpose ranges (`deniedPeers()` in `cdk/lib/turn-service.ts`). The TURN hosts send relayed media only to
the stage's own BigBlueButton hosts: UDP 16384-32768 to the prefix list `bbb-<stage>-own-hosts`
([The prefix list of own hosts](#the-prefix-list-of-own-hosts)). Their only other way out is TCP 443 for AWS APIs and
image registries.

**Source ports.** Each TURN host sets its own outgoing source ports (`net.ipv4.ip_local_port_range`) to 32768-49151 at
every boot (`bootcmd` in `assets/turn/cloud-config.yaml`). So a connection of the host never takes a port coturn
relays on. Linux's default, 32768-60999, would overlap every relay range below 61000. `config/schema.json` requires
`turn.relayPorts.from` to be 49152 or above, so no allowed range overlaps.

**Browsers.** bbb-web hands the browsers `turn:` (UDP 3478) and `turns:` (TLS 443) at the TURN name through
`assets/bbb-host/turn-stun-servers.xml`. The credentials it derives come from the TURN secret the Data stack generates,
and they are valid for 24 hours. STUN goes to the same coturn (`stun:` at the TURN name, UDP 3478), so no third party
learns a participant's address.

**LiveKit.** LiveKit on each BigBlueButton host takes the host's public IPv4 from the instance metadata at each start
and passes it as `--node-ip` (`LIVEKIT_START` in `cdk/lib/bbb-slot-generation.ts`, `use_external_ip: false` in
`assets/bbb-host/livekit.yaml`). So LiveKit asks no STUN server and starts without TURN. Without a public IPv4 in the
metadata it does not start. The STUN list it hands its own clients holds only `global.stun.twilio.com:3478`
(`LIVEKIT_STUN_SERVERS`). Its only such client is the recorder on the host.

**Without TURN.** With `turn.hosts` 0 there is no TURN, and bbb-web offers no STUN or TURN server. The browsers then
reach the host's public address directly.

Every public rule of TURN comes from `allowedIngressCidrs`.

### Size of a TURN host

These are estimates, not measurements. A participant holds up to four relay ports:

| `turn.relayPorts` | Ports | Relayed participants per TURN host, by ports |
|---|---|---|
| 49152-65535 (the example) | 16,384 | about 4,096 |
| 49152-49663 | 512 | about 128 |

coturn receives and sends every relayed stream. `config/schema.json` estimates about 1 Mbit/s each way per participant
(not measured). So a TURN host carries about 2 Mbit/s in and 2 Mbit/s out per relayed participant. The baseline
bandwidths of the [EC2 instance type specifications](https://docs.aws.amazon.com/ec2/latest/instancetypes/co.html) give
these estimates:

| Instance type | Baseline (burst), Gbit/s | Relayed participants on the baseline |
|---|---|---|
| `t3a.small` | 0.128 (5) | about 64 |
| `c7a.large` | 0.781 (12.5) | about 390 |
| `c6in.large` | 3.125 (25) | about 1,560 |

With the example's 16,384 relay ports, the bandwidth limits a host, not the ports. The example keeps `t3a.small`.
That type is burstable: its CPU runs on credits, and in unlimited mode CPU above the baseline costs extra. Its network
has a low baseline with bursts. For a stage with much TURN traffic, choose a type with a steady baseline. The loader
refuses arm64 types such as `c6gn`, because the hosts boot the x86_64 ECS-optimized AMI. The CPU a relayed participant
costs is not measured. The alarm `media-turn-cpu` mails when a TURN host stays above 80 % CPU for 15 minutes.

## Hosts, replacement and scale

The Auto Scaling group spreads the hosts over both zones. The example runs 2, one per zone, so the other host serves
while one is replaced or has failed. With `turn.hosts` 1, every replacement and every failure of the host is a TURN
outage until a new host is healthy. How long that takes is not measured.

- **Health.** The group uses the NLB's health check: TCP 3478 every 10 s, unhealthy after 2 failures. So the group
  replaces a host whose coturn stops answering, not only a host that stops. A new host gets 300 s from boot before its
  check counts.
- **A new instance type, AMI or cloud-config** reaches the running hosts in the deploy, by an instance refresh. One
  new host starts. When it is healthy behind the NLB and 180 s more have passed, one old host drains. A draining host
  gets no new TURN connection and keeps its relayed calls for 300 s, then the group terminates it. A TURN allocation
  cannot move: a call still on the host after 300 s loses its relay, and the browser connects again through another
  host. CloudFormation waits for the refresh and rolls the stack back if it fails. Terraform's `apply` starts the
  refresh and returns, and `aws autoscaling describe-instance-refreshes --auto-scaling-group-name <group>` shows its
  progress. The group's maximum is `turn.hosts` + 1, for the new host. The minimum stays `turn.hosts`.
- **More or fewer hosts.** Raise or lower `turn.hosts` and deploy. The group's minimum and desired capacity are both
  `turn.hosts`, and nothing else changes them. A deploy that keeps `turn.hosts` keeps the capacity. A desired capacity
  set by hand returns to `turn.hosts` at the next deploy. A new host takes only new allocations, and an existing
  allocation stays on its host. On a scale-in the group picks the host by its default termination policy: zones
  balanced, then the oldest launch template. It drains that host for 300 s and terminates it. Lower `turn.hosts`
  outside meeting hours.
- **A new coturn revision** (a new coturn image in `images.lock.json`, other arguments) restarts coturn one host at a
  time. The daemon service keeps `turn.hosts` - 1 coturn tasks running: its minimum healthy percent is
  floor(100 × (hosts - 1) / hosts), and ECS rounds up to whole tasks. With one host it is 0. coturn keeps its
  allocations in memory, so each restart ends the relayed calls on that host, and with one host all of them.
- **No scaling by load.** A TURN host keeps its allocations to the end of each call. A host added for load takes only
  new participants, and each step down cuts the relayed calls of the host that leaves. The capacity of a host is not
  measured, so there is no target value to scale on. Size `turn.hosts` for the peak instead: about one `c7a.large` per
  390 relayed participants (its baseline bandwidth, an estimate; with 512 relay ports, per 128), plus one for a failed
  host.
- **A TURN host fails.** Measured on a test stage: new allocations failed for about 25 s, until the NLB's health check
  marked the host (2 × 10 s). A participant relayed through that host got media again after 39 s, through the other
  host. Its audio and the media it receives came back by themselves. **Its camera did not:** its send rate stayed at
  the audio's. After a TURN host fails, a participant behind TURN has to switch the camera off and on again. The cause
  lies in BigBlueButton's client (livekit-client), not in coturn or this stack. This stack offers no remedy, and two
  possible ones are not tried. One is the client setting `public.media.livekit.roomOptions`
  `singlePeerConnection: true` (one PeerConnection, which an ICE restart brings back with every track). The other is a
  newer livekit-client. The first needs an override of the client's `settings.yml`, which this stack does not write.

## What reaches TURN from inside the VPC

The BigBlueButton hosts and the TURN hosts talk over their public IPv4 addresses. LiveKit announces its host's public
address, and coturn relays from its own. A security group as source admits only the private addresses of the group's
members ([security group referencing](https://docs.aws.amazon.com/vpc/latest/userguide/security-group-rules.html#security-group-referencing)).
The hosts' public addresses change at each launch, so no fixed rule can name them.

- With `allowedIngressCidrs` `0.0.0.0/0`, the rules per network admit the hosts anyway.
- With a narrowed list, the relay passes through the prefix list of own hosts in both directions
  ([next section](#the-prefix-list-of-own-hosts)).
- LiveKit sends no STUN request to the TURN name, because it takes its address from the instance metadata. The TURN
  load balancer admits only `allowedIngressCidrs`, so with a narrowed list it would refuse such a request.

Not shown on a running stage: TURN-1 (forced relay) and TURN-2 (UDP blocked) with the relay range 49152-65535. Nor
with a narrowed `allowedIngressCidrs` and the prefix list ([terraform/PROOF-RUN.md](../terraform/PROOF-RUN.md), items
15 and 16).

There is deliberately no private TURN name. A private zone `<turn.label>.<domain>` in the VPC would send LiveKit's
STUN request over a private path. Then coturn would answer with the host's private address. LiveKit would announce
that address to every browser, and nobody would get media.

## The prefix list of own hosts

The Network stack creates a customer-managed prefix list `bbb-<stage>-own-hosts`: IPv4, no entry in the template, and
`MaxEntries` from `turn.ownHostsMaxEntries`. When the field is absent, the size is 32: 8 + 8 slot hosts during a
generation change, up to 9 TURN hosts, and room for a replacement.

**What the scaler writes.** The scaler keeps the list at the public IPv4 of every BigBlueButton slot host and TURN host
of the stage (`automation/src/prefix-list.ts`). It counts the EC2 instances in state `pending` or `running` with the
tags `project` and `stage` and either `bbb:slot` or `bbb:role` `turn`. Each gets one `/32` entry, described with its
slot or `turn` and its instance id. A host without a public IPv4 stays out, and the scaler log names it.

**How it writes.** Each run compares the list with that target and sends only the difference, in one
`ModifyManagedPrefixList` with the version it read (`CurrentVersion`). When someone else changed the list in between,
EC2 refuses the call. The scaler then reads the list again and sends the new difference once more. A list still
applying an earlier change is left for the next run. A failed read or change fails the run at its end, after the
scaler's other steps.

**When it writes.** The scaler runs every minute. The rule `InstanceStateRule` starts one more run when any EC2
instance of the account and region enters `running`, `stopping` or `shutting-down`. The event names no tag, so other
instances start a run as well, which finds the list unchanged. Each such run is a full scaler run (secrets, probe,
metrics). The scaler runs one at a time, and an event that waits longer than 60 s is dropped. What this costs in
Lambda time and API calls in an account shared with many other instances is not measured.

**A new host.** A host out of the warm pool is running before the scaler completes its warm-up hook. The scaler
changes the list before its other steps. So the new address is in the list in the run that lets the host go on,
minutes before the host is online in Scalelite.

**A full list.** Hosts beyond `MaxEntries` stay out, and TURN hosts come first. The metric `OwnHostsDrift` counts the
entries by which the list differs from the target after the run. The alarm `scaler-own-hosts-drift` mails after 3
minutes above 0. While the scaler does not run, the list stays as it was
([operations.md, Runbook](operations.md#runbook), "The scaler does not run").

**Which rules name the list.** Only stages with TURN hosts have these rules:

| Group | Rule | When |
|---|---|---|
| TURN hosts | outbound UDP 16384-32768 to the list (relayed media, the only UDP way out) | always |
| TURN hosts | inbound `turn.relayPorts` from the list (LiveKit to the relay port) | `allowedIngressCidrs` is not `0.0.0.0/0` |
| BigBlueButton hosts | inbound UDP 16384-32768 from the list (coturn to LiveKit) | `allowedIngressCidrs` is not `0.0.0.0/0` |

No rule of the public ALB names the list. The hosts reach Greenlight and their own `default.pdf` through the internal
ALB ([Internal load balancer and private names](architecture.md#internal-load-balancer-and-private-names)). No Elastic
IP is used. With `0.0.0.0/0` the rules per network already admit the hosts, and the list only bounds the TURN hosts'
egress.

### Rule quota

A rule that names a prefix list counts with the list's `MaxEntries` against the quota of 60 inbound and 60 outbound
rules per security group, whatever the list holds.

- In every stage with TURN hosts, the TURN hosts' group holds 1 + 32 outbound rules: TCP 443 to `0.0.0.0/0`, and the
  list. That is why `config/schema.json` allows `turn.ownHostsMaxEntries` up to 59 (60 − 1). A larger list fails the
  deploy under the default quota, even with `0.0.0.0/0`. The CDK loader and Terraform's config module both read that
  maximum from the schema. A Jest test (`cdk/test/network-data.test.ts`) checks that 59 fills exactly 60 outbound
  rules.
- With a narrowed list of N networks, the BigBlueButton hosts' group holds N + 3 + 32 inbound rules, and the TURN
  hosts' group N + 2 + 32.
- The load generator ([Load test](../cdk/README.md#load-test)) adds one inbound rule per `network.admit` entry. That
  rule counts `load.maxTasks` (40 in `acceptance/config/example.json`). With one network the hosts' group then holds
  36 + 40 = 76. The load run reads the account's rule quota and stops before the deploy (`--preflight`) and before
  every run when an admitted group would pass it. Under the default quota of 60, keep `load.maxTasks` at 24 or less
  there.

Before a deploy above 60, request a higher quota "Inbound or outbound rules per security group" (L-0EA8095F) for the
account and region, such as 120. The quota times the security groups per network interface must stay at or below
1,000. The other way out is fewer networks or a smaller list. The quota is an account change for the owner, and the
stacks do not request it. A list larger than 59 needs the higher quota first. Then raise the maximum in
`config/schema.json`, to at most the quota minus 1 and at most 100 (the most entries one `ModifyManagedPrefixList`
call adds).

### Updates of the list

CloudFormation and Terraform never write an entry (Terraform: `ignore_changes = [entry]`). Whether CloudFormation
empties the list when it updates the resource itself (a new `turn.ownHostsMaxEntries`) is not known. The next scaler
run fills it again. A `MaxEntries` smaller than the number of entries the list holds fails the update.

On platform eks the scaler fills the list from the nodes' ExternalIP instead of EC2 tags
([platform-eks.md](platform-eks.md)).

Not built: Elastic IP addresses for the TURN hosts with a rule for them in the BigBlueButton hosts' group. It needs an
association at each launch and the right to associate addresses on the TURN hosts.
