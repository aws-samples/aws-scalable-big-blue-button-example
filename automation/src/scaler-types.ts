/**
 * What the scaler sees, what it is set to, and what it may do.
 * Pure types and constants: no AWS client, no I/O. decide.ts turns an Observation into a list of Actions;
 * reading the world (observe) and carrying the actions out (act) come with the scaler handler.
 *
 * Times are milliseconds since the epoch. Tags are the per-slot timestamps the scaler keeps on the slot's
 * Auto Scaling group, because the state is read every run and never stored elsewhere.
 */

/** Lifecycle of the slot's instance, mapped from Auto Scaling: Pending and Pending:Proceed -> 'Pending';
 *  Pending:Wait (the warm-up hook of a slot with a warm pool) and Terminating:Wait as is; Terminating,
 *  Terminating:Proceed and Terminated -> 'Terminating'. An instance of the warm pool (Warmed:*) is never the slot's
 *  instance: Auto Scaling lists it apart (DescribeWarmPool), and it is no capacity. */
export type Lifecycle = 'Pending' | 'Pending:Wait' | 'InService' | 'Terminating:Wait' | 'Terminating';

/** The slot's entry in Scalelite (getServers). Absent when Scalelite has no server with the slot's URL. */
export interface ServerObservation {
  readonly state: 'enabled' | 'cordoned' | 'disabled';
  readonly online: boolean;
  /** Scalelite's own load: participants, at least 15 per meeting younger than 15 minutes (study 2.2). */
  readonly load: number;
}

export interface MeetingObservation {
  /** BigBlueButton's internalMeetingID: unique per meeting run, also when a room is reused. */
  readonly id: string;
  /** The meetingID the front end created it with (Greenlight's room id through Scalelite): what sendChatMessage names. */
  readonly meetingId?: string;
  readonly startedAt: number;
  readonly participants: number;
  readonly videos: number;
  /**
   * Only for a meeting created recordable (getMeetings <recording>true</recording>): the 8-character hash of its record
   * id, which is its internalMeetingID (bbb.ts recordKey). With recording.offHost the scaler keeps the host until this
   * key is handed off (SlotTags.recordings).
   */
  readonly recordKey?: string;
}

/**
 * What the host's own API reports (getMeetings, getRecordings with state processing), read from the instance
 * itself and not through the ALB: Auto Scaling takes a terminating instance out of its target group before
 * Terminating:Wait, and a host that cannot be asked counts as unknown, never as empty.
 */
export interface BbbObservation {
  readonly meetings: readonly MeetingObservation[];
  readonly processingRecordings: number;
}

/** The scaler's own marks on a slot's Auto Scaling group. */
export interface SlotTags {
  /** Set when the scaler turns the slot on. */
  readonly startedAt?: number;
  /** Set when the slot is cordoned (by the scaler, by hand, or because its instance is terminating). */
  readonly drainSince?: number;
  /** First run that saw the draining host with no meeting and no recording in processing; cleared when that changes. */
  readonly idleSince?: number;
  /** First run that saw the host gone: its API unreachable, its target unhealthy in every target group, Scalelite not
   *  reporting it online, and its CPU (if known) below cpuTargetPercent. */
  readonly offlineSince?: number;
  /** Last lifecycle heartbeat the scaler sent for the terminating instance. */
  readonly heartbeatAt?: number;
  /** When the slot was marked BROKEN; the slot is skipped for brokenCooldownMin after that. */
  readonly brokenAt?: number;
  /** Meeting ids already reported as long meetings on this host (each one once). */
  readonly notified?: readonly string[];
  /**
   * Only with recording.offHost (landing S1-06d): the record keys (MeetingObservation.recordKey) of the host's
   * recordable meetings that are not yet in the hand-off (ready/, queued/, done/ or norecord/ of the access point
   * /handoff), oldest first, as many as fit TAG_VALUE_MAX. A meeting's key stays after its end, while archive, sanity and
   * the copy run on the host. Each entry is a record entry (RECORD_ENTRY): the key, and from the first run that saw its
   * meeting no longer running, `.` and that minute (landing S1-06e), so that a key whose hand-off never comes leaves
   * the tag recording.handoffHoldMin after its meeting ended.
   */
  readonly recordings?: readonly string[];
}

