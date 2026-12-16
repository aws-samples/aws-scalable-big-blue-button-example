# Security and privacy

The deployed conference system is reached by external users, so the stage holds its public endpoints, data stores and
logs to that bar. To report a security issue, read [SECURITY.md](../SECURITY.md).

## Controls

- **What the internet reaches.** Only the ALB on 80 and 443, the media ports of the BigBlueButton hosts and TURN, and
  only from `allowedIngressCidrs` ([configuration.md](configuration.md#who-may-connect-allowedingresscidrs)). HTTP on
  80 only redirects to HTTPS. The BigBlueButton hosts accept their web port (8443) only from the load balancers and
  the scaler's probe. The data stores sit in isolated subnets. They accept connections only from the security groups
  of the tasks, the hosts and the functions that use them.
- **TLS.** The load balancers accept TLS 1.3 and 1.2 only, with ACM certificates, and the public HTTPS listener sends
  HSTS. Aurora requires TLS (`rds.force_ssl`), Valkey requires TLS, and EFS refuses a mount without TLS.
- **Encryption at rest.** One KMS key per stage, with key rotation, encrypts the database, the cache, the file
  system, the secrets, the log groups and the alarm topic. The host volumes are encrypted.
- **Secrets.** Every password and key is generated in AWS Secrets Manager or by a deploy helper and stays there. No
  secret value is written into a template, a task definition or the Terraform state. Greenlight and Scalelite each
  log in to the database with their own user. Only the helper that creates those users reads the database's admin
  secret.
- **Least privilege.** Every function and task has its own role with only the actions it needs. The scaler's probe
  runs in the VPC without access to any AWS API and makes only the calls of a fixed allowlist. Its one write to a
  BigBlueButton host is the configured maintenance notice into a meeting's chat.
- **Containers on the BigBlueButton hosts.** The slot containers share the host's network namespace, on platform ecs
  and on eks. Each long-running one drops `NET_RAW`: with it, a container could read the traffic on `lo` and `eth0`,
  such as Redis, PostgreSQL and the ECS agent's credential replies. The init container `init-lo` keeps only
  `NET_ADMIN`, and the other containers that run once at the start keep no capability.
- **Logs.** Every container of the ECS task definitions of the seven stacks (`cdk deploy --all`) and of the Terraform
  modules logs through awslogs in non-blocking mode with a 25 MiB buffer, so a throttled CloudWatch Logs never stalls a
  media or web container. When the buffer is full, log lines are dropped. The load generator of the acceptance suite,
  a separate deployment, logs non-blocking without the 25 MiB buffer. In both forms, the exception is the Service
  Connect proxy that ECS adds to the Scalelite API and Scalelite nginx services. Its awslogs driver sets no mode and no
  buffer, so the account's default log driver mode applies.
- **Scalelite's management API** (`/scalelite/...`) and its dial-in endpoint answer 404 at the public ALB. The rule
  matches `*/scalelite/*`, so `//scalelite/...` answers 404 too: nginx passes the path on unchanged, and Rails merges
  repeated slashes before it routes. The internal ALB serves the management API to the tasks and the probe. The
  other Fargate tasks also reach it on port 3000 through Service Connect (name `scalelite-api`). The BigBlueButton
  hosts' API index (`/bigbluebutton/api` on `gN-k.bbb.<domain>`) stays reachable and names the BigBlueButton
  version, because the HTML5 client needs it ([known-limits.md](known-limits.md)).
- **Monitoring.** The alarms mail `alertEmail` when the front end answers with errors, a service has no healthy task,
  Aurora or Valkey runs at its limit, a TURN host is unhealthy or busy, or the scaler fails
  ([cdk/README.md, Observability and alarms](../cdk/README.md#observability-and-alarms)). None of them fires on an
  idle stage.
- **Operator access.** `debugAccess: true` turns on ECS Exec (a shell) in every Greenlight, Scalelite, BigBlueButton
  and coturn container. It also attaches `AmazonSSMManagedInstanceCore` to every BigBlueButton and TURN host. That
  gives a root shell on the host through Session Manager, and every process on those hosts may then read every SSM
  parameter of the account. Leave it off for every stage that serves users.
- **Optional AWS WAF** (`waf: true`) on the public ALB: a rate rule of 2,000 requests per IP address in 5 minutes and
  two AWS managed rule groups (known bad inputs, Amazon IP reputation list).
- **Checks.** cdk-nag (AWS Solutions rules) stops the synth on any rule it reports that the code does not
  acknowledge. checkov scans the synthesized templates, the Terraform code and the repository for secrets. Each
  acknowledged or skipped rule carries its reason in the code ([testing.md](testing.md)).

## Personal data

- ALB access logs are off by default (`albAccessLogs`). When on, they keep each request's client address and full URL
  with its query. Join URLs hold a name, a role and a checksum, and whoever reads the bucket can replay them while
  they are valid. The internal ALB never writes access logs.
- VPC flow logs hold addresses and ports.
- The services of the stage run with log settings that keep checksums, tokens, passwords and participants' names out
  of CloudWatch as far as a setting allows. [What the services log](#what-the-services-log) lists each service and
  what stays visible.
- Whoever may read `/bbb/<stage>/bbb-meet-<gN>` while a log level is raised for a diagnosis can act as a participant
  named in its lines while the session lasts.

## Residual risks

These risks are known and not fixed. Each row says why it is accepted or what would reduce it.

| Risk | Where | Why accepted, or what would reduce it |
| --- | --- | --- |
| The BigBlueButton and TURN containers use the host's network, so the metadata hop limit of 1 does not stop them from taking the instance role's credentials. That role may drain or deregister every container instance of the cluster, which ends every meeting of the stage. | `cdk/lib/bbb-slot-generation.ts`, `cdk/lib/turn-service.ts` (`httpPutResponseHopLimit: 1`), `cdk/lib/cluster-stack.ts` (instance role) | Not built: drop traffic to 169.254.169.254 from the task cgroups (iptables `-m cgroup`), so that only the ECS agent reaches it. The rule must leave out the start of coturn and LiveKit, which read the host's public IPv4 from the instance metadata (`COTURN_START`, `LIVEKIT_START`). |
| Greenlight and Scalelite connect to the database with `sslmode=require`: encrypted, certificate not verified. | `cdk/lib/frontend-stack.ts` (`DATABASE_URL`) | An attacker needs a position inside the VPC. `verify-full` needs the RDS CA bundle in each task. |
| The hops from the ALBs to the Fargate tasks and between the Scalelite tasks (ECS Service Connect) are HTTP. | `cdk/lib/frontend-stack.ts` (target groups, `serviceConnect`) | The upstream images serve no TLS. The traffic stays in the VPC. |
| All hosts share one BigBlueButton secret, and the internal ALB forwards every path of every slot. So a host can call the full API of every other slot with a valid checksum, also with a short `allowedIngressCidrs` list. | `cdk/lib/frontend-stack.ts` (slot rules of the internal listener), secret `bbbSharedSecret` | A host gains no right it does not hold on its own API. With `allowedIngressCidrs` `0.0.0.0/0` the same calls reach every slot through the public ALB. |
| Everyone who joins a meeting gets TURN credentials valid for 24 hours. | `assets/bbb-host/turn-stun-servers.xml` (86400), `cdk/lib/turn-service.ts` (`deniedPeers`) | coturn refuses private ranges, link-local and the instance metadata service. The TURN hosts' security group lets relayed UDP out only to the stage's own BigBlueButton hosts. While the scaler does not run, an address of a host that ended stays in the prefix list. If EC2 gives it to another account meanwhile, TURN may send it UDP 16384-32768 until the scaler runs again. A shorter lifetime needs a test of BigBlueButton's credential refresh. |
| Greenlight and the Scalelite recording importer hold Scalelite's `LOADBALANCER_SECRET`, which also opens Scalelite's management API and so every host's secret. | `cdk/lib/frontend-stack.ts` (`BIGBLUEBUTTON_SECRET`) | This is how Scalelite works. |
| The stage's copy of `default.pdf` lives in a secret (at most 65,536 bytes). A future `default.pdf` above 49,152 bytes would not fit. | `automation/src/default-presentation.ts` (`SECRET_LIMIT`) | The helper refuses a pin that does not fit. Then an object in S3 and a reader on the host would be needed, which the ECS AMI lacks. |
| Greenlight's quiet API log rests on the internals of its client library, bigbluebutton-api-ruby. A Greenlight release with another client brings the full request lines, with checksums, back without an error. | `automation/src/greenlight-command.ts` (`QUIET_API_LOG`) | The checks after a deploy count `checksum=` in Greenlight's log ([deploy-cdk.md, Checks after the deploy](deploy-cdk.md#checks-after-the-deploy)). Run them after every Greenlight update. |
| Greenlight and Scalelite share one Valkey AUTH token, separated only by database number, so either can read and change the other's data. | `cdk/lib/data-stack.ts` (`VALKEY_DATABASES`) | ElastiCache RBAC with one user per application would separate them. |
| The deploy helpers send their answer to whatever `ResponseURL` the event names. | `automation/src/lifecycle.ts` | Only a principal of the account that may invoke them chooses the URL, and the answer holds no secret. |
| The BigBlueButton images come from the community namespace `alangecker/*` on Docker Hub, and `bbb-webrtc-sfu` is a beta tag. | `images.lock.json` (`hostImageSets`) | Every image is pinned and pulled by digest, so its content cannot change unnoticed, but trust in the publisher remains. A patch reaches running hosts only through a new generation. |
| The front end runs one Fargate task per service. When its zone fails or ECS replaces the task, sign-ins and joins stop until the new task is healthy (minutes). | `cdk/lib/frontend-stack.ts` | No auto scaling of the front end is built. |

## What the services log

On ECS each service and function writes to its own CloudWatch log group `/bbb/<stage>/<name>`, encrypted with the
stage key and kept for `logRetentionDays`. Several upstream services write credentials or personal data at their default log levels. This
section is the one place that lists, per service, what it would log, which setting this deployment applies, and what
stays visible.

On a BigBlueButton host, the base task (nginx, PostgreSQL, export-annotations) writes to
`/bbb/<stage>/bbb-base-<gN>`. The meet task (bbb-web, apps-akka, graphql-middleware) writes to
`/bbb/<stage>/bbb-meet-<gN>`. The slot pods of platform eks get the same container settings
([platform-eks.md](platform-eks.md)).

A setting reaches a running stage in one of two ways. A setting in a task definition reaches it with the update,
which restarts the host tasks and ends the meetings on them. A host file reaches only new instances. Both are in
[Operations](operations.md#runbook). Lines written before a change stay in the log group until `logRetentionDays`
ends.

### Scalelite API and nginx

**Why it matters.** Scalelite signs only the call name and the query of its management API, not the JSON body of
`addServer` and `updateServer`. Their signed URL is the same for every such call under one secret. Whoever reads it
and reaches the API can send it again with any body. The signed `getServers` URL is constant too, and its answer
holds every BigBlueButton host's secret.

**What it would log.**

- The Scalelite API at Rails level `info` logs each request's path with its query and parameters, with only
  passwords filtered. That would put the signed URLs, the BigBlueButton secret of the `addServer` body and the
  participants' names into CloudWatch.
- Scalelite's nginx writes every request line with its query to its access log: the `getServers` URL and every join
  URL.
- Its error log wrote an `[error]` and a `[warn]` line with the request and its checksum for every second API call.
  Service Connect puts an IPv4 and an IPv6 address for `scalelite-api` into the task's `/etc/hosts`. The image's
  `proxy_pass` takes both, and the task has no IPv6 route. nginx then falls back to IPv4 and answers.

**The settings** (`cdk/lib/frontend-stack.ts`):

- The service `scalelite-api` runs with `RAILS_LOG_LEVEL` `warn`. The poller and the recording importer run at
  `info`.
- The pinned nginx image includes `/etc/bigbluebutton/nginx/*.nginx` inside its one server block. Fargate has no host
  files, so the one-off container `nginx-includes` of the same image (`NGINX_INCLUDES`) copies the image's playback
  locations from that directory into a task volume. It adds the file `zz-no-access-log.nginx` with
  `access_log off;` and `error_log stderr crit;`. nginx mounts the volume read-only in the directory's place and starts
  after the container.
- No configuration of the pinned image makes nginx use IPv4 only. The name and the port sit in its template, and
  Fargate takes no extra hosts entry.

**What stays visible.** The API's `warn` and `error` lines. nginx's own critical lines in
`/bbb/<stage>/scalelite-nginx`, and its startup errors at the http level at `warn`. A failed connection to the API no
longer shows in nginx's log. Read the ALB target health, the `scalelite-api` log and the alarms
`frontend-scalelite-targets` and `frontend-5xx` instead. A new Scalelite image must keep the include line. Read its
`http.d/scalelite-proxy.template` before you change `images.lock.json`.

### The nginx of each BigBlueButton host

**What it would log.** Its access log carries join URLs and the constant `getMeetings` checksum. nginx logs a failed
proxy request at `error` with its request line. API calls that reach a starting host before bbb-web is up write
their checksums that way.

**The setting.** `assets/bbb-host/no-access-log.nginx` holds `access_log off;` and `error_log stderr crit;`.
`assets/bbb-host/host-files.json` mounts it twice: at http level (`/etc/nginx/conf.d/zz-no-access-log.conf`) and in
the server block of the image's `default.conf` (`/etc/nginx/bbb/zz-no-access-log.nginx`).

**What stays visible.** nginx's own start and configuration messages, in the image's main error log at `warn`. A
failed connection to bbb-web, Greenlight or another container, and a client error, no longer show in nginx's log.
Read the slot's ALB target health, the bbb-web log and the alarms instead.

### bbb-web

**What it would log.** These loggers write credentials or personal data at `info` (read from the classes of the
pinned image and its `bbb-common-web`):

| Logger (`org.bigbluebutton.`...) | What it writes at `info` |
| --- | --- |
| `api.model.validator.GetChecksumValidator`, `api.ParamsProcessorUtil` | the received and the computed checksum of every API call, after a failed check also the right one |
| `api.service.ValidationService` | every query string with its checksum |
| `web.controllers.ApiController` | the join redirect, and an analytics line with the session token |
| `api.service.impl.BaseUrlRedirectValidator` | each callback URL it checks, so Greenlight's `meeting_ended?token=<value>` twice per meeting end |
| `web.services.callback.CallbackUrlService` | three ` --analytics-- ` lines per callback (`callback_success`, `callback_failed_retry`, `callback_failed_validation`), each with the callback URL and its token |
| `api.MeetingService` | 12 kinds of ` --analytics-- ` line with meeting and user ids, names, external user ids and roles, and six other lines (plugin fetch, invalid paging values, a breakout's end, its own start) |
| `presentation.DocumentConversionServiceImp`, `presentation.imp.PresentationFileProcessor` | the presentation's upload authorisation `authzToken` in `presentation_conversion_start` and `presentation_conversion_num_pages`, also for the default presentation of every meeting |
| `api.model.validator.PasswordValidator` | `Validating password [<value>]` for each password parameter of `create` and `join`, so the meeting's attendee and moderator passwords |

The `getMeetings` checksum has no parameters and stays valid as long as the host secret. A reader of
`/bbb/<stage>/bbb-meet-<gN>` could call every host's API with it.

**The setting.** bbb-web's container gets `SPRING_APPLICATION_JSON` with `logging.level` `WARN` for these ten loggers
(`BBB_WEB_LOG_LEVELS` in `cdk/lib/bbb-slot-generation.ts`). Spring Boot applies it over the image's own
`logback.xml`. Every other logger and the appender stay as the image sets them. `bbb-web.custom.properties` is not
used for this. bbb-web reads that file through its own property placeholders, and whether Spring Boot's logging setup
sees it could not be shown without running the image. The environment variable was measured with the image's own
libraries and `logback.xml`.

**What stays visible.** The `warn` and `error` lines of these loggers. At `warn`, `presentation_conversion_end` and
four lines about the presentation cache and the page extraction go as well. `PasswordValidator` keeps no line: its
only other line is a length message at `info`. A failed meeting-end callback shows only on Greenlight's side, as a
missing `GET /meeting_ended`. Not shown on a running stage: a host's log with `PasswordValidator` at `warn`.

### apps-akka

**What it would log.**

- Its `AnalyticsActor` writes, at `info`, the whole JSON of 148 message types. Among them are `RegisterUserReqMsg`
  with the participant's `authToken` and `sessionToken`, name and external user id, `GenerateLiveKitTokenRespMsg` with
  the LiveKit access `token`, and the chat messages. Its other `info` lines name participants and their ids.
- Its database batch writer (logger `org.bigbluebutton.core.db.DatabaseConnection$`) writes a failed statement with
  its bound values at `ERROR`, for example `Error executing batch actions: ... "sessionToken" = <value> ...`. That
  happens when a host or slot pod ends under an open meeting while its PostgreSQL is already stopping.

No configuration stops the two in order. On ECS, PostgreSQL runs in the base task and apps-akka in the meet task. In a
slot pod of platform eks, PostgreSQL is a native sidecar, which Kubernetes stops after the main containers only while
the grace period lasts. Every deletion shorter than `eks.forcedDrainHours` is used up by the preStop sleep, so all
containers stop together.

**The settings.**

- `JAVA_OPTS` starts with `-Dpekko.loglevel=WARNING` (`APPS_AKKA_JAVA_OPTS` in `cdk/lib/bbb-slot-generation.ts`). The
  image's start script puts `JAVA_OPTS` first on the `java` command line, and a system property overrides
  `pekko.loglevel`, which the image's `application.conf` sets to `DEBUG`. 124 of its 126 `info` calls go through Pekko
  and are dropped.
- `assets/bbb-host/apps-akka-logback.xml` is mounted read-only over the image's `/bbb-apps-akka/conf/logback.xml`, the
  file its `conf/application.ini` names. It has one console appender, the root logger at `INFO` as in the image's file,
  and `DatabaseConnection$` at `OFF`.
- apps-akka is no Spring Boot application. A `-Dlogback.configurationFile` in `JAVA_OPTS` loses to the one of
  `conf/application.ini`, so replacing the file is the only way to turn off a single logger.

**What stays visible.** Pekko's `warning` and `error` lines. Two SLF4J `info` lines (the whiteboard annotation types
and the plugin names it validates). The start lines of its libraries (Pekko's `Slf4jLogger`, HikariCP, Lettuce). 17
direct prints with meeting ids, user ids, counts and error texts. None of these holds a credential.

All lines of `DatabaseConnection$` are lost: `Error executing batch actions` (with and without the statement),
`Failed to initialize database`, and the warning about a slow batch. A failed statement still shows in PostgreSQL's
own `ERROR` line. The line format keeps level, logger and message. Its time stamp is logback's default
(`2026-12-07 20:27:02,876`) instead of the image's ISO form, which keeps the file small enough for the user data limit
of an ECS slot host ([BigBlueButton hosts](architecture.md#bigbluebutton-hosts)).

The mounted file replaces the image's whole `conf/logback.xml`. A later image that changes its own file (another
logger, another pattern) keeps ours until the asset follows. The file is a host file, so ECS hosts get it only when
they are replaced. Shown on a running stage of platform eks: after a slot pod was deleted under an open meeting,
apps-akka wrote no `ERROR` and no `DatabaseConnection` line. Not shown on an ECS host.

### graphql-middleware

**What it would log.** Every line of a browser connection carries the participant's session token as the JSON field
`sessionToken`. The middleware adds it to the connection's logger, and no setting removes it. A session token lets
its holder act as that participant while the session lasts. At `info` the middleware writes each presenter's token
every 10 seconds and the token of every forced reconnection. At `warn` its error lines, such as `user not authorized`,
still carry the token.

**The setting.** The middleware reads its image's `/usr/share/bbb-graphql-middleware/config.yml` and merges the keys
of `/etc/bigbluebutton/bbb-graphql-middleware.yml` over it. No environment variable sets its level. Our
`assets/bbb-host/bbb-graphql-middleware.yml` is mounted at that path and sets `log_level: FATAL`. The mount hides the
image's own override file. So ours also names the loopback addresses where the middleware listens (10.7.7.32, where
nginx reaches it) and where it finds redis, Hasura through nginx, graphql-actions, bbb-web and apps-akka.

**What stays visible.** Only the line with which the process ends (configuration, lost Redis subscription,
listener). Failed authorizations, lost connections to Hasura and unreadable messages are no longer logged. They show
only in the client and in the logs of bbb-web, Hasura and apps-akka. One fatal line can still carry a token:
`Error unmarshalling JSON` (`hasura/conn/reader/reader.go`) is written with the browser connection's logger, once
per crash, when Hasura sends a message the middleware cannot read. It has not been seen on a stage.

Shown on a running stage of platform eks: no line with a session token in four hours that included a slot change
under an open meeting. Raising the level for a diagnosis writes tokens again. Keep read access to
`/bbb/<stage>/bbb-meet-<gN>`, and on platform eks to `/aws/containerinsights/bbb-<stage>/application`, as narrow as
access to the hosts then. The level is a host file. On ECS it reaches only new instances, on platform eks the slot
pods of a new Deployment.

### export-annotations

**What it would log.** Its `master.js` logs each export job's JSON (`Received job`) at `info`, the job's
`presentationUploadToken` included. Its logger writes `info` whatever level its `settings.json` names, and writes
every line with `console.log`.

**The setting.** `NODE_OPTIONS` preloads `assets/bbb-host/redact-upload-token.mjs`
(`EXPORT_ANNOTATIONS_NODE_OPTIONS` in `cdk/lib/bbb-slot-generation.ts`). The module replaces the token's value with
`[redacted]` in each string `console.log` receives.

**What stays visible.** The rest of the `Received job` line: meeting, presentation and job ids, the presentation's
path and file name.

### PostgreSQL of a slot

**What it would log.** The image `postgres` with its default configuration writes the text of each statement that
ends in an error (`log_min_error_statement` `ERROR`). The end of a meeting cancels a running Hasura subscription, so
PostgreSQL writes `ERROR: canceling statement due to user request` and then `STATEMENT:` with the whole query, a
subscription over `v_user_session_current.sessionToken`. With the default verbosity it also writes the `DETAIL`,
`HINT`, `QUERY` and `CONTEXT` lines of an error. A duplicate key then writes `DETAIL:  Key (id)=(<value>) already
exists.` with the key value in clear. In real tables that is an id of a meeting or a participant.

**The setting.** The container runs `postgres -c listen_addresses=10.7.7.22 -c log_min_error_statement=panic -c
log_error_verbosity=terse` (`cdk/lib/bbb-slot-generation.ts`). PostgreSQL names `PANIC` as the value that turns off
the logging of failing statements (PostgreSQL documentation, Error Reporting and Logging, When to Log). `terse`
leaves the `DETAIL`, `HINT`, `QUERY` and `CONTEXT` lines out of the server log (same chapter, What to Log).

**What stays visible.** The `ERROR` line itself. An error text that quotes an input value still holds it, for example
`invalid input syntax for type integer: "<value>"`. The client of the failed statement still gets the detail. Only
the server log loses it. A superuser session could set either value back for itself, and Hasura connects as
`postgres`. Shown on a running stage of platform eks: a provoked duplicate key gave the client its `ERROR` and
`DETAIL`, while CloudWatch had only the `ERROR` line. Not shown on an ECS host.

### Greenlight's API log

**What it would log.** Greenlight creates its BigBlueButton API client (the gem bigbluebutton-api-ruby) without a
logger. The client then logs every call at `INFO` on a logger of its own on standard output:
`BigBlueButtonAPI: request=<URL>` with the checksum, and for `create` the meeting-end callback with its token.
Greenlight's `LOG_LEVEL` and Rails' parameter filter do not reach that logger, and no setting does.

**The setting.** `QUIET_API_LOG` in `automation/src/greenlight-command.ts`. A one-off container
`greenlight-quiet-api-log` of the Greenlight image writes a Ruby file into a task volume. Greenlight mounts the volume
read-only, requires the file through `RUBYOPT`, and starts after the container succeeded. The file sets the client's
logger to `WARN` as soon as the gem's class is defined. It leaves alone a logger that Greenlight would pass itself.
The setup task of the deploy helper greenlight-setup sends the standard output of `admin:create`, which prints the
administrator's password, to `/dev/null`.

**What stays visible.** The client's `WARN` and `ERROR` lines, and Greenlight's own log at `LOG_LEVEL` `info` in
`/bbb/<stage>/greenlight`. The setting rests on the client library's internals
([Residual risks](#residual-risks)).

### Internal ALB and probe

- The internal ALB never writes access or connection logs, whatever `albAccessLogs` says
  (`INTERNAL_ALB_NO_ACCESS_LOGS` in `cdk/lib/frontend-stack.ts`). It carries the Scalelite management API, whose
  signed URLs an access log would keep for replay.
- The scaler's probe logs the method, host and path of each call, never the query or the body
  (`automation/src/probe.ts`), in `/bbb/<stage>/scaler-probe`.
- No Service Connect proxy writes access logs.
