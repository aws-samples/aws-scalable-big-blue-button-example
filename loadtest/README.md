# Moved: `loadtest/` is now `acceptance/`

The load test tool became the acceptance suite in L2a: [acceptance/README.md](../acceptance/README.md). What was here:

| Before | Now |
| --- | --- |
| `loadtest/src/run.ts` (one meeting from this machine) | `acceptance/src/cli.ts --tier smoke` or `--tier full` |
| `loadtest/src/orchestrate.ts` (the Fargate ramp) | `acceptance/src/load/orchestrate.ts`, or `acceptance/src/cli.ts --tier load` |
| `loadtest/config/<target>.json` (version 1) | `acceptance/config/<target>.json` (version 2; a version 1 file is converted when read) |

The generator stack keeps its app and name: `cdk/bin/loadtest.ts`, `BbbLoadtest-<target>`. This note goes with the
next release.