/** AWS's limit for an Auto Scaling tag value: the recordings tag holds as many entries as fit, with their commas. */
export const TAG_VALUE_MAX = 256;
/** A record entry of the recordings tag: an 8-character record key, then `.` and the minute (since the epoch, base 36)
 *  its meeting was first seen ended. 9 characters with its comma while the meeting runs, 15 after: 28 or 17 per host. */
export const RECORD_ENTRY = /^([0-9a-f]{8})(?:\.([0-9a-z]{1,8}))?$/;
export function parseRecordEntry(entry: string): { readonly key: string; readonly endedAt?: number } | undefined {
  const m = RECORD_ENTRY.exec(entry);
  if (!m) return undefined;
  return m[2] === undefined ? { key: m[1] } : { key: m[1], endedAt: parseInt(m[2], 36) * 60_000 };
}
export const recordEntry = (key: string, endedAt?: number): string => (endedAt === undefined ? key : `${key}.${Math.floor(endedAt / 60_000).toString(36)}`);

export interface SlotObservation {
  /** gN-k: generation N, slot k (BbbSlotGeneration). */
  readonly slot: string;
  readonly az: string;
  readonly desired: 0 | 1;
  readonly instance?: { readonly id: string; readonly lifecycle: Lifecycle };
  /** A stopped instance waits in the slot's warm pool (Warmed:Stopped): a start there skips the system boot. */
  readonly warm: boolean;
  /**
   * The slot's group has a warm pool (cdk/lib/bbb-slot-generation.ts warmSlots), with an instance ready in it or not
   * (still warming up, or none while the slot runs: pool size = 1 - desired). decide() keeps such a slot
   * for a start under load and lets it go first on a scale-in, so that its pool fills again.
   */
  readonly warmSlot?: true;
  /**
   * Instances of the slot's warm pool in Warmed:Terminating:Wait of the termination hook. They never joined the cluster
   * (ECS_WARM_POOLS_CHECK) and hold no meeting, so the hook is completed at once, without asking anybody.
   */
  readonly warmWaiting?: readonly string[];
  /** The slot's ALB target is healthy in every target group of the slot (public and internal). */
  readonly targetHealthy: boolean;
  /**
   * The target is healthy in at least one of the slot's target groups. A fault on one path only (the internal ALB, its
   * security group) leaves the other one healthy: such a host is not gone.
   */
  readonly anyTargetHealthy: boolean;
  /**
   * EC2 reports the instance stopping, stopped, shutting down or terminated. Read only for an instance in
   * Terminating:Wait: with it, and only with it or after SILENT_RELEASE_HOURS of silence, such a host counts as gone.
   */
  readonly ec2Stopped?: true;
  /**
   * When the slot's instance was first started: the attach time of its root volume, else its EC2 LaunchTime. EC2 sets
   * LaunchTime anew at each start, so an instance out of the warm pool would look as young as its start, while its
   * AMI is as old as its first one. Undefined: no instance, or EC2 did not say. The age rule of maintenance reads it.
   */
  readonly launchedAt?: number;
  /** Undefined: not registered in Scalelite, or Scalelite not reachable (Observation.scaleliteReachable). */
  readonly server?: ServerObservation;
  /** Undefined: the host's API did not answer (or there is no host). */
  readonly bbb?: BbbObservation;
  /**
   * CPU of an InService instance: the newest 1-minute average of AWS/EC2 CPUUtilization (detailed monitoring) within the
   * last 5 minutes. Undefined when there is no such value: unknown, never 0.
   */
  readonly cpuPercent?: number;
  /**
   * Only with recording.offHost: which of the slot's record keys (tags.recordings and the recordKey of its meetings) the
   * hand-off holds. Undefined: not asked (no key) or the hand-off files function did not answer, so every key is pending.
   */
  readonly handedOff?: readonly string[];
  readonly tags: SlotTags;
}

