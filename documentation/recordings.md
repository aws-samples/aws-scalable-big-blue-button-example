# Recordings

BigBlueButton records a meeting when `bbb.recording` is on and the meeting is recordable. Scalelite imports each
published recording, Greenlight shows it, and a nightly retention run deletes recordings after
`bbb.recordingRetentionDays`. With `recording.offHost` the hosts hand each archived recording to EFS, and a Fargate
task per recording processes and publishes it ([Processing recordings off the hosts](#processing-recordings-off-the-hosts)).
[operations.md, Runbook](operations.md#runbook) says what to do when a recording alarm mails.

Scalelite's behaviour described here is that of the Scalelite version pinned in
[images.lock.json](../images.lock.json), read in its code.

## Recording retention

The retention run is a function of its own beside the scaler, `retention`, outside the VPC. It exists while a
generation records (`bbb.recording` true, or an entry of `bbb.retiring` with `recording` true), and after that until
`bbb.recordingsDeleted` is true. EventBridge Scheduler starts it every night at 03:15 in the time zone of
`scaler.minHostsSchedule`. The first run comes at the first 03:15 after the deploy.

Its limits:

- It never touches a meeting, a host or a Scalelite server. Its role has no Auto Scaling, ELB or EC2 right and does
  not read the BigBlueButton secret. It may invoke only its own probe and the recording files function.
- Its probe, `RetentionProbe`, runs the probe's code with another allowlist, in the same subnets and security group.
  It fetches only `https://scalelite.<domain>/bigbluebutton/api/getRecordings` for a prefix of 1 to 40 hex digits of
  the recording ID or one full recording ID, and `.../deleteRecordings?recordID=<one recording ID>`. The scaler's
  probe refuses these calls, and this probe refuses the scaler's.
- A retention run that fails, hangs or runs for its full 15 minutes takes nothing from the scaler's minute runs,
  because each function has its own reserved concurrency.

What a run does (`automation/src/retention.ts`, `automation/src/handlers/retention.ts`):

1. **List.** It lists the recordings through Scalelite's `getRecordings`, once per first hex digit of the recording
   ID, because Scalelite has no paging. A slice whose answer is above the probe's 1 MiB or takes longer than its 8 s
   is listed again as its 16 two-digit sub-prefixes, and so on down to the 40 hex digits of one meeting. Scalelite's
   answer is about 1.5 to 2.5 KB per recording (an estimate), so the 256 two-digit slices hold about 120,000
   recordings. The listing is incomplete when a slice still fails, or when a slice is not asked because the run
   reached the 5 minutes kept for the files step. The run then writes no `RecordingsStored` and fails.
2. **Select.** A recording is due when its state is `published` or `unpublished` and its end is more than
   `bbb.recordingRetentionDays` × 24 h ago. A recording in `processing` or `processed`, one without an end time, and
   one with an ID that is not BigBlueButton's form are never due.
3. **Stop on too many.** When more are due than `bbb.recordingRetentionMaxPerRun`, it deletes none and mails
   `alertEmail` once. A wrong clock, a wrong `recordingRetentionDays` or a backlog after switching retention on should
   be looked at first. Raise the value above the number, or delete by hand, and deploy. `0` deletes nothing and only
   reports.
4. **Delete.** Otherwise it deletes each due recording with one `deleteRecordings` call. A failed call does not stop
   the others, and a recording already gone counts as done.
5. **Remove files.** It removes the files Scalelite leaves on EFS ([next section](#files-of-deleted-recordings-on-efs)).
6. **Report.** It writes its metrics ([Observability and alarms](../cdk/README.md#observability-and-alarms)). Any
   error fails the run after that.

The log names recording IDs and end dates, never a meeting name or metadata.

Scalelite's `deleteRecordings` marks the database row `deleted` and removes the recording's files from the published
directory only. An unpublished recording keeps its files on EFS in `/recordings/unpublished/<format>/<record id>`,
which the next section removes. Greenlight's own list of a room's recordings shows a deleted recording until it reads
the room's recordings again.

| Setting | Example | Meaning |
| --- | --- | --- |
| `bbb.recordingRetentionDays` | 30 | days after a recording's end until it is deleted (1 to 3653) |
| `bbb.recordingRetentionMaxPerRun` | 100 | most deletions per night; more due: none, a mail; 0: report only (0 to 1000) |
| `bbb.recordingsDeleted` | false | true once nothing is stored after recording is off everywhere; absent: false |

## Files of deleted recordings on EFS

Greenlight's default `recordingDefault: unpublished` keeps most recordings unpublished. Scalelite leaves their files
on EFS when it deletes them, also when a user deletes one in Greenlight. A fourth function, `recordingFiles`, removes
them. It is not a step of the retention function itself, because that one must stay outside the VPC and EFS is
reached only from inside.

- `recordingFiles` runs in the isolated subnets with its own security group, whose only rule is NFS (2049) to the
  EFS mount targets. It has no way to Scalelite, a host, the internet or an AWS API.
- It mounts the access point `/recordings/unpublished` (user and group 1000, as Scalelite's own access point) at
  `/mnt/unpublished` and sees nothing above it. Its role may mount and write the file system only through that
  access point and has no root access. The file system policy refuses every mount without an access point or without
  TLS.
- Only the retention run may call it. Reserved concurrency 1, timeout 5 minutes.

After its deletions, the retention run takes three steps:

1. It asks `recordingFiles` for every `<format>/<record id>` directory that is a real directory, whose name is a
   recording ID, and that has not changed for more than one day. A symbolic link is never followed. "Changed" is the
   later of its mtime and ctime. The listing has one minute. When that is too short for every directory, it starts
   each night at another place of the sorted list. Over the nights it so reaches every directory. For n directories
   of which one night reaches c, that takes at most 2^ceil(log2(2n / c)) nights, which is at most 4n / c.
2. It leaves out the recordings its own listing showed as alive. For each of the rest, at most 1000 per night, it asks
   Scalelite whether it is deleted. A recording that Scalelite does not list as deleted keeps its files.
3. It hands the confirmed IDs back to `recordingFiles`, which checks each directory again, including the day, and
   removes it entry by entry. One failure does not stop the others. When the time runs out inside a directory, the
   directory waits a day again and is finished a night or two later.

The one day is fixed in the code (`FILES_WAIT_MS`) and cannot be configured. What makes a removal safe is Scalelite's
confirmation in the same run. The day only keeps the function away from a directory that an import is writing. So the
files of a recording a user deleted in Greenlight go at the earliest on the first night after the directory is a day
old. In the simulation of `automation/test/` that is at most three nights after the later of the deletion and that
day.

Not covered: Scalelite's work directory (`/recordings/work`, left only when an import is killed) and the spool, where
a recording's archive stays only while its import keeps failing.

The importer's task creates the work directory. A one-off container `recording-work-dir` of the importer's image runs
`mkdir -p -m 750 /mnt/recordings/work` on the access point `/recordings` (uid and gid 1000) before the importer
starts, at every task start. Scalelite extracts each recording with `Dir.mktmpdir` below that directory, which does
not create the parent, and an access point creates only its own root.

## Turning recording off

Turning `bbb.recording` off stops new recordings; it does not delete the stored ones. Until you set
`bbb.recordingsDeleted` to true, they stay listed and playable in Greenlight, users can delete them, and the nightly
retention run deletes them after `bbb.recordingRetentionDays`. The steps:

1. Set `bbb.recording` to false and deploy. This is a new generation
   ([Changing the BigBlueButton version](operations.md#changing-the-bigbluebutton-version)). The old generation in
   `bbb.retiring` keeps its own `recording` until it has drained and you remove it.
2. Either wait until the newest recording is older than `bbb.recordingRetentionDays`, or set it low (`1`) and deploy.
   When more recordings are due than `bbb.recordingRetentionMaxPerRun`, the run deletes none that night and mails
   `alertEmail`. Raise the value above the number in the mail and deploy.
3. Watch `RecordingsStored` in `BBB/Cluster` (dimension `Stage`), one value per night. Go on when it is 0 on at least
   two nights in a row and `RecordingFilesLeft` is 0 too. A night without a value is unknown, not 0: the listing
   failed, and `RetentionErrors` and the run's log say why. The run never deletes recordings without an end time or
   with an ID that is not BigBlueButton's form; its log says "without a usable end time or ID (kept)". They hold
   `RecordingsStored` above 0, so delete them in Greenlight.
4. Set `bbb.recordingsDeleted` to true and deploy. Scalelite turns recording off (`RECORDING_DISABLED=true`). The
   retention run, its probe, schedule and two alarms, the recording files function, its security group and the
   access point `/recordings/unpublished` are removed. The reserved Lambda concurrency drops from 15 to 11
   ([cdk/README.md, Lambda concurrency](../cdk/README.md#lambda-concurrency)).

A stage that never recorded can set `bbb.recordingsDeleted` at once. Until then the recording parts cost close to
nothing (one run a night). After step 4, Scalelite keeps the database rows of deleted recordings (state `deleted`,
without metadata). Copies of the file system in AWS Backup (with `retainData` true) stay until their own retention
ends.

If you set `bbb.recordingsDeleted` true too early, the recordings still stored vanish from Greenlight and are never
deleted. Set it back to false and deploy: they are back, and the next night deletes those past the period.

## Processing recordings off the hosts

With `recording.offHost`, a BigBlueButton host stops its recording chain after archive and sanity and hands the raw
recording to EFS. One Fargate task per recording, the recording worker, processes and publishes it and hands it to
Scalelite. Platform eks has no recording worker, so the configuration loader refuses the flag there.

Turning the flag on changes the host files and the base task definitions of the active generation. Deploy it with a
new generation, or replace the hosts on a test stage
([operations.md, Runbook](operations.md#runbook), Replace the hosts after a change of the host files). A running host
keeps its old chain and processes its recordings itself.

### The hand-off on the host

- **The chain.** Each host mounts `assets/bbb-host/recording.yml.tmpl` over the template of the `bbb-recordings`
  image, so that its chain ends after archive and sanity. The post-archive script `assets/bbb-host/recording-handoff.rb`
  copies `raw/<id>` to the EFS access point `/handoff` as `tmp/` and then renames it to `ready/<id>`. Only the base
  task's `recordings` container mounts the access point, at `/mnt/handoff`, with TLS and IAM.
- **Retries.** The script tries three times, 20 s and 40 s apart, in a child process, and waits at most 30 minutes
  for all attempts together (an estimate). A copy that hangs, such as on a hanging EFS mount, is stopped there. The
  script then writes `/var/bigbluebutton/recording/status/handoff/<id>.fail` and returns, and the host's chain goes on
  with the next recording. A child that dies by a signal or ends in error before it wrote its own `.fail` gets one
  from the parent, with the signal or exit code as reason.
- **Again by hand.** `rap-enqueue.rb sanity <id>` in the `recordings` container runs sanity and the hand-off again. A
  recording already in `ready/`, `queued/` or `done/` is not copied twice.
- **Links.** `tmp/` and `ready/` on the access point must be real directories. A link in their place fails the
  hand-off with a `.fail` file instead of copying where it points. The `.fail` file is written under a temporary name
  with `O_EXCL` and `O_NOFOLLOW` and renamed into place, so a link at either name is not written through.
- **Input.** The script uses Ruby's standard library only, checks each record ID as outside input, and logs IDs, paths
  and errors only.

BigBlueButton reports a meeting as recordable when it was created with recording allowed, also when nobody started
the recording. Greenlight creates every room so. The archive step ends such a meeting with
`status/archived/<id>.norecord` and stops the chain, so no post-archive script runs for it.

With the flag, the `recordings` container runs one more supervisord program, `recording_norecord`
(`assets/bbb-host/recording-norecord.conf`, mounted into `/etc/supervisor/conf.d/`). It has two jobs:

- Every 15 s it writes an empty marker `norecord/<id>` on `/handoff` for each such `.norecord` file. The scaler counts
  the marker as handed off, so such a meeting holds its host only for its archive step.
- It reads `status/handoff/` on the host's own disk and writes one JSON line per new `.fail` file to the container's
  log, with the record ID, the stage and the file's own line as reason. The metric filter `HandoffFailures` of the
  log group `/bbb/<stage>/bbb-base-<generation>` counts these lines, and the alarm
  `bbb-<stage>-scaler-recording-handoff-failed` mails.

The marker is right only while BigBlueButton's chapter breaks are off (`recording.chapterBreakLengthInMinutes` of
akka-apps 0, the upstream default, which this project does not change). With breaks, archive checks only the last
segment's marks, and a meeting recorded earlier could get `<id>.norecord`. The scaler would then release its host
before the hand-off.

### The scaler's hold on a host

The host's own `process/` directory stays empty, so the host's API shows no recording in processing while archive,
sanity and the copy run. `scaler.quietMin` alone would let a cordoned host go during that time. So the scaler holds
the host:

- For each meeting the host reports as recordable (`getMeetings` `recording` true), the scaler keeps an 8-character
  key of the record ID in the slot group's tag `bbb:scaler:recordings`, also after the meeting ended. From the first
  run that sees the meeting ended, the key carries that minute.
- Every run asks the function `bbb-<stage>-recording-handoff-files` which keys are in `ready/`, `queued/`, `done/` or
  `norecord/`, and drops those. It waits at most 10 s for the answer. No answer counts as unknown, and then every key
  counts as pending.
- A drained host leaves only when it has no key left, and never before `scaler.quietMin`. A key leaves the tag
  unanswered `recording.handoffHoldMin` minutes (absent: 60) after its meeting ended. A drained host leaves at the
  latest that long after it became empty.
- The tag value holds 256 characters: 28 keys of running meetings, or 17 of ended ones not yet handed off. A host
  with more keeps the oldest. The others leave the tag at once and count in `HandoffHoldExpired`.

Two metrics watch the hold, both in `BBB/Cluster`:

- `HandoffHoldExpired` counts the hosts on which a hold ran out with a key pending: the host left with it, or the key
  left the tag. The alarm `scaler-recording-hold-expired` mails when it is above 0 in 5 minutes. The scaler log names
  the slots in a line `HandoffHoldExpired: <slots>`.
- `HandoffSlow` counts the keys still not in the hand-off 10 minutes or more after their meeting ended
  (`HANDOFF_SLOW_MIN` of `automation/src/decide.ts`). It also catches a dead `recording_norecord` on a serving host,
  long before a hold runs out. The alarm `scaler-recording-handoff-slow` mails when it is above 0 in 5 minutes. The
  scaler log names each slot and key in a line `HandoffSlow: <slot> <key>`.

Both metrics, like `PendingHandoffs`, are left out while the hand-off is unknown. A key past
`recording.handoffHoldMin` counts in `HandoffHoldExpired` instead of `HandoffSlow`. Measured on a test stage with one
meeting of 8 minutes, `ready/<id>` appeared 3 to 7 s after the meeting's end, and `norecord/<id>` 6 to 15 s after
archive, plus one scaler run of 60 s. An archive that runs longer than 10 minutes would mail too.

In the simulation of an evening scale-in from 4 hosts to 1 with recordable meetings that nobody recorded, the hosts
cost 286 host-minutes. Without the hold they cost 226, and with the hold but without the markers 366
(`automation/test/scaler/scaler-sim.test.ts`).

### The recording worker

1. **Scan.** Every minute the function `bbb-<stage>-recording-handoff`, outside the VPC, asks
   `bbb-<stage>-recording-handoff-files` for the recordings in `ready/`. The files function runs in the isolated
   subnets with the access point `/handoff` mounted and NFS as its only network rule. The scan sends one message per
   recording to the FIFO queue `bbb-<stage>-recordings.fifo` and has the recording moved to `queued/<id>`.
2. **Start.** For each message the recording start function (log group `/bbb/<stage>/recording-start`) starts one
   Fargate task of `bbb-<stage>-recording-worker` with `startedBy` set to the recording ID, unless `ListTasks` shows
   one running already. The start function alone reads the queue, with its own reserved concurrency of 5. A scan or a
   burst of task ends runs in the hand-off function and never throttles a start.
3. **Process.** The task runs the `bbb-recordings` image of `bbb.generation`'s host image set, with
   `assets/recording-worker/recording-worker.rb` as its entry point and Valkey beside it on `127.0.0.1`. It copies
   `queued/<id>` to its ephemeral storage and runs the image's own chain from captions on: process, publish, and
   Scalelite's post-publish hook to the spool, as on a host. Then it writes `done/<id>` and removes `queued/<id>`.
4. **Access.** The task reads no secret and has no ingress. Its security group allows HTTPS out (ECR and CloudWatch
   Logs, no NAT gateway) and NFS to EFS. `playback_host` is `scalelite.<domain>`: Scalelite keeps only the path of
   each playback link and puts its own name in front.

When a task ends with an exit code other than 0, the next attempt is queued. After 3 attempts, or after 5 receives of
one message without a start, the recording goes to the dead-letter queue `bbb-<stage>-recording-dead-letters.fifo`.
The alarm `scaler-recording-dead-letters` then mails. A second import of the same recording replaces the first in
Scalelite.

The hand-off files function keeps the access point tidy:

- A raw copy stays in `queued/<id>` for 14 days after its last attempt, as long as the dead-letter queue keeps the
  message. Each attempt starts the 14 days again. After 2 days the scan counts it in `StaleRecordings`, and the alarm
  `scaler-recording-queued-stale` mails until it is gone. After the 14 days the function removes the raw copy, and
  the recording with it, for privacy and cost.
- It removes half copies in `tmp/` after 2 days, and `done/` and `norecord/` markers after 30 days.
- It removes only real directories named by a record ID, never through a link, and refuses a link in place of
  `ready/`, `queued/`, `done/` or `tmp/`.

The scan writes `StaleRecordings` only when it finished, also when the value is 0. So the alarm
`scaler-recording-scan-missing` mails as `INSUFFICIENT_DATA` when no scan finished in 5 minutes. A scan that never
finished since the deploy is not seen this way; [terraform/PROOF-RUN.md](../terraform/PROOF-RUN.md) checks
`StaleRecordings` after a deploy.

The dashboard `bbb-<stage>` has a row "Recording hand-off"
([cdk/README.md, Observability and alarms](../cdk/README.md#observability-and-alarms)). [costs.md](costs.md) has the price of a worker task.

Shown on a running stage of the CDK app (`c6a.2xlarge` hosts, a worker of 2 vCPU, 4 GiB and 50 GiB):

- An 8-minute meeting with 3 participants was in `ready/` 6.9 s after its end and in Greenlight about 2 minutes later.
- A 60-minute meeting with 3 cameras and screen sharing was in `ready/` 10.7 s after its end and in Greenlight about
  15 minutes later. The worker peaked at 2,016 of 2,048 CPU units and 499 of 4,096 MiB.
- Three meetings ending at once on one host reached `ready/` or `norecord/` 5 to 9 s after their end, and two workers
  ran in parallel.
- A worker stopped in the middle of its work was retried at once, and the recording arrived complete.

The Terraform form with `recording.offHost` ran on a test stage too. Smoke passed 8 of 8, and a recording went
through the worker to the player. The full tier passed 25 of 25 in the second run; the first failed on the
operator's target file. Not shown with either form: a hand-off that fails, and more than 3 cameras.
