# How s4-to-az works

`s4-to-az` mirrors a MEGA S4 bucket into an Azure Blob container. The bytes
never travel through the machine that runs the app: Azure pulls every object
straight from S4 using presigned URLs, so a 60 TB sync costs you a few
kilobytes of network traffic on the syncing machine.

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

## The pipeline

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
