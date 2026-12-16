import { Stack, StackProps } from 'aws-cdk-lib';
import * as kms from 'aws-cdk-lib/aws-kms';
import { Construct } from 'constructs';
import { BbbSlotGeneration, TERMINATION_HOOK } from './bbb-slot-generation';
import { ClusterStack } from './cluster-stack';
import { CollaboraService, collaboraUrl } from './collabora-service';
import { collaboraOn, Config, recordingOffHost } from './config';
import { DataStack } from './data-stack';
import { DefaultPresentation, GenerationGuard } from './deploy-helpers';
import { FrontendStack } from './frontend-stack';
import { NetworkStack } from './network-stack';
import { RecordingWorker } from './recording-worker';
import { RegistryStack } from './registry-stack';
import { TurnService } from './turn-service';

export interface MediaStackProps extends StackProps {
  readonly config: Config;
  readonly network: NetworkStack;
  readonly data: DataStack;
  readonly registry: RegistryStack;
  readonly cluster: ClusterStack;
  readonly frontend: FrontendStack;
}

/**
 * The media of the conferences: the BigBlueButton slot generations of the config,
 * TURN behind its Network Load Balancer (turn.hosts above 0), the stage's copy of the default presentation, the
 * generation guard, with recording.offHost the recording worker (recording-worker.ts) and with collabora.enabled the
 * office conversion (collabora-service.ts). The scaler that
 * switches slots on and off is the Scaler stack.
 * Bbb.generation and, during a version change, the one generation of bbb.retiring side by side, each
 * under its own construct id Generation-gN, so that a generation keeps its logical ids whether it stands alone, next to
 * another, or drains. Both have bbb.maxHosts slots (schema: at most 8, so that two fit one template of 1 MB; the
 * template is written without indentation, which saves a third).
 * Each generation runs the host image set generations.lock.json names for it, so the one that drains keeps
 * its images while the active one runs a new BigBlueButton version.
 */
export class MediaStack extends Stack {
  readonly generations: Record<string, BbbSlotGeneration>;
  readonly turn?: TurnService;
  /** Only with recording.offHost (landing S1-06c): the recording worker, its queues and functions. */
  readonly recordingWorker?: RecordingWorker;
  /** Only with collabora.enabled (landing S1-04): the office conversion service. */
  readonly collabora?: CollaboraService;

  constructor(scope: Construct, id: string, props: MediaStackProps) {
    super(scope, id, { ...props, suppressTemplateIndentation: true });
    const { config, network, data, registry, cluster, frontend } = props;
    this.turn = config.turn.hosts > 0 ? new TurnService(this, 'Turn', { config, network, data, registry, cluster }) : undefined;
    // One copy for every generation; the stage key by ARN, so that no grant reaches the Data stack.
    const defaultPresentation = new DefaultPresentation(this, 'DefaultPresentation', { config, cluster, key: kms.Key.fromKeyArn(this, 'Key', data.key.keyArn) });
    const entries = [{ generation: config.bbb.generation, recording: config.bbb.recording }, ...(config.bbb.retiring ?? [])]
      .sort((a, b) => Number(a.generation.slice(1)) - Number(b.generation.slice(1)));
    this.generations = Object.fromEntries(entries.map(({ generation, recording }) => [generation, new BbbSlotGeneration(this, `Generation-${generation}`, {
      config, network, data, registry, cluster, generation, recording, images: registry.imageSet(generation), entry: frontend.bbbHosts, turnHost: this.turn?.name ?? '',
      defaultPresentation, collaboraUrl: collaboraOn(config) ? collaboraUrl(config) : undefined,
    })]));
    // A deploy may not remove a slot that still runs; a stack teardown may. The slots of every generation,
    // in the order of their numbers, so that swapping bbb.generation and bbb.retiring (the way back) leaves it unchanged.
    // In a teardown of the whole stack it deletes the termination hook first.
    this.collabora = collaboraOn(config) ? new CollaboraService(this, 'Collabora', { config, network, registry, cluster }) : undefined;
    this.recordingWorker = recordingOffHost(config) ? new RecordingWorker(this, 'RecordingWorker', { config, network, data, registry, cluster }) : undefined;
    new GenerationGuard(this, 'GenerationGuard', { config, cluster, generations: Object.values(this.generations), hookName: TERMINATION_HOOK.name });
  }
}
