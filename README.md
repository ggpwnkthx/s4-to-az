# s4-to-az

Server-side incremental copy from **MEGA S4** to **Azure Blob Storage**.

`s4-to-az` mirrors a MEGA S4 bucket into an Azure Blob container. The bytes never
travel through the machine that runs the app: Azure pulls every object straight
from S4 using presigned URLs, so a 60 TB sync costs you a few kilobytes of
network traffic on the syncing machine.

- **Fast.** 64 concurrent Azure copy requests by default, whole-object copies
  for small files, block copies for large ones.
- **Safe to re-run.** Change detection lives in the blob metadata, so there is
  no state file. A second run copies 0 bytes.
- **Resumable.** Interrupted large copies reuse the blocks that Azure already
  staged.
- **Stateless.** Run it from any machine, any number of machines.

---

## How it works

```mermaid
flowchart LR
    app["s4-to-az"]

    subgraph s4["MEGA S4 bucket"]
        obj["video.mp4<br/>(4 GiB)"]
    end

    subgraph azure["Azure Blob container"]
        put["Put Blob From URL<br/>(or block copies)"]
    end

    app -- "list objects (SigV4)" --> obj
    app -- "list blobs + metadata" --> put
    obj -- "presigned URL" --> put
```

1. **Preflight** – list one page of the bucket, check the container, and
   self-test the pull path: presign a small object, check that a ranged GET
   (`Range: bytes=0-0`) returns `206`, copy it to a temporary blob with a real
   Put Blob From URL, check the size and delete it again.
2. **List** – ListObjectsV2 on the S4 side, `List Blobs` (with metadata) on the
   Azure side. The Azure listing is loaded into a `Map`, the S4 listing is
   streamed against it. The two sides are **not** assumed to sort keys the same
   way.
3. **Diff** – every blob this app writes carries the metadata `s4etag`,
   `s4size` and `s4lastmodified`. That metadata *is* the sync state.
4. **Copy** – small objects with one Put Blob From URL, large objects with Put
   Block From URL + Put Block List. Azure fetches the bytes; the app never
   sees them.
5. **Optionally delete** the destination blobs that have no source, guarded by
   a percentage limit.
6. **Optionally verify** by re-listing both sides.

Copy Blob From URL (`syncCopyFromURL`) is deliberately **not** used: it only
accepts Azure sources up to 256 MiB.

---

## Setup

