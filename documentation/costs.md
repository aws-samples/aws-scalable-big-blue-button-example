# Costs

The monthly cost of the example stage while nobody is connected is in [README, Costs](../README.md#costs). This file
lists the prices behind it and the parts that add to it. All figures are in USD at the eu-central-1 list prices,
without tax, and none was read from a bill. The [AWS Pricing Calculator](https://calculator.aws/#/estimate) gives an
estimate for your own numbers.

- **Data to the internet** grows with the number of participants and their cameras and is the largest item of a busy
  stage. It is about 0.04 USD per participant-hour: an estimate of about 1 Mbit/s to each participant, 0.45 GB per
  hour, at 0.09 USD per GB. 300 participants for 3 hours on 21 days are about 8.5 TB, about 765 USD a month. Media
  relayed by TURN also pays about 0.01 USD per GB in each direction between public addresses in the region.
- **`bbb.minHosts` cannot be 0**, so one BigBlueButton host and its volume (about 267 USD a month) run also while
  nobody meets. The example's weekday window (07:00 to 18:00 with 2 hosts) adds about 88 USD a month.
- **One test run** (deploy, about one hour of checks with one BigBlueButton host, teardown) costs about 1.4 to
  2.5 USD, estimated from the durations of past test runs.

## Prices per item

EU (Frankfurt) list prices read on 2026-11-13, for the example configuration (`maxHosts` 3, `warmPool` 1,
c6a.2xlarge). These are estimates, not bills.

| Item | Price | Example configuration, per month |
| --- | --- | --- |
| A BigBlueButton host (c6a.2xlarge), running | 0.3492 USD per hour | 254.92 USD around the clock |
| Root volume of a stopped pool instance, 130 GiB gp3 | 0.0952 USD per GB-month | 12.38 USD per warm slot |
| Warm-up of each new pool instance | 0.3492 USD per hour | under 0.01 USD each time |
| Detailed monitoring, about 7 metrics per running host | 0.30 USD per metric-month, by the hour | at most 6.30 USD (3 hosts all month) |
| `GetMetricData`, one metric per host in service per run, 43,200 runs a month | 0.01 USD per 1,000 metrics | at most 1.30 USD (3 hosts all month) |
| Internal ALB | | about 20 USD plus its capacity units |
| Alarms: an alarm pays per metric it reads, so a metric-math alarm pays for each metric in its expression | 0.10 USD per alarm metric | [README, Costs](../README.md#costs) counts the example stage's alarm metrics |
| Only with `recording.offHost`: the seven `scaler-recording-*` alarms | 0.10 USD per alarm metric | 0.70 USD |
| The retention run's seven custom metrics (with the recording parts only) | 0.30 USD per metric-month | 2.10 USD |
| The dashboard `bbb-<stage>` | 3.00 USD per dashboard (the first 3 of an account are free up to 50 metrics each) | 3.00 USD |
| Only with `collabora.enabled`: each Collabora task (1 vCPU, 2 GB), its public IPv4, and its load balancer | 0.05678 USD per task-hour, 0.005 USD per IPv4-hour | 41.45 USD and 3.65 USD per task, about 20 USD for the load balancer |
| Only with `recording.offHost`: one recording worker task of the default size (2 vCPU, 4 GB, 50 GB storage of which 20 GB are free) | about 0.10 USD per task-hour at the us-east-1 list prices of 0.04048 USD per vCPU-hour, 0.004445 USD per GB-hour and 0.000111 USD per storage GB-hour; eu-central-1 is somewhat higher | depends on the recorded hours; the queues, rules and functions of the hand-off cost next to nothing |
| Only with platform eks and TURN hosts: the Secrets Manager interface endpoint in both zones (AWS Price List, AmazonVPC, eu-central-1, read on 2026-12-07) | 0.012 USD per hour and zone, 0.01 USD per GB processed | 17.52 USD plus the data it carries |

A stopped instance has no public IPv4, so it pays no address charge.