export interface Observation {
  /** False when getServers failed: every Scalelite state is unknown, and the scaler holds. */
  readonly scaleliteReachable: boolean;
  readonly slots: readonly SlotObservation[];
  /** Cluster-wide marks for the two hysteresis rules; where they are kept is the handler's choice. */
  readonly marks: Marks;
}

export interface Marks {
  /** First run that saw too few free seats (or a second signal above its target). */
  readonly shortSince?: number;
  /** First run that saw more free seats than one host plus the reserve. */
  readonly surplusSince?: number;
}

/** The most long meetings one host reports (the notified tag holds their 8-character hashes in its 256 characters).
 *  More long meetings at once on one host are reported when an earlier one ends and frees a place. */
export const NOTIFIED_MAX = 28;

export const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Day = (typeof DAYS)[number];

export interface ScheduleWindow {
  readonly days: readonly Day[];
  /** First hour of the window, local time of minHostsSchedule.timeZone. */
  readonly fromHour: number;
  /** Hour the window ends (not included), above fromHour. */
  readonly toHour: number;
  readonly minHosts: number;
}

/** The `scaler` block of config/<stage>.json (config/schema.json describes each field). */
export interface ScalerConfig {
  readonly seatsPerHost: number;
  readonly reserveSeats: number;
  readonly videosPerHostTarget: number;
  readonly cpuTargetPercent: number;
  readonly startTimeoutMin: number;
  readonly scaleInHoldMin: number;
  readonly quietMin: number;
  readonly offlineBrokenMin: number;
  readonly brokenCooldownMin: number;
  readonly drainNotifyHours: number;
  readonly heartbeatIntervalMin: number;
  readonly minHostsSchedule: { readonly timeZone: string; readonly windows: readonly ScheduleWindow[] };
}

export interface MaintenanceWindow {
  readonly days: readonly Day[];
  /** First hour of the window, local time of maintenance.timeZone. */
  readonly fromHour: number;
  /** Hour the window ends (not included), above fromHour. */
  readonly toHour: number;
}

/** The `maintenance` block of config/<stage>.json: when and after how long the scaler replaces a host. */
export interface MaintenanceConfig {
  readonly timeZone: string;
  readonly windows: readonly MaintenanceWindow[];
  /** A host of the active generation this old (hours since its first start) is replaced inside a window. */
  readonly hostMaxAgeHours: number;
  /** Posted once into the public chat of each meeting on a host cordoned for its age (rule 10e); absent: no message. */
  readonly chatMessage?: string;
}

/** What decide() runs with: the scaler block plus bbb.generation, bbb.minHosts and bbb.maxHosts of the config. */
export interface ScalerParams extends ScalerConfig {
  /** The active generation, like g2: new hosts start only there. It is the config's choice, not the highest number:
   *  a generation change can go back. */
  readonly generation: string;
  /** Fewest hosts at any time; a schedule window can raise it. */
  readonly minHosts: number;
  /** Most hosts with desired capacity 1, over all generations; one more while a host of another generation serves
   *  (the replacement start of a generation change). */
  readonly maxHosts: number;
  /** The config's maintenance block; absent: no host is replaced for its age. */
  readonly maintenance?: MaintenanceConfig;
  /**
   * recording.handoffHoldMin, present only with recording.offHost (landing S1-06d): a drained host whose recordings are
   * not all in the hand-off stays this many minutes after it became empty, at most. Absent: no such hold.
   */
  readonly recordingHoldMin?: number;
  /**
   * Platform eks only (landing E07): eks.nodeMaxAgeHours minus scaler.drainNotifyHours. A host this old (hours since its
   * node was created) is replaced like an aged one also outside a maintenance window (eks-design.md 16.3, "Dringend").
   * Absent (platform ecs): no such rule.
   */
  readonly urgentAgeHours?: number;
}

