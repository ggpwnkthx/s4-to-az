# Development

## Testing

```bash
bun test                    # unit tests + an offline end-to-end test
bun run typecheck
```

The unit tests cover the pure logic: diff classification, block planning
(including the 50,000 block limit and the last partial block), deterministic
block IDs and their reuse, key encoding, the backoff/retry maths, the command
parser, the config file precedence, the `--all-profiles` fan-out and the setup
wizard.

`test/e2e.test.ts` runs the whole application against in-process mock S4 and
mock Azure servers (no cloud account needed). It covers a first sync, a
re-run that copies nothing, an overwrite, an interrupted large copy that
resumes without refetching blocks, deletions, verification and dry runs.

`test/allprofiles-run.test.ts` starts the app as a real process against the
same mock servers and checks that `--all-profiles` visits every profile, keeps
going after a failing profile, writes a log file and a run state per profile
and aggregates the exit code.

### Integration test (opt-in)

`test/integration.test.ts` runs against a real bucket and a real container.
It is skipped unless `S4TOAZ_INTEGRATION=1` is set:

```bash
export S4TOAZ_INTEGRATION=1
export S4_ACCESS_KEY_ID=... S4_SECRET_ACCESS_KEY=... S4_BUCKET=...
export AZURE_STORAGE_CONNECTION_STRING=...
export AZURE_CONTAINER=s4-to-az-integration
bun test test/integration.test.ts
```

It creates a unique prefix, copies a new object, a zero-byte object and an
object larger than `--single-shot-max`, re-runs (nothing is copied), overwrites
an object and re-runs, simulates an interrupted large copy (staging blocks by
hand and checking that they are reused), verifies and cleans up after itself.

## Project layout

```
src/
  cli.ts          commands, flag/env/config parsing, validation
  allprofiles.ts  the --all-profiles fan-out (pure)
  sigv4.ts        AWS Signature Version 4 (pure, verified against the AWS SDK)
  configfile.ts   TOML config discovery, profiles, credentials files
  commands.ts     doctor, status, explain, completions
  init.ts         the interactive setup wizard
  state.ts        the last-run record used by "status" (global or per profile)
  s4.ts           listing and presigning (Bun's built-in S3Client)
  azure.ts        list, put-from-url, stage/commit, metadata
  plan.ts         diff classification (pure)
  blocks.ts       block planning, deterministic IDs (pure)
  scheduler.ts    global semaphore, mixed job queue, retry/backoff
  progress.ts     progress line and summary
  encoding.ts     URL/blob-name encoding, redaction (pure)
  log.ts          NDJSON logging with redaction
  index.ts        orchestration, preflight, copy loop, verify
test/
  plan.test.ts blocks.test.ts encoding.test.ts retry.test.ts
  cli.test.ts        command parsing, config files, profiles, precedence
  allprofiles.test.ts    the --all-profiles helpers (pure)
  allprofiles-run.test.ts  --all-profiles as a real process against mock servers
  commands.test.ts   doctor, status, explain, completions
  init.test.ts       the setup wizard
  log.test.ts        log redaction
  e2e.test.ts        offline end-to-end test against mock servers
  interrupt.test.ts  SIGINT in the middle of a copy, then resume
  integration.test.ts  opt-in test against real S4 and Azure
```

## Dependencies

- [`@azure/storage-blob`](https://www.npmjs.com/package/@azure/storage-blob) -
  the Azure REST API client.
- [`@clack/prompts`](https://www.npmjs.com/package/@clack/prompts) - the
  interactive prompts of `s4-to-az init` and the deletion confirmation.

The AWS SDK is only a **development** dependency: the test suite compares our
SigV4 signatures against `@aws-sdk/client-s3` to make sure they stay
compatible.

Config files are parsed with Bun's built in `Bun.TOML`, so they cost nothing.
S4 is listed and presigned with Bun's built-in `S3Client`: it supports a custom
endpoint, SigV4 and presigned GET URLs, so the AWS SDK is not needed. The app
never reads object data into memory and never uploads bytes.