Requirements: [Bun](https://bun.sh) 1.4 or newer.

```bash
bun install
bun run build          # produces dist/s4-to-az (single binary)
```

### Prebuilt binaries

`.github/workflows/build.yml` cross-compiles a self-contained binary for every
supported platform on each push (Bun compiles any target from any host, so one
Linux runner is enough). When `typecheck`, `test` and every `build` job are
green on `main`, the `release` job tags the commit that was built with
`v<version>` taken from `package.json` and publishes the binaries as a GitHub
release with a `SHA256SUMS` file. Bump the version in `package.json` to cut the
next release; if that tag already exists on another commit the run does
nothing. Pushing a `v*` tag by hand still works and releases exactly that tag:

| Asset | Platform |
|---|---|
| `s4-to-az-linux-x64` | Linux x86-64 |
| `s4-to-az-linux-arm64` | Linux arm64 |
| `s4-to-az-macos-arm64` | macOS Apple silicon |
| `s4-to-az-macos-x64` | macOS Intel |
| `s4-to-az-windows-x64.exe` | Windows x86-64 |
| `s4-to-az-windows-arm64.exe` | Windows arm64 |

The binaries are **not code signed**: macOS needs a Gatekeeper exception
(`xattr -d com.apple.quarantine s4-to-az-macos-arm64`) and Windows SmartScreen
warns on first run. Build from source with `bun run build` to avoid that.

### MEGA S4 credentials

In the MEGA S4 console create an access key (key id + secret). The endpoint
looks like `https://s3.<region>.s4.mega.io`:

| Region | Endpoint |
|---|---|
| Global gateway | `https://s3.g.megas4.com` |
| Amsterdam | `https://s3.eu-central-1.s4.mega.io` |
| Luxembourg | `https://s3.eu-central-2.s4.mega.io` |
| Canada Central | `https://s3.ca-central-1.s4.mega.io` |
| Canada West | `https://s3.ca-west-1.s4.mega.io` |

**The region must match the endpoint.** `--s4-region` is part of the signature,
so `ca-central-1` with an Amsterdam endpoint produces
`SignatureDoesNotMatch`.

**The bucket is addressed in the host name** by default
(`https://eclatech.s3.g.megas4.com/key`). MEGA also accepts the path style
(`https://s3.g.megas4.com/eclatech/key`); use `--s4-style path` for that.
An endpoint that is an IP address always uses the path style.

#### Why the signing is done by hand

`s4-to-az` signs its own SigV4 requests instead of using Bun's `S3Client`.
Bun signs with `UNSIGNED-PAYLOAD`, while MEGA computes the SHA-256 of the
request body - the two sides then derive different signatures and S4 answers
`SignatureDoesNotMatch`. Our signer produces byte-identical signatures to the
AWS SDK (which is what the AWS CLI and every other S3 tool use); this is
verified by `test/sigv4.test.ts`.

There is one asymmetry to know about, because it bites:

| Request | Payload hash | Why |
|---|---|---|
| Listing (header auth) | SHA-256 of the empty body | The hash is sent in a header, so the server can check it |
| Presigned URL (query auth) | `UNSIGNED-PAYLOAD` | Nobody can hash the body of a URL that Azure fetches, so the hash has to be stated in the URL |

A presigned URL therefore carries `X-Amz-Content-Sha256=UNSIGNED-PAYLOAD` in
its query string. If a server rejects the URL, `s4-to-az` tries the other form
and remembers what worked.

### Azure storage account

Create a storage account and a container. Use the **account key** connection
string (`AccountName=...;AccountKey=...`). Shared-key authentication is
required: the app signs its own requests.

> **Region hint.** Azure pulls the data from S4, so the latency of the copy is
> the latency between the two clouds. Put the storage account in **West Europe**
> when the source is S4's Amsterdam endpoint (`eu-central-1`), in
> **Canada Central** for `ca-central-1`, and in **Canada West** for
> `ca-west-1`. Same-region pairs keep the transfer fast and cheap.

---

## Usage

```
s4-to-az <command> [options]
```

| Command | What it does |
|---|---|
| `s4-to-az sync` | Copy the changed objects (this is the default) |
| `s4-to-az plan` | Show what would change, without changing anything |
| `s4-to-az verify` | Compare both sides and report mismatches |
| `s4-to-az status` | Show a summary of the last run |
| `s4-to-az doctor` | Check credentials, connectivity and the copy path |
| `s4-to-az explain <key>` | Explain what would happen to a single key |
| `s4-to-az init` | Create a config file interactively |
| `s4-to-az completions <shell>` | Print a shell completion script |
| `s4-to-az help [command]` | Show help |

### The config file

Instead of repeating flags, describe an environment once in `s4-to-az.toml`:

```toml
default_profile = "prod"

[defaults]
tier = "Cool"
concurrency = 64

[profiles.prod]
bucket = "production-media"
container = "media-backup"
s4_endpoint = "https://s3.eu-central-1.s4.mega.io"
s4_region = "eu-central-1"
s4_access_key = "AKIA..."
s4_secret_key_env = "S4_SECRET_ACCESS_KEY"
azure_connection_string = "DefaultEndpointsProtocol=https;AccountName=...;AccountKey=..."

[profiles.staging]
bucket = "staging-media"
container = "media-backup-staging"
s4_access_key = "AKIA..."
s4_secret_key_env = "S4_SECRET_ACCESS_KEY"
azure_connection_string = "DefaultEndpointsProtocol=https;AccountName=...;AccountKey=..."
```

Then:

```bash
s4-to-az plan --profile prod
s4-to-az sync --profile staging
```

The profile is chosen by `--profile` or by `default_profile`. `S4TOAZ_PROFILE`
does **not** select the profile (it is applied after the config file is
merged), so always pass `--profile` explicitly.

The config file is looked up in this order:

1. `--config <path>`
2. `$S4TOAZ_CONFIG`
3. `./s4-to-az.toml`
4. `$XDG_CONFIG_HOME/s4-to-az/config.toml`
5. `~/.config/s4-to-az/config.toml`

**Precedence:** flags beat environment variables, which beat the config file,
which beats the built-in defaults.

**Secrets.** A secret on the command line is visible in `ps` and in your shell
history, so keep it out of the config file:

- `s4_secret_key_env = "S4_SECRET_ACCESS_KEY"` reads the value from an
  environment variable.
- `credentials_file = "~/.config/s4-to-az/credentials"` reads it from a file with
  `key = value` lines (`chmod 600` it).

`s4-to-az` warns when it finds a secret in plain text in a config file.

### Every profile in one go

```bash
s4-to-az sync --all-profiles
s4-to-az plan --all-profiles
s4-to-az doctor --all-profiles
```

`--all-profiles` runs the command once for every `[profiles.<name>]` table of
the config file, in the order the profiles are declared, **one after another**.
It works with `sync`, `plan`, `verify`, `doctor` and `explain`.

- Profiles never run in parallel: each run holds the whole Azure container
  listing in memory and keeps `--concurrency` requests in flight, so several
  pairs at once would multiply the load on both clouds.
- A profile that fails does **not** stop the others. The exit code is `0` only
  when every profile succeeded; otherwise the most severe code wins
  (`2` over `3` over `1`).
- An interrupt (`SIGINT`/`SIGTERM`) stops the loop after the current profile;
  the remaining profiles are reported as "not started".
- `--all-profiles` cannot be combined with `--profile`, needs a config file
  with at least one profile, and is refused for `status`, `init` and
  `completions`.
- `--log-file` is made per profile: `s4-to-az.ndjson` becomes
  `s4-to-az.<profile>.ndjson`, so the profiles do not share one NDJSON file.
- The last-run record of `status` is per profile too
  (`~/.local/state/s4-to-az/profiles/<profile>.json`); `s4-to-az status --profile prod`
  shows the record of that profile. A single-profile run keeps writing the
  global `last-run.json`.
- With `--output json` one document per profile is printed on stdout; the
  headers and the final table go to stderr.

This is what a nightly schedule looks like:

```ini
# /etc/systemd/system/s4-to-az.service
[Service]
Type=oneshot
ExecStart=/usr/local/bin/s4-to-az sync --all-profiles --no-progress \
  --config /etc/s4-to-az/s4-to-az.toml --log-file /var/log/s4-to-az/s4-to-az.ndjson
```

### The setup wizard

```bash
s4-to-az init
```

Asks for the region, bucket, keys, container and tier, validates the container
name, **checks the credentials against the live bucket**, shows you the file it
is about to write and offers to keep the secret out of it. It needs an
interactive terminal; in a script, write the config file yourself.

The credential check catches the most common mistake: pasting the access key
id into the secret field.

### Options

Every option can be given as a flag, an environment variable or a config file
key.

| Flag | Environment variable | Default | Notes |
|---|---|---|---|
| `--azure-connection-string` | `AZURE_STORAGE_CONNECTION_STRING` | – | Account-key connection string |
| `--container` | `AZURE_CONTAINER` | – | Created if it does not exist |
| `--s4-access-key` | `S4_ACCESS_KEY_ID` | – | |
| `--s4-secret-key` | `S4_SECRET_ACCESS_KEY` | – | |
| `--s4-endpoint` | `S4_ENDPOINT` | `https://s3.eu-central-1.s4.mega.io` | |
| `--s4-region` | `S4_REGION` | `eu-central-1` | Must match the endpoint |
| `--s4-style` | – | `virtual` | `virtual` (bucket in the host) or `path` |
| `--bucket` | `S4_BUCKET` | – | Source bucket |
| `--prefix` | – | – | Only sync keys under this prefix |
| `--dest-prefix` | – | – | Prepended to the destination blob names |
| `--concurrency` | – | `64` | Max in-flight Azure requests |
| `--single-shot-max` | – | `256MiB` | Largest single Put Blob From URL (max 5000 MiB) |
| `--block-size` | – | `256MiB` | Block size for large objects |
| `--tier` | – | `Cool` | `Hot`, `Cool`, `Cold`, `Archive` |
| `--delete` | – | off | Delete destination blobs without a source |
| `--max-delete-percent` | – | `5` | Abort deletions above this share |
| `--dry-run` | – | off | Plan only, change nothing |
| `--verify` | – | off | Re-list both sides and report mismatches |
| `--recopy-unknown` | – | off | Recopy blobs that carry no sync metadata |
| `--log-file` | – | – | NDJSON log of every action and error |
| `--max-attempts` | – | `6` | Attempts per request |
| `--max-object-retries` | – | `3` | Retries for an object that failed transiently |
| `--presign-expiry` | – | `3600` | Presigned URL lifetime in seconds |
| `--config` | `S4TOAZ_CONFIG` | – | Path to a config file |
| `--profile` | `S4TOAZ_PROFILE` | – | Config file profile to use |
| `--all-profiles` | – | off | Run the command once for every profile, one after another |
| `--yes` | – | off | Assume yes for confirmations |
| `--output` | – | `text` | `text` or `json` |
| `--no-progress` | – | off | Disable the progress line |
| `--quiet` | – | off | Print less |
| `--write` | – | off | Allow writes (`doctor`) |
| `--help`, `--version` | – | – | |

Sizes accept `256MiB`, `1GiB`, `500MB` or a plain byte count.

### Recommended first run

```bash
# 0. Check that everything is wired up.
s4-to-az doctor --profile prod

# 1. Look at the plan without touching anything.
s4-to-az plan --profile prod

# 2. Sync a small subtree first.
s4-to-az sync --profile prod --prefix videos/2024/

# 3. The whole bucket.
s4-to-az sync --profile prod
```

`plan` prints the counts and bytes per class and the largest objects. With
`--output json` it prints a machine readable document on stdout (all the
progress messages move to stderr) and `--log-file` still receives the NDJSON
plan.

### Checking the setup

```bash
s4-to-az doctor
```

```
Doctor
------
  ✓ S4 credentials: listed bucket "production-media" at https://s3.eu-central-1.s4.mega.io
  ✓ Azure access: container "media-backup" exists in account mystorage
  ✓ Region pairing: S4 is in eu-central-1, an Azure storage account in westeurope is closest
      → Put the storage account in westeurope to keep the transfer fast and cheap.
  ✓ Ranged GET: S4 answers ranged GETs on presigned URLs (videos/clip.mp4)
  ✓ Copy from URL: not tested (run 's4-to-az doctor --write' to test it)
```

`--write` also copies a small object from S4 to a temporary blob and deletes it
again, which proves that Azure can pull from your bucket.

### Why was this object copied?

```bash
s4-to-az explain videos/clip.mp4
```

```
Explain: videos/clip.mp4
-------------------
  source key:       videos/clip.mp4
  size:             2.0 GiB (2147483648 bytes)
  etag:             5d41402abc4b2a76b9719d911017c592
  content type:     video/mp4
  destination blob: videos/clip.mp4
  blob size:        1.0 GiB (1073741824 bytes)
  blob etag meta:   5d41402abc4b2a76b9719d911017c592
  decision:         copy (the content differs)
  copy method:      8 blocks of 256.0 MiB (Put Block From URL + Put Block List)
```

### Machine readable output

```bash
s4-to-az plan --output json | jq '.summary.new'
s4-to-az status --output json | jq '.lastRun.exitCode'
s4-to-az verify --output json | jq '.mismatches'
```

### Shell completion

```bash
s4-to-az completions bash > /etc/bash_completion.d/s4-to-az
s4-to-az completions zsh  > "${fpath[1]}/_s4-to-az"
s4-to-az completions fish > ~/.config/fish/completions/s4-to-az.fish
```

### Example

```bash
s4-to-az sync \
  --azure-connection-string "$AZURE_STORAGE_CONNECTION_STRING" \
  --container media-backup \
  --s4-access-key "$S4_ACCESS_KEY_ID" \
  --s4-secret-key "$S4_SECRET_ACCESS_KEY" \
  --s4-endpoint https://s3.eu-central-1.s4.mega.io \
  --bucket production-media \
  --dest-prefix s4/ \
  --tier Cool \
  --concurrency 64 \
  --log-file /var/log/s4-to-az.ndjson
```

---

## How change detection works

Every blob written by `s4-to-az` carries three metadata entries:

| Metadata | Meaning |
|---|---|
| `s4etag` | The normalised ETag of the source object |
| `s4size` | The size of the source object in bytes |
| `s4lastmodified` | The last modified timestamp of the source object |

On every run each source object is classified as:

| Class | Meaning | Action |
|---|---|---|
| **new** | No blob with that name exists | Copy |
| **changed** | The size differs, or `s4etag` differs | Copy |
| **adopt** | The blob exists, the sizes match, but it has no `s4etag` | Record the metadata, do not copy |
| **unchanged** | Size and `s4etag` match | Skip |

ETags are compared as exact strings with the quotes and the `W/` weak marker
normalised away. Multipart ETags (`…-3`) are compared verbatim. Because the
state is in the blob metadata, there is **no local state file**: the app is
stateless and safe to run from anywhere.

**Adopt** is for blobs that another tool wrote (an earlier `rclone` run, for
example). `s4-to-az` trusts the size, records the S4 metadata and leaves the
content alone. Pass `--recopy-unknown` to copy those blobs instead. Setting the
metadata replaces the whole metadata set of the blob, so keep that in mind if
the blob was written by a tool that stores its own metadata.

If an object is overwritten in S4 while it is being copied, the app passes the
expected ETag as a source condition (`x-ms-source-if-match`). Azure then
refuses the copy with `412`, the app re-checks the ETag and requeues the
object. For large objects the ETag is re-checked before the block list is
committed.

---

## Copying large objects

Objects larger than `--single-shot-max` are copied block by block:

1. The object is split into fixed-size ranges (`--block-size`, 256 MiB by
   default). The block size grows automatically so that no object needs more
   than 50,000 blocks.
2. Block IDs are deterministic: `base64("<8 char etag hash>-<6 digit index>")`.
   All IDs have the same length, as Azure requires.
3. Before staging, `s4-to-az` asks Azure for the *uncommitted* blocks of the
   blob and **reuses the ones that are already there**. Because the ID
   contains a hash of the ETag, blocks from a previous version of the object
   are never reused.
4. When every block is staged, the block list is committed with the metadata,
   the access tier and the content type.

Kill the app in the middle of a 4 GiB copy and start it again: the blocks that
Azure already staged are not fetched a second time.

Presigned URLs are refreshed just in time - when they are within 10 minutes of
expiring, and whenever Azure reports that it could not read the source
(`CannotVerifyCopySource`).

---

## Retrying failed objects

Not every failure is permanent. A busy or throttling Azure answers with a
`429`, a `500` or a `503`; a dropped connection looks like a socket error; and
when Azure cannot read the source it reports the reason in the
`x-ms-copy-source-error-code` header, sometimes with a plain `400` status.

`s4-to-az` tells those apart from real errors - a bad blob name, a missing
source, a source condition that was not met - and retries only the temporary
ones:

- A failed request is retried up to `--max-attempts` times with an
  exponential backoff.
- If the object still fails, the whole object is tried again up to
  `--max-object-retries` times, with a longer backoff. Large objects reuse the
  blocks that Azure already staged, so a retry does not refetch them.
- A `Retry-After` header from Azure wins over the computed backoff, so a
  throttled service sets its own pace.

Permanent failures are reported right away and are not retried: retrying them
would only waste time. The reason for every failure ends up in the log and in
the summary.

---

## Deletion safeguards

Deletions are **off by default**. A backup that mirrors accidental deletions
is not a backup.

With `--delete`:

- Only destination blobs inside the scope of this run are considered (the
  `--dest-prefix` and `--prefix` you gave). Blobs outside that scope are never
  touched.
- Before anything is deleted you are shown what will be deleted and have to
  confirm. `--yes` skips the question (use it in cron and CI); without a
  terminal and without `--yes` the deletion is refused.
- The deletion is aborted if the blobs to delete are more than
  `--max-delete-percent` of the destination (5% by default). The app explains
  what it refused to do and exits non-zero.
- Enable **blob versioning** or **soft delete** on the container. Then
  overwrites of changed files and deletions both stay recoverable - a deleted
  blob can be undeleted, and an overwritten blob keeps its previous version.

Recommended container settings:

```bash
az storage container update --name my-container --account-name mystorage \
  --enable-versioning true --enable-delete-retention true --delete-retention-days 30
```

---

## Progress and output

On a TTY the progress line is rewritten in place:

```
[s4-to-az] 128/1024 objects (12.5%) 18.4 GiB/60.0 GiB at 412.0 MiB/s eta 1h 42m inflight=64 retries=2 failed=0
```

Without a TTY a plain text line is printed every few seconds, so the output
stays readable in a log file.

The final summary lists copied (new / changed), adopted, skipped, deleted and
failed objects, the total bytes and the average throughput. Every failed key is
listed with the reason.

`--log-file` writes one JSON object per line (NDJSON) with every action and
every error. Secrets are never written to the log or to stdout, and the query
string of presigned URLs (which contains the signature) is stripped.

`--output json` turns the output of `plan`, `verify`, `status` and `doctor`
into a machine readable document on stdout - the progress messages move to
stderr, so `s4-to-az plan --output json | jq` always works. `--no-progress` and
`--quiet` cut the chatter down further.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Success |
| `1` | Some objects failed, a guarded deletion was refused, or the run was interrupted |
| `2` | Configuration or preflight error |
| `3` | Verification found a mismatch |

On `SIGINT`/`SIGTERM` the app stops scheduling new work, gives the in-flight
requests 30 seconds to finish, prints the summary and exits with code `1`. A
re-run picks up where it stopped: the blocks that Azure already staged are
reused.

---

## Key and blob names

Object keys are used as blob names unchanged. Keys that Azure would reject
(over 1,024 bytes, empty path segments, a path segment ending with a dot, a
backslash or control characters) are reported as **invalid** in the plan
instead of being silently renamed - the app never renames anything behind your
back. Invalid keys are also reported as failures, so the run exits non-zero and
the objects are not silently lost.

Keys containing spaces, unicode, `+`, `%`, `#` or `?` are supported: they are
percent-encoded in the presigned URL and correctly escaped in the Azure
request.

Zero-byte "folder marker" keys (keys ending in `/`) are skipped - Azure has no
equivalent.

---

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

---

## Troubleshooting

```bash
s4-to-az doctor
```

The doctor checks the credentials, the Azure access, the region pairing, the
ranged GET support and (with `--write`) the copy path itself.

**`SignatureDoesNotMatch`** means S4 recognised the access key id but the
signature did not match. Either:

- the **secret access key is wrong** - it must be a different value from the
  access key id; or
- the **region does not match the endpoint** - `--s4-region` must be the region
  of `--s4-endpoint` (`ca-central-1` for `s3.ca-central-1.s4.mega.io`).

**`InvalidAccessKeyId`** means S4 does not know the access key id at all.

**`403 Forbidden` on a presigned URL** means S4 did not accept the signature
of the URL. The self test tries both payload hash forms, so this normally
means the secret access key or the region is wrong. `s4-to-az doctor` shows
which of the two it was.

**Azure says `CannotVerifyCopySource`** when it cannot fetch the presigned
URL. `s4-to-az` then refreshes the URL and retries; if it keeps failing, run
`s4-to-az doctor` to see the underlying S4 error.

---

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
- Bun's built-in `S3Client` for S4: it supports a custom endpoint, SigV4 and
  presigned GET URLs, so the AWS SDK is not needed. The app never reads object
  data into memory and never uploads bytes.

## License

MIT