export function scalerParams(bbb: { generation: string; minHosts: number; maxHosts: number }, scaler: ScalerConfig, maintenance?: MaintenanceConfig, recordingHoldMin?: number): ScalerParams {
  return { ...scaler, generation: bbb.generation, minHosts: bbb.minHosts, maxHosts: bbb.maxHosts, ...(maintenance ? { maintenance } : {}), ...(recordingHoldMin !== undefined ? { recordingHoldMin } : {}) };
}

/** A tag change: a value sets the tag, null removes it. */
export type TagUpdate = { -readonly [K in keyof SlotTags]?: SlotTags[K] | null };

export type BrokenReason = 'start-timeout' | 'offline';

/** Every step the scaler can take. None of them ends a meeting: there is no end, panic or delete step. */
export type Action =
  | { readonly kind: 'SetDesired'; readonly slot: string; readonly desired: 0 | 1 }
  | { readonly kind: 'AddServer'; readonly slot: string }
  | { readonly kind: 'Enable'; readonly slot: string }
  | { readonly kind: 'Cordon'; readonly slot: string }
  | { readonly kind: 'Disable'; readonly slot: string }
  | { readonly kind: 'HeartbeatHook'; readonly slot: string; readonly instanceId: string }
  | { readonly kind: 'CompleteHook'; readonly slot: string; readonly instanceId: string; readonly result: 'CONTINUE' }
  /**
   * CONTINUE at once for a lifecycle action that holds nobody: 'launch', the slot's instance in Pending:Wait of the
   * warm-up hook (it left the warm pool, or started cold); 'warm', an instance of the warm pool in
   * Warmed:Terminating:Wait of the termination hook (SlotObservation.warmWaiting).
   */
  | { readonly kind: 'ProceedHook'; readonly slot: string; readonly instanceId: string; readonly hook: 'launch' | 'warm' }
  | { readonly kind: 'MarkBroken'; readonly slot: string; readonly reason: BrokenReason }
  | { readonly kind: 'Notify'; readonly slot: string; readonly topic: 'longMeeting'; readonly meetingId: string; readonly hours: number; readonly participants: number; readonly meetings: number }
  /** Rule 10e: maintenance.chatMessage into the public chat of one meeting (its meetingID) on the slot's host. */
  | { readonly kind: 'Chat'; readonly slot: string; readonly meetingId: string }
  | { readonly kind: 'Tag'; readonly slot: string; readonly tags: TagUpdate }
  | { readonly kind: 'SetMarks'; readonly marks: { readonly shortSince: number | null; readonly surplusSince: number | null } }
  | { readonly kind: 'PutMetrics'; readonly metrics: Metrics };

export const ACTION_KINDS = ['SetDesired', 'AddServer', 'Enable', 'Cordon', 'Disable', 'HeartbeatHook', 'CompleteHook', 'ProceedHook', 'MarkBroken', 'Notify', 'Chat', 'Tag', 'SetMarks', 'PutMetrics'] as const satisfies readonly Action['kind'][];

