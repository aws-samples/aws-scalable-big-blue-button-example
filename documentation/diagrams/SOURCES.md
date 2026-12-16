# Diagram sources

Each diagram has two files in this directory: `<name>.drawio`, the source (uncompressed draw.io XML, so a change
shows in a diff), and `<name>.svg`, the picture GitLab shows. The SVG has no external reference and needs no web
font; every icon is embedded in it.

| Diagram | Shows |
| --- | --- |
| `overview` | the whole stage for a first-time reader: participants, Route 53, the public ALB, the TURN load balancer and hosts, Greenlight and Scalelite on Fargate, the BigBlueButton slots in the one ECS cluster, Aurora, Valkey, EFS for Greenlight files and recordings, SES, ECR, Secrets Manager, KMS, CloudWatch, the scaler with its probe, schedule and topic |
| `network-and-traffic` | the VPC with its public and isolated subnets, each security group with its inbound and outbound ports, the rules from `allowedIngressCidrs`, the prefix list of own hosts, the S3 gateway endpoint, the private zones, where TLS ends |
| `scaling-and-generations` | the scaler loop (observe, decide, act), its probe, an older and the active generation side by side during a version change, slots with warm pool, the slot states and what moves a slot between them, the generation guard |
| `deployment` | what a deploy reads (`config/<stage>.json`, the two lock files, the automation build, `assets/`), the CDK app and the Terraform form, the seven layers in their order (`DEPENDS_ON`), the checks in CI, teardown in both forms |

All four show platform ecs, the default. Optional parts (WAF, recording worker, Collabora, debug access) are named
where they touch a picture and not drawn.

## Editing

The current files were written by a small layout generator that is kept outside this repository. From now on the
`.drawio` file is the source: edit it, not the SVG.

Open a `.drawio` file in draw.io: in a browser at [app.diagrams.net](https://app.diagrams.net/) (File, Open from,
Device) or in the draw.io desktop app. After a change, export the SVG with the same name (File, Export as, SVG,
without "Include a copy of my diagram"), so that both files show the same. The first export after an edit looks
slightly different from the current SVG, because draw.io sets the text in its own fonts and spacing. Look at the
exported picture before you commit it. Keep every box and arrow true to the code in `cdk/lib/`, `terraform/modules/`,
`assets/` and `automation/src/`; each diagram names its sources under its title.

In the `.drawio` files the frames (AWS Cloud, Region, VPC, subnets, the ECS cluster, Auto Scaling groups and the
section frames) are containers: moving a frame moves everything inside it. An arrow that joins two shapes is connected
to both, so moving a shape drags its arrows along. The bends of an arrow stay where they were, so straighten them
after a move. The label of an arrow belongs to the arrow and moves with it.

The four diagrams share one style: the AWS group frames (AWS Cloud, Region, VPC, public and isolated subnet, Auto
Scaling group), 48 px icons with their label below, and one line colour per kind of traffic, explained in each
legend: dark for HTTPS from the internet, orange for media and TURN, purple for traffic inside the VPC, pink and
dashed for AWS API calls, schedules and events. Lines that cross leave a gap in the lower one.

## Icons

The icons are the official AWS Architecture Icons, package `Icon-package_07312026` (release of 31 July 2026), from
[aws.amazon.com/architecture/icons](https://aws.amazon.com/architecture/icons/): the 64 px service icons, the 48 px
resource icons and the 32 px group icons. Each icon used is embedded as its original SVG, byte for byte: in the
`.drawio` files as an image data URI, in the `.svg` files as an `<image>` with a base64 data URI. The artwork,
colours and aspect ratio are unchanged. The package itself is not part of this repository.

Terms: AWS allows customers and partners to use these toolkits and assets to create architecture diagrams (AWS
Architecture Icons page). Use the icons only as they are: do not change their shape, colours or proportions, and use
them to show the AWS service they stand for.
