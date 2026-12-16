# The scaler's alarms to the topic (alarms of scaler-stack.ts), named bbb-<stage>-scaler-<name> (the topic policy lets
# CloudWatch publish only for these names). Lambda's Errors per function, and the scaler's own metrics in BBB/Cluster
# with the dimension Stage.
#
# An absence alarm (heartbeat-missing, retention-missing) watches a count written only when a run finished:
# SampleCount < 1 never holds for a real data point, so no data is the signal. Missing data counts as missing, not
# breaching: a new alarm has no data before the first run and stays INSUFFICIENT_DATA instead of going to ALARM at
# creation and mailing the owner at each deploy. A run that stops after it ran takes the
# alarm from OK to INSUFFICIENT_DATA once its evaluation range holds no data point, and that state notifies the topic.

locals {
  lambda_errors = { namespace = "AWS/Lambda", metric = "Errors", statistic = "Sum" }
  own_metric    = { namespace = local.metric_namespace, dimensions = { Stage = local.stage } }
  absence       = { statistic = "SampleCount", threshold = 1, operator = "LessThanThreshold", missing = "missing", insufficient = true }
  alarms = merge({
    errors = merge(local.lambda_errors, {
      description = "A scaler run failed (a step or a read); the next run repairs it, the log says which step."
      dimensions  = { FunctionName = aws_lambda_function.scaler.function_name }
      period      = 300, threshold = 1, periods = 1, datapoints = null, operator = "GreaterThanOrEqualToThreshold", missing = "notBreaching", insufficient = false
    })
    heartbeat-missing = merge(local.own_metric, local.absence, {
      description = "No scaler run finished in 5 minutes: no host is started or released, and a host in its termination hook gets no heartbeat (addendum 4.5). Notified as INSUFFICIENT_DATA: no data point in 5 periods."
      metric      = "ScalerHeartbeat", period = 60, periods = 5, datapoints = 5
    })
    probe-errors = merge(local.lambda_errors, {
      description = "The probe failed 5 times in 5 minutes: Scalelite or the hosts do not answer, or a request was refused; while Scalelite is unknown no host is released."
      dimensions  = { FunctionName = aws_lambda_function.probe.function_name }
      period      = 300, threshold = 5, periods = 1, datapoints = null, operator = "GreaterThanOrEqualToThreshold", missing = "notBreaching", insufficient = false
    })
    # Lambda counts a refused call under Throttles, not Errors. 4 calls in flight against
    # 5 reserved never throttle; 3 in 5 minutes mean the fan-out and the concurrency drifted apart.
    probe-throttles = merge(local.lambda_errors, {
      description = "The probe was throttled 3 times in 5 minutes: more calls in flight than its reserved concurrency (${aws_lambda_function.probe.reserved_concurrent_executions}); a host whose call is refused after the retries is unknown for that run and is not released. Check PROBE_PARALLEL in automation src/handlers/scaler.ts against PROBE_CONCURRENCY."
      metric      = "Throttles"
      dimensions  = { FunctionName = aws_lambda_function.probe.function_name }
      period      = 300, threshold = 3, periods = 1, datapoints = null, operator = "GreaterThanOrEqualToThreshold", missing = "notBreaching", insufficient = false
    })
    drain-too-long = merge(local.own_metric, {
      description = "A host has been draining for more than ${var.config.scaler.drainNotifyHours} hours (scaler.drainNotifyHours); its meetings are reported, never ended, and it no longer holds a scale-in back. If it holds no meeting, a recording is stuck: ask the host for getRecordings with state=processing and re-process or delete that recording (cdk/README.md, Operations)."
      metric      = "DrainHours", statistic = "Maximum", period = 300, threshold = var.config.scaler.drainNotifyHours, periods = 1, datapoints = null
      operator    = "GreaterThanThreshold", missing = "notBreaching", insufficient = false
    })
    # Rules 9e and 9f of the scaler. RetiringHosts is written only while slots of another generation than bbb.generation
    # exist: without them the alarm sees no data, which counts as fine, and a gap never completes the 3 minutes.
    generation-empty = merge(local.own_metric, {
      description = "No host of a generation other than bbb.generation has run for 3 minutes: that generation is empty. Remove it from bbb.retiring in config/${local.stage}.json and deploy; the generation guard then lets the deploy delete its slots."
      metric      = "RetiringHosts", statistic = "Maximum", period = 60, threshold = 0, periods = 3, datapoints = 3
      operator    = "LessThanOrEqualToThreshold", missing = "notBreaching", insufficient = false
    })
    # Landing S1-05b: OwnHostsDrift is written by every run that read the list; a list that stays off its target for
    # 3 runs (a refused change, a full list) means TURN relay to a new host and its egress fail.
    own-hosts-drift = merge(local.own_metric, {
      description = "The prefix list bbb-${local.stage}-own-hosts has differed from the public addresses of the running BigBlueButton and TURN hosts for 3 minutes: TURN cannot relay to a host that is not in it. The scaler log says why (list full: raise turn.ownHostsMaxEntries and the security group rule quota; change refused: check the scaler role)."
      metric      = "OwnHostsDrift", statistic = "Maximum", period = 60, threshold = 0, periods = 3, datapoints = 3
      operator    = "GreaterThanThreshold", missing = "notBreaching", insufficient = false
    })
    start-failed = merge(local.own_metric, {
      description = "A host slot was marked BROKEN: its start took longer than scaler.startTimeoutMin, or its host went offline. During a generation change the old generation serves on; if it repeats, go back to the old generation in the config."
      metric      = "BrokenSlots", statistic = "Maximum", period = 60, threshold = 0, periods = 1, datapoints = null
      operator    = "GreaterThanThreshold", missing = "notBreaching", insufficient = false
    })
    # Rule 10d: OverdueHosts is written only with a maintenance block, so the alarm exists only with one (without it
    # the alarm watches a metric that never arrives and adds one alarm to the stage's count).
    }, { for k, v in {
      host-too-old = merge(local.own_metric, {
        description = "A BigBlueButton host is older than maintenance.hostMaxAgeHours plus the longest gap between two maintenance windows plus 24 hours: the scaler could not replace it in a window (no free slot, bbb.maxHosts 1, too many seats taken, or Scalelite unknown). Nobody is removed from a meeting; raise bbb.maxHosts or widen a window, or let the next window try again (cdk/README.md, Operations)."
        metric      = "OverdueHosts", statistic = "Maximum", period = 3600, threshold = 0, periods = 1, datapoints = null
        operator    = "GreaterThanThreshold", missing = "notBreaching", insufficient = false
      })
      } : k => v if try(var.config.maintenance, null) != null }, { for k, v in {
      retention-errors = merge(local.lambda_errors, {
        description = "The recording retention run failed (a listing, a deletion, its report or its metrics); the next night repeats it, the log says which recording."
        dimensions  = { FunctionName = one(aws_lambda_function.retention[*].function_name) }
        period      = 3600, threshold = 1, periods = 1, datapoints = null, operator = "GreaterThanOrEqualToThreshold", missing = "notBreaching", insufficient = false
      })
      retention-missing = merge(local.own_metric, local.absence, {
        description = "No recording retention run finished on two days in a row: recordings stay beyond bbb.recordingRetentionDays. Notified as INSUFFICIENT_DATA: no data point in 2 periods."
        metric      = "RecordingsExpired", period = 86400, periods = 2, datapoints = 2
      })
      } : k => v if var.recording_services }, { for k, v in {
      # recording.offHost (landing S1-06c): the dead-letter queue of modules/media, by its name.
      recording-dead-letters = {
        description = "A recording waits in the dead-letter queue bbb-${local.stage}-recording-dead-letters.fifo: its worker task failed 3 times or could not start. The recording is not published; its raw copy stays in queued/<id> on the hand-off access point. Read the task's log (/bbb/${local.stage}/recording-worker), then send the message back to the queue (cdk/README.md, Operations)."
        namespace   = "AWS/SQS", metric = "ApproximateNumberOfMessagesVisible", statistic = "Maximum"
        dimensions  = { QueueName = "bbb-${local.stage}-recording-dead-letters.fifo" }
        period      = 300, threshold = 1, periods = 1, datapoints = null, operator = "GreaterThanOrEqualToThreshold", missing = "notBreaching", insufficient = false
      }
      # Landing S1-06d: a message is taken within seconds; one that stays 15 minutes (RECORDING_QUEUE_AGE_S of
      # cdk/lib/scaler-stack.ts) means the starts fail or are throttled.
      recording-queue-age = {
        description = "The oldest message in the recording queue bbb-${local.stage}-recordings.fifo has waited more than 15 minutes: recordings are not being started (RunTask failing or throttled, the recording start function failing). Read the log /bbb/${local.stage}/recording-start; a message that keeps failing goes to the dead-letter queue after its receives (cdk/README.md, Operations)."
        namespace   = "AWS/SQS", metric = "ApproximateAgeOfOldestMessage", statistic = "Maximum"
        dimensions  = { QueueName = "bbb-${local.stage}-recordings.fifo" }
        period      = 300, threshold = 900, periods = 1, datapoints = null, operator = "GreaterThanThreshold", missing = "notBreaching", insufficient = false
      }
      # Landing S1-06f: the scan of modules/media writes StaleRecordings every minute; the hand-off files function
      # removes a raw copy 14 days after its last attempt, so this mails 12 days before.
      recording-queued-stale = merge(local.own_metric, {
        description = "A raw recording has waited more than 2 days in queued/ on the hand-off access point of ${local.stage}: it is not published, and 14 days after its last attempt the hand-off files function removes it (privacy and cost). Send its message back from the dead-letter queue bbb-${local.stage}-recording-dead-letters.fifo, or copy the recording out before then (cdk/README.md, Operations)."
        metric      = "StaleRecordings", statistic = "Maximum", period = 300, threshold = 0, periods = 1, datapoints = null
        operator    = "GreaterThanThreshold", missing = "notBreaching", insufficient = false
      })
      # Landing S1-06g: StaleRecordings is written only by a scan that finished; its absence is the signal (absence).
      recording-scan-missing = merge(local.own_metric, local.absence, {
        description = "No hand-off scan of ${local.stage} finished in 5 minutes (StaleRecordings): no raw recording on the hand-off access point is sent to the queue, moved or removed, and the alarm recording-queued-stale cannot mail. Read the log /bbb/${local.stage}/recording-handoff (cdk/README.md, Operations). Notified as INSUFFICIENT_DATA: no data point in 5 periods."
        metric      = "StaleRecordings", period = 60, periods = 5, datapoints = 5
      })
      # Landing S1-06f: a host could not hand a recording off; the metric filter handoff_failures of modules/media.
      recording-handoff-failed = merge(local.own_metric, {
        description = "A BigBlueButton host of ${local.stage} could not hand a recording off to the hand-off access point (3 attempts, or none within 30 minutes): its raw recording is only on that host, and the scaler releases the host recording.handoffHoldMin after its meeting ended. Read the line in /bbb/${local.stage}/bbb-base-<generation> (recordingHandoff failed: the record id and the reason), fix the cause, and run rap-enqueue.rb sanity <id> in that host's recordings container before then (cdk/README.md, Operations)."
        metric      = "HandoffFailures", statistic = "Sum", period = 300, threshold = 1, periods = 1, datapoints = null
        operator    = "GreaterThanOrEqualToThreshold", missing = "notBreaching", insufficient = false
      })
      # Landing S1-06f: with the norecord markers of S1-06e a hold that runs out is no normal case any more.
      recording-hold-expired = merge(local.own_metric, {
        description = "A host of ${local.stage} was released, or one of its record keys left the tag, while the key's recording was not yet handed off (HandoffHoldExpired): that recording may be lost, the tag was full, or the host's program recording_norecord is dead and every recordable meeting nobody recorded now holds its host the full recording.handoffHoldMin. The scaler log /bbb/${local.stage}/scaler names the slots in a line HandoffHoldExpired: <slots> in each run that counts them; read it, and the recordings container's log of that host (cdk/README.md, Operations)."
        metric      = "HandoffHoldExpired", statistic = "Sum", period = 300, threshold = 1, periods = 1, datapoints = null
        operator    = "GreaterThanOrEqualToThreshold", missing = "notBreaching", insufficient = false
      })
      # Landing S1-06j (REC-1): a key still pending 10 minutes after its meeting's end (HANDOFF_SLOW_MIN of
      # automation src/decide.ts); the hand-off normally holds it within seconds.
      recording-handoff-slow = merge(local.own_metric, {
        description = "A record key of ${local.stage} is not in the hand-off 10 minutes or more after its meeting ended (HandoffSlow); the hand-off normally holds it within seconds. The host's program recording_norecord may be dead, or its hand-off hangs or fails: the host is then held until recording.handoffHoldMin runs out, and a recording not handed off by then may be lost. The scaler log /bbb/${local.stage}/scaler names the slot and the record key in a line HandoffSlow: <slot> <key> in each run that counts one; read the recordings container's log of that host (cdk/README.md, Operations)."
        metric      = "HandoffSlow", statistic = "Maximum", period = 300, threshold = 0, periods = 1, datapoints = null
        operator    = "GreaterThanThreshold", missing = "notBreaching", insufficient = false
      })
  } : k => v if try(var.config.recording.offHost, false) })
}

resource "aws_cloudwatch_metric_alarm" "this" {
  for_each                  = local.alarms
  alarm_name                = "bbb-${local.stage}-scaler-${each.key}"
  alarm_description         = each.value.description
  namespace                 = each.value.namespace
  metric_name               = each.value.metric
  dimensions                = each.value.dimensions
  statistic                 = each.value.statistic
  period                    = each.value.period
  threshold                 = each.value.threshold
  evaluation_periods        = each.value.periods
  datapoints_to_alarm       = each.value.datapoints
  comparison_operator       = each.value.operator
  treat_missing_data        = each.value.missing
  alarm_actions             = [aws_sns_topic.this.arn]
  insufficient_data_actions = each.value.insufficient ? [aws_sns_topic.this.arn] : []
}
