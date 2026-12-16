# owner-order: 2026-12-02 (EKS landing plan E06)
# Landing E06: the slot objects of platform eks (modules/media/k8s-slots), built from config/valid/eks.json. Their
# equality with the CDK app's objects is tools/parity-check.mjs; here the facts of the landing on the Terraform side.

run "slots" {
  command = plan
  module {
    source = "./modules/media/k8s-slots"
  }
  variables {
    config         = merge(jsondecode(file("../config/valid/eks.json")), { stage = "eks" })
    generation     = "g1"
    recording      = true
    images         = { for k, e in jsondecode(file("../images.lock.json")).hostImageSets["bbb-v4.0.2"].images : k => e.ref }
    upstream_files = { "scalelite-post-publish" = "# upstream\n" }
    target_groups  = { for i in range(3) : "g1-${i + 1}" => { public = "arn:tg:g1-${i + 1}:public", internal = "arn:tg:g1-${i + 1}:internal" } }
    secret_arns    = { bbb = "arn:s:bbb", postgres = "arn:s:postgres", hasura = "arn:s:hasura", livekit = "arn:s:livekit", livekitKeys = "arn:s:livekitKeys", turn = "arn:s:turn", defaultPresentation = "arn:s:defaultPresentation" }
    file_system_id = "fs-0123"
    access_points  = { spool = "fsap-spool" }
  }

  assert {
    condition     = [for o in output.manifests : "${o.kind} ${o.metadata.name}"] == concat(["ServiceAccount bbb-g1-slot", "ConfigMap bbb-g1-host-files", "SecretProviderClass bbb-g1-secrets", "PersistentVolume bbb-g1-spool", "PersistentVolumeClaim bbb-g1-spool"], flatten([for s in ["g1-1", "g1-2", "g1-3"] : ["Service slot-${s}", "PodDisruptionBudget slot-${s}", "Deployment slot-${s}", "TargetGroupBinding slot-${s}-public", "TargetGroupBinding slot-${s}-internal"]]))
    error_message = "the objects of g1 or their order differ from slotManifests() of cdk/lib/k8s-slots.ts"
  }
  assert {
    condition     = alltrue([for o in output.manifests : o.kind == "Deployment" ? o.spec.replicas == 0 && o.spec.template.spec.hostNetwork && try(o.spec.template.spec.enableServiceLinks, null) == false && o.metadata.namespace == "bbb-media" && o.spec.template.metadata.annotations["karpenter.sh/do-not-disrupt"] == "true" : true])
    error_message = "a slot Deployment starts with 0 replicas, in bbb-media, on the host network without service links (landing F5), protected from voluntary disruption"
  }
  # Landing F11 (PE2b finding F5): the applier leaves spec.replicas of an existing Deployment of bbb-media to the scaler
  # only when the Deployment carries this label (automation src/kube.ts SLOT_SELECTOR); without it, a re-apply set a
  # running slot back to 0 and ended its meetings.
  assert {
    condition     = alltrue([for o in output.manifests : o.kind == "Deployment" ? o.metadata.labels["app.kubernetes.io/name"] == "bbb-slot" && o.metadata.namespace == "bbb-media" : true])
    error_message = "every slot Deployment carries app.kubernetes.io/name=bbb-slot in bbb-media, the key of the applier's replicas rule"
  }
  assert {
    condition     = alltrue(flatten([for o in output.manifests : o.kind == "Deployment" ? [for c in concat(o.spec.template.spec.initContainers, o.spec.template.spec.containers) : !contains(keys(c.securityContext.capabilities), "add") || c.securityContext.capabilities.add == ["NET_ADMIN"] && c.name == "init-lo"] : []]))
    error_message = "only init-lo adds a capability, NET_ADMIN (the applier's content guard)"
  }
  assert {
    condition     = alltrue(flatten([for o in output.manifests : o.kind == "Deployment" ? [for c in o.spec.template.spec.containers : c.lifecycle.preStop.sleep.seconds == 72 * 3600] : []]))
    error_message = "every main container sleeps eks.forcedDrainHours in preStop"
  }
  # Landing E12c, PROOF-C1 Nr. 2: bbb-web's PasswordValidator wrote the meeting passwords of create and join at INFO.
  assert {
    condition = alltrue([for o in output.manifests : o.kind == "Deployment" ? one([for e in one([for c in o.spec.template.spec.containers : c if c.name == "bbb-web"]).env : e.value if e.name == "SPRING_APPLICATION_JSON"]) == join("", [
      "{\"logging\":{\"level\":{\"org.bigbluebutton.api.MeetingService\":\"WARN\",\"org.bigbluebutton.api.ParamsProcessorUtil\":\"WARN\",",
      "\"org.bigbluebutton.api.model.validator.GetChecksumValidator\":\"WARN\",\"org.bigbluebutton.api.model.validator.PasswordValidator\":\"WARN\",",
      "\"org.bigbluebutton.api.service.ValidationService\":\"WARN\",",
      "\"org.bigbluebutton.api.service.impl.BaseUrlRedirectValidator\":\"WARN\",\"org.bigbluebutton.presentation.DocumentConversionServiceImp\":\"WARN\",",
      "\"org.bigbluebutton.presentation.imp.PresentationFileProcessor\":\"WARN\",\"org.bigbluebutton.web.controllers.ApiController\":\"WARN\",",
      "\"org.bigbluebutton.web.services.callback.CallbackUrlService\":\"WARN\"}}}",
    ]) : true])
    error_message = "bbb-web in every slot pod: SPRING_APPLICATION_JSON sets the ten loggers of slots.tf to WARN, PasswordValidator among them (landing E12c)."
  }
  # Landing F13 (stage proof PE2d, finding F10): PostgreSQL writes no statement text into its log after an error; with
  # the default ERROR a query cancelled at a meeting's end reached CloudWatch whole (a Hasura subscription over sessionToken).
  assert {
    condition     = alltrue([for o in output.manifests : o.kind == "Deployment" ? one([for c in o.spec.template.spec.initContainers : c if c.name == "postgres"]).args == ["postgres", "-c", "listen_addresses=10.7.7.22", "-c", "log_min_error_statement=panic", "-c", "log_error_verbosity=terse"] : true])
    error_message = "postgres in every slot pod: listen_addresses 10.7.7.22 and log_min_error_statement panic (landing F13), log_error_verbosity terse (landing F16)."
  }
  # Landing F15 (stage proof PE2e, finding F2): rap_starter and rap_caption_inbox ended FATAL when their directories
  # did not exist yet. recordings creates them before the image's entry point, and a liveness probe restarts the
  # container when one of the two is not running; no other container has a liveness probe.
  assert {
    condition = alltrue([for o in output.manifests : o.kind == "Deployment" ? (
      one([for c in o.spec.template.spec.containers : c if c.name == "recordings"]).command == ["/bin/sh", "-c", "set -e\nmkdir -p /var/bigbluebutton/recording/status/ended /var/bigbluebutton/recording/status/archived /var/bigbluebutton/recording/status/recorded /var/bigbluebutton/captions/inbox\nexec /entrypoint.sh", "recordings"]
      && one([for c in o.spec.template.spec.containers : c if c.name == "recordings"]).livenessProbe == { exec = { command = ["supervisorctl", "status", "rap_starter", "rap_caption_inbox"] }, initialDelaySeconds = 120, periodSeconds = 60, timeoutSeconds = 30, failureThreshold = 3, terminationGracePeriodSeconds = 60 }
      && [for c in concat(o.spec.template.spec.initContainers, o.spec.template.spec.containers) : c.name if can(c.livenessProbe)] == ["recordings"]
    ) : true])
    error_message = "recordings in every slot pod: the watched directories before /entrypoint.sh, and the only liveness probe, supervisorctl status rap_starter rap_caption_inbox (landing F15)."
  }
  # Landing F8: on an Auto Mode node the network policy agent holds 127.0.0.1:8901, so apps-akka binds 10.7.7.15 only,
  # the address of its hostAliases name apps-akka that Hasura and graphql-middleware call.
  assert {
    condition = alltrue([for o in output.manifests : o.kind == "Deployment" ? (
      one([for e in one([for c in o.spec.template.spec.containers : c if c.name == "apps-akka"]).env : e.value if e.name == "JAVA_OPTS"]) == "-Dpekko.loglevel=WARNING -Dhttp.interface=10.7.7.15"
      && one([for a in o.spec.template.spec.hostAliases : a.ip if contains(a.hostnames, "apps-akka")]) == "10.7.7.15"
    ) : true])
    error_message = "apps-akka in every slot pod: JAVA_OPTS -Dpekko.loglevel=WARNING -Dhttp.interface=10.7.7.15, and hostAliases apps-akka is 10.7.7.15 (landing F8)."
  }
  assert {
    condition     = alltrue([for o in output.manifests : o.kind == "PodDisruptionBudget" ? o.spec.maxUnavailable == 0 : true])
    error_message = "a slot's PodDisruptionBudget allows no disruption"
  }
  assert {
    condition     = [for o in output.manifests : o.spec.targetGroupARN if o.kind == "TargetGroupBinding"] == flatten([for s in ["g1-1", "g1-2", "g1-3"] : ["arn:tg:${s}:public", "arn:tg:${s}:internal"]])
    error_message = "each slot binds its two target groups"
  }
  assert {
    condition     = length(regexall("arn:s:", jsonencode([for o in output.manifests : o if o.kind != "SecretProviderClass"]))) == 0
    error_message = "no object but the SecretProviderClass names a secret; none holds a value"
  }
  # Landing F7 (PE1e): the scaler and the generation guard list the slot Deployments and their pods in MEDIA_NAMESPACE
  # by SLOT_SELECTOR of automation/src/kube.ts, read from that source here (a key=value selector), and take the slot from
  # SLOT_LABEL; the TargetGroupBindings by namespace and SLOT_LABEL. Both labels on each Deployment and its pod template.
  assert {
    condition = try(alltrue(flatten([for o in output.manifests : [
      o.metadata.namespace == regex("MEDIA_NAMESPACE = '([^']+)'", file("../automation/src/kube.ts"))[0],
      o.metadata.labels[regex("SLOT_LABEL = '([^']+)'", file("../automation/src/kube.ts"))[0]] == trimsuffix(trimsuffix(trimprefix(o.metadata.name, "slot-"), "-public"), "-internal"),
      o.kind != "Deployment" || alltrue([for labels in [o.metadata.labels, o.spec.template.metadata.labels] : alltrue([
        labels[split("=", regex("SLOT_SELECTOR = '([^']+)'", file("../automation/src/kube.ts"))[0])[0]] == split("=", regex("SLOT_SELECTOR = '([^']+)'", file("../automation/src/kube.ts"))[0])[1],
        labels[regex("SLOT_LABEL = '([^']+)'", file("../automation/src/kube.ts"))[0]] == trimprefix(o.metadata.name, "slot-"),
      ])]),
    ] if contains(["Deployment", "TargetGroupBinding"], o.kind)])), false) && length([for o in output.manifests : o if o.kind == "Deployment"]) == 3
    error_message = "a slot Deployment or its pod template lacks the label SLOT_SELECTOR of automation/src/kube.ts selects by, or a slot Deployment or binding lacks SLOT_LABEL with its slot, or is outside MEDIA_NAMESPACE: the scaler would not see the slot (landing F7)"
  }
}
