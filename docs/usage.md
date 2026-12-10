# Usage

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

## The config file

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

## Every profile in one go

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

## The setup wizard

```bash
s4-to-az init
```

Asks for the region, bucket, keys, container and tier, validates the container
name, **checks the credentials against the live bucket**, shows you the file it
is about to write and offers to keep the secret out of it. It needs an
interactive terminal; in a script, write the config file yourself.

The credential check catches the most common mistake: pasting the access key
id into the secret field.

## Options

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
| `--archived-blobs` | – | `delete` | Destination blob in the Archive tier that must be written: `delete`, `rehydrate` or `skip` |
| `--rehydrate-priority` | – | `Standard` | `Standard` or `High` (faster, more expensive) |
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

## Archived destination blobs

Azure refuses to overwrite a blob that is in the Archive tier (and refuses to
change its metadata), so an object that changed in S4 while its destination
blob is archived cannot simply be copied. `plan` reports those objects on an
`archived:` line, and `--archived-blobs` decides what happens to them:

| Value | What happens |
|---|---|
| `delete` (default) | The archived blob is deleted and the source is copied over it in the same run. Fast. The old blob is only kept when the account has blob versioning or soft delete, and Azure may charge an early deletion fee. |
| `rehydrate` | Azure is asked to rehydrate the blob to `Hot`. The object is reported as *pending rehydration* and the run exits with 1; a later run copies it once the rehydration has finished (this can take hours). Nothing is lost. |
| `skip` | The blob is left alone and the object is reported as failed. |

With blob versioning enabled, `delete` is non-destructive: the archived content
is kept as a previous version and can be restored (after rehydrating it) by
promoting that version. `delete` never applies to a blob that would only be
*adopted* (its content already matches the source); such a blob is rehydrated
or skipped instead.

`--rehydrate-priority=High` asks for a faster (more expensive) rehydration.
A blob that is already being rehydrated is not an error: it stays pending.

## Recommended first run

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

## Checking the setup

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

## Why was this object copied?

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

## Machine readable output

```bash
s4-to-az plan --output json | jq '.summary.new'
s4-to-az status --output json | jq '.lastRun.exitCode'
s4-to-az verify --output json | jq '.mismatches'
```

## Shell completion

```bash
s4-to-az completions bash > /etc/bash_completion.d/s4-to-az
s4-to-az completions zsh  > "${fpath[1]}/_s4-to-az"
s4-to-az completions fish > ~/.config/fish/completions/s4-to-az.fish
```

## Example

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
