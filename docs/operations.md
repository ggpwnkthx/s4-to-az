# Operating s4-to-az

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

**`This operation is not permitted on an archived blob.`** (HTTP 409,
`InvalidBlobTier`) means the destination blob is in the Archive tier and Azure
refuses to write to it. The source object really changed; the blob just has to
be rehydrated (or deleted) first. See "Archived destination blobs" in
[usage.md](usage.md): `--archived-blobs=delete` (the default) deletes the blob
and copies the source over it right away, `--archived-blobs=rehydrate` starts
a rehydration and leaves the object pending, `--archived-blobs=skip` leaves it
alone.