/** Namespace BBB/Cluster; a metric the run cannot know is left out, never written as 0. */
export interface Metrics {
  readonly ScalerHeartbeat: 1;
  readonly ActiveHosts: number;
  readonly CordonedHosts: number;
  readonly StartingHosts: number;
  readonly ProcessingRecordings: number;
  readonly TotalLoad?: number;
  readonly FreeSeats?: number;
  readonly VideosPerHost?: number;
  readonly DrainHours?: number;
  readonly RegistrationSeconds?: number;
  /** Rule 9e: slots of another generation than the active one with desired 1 or an instance; written only
   *  while such slots exist. 0 means that generation is empty and can leave the config (alarm generation-empty). */
  readonly RetiringHosts?: number;
  /** Rule 9f: slots marked BROKEN within brokenCooldownMin, this run's marks included (alarm start-failed). */
  readonly BrokenSlots: number;
  /** Rule 10d, only with maintenance: hours since the first start of the oldest host with an instance. */
  readonly HostAgeHours?: number;
  /** Rule 10d, only with maintenance: hosts of the active generation older than hostMaxAgeHours plus the longest gap
   *  between two windows plus 24 hours, that is, missed by at least one window (alarm host-too-old). */
  readonly OverdueHosts?: number;
  /** Only with recording.offHost: record keys of all hosts not yet in the hand-off, from hosts that answered. */
  readonly PendingHandoffs?: number;
  /** Only with recording.offHost: hosts on which recording.handoffHoldMin ran out this run while a record key of theirs
   *  was still pending: the host was released with it, or the key left the recordings tag (landing S1-06e), also because
   *  the tag was full (landing S1-06f). That recording may be lost, or the host's norecord markers stopped coming (the
   *  program recording_norecord is dead). Alarm recording-hold-expired (landing S1-06f). */
  readonly HandoffHoldExpired?: number;
  /** Only with recording.offHost, beside PendingHandoffs (landing S1-06j): those of its keys whose meeting ended
   *  HANDOFF_SLOW_MIN (decide.ts) or more ago. The hand-off normally holds a key within seconds, so a key counted here
   *  means a dead recording_norecord or a hand-off that hangs or fails (alarm recording-handoff-slow). */
  readonly HandoffSlow?: number;
  /** Not decide()'s: the handler adds it after it brought the prefix list bbb-<stage>-own-hosts to its target (landing
   *  S1-05b). Entries by which the list still differs from the addresses of the running hosts (alarm own-hosts-drift). */
  readonly OwnHostsDrift?: number;
  /** Not decide()'s, platform eks only (landing E12b): the handler adds the number of nodes of running slot pods and
   *  TURN nodes without an ExternalIP, which the list leaves out and OwnHostsDrift does not count (alarm
   *  nodes-without-external-ip). */
  readonly NodesWithoutExternalIp?: number;
}

/**
 * The JSON Schema type of each field of ScalerConfig. The type below makes the compiler refuse a missing,
 * extra or differently typed field; test/scaler-config.test.ts compares it with config/schema.json.
 */
type Kind<T> = [T] extends [number] ? 'integer' | 'number'
  : [T] extends [string] ? (string extends T ? 'string' : { readonly enum: readonly T[] })
  : [T] extends [readonly (infer E)[]] ? { readonly items: Kind<E> }
  : Shape<T>;
export type Shape<T> = { readonly [K in keyof T]-?: Kind<NonNullable<T[K]>> };

export const SCALER_CONFIG_SHAPE = {
  seatsPerHost: 'integer',
  reserveSeats: 'integer',
  videosPerHostTarget: 'integer',
  cpuTargetPercent: 'integer',
  startTimeoutMin: 'integer',
  scaleInHoldMin: 'integer',
  quietMin: 'integer',
  offlineBrokenMin: 'integer',
  brokenCooldownMin: 'integer',
  drainNotifyHours: 'integer',
  heartbeatIntervalMin: 'integer',
  minHostsSchedule: {
    timeZone: 'string',
    windows: { items: { days: { items: { enum: DAYS } }, fromHour: 'integer', toHour: 'integer', minHosts: 'integer' } },
  },
} as const satisfies Shape<ScalerConfig>;

/** The same for MaintenanceConfig and the maintenance block of config/schema.json. */
export const MAINTENANCE_SHAPE = {
  timeZone: 'string',
  windows: { items: { days: { items: { enum: DAYS } }, fromHour: 'integer', toHour: 'integer' } },
  hostMaxAgeHours: 'integer',
  chatMessage: 'string',
} as const satisfies Shape<MaintenanceConfig>;
/** The fields of MaintenanceConfig a configuration may leave out. */
export const MAINTENANCE_OPTIONAL: readonly (keyof MaintenanceConfig)[] = ['chatMessage'];

/** The most meetings of one host that get the chat message (rule 10e), oldest first: one probe call each. */
export const CHAT_MAX = 28;
