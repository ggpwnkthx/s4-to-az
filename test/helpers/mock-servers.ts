/**
 * In-process mock servers for MEGA S4 and Azure Blob Storage.
 *
 * They implement just enough of the two REST APIs for the end-to-end test:
 * S4 lists objects, serves (ranged) GETs and accepts presigned URLs; Azure
 * creates containers, lists blobs, copies from a URL (whole blob and per
 * block), commits block lists, reads and writes metadata and deletes blobs.
 */

import { createHash } from "node:crypto";

export interface MockObject {
  key: string;
  body: Uint8Array;
  etag: string;
  lastModified: string;
}

function md5(body: Uint8Array): string {
  return createHash("md5").update(body).digest("hex");
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// --------------------------------------------------------------------- mock S4

export interface MockS4 {
  url: string;
  /** The addressing style the client used ("path" or "virtual"). */
  style(): string;
  put(key: string, body: Uint8Array | string): MockObject;
  get(key: string): MockObject | undefined;
  delete(key: string): void;
  /** Number of GET requests served (used to prove blocks are not refetched). */
  getReads(): number;
  /** Called before an object is served (used to simulate a mid-copy change). */
  setOnGet(callback: ((key: string) => void) | undefined): void;
  close(): void;
}

export function startMockS4(options: { bucket: string }): MockS4 {
  const objects = new Map<string, MockObject>();
  let reads = 0;
  let onGet: ((key: string) => void) | undefined;

  let usedStyle = "unknown";

  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const path = decodeURIComponent(url.pathname);

      // Both addressing styles are supported: the bucket can be the first
      // path segment (path style) or part of the host name (virtual style).
      const isPathStyle =
        path === `/${options.bucket}` ||
        path.startsWith(`/${options.bucket}/`) ||
        path === `/${options.bucket}/`;
      usedStyle = isPathStyle ? "path" : "virtual";
      const withoutBucket = isPathStyle
        ? path.slice(options.bucket.length + 2)
        : path.replace(/^\//, "");

      if (request.method === "PUT") {
        const body = new Uint8Array(await request.arrayBuffer());
        const object: MockObject = {
          key: withoutBucket,
          body,
          etag: md5(body),
          lastModified: new Date().toISOString(),
        };
        objects.set(withoutBucket, object);
        return new Response(null, {
          status: 200,
          headers: { ETag: `"${object.etag}"` },
        });
      }

      if (request.method === "DELETE") {
        objects.delete(withoutBucket);
        return new Response(null, { status: 204 });
      }

      if (withoutBucket === "" || !path.startsWith(`/${options.bucket}`)) {
        // ListObjectsV2
        const prefix = url.searchParams.get("prefix") ?? "";
        const token = url.searchParams.get("continuation-token");
        const maxKeys = Number(url.searchParams.get("max-keys") ?? "1000");
        const all = [...objects.values()]
          .filter((object) => object.key.startsWith(prefix))
          .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        const start = token ? all.findIndex((object) => object.key > token) : 0;
        const slice = all.slice(start < 0 ? all.length : start, (start < 0 ? all.length : start) + maxKeys);
        const truncated = slice.length < all.length - (start < 0 ? all.length : start);
        const nextToken = truncated ? slice[slice.length - 1]!.key : undefined;

        const contents = slice
          .map(
            (object) => `  <Contents>
    <Key>${escapeXml(object.key)}</Key>
    <LastModified>${object.lastModified}</LastModified>
    <ETag>&quot;${object.etag}&quot;</ETag>
    <Size>${object.body.length}</Size>
    <StorageClass>STANDARD</StorageClass>
  </Contents>`,
          )
          .join("\n");

        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>${escapeXml(options.bucket)}</Name>
  <Prefix>${escapeXml(prefix)}</Prefix>
  <KeyCount>${slice.length}</KeyCount>
  <MaxKeys>${maxKeys}</MaxKeys>
  <IsTruncated>${truncated}</IsTruncated>
${nextToken ? `  <NextContinuationToken>${escapeXml(nextToken)}</NextContinuationToken>\n  <NextMarker>${escapeXml(nextToken)}</NextMarker>\n` : ""}${contents}
</ListBucketResult>`;
        return new Response(xml, {
          headers: { "Content-Type": "application/xml" },
        });
      }

      // GET (possibly ranged) object
      const object = objects.get(withoutBucket);
      if (!object) {
        return new Response("Not Found", { status: 404 });
      }
      reads++;
      onGet?.(withoutBucket);
      const range = request.headers.get("range");
      const headers = new Headers({
        ETag: `"${object.etag}"`,
        "Last-Modified": new Date(object.lastModified).toUTCString(),
        "Content-Type": "application/octet-stream",
        "Accept-Ranges": "bytes",
      });
      if (range) {
        const match = /bytes=(\d+)-(\d*)/.exec(range);
        if (match) {
          const start = Number(match[1]);
          const end = match[2] ? Number(match[2]) : object.body.length - 1;
          const slice = object.body.slice(start, end + 1);
          headers.set("Content-Length", String(slice.length));
          headers.set("Content-Range", `bytes ${start}-${end}/${object.body.length}`);
          return new Response(slice, { status: 206, headers });
        }
      }
      headers.set("Content-Length", String(object.body.length));
      return new Response(object.body, { status: 200, headers });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    style() {
      return usedStyle;
    },
    put(key, body) {
      const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
      const object: MockObject = {
        key,
        body: bytes,
        etag: md5(bytes),
        lastModified: new Date().toISOString(),
      };
      objects.set(key, object);
      return object;
    },
    get(key) {
      return objects.get(key);
    },
    delete(key) {
      objects.delete(key);
    },
    getReads() {
      return reads;
    },
    setOnGet(callback) {
      onGet = callback;
    },
    close() {
      server.stop(true);
    },
  };
}

// ------------------------------------------------------------------- mock Azure

interface MockBlob {
  content: Uint8Array;
  metadata: Record<string, string>;
  contentType: string;
  tier: string;
  /** Target tier while a rehydration is in progress (the blob stays archived). */
  rehydrating?: string;
  /** Priority of the rehydration in progress. */
  rehydratePriority?: string;
  etag: string;
  lastModified: string;
  uncommitted: Map<string, Uint8Array>;
}

export interface MockAzure {
  url: string;
  connectionString: string;
  blobs(): Map<string, MockBlob>;
  blob(name: string): MockBlob | undefined;
  /** Number of source fetches performed by the mock (block/whole copies). */
  getSourceFetches(): number;
  /** The source paths that were fetched, in order (with the destination). */
  fetchedSources(): Array<{ source: string; dest: string }>;
  /** Fail the Nth block staging call (1-based) to simulate a crash. */
  failBlockAt(n: number): void;
  /**
   * Reject the next `count` whole-blob copies of `blobName` with the given
   * status, so the caller has to retry them.
   */
  failCopiesOf(blobName: string, count: number, status: number, code: string): void;
  /**
   * Reject the next `count` block staging calls of `blobName` with the given
   * status, so the caller has to retry them.
   */
  failBlocksOf(blobName: string, count: number, status: number, code: string): void;
  /** Number of copies that were rejected. */
  getFailedCopies(): number;
  /** Number of block staging calls that were rejected. */
  getFailedBlocks(): number;
  /** Artificial delay per block staging call, in milliseconds. */
  setBlockDelay(ms: number): void;
  /** Number of uncommitted blocks that are staged for a blob. */
  stagedBlockCount(name: string): number;
  /** Create a blob directly (bypassing the app). */
  putBlob(name: string, body?: Uint8Array): Promise<void>;
  /** Delete a blob directly (bypassing the app). */
  deleteBlob(name: string): Promise<void>;
  /** Move a blob into the Archive tier directly (bypassing the app). */
  archiveBlob(name: string): Promise<void>;
  /** Finish a rehydration that the app started: the blob becomes readable. */
  completeRehydration(name: string): void;
  /** The Set Blob Tier requests the app made, in order. */
  tierRequests(): Array<{ name: string; tier: string; priority: string | null }>;
  resetCounters(): void;
  close(): void;
}

export function startMockAzure(options: { account?: string } = {}): MockAzure {
  const account = options.account ?? "devstoreaccount1";
  const containers = new Map<string, Map<string, MockBlob>>();
  let sourceFetches = 0;
  const sourceLog: Array<{ source: string; dest: string }> = [];
  let failBlockCounter = 0;
  let failBlockAt = 0;
  let blockDelayMs = 0;
  /** Copies that should be rejected, keyed by destination blob name. */
  const copyFailures = new Map<string, { count: number; status: number; code: string }>();
  /** Block staging calls that should be rejected, keyed by blob name. */
  const blockFailures = new Map<string, { count: number; status: number; code: string }>();
  let failedCopies = 0;
  let failedBlocks = 0;
  const tierLog: Array<{ name: string; tier: string; priority: string | null }> = [];

  const requestId = () => `mock-${Math.random().toString(16).slice(2)}`;
  const now = () => new Date().toUTCString();

  const xmlError = (status: number, code: string, message: string): Response =>
    new Response(
      `<?xml version="1.0" encoding="utf-8"?><Error><Code>${code}</Code><Message>${escapeXml(
        message,
      )}</Message></Error>`,
      {
        status,
        headers: {
          "Content-Type": "application/xml",
          "x-ms-request-id": requestId(),
          "x-ms-version": "2021-12-02",
        },
      },
    );

  const commonHeaders = (): Headers => {
    const headers = new Headers();
    headers.set("x-ms-request-id", requestId());
    headers.set("x-ms-version", "2021-12-02");
    headers.set("Date", now());
    return headers;
  };

  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      let path = url.pathname;
      if (path.startsWith(`/${account}`)) path = path.slice(account.length + 1);
      const segments = path.split("/").filter((segment) => segment.length > 0);
      const container = segments[0] ? decodeURIComponent(segments[0]) : undefined;
      const blobName =
        segments.length > 1 ? decodeURIComponent(segments.slice(1).join("/")) : undefined;
      const comp = url.searchParams.get("comp");

      if (!container) {
        return xmlError(400, "InvalidUri", "missing container");
      }
      let store = containers.get(container);
      if (!store) {
        if (request.method === "PUT" && url.searchParams.get("restype") === "container") {
          store = new Map();
          containers.set(container, store);
          const headers = commonHeaders();
          headers.set("ETag", `"0x8D${Math.random().toString(16).slice(2)}"`);
          headers.set("Last-Modified", now());
          return new Response(null, { status: 201, headers });
        }
        return xmlError(404, "ContainerNotFound", `container ${container} not found`);
      }

      // Container level operations
      if (!blobName) {
        if (request.method === "GET" && comp === "list") {
          const prefix = url.searchParams.get("prefix") ?? "";
          const includeMetadata = (url.searchParams.get("include") ?? "").includes("metadata");
          const items = [...store.entries()]
            .filter(([name]) => name.startsWith(prefix))
            .sort((a, b) => (a[0] < b[0] ? -1 : 1))
            .map(([name, blob]) => {
              const metadata = includeMetadata
                ? `<Metadata>${Object.entries(blob.metadata)
                    .map(
                      ([key, value]) =>
                        `<${key}>${escapeXml(value)}</${key}>`,
                    )
                    .join("")}</Metadata>`
                : "";
              return `    <Blob>
      <Name>${escapeXml(name)}</Name>
      <Properties>
        <Last-Modified>${blob.lastModified}</Last-Modified>
        <Etag>0x8D${escapeXml(blob.etag)}</Etag>
        <Content-Length>${blob.content.length}</Content-Length>
        <Content-Type>${escapeXml(blob.contentType)}</Content-Type>
        <BlobType>BlockBlob</BlobType>
        <AccessTier>${blob.tier}</AccessTier>
        <ServerEncrypted>true</ServerEncrypted>
      </Properties>
      ${metadata}
    </Blob>`;
            })
            .join("\n");
          const xml = `<?xml version="1.0" encoding="utf-8"?>
<EnumerationResults ServiceEndpoint="http://127.0.0.1" ContainerName="${escapeXml(container)}">
  <Prefix>${escapeXml(prefix)}</Prefix>
  <Blobs>
${items}
  </Blobs>
  <NextMarker />
</EnumerationResults>`;
          const headers = commonHeaders();
          headers.set("Content-Type", "application/xml");
          return new Response(xml, { status: 200, headers });
        }
        if (request.method === "GET") {
          const headers = commonHeaders();
          headers.set("ETag", `"0x8D${Math.random().toString(16).slice(2)}"`);
          headers.set("Last-Modified", now());
          headers.set("x-ms-lease-status", "unlocked");
          headers.set("x-ms-has-immutability-policy", "false");
          headers.set("x-ms-has-legal-hold", "false");
          return new Response(null, { status: 200, headers });
        }
        return xmlError(400, "InvalidUri", "unsupported container operation");
      }

      const blob = store.get(blobName);
      const metadataFromHeaders = (headers: Headers): Record<string, string> => {
        const metadata: Record<string, string> = {};
        headers.forEach((value, key) => {
          if (key.toLowerCase().startsWith("x-ms-meta-")) {
            metadata[key.toLowerCase().slice("x-ms-meta-".length)] = value;
          }
        });
        return metadata;
      };

      // An archived blob can be read (its properties), deleted and rehydrated,
      // but not written to.
      const archived =
        blob?.tier === "Archive" &&
        !(
          request.method === "DELETE" ||
          (request.method === "PUT" && comp === "tier") ||
          ((request.method === "GET" || request.method === "HEAD") && comp !== "blocklist")
        );
      if (archived) {
        return xmlError(
          409,
          "InvalidBlobTier",
          "This operation is not permitted on an archived blob.",
        );
      }

      // Set Blob Tier (this starts a rehydration when the blob is archived)
      if (request.method === "PUT" && comp === "tier") {
        if (!blob) return xmlError(404, "BlobNotFound", `${blobName} not found`);
        const tier = request.headers.get("x-ms-access-tier") ?? "Hot";
        const priority = request.headers.get("x-ms-rehydrate-priority");
        tierLog.push({ name: blobName, tier, priority });
        if (blob.tier === "Archive" && tier !== "Archive") {
          if (blob.rehydrating) {
            return xmlError(
              409,
              "RehydratePriorityCannotBeDowngraded",
              "the blob is already being rehydrated",
            );
          }
          // Azure keeps the blob archived until the rehydration has finished.
          blob.rehydrating = tier;
          blob.rehydratePriority = priority ?? "Standard";
        } else {
          blob.tier = tier;
        }
        const headers = commonHeaders();
        return new Response(null, { status: 200, headers });
      }

      // Put Block (From URL)
      if (request.method === "PUT" && comp === "block") {
        const blockId = url.searchParams.get("blockid") ?? "";
        const source = request.headers.get("x-ms-copy-source");
        let body: Uint8Array;
        if (source) {
          failBlockCounter++;
          if (failBlockAt > 0 && failBlockCounter === failBlockAt) {
            // A non-retryable error, like a crash in the middle of a copy.
            return xmlError(400, "InvalidBlock", "simulated failure");
          }
          const blockFailure = blobName ? blockFailures.get(blobName) : undefined;
          if (blockFailure && blockFailure.count > 0) {
            blockFailure.count--;
            failedBlocks++;
            return xmlError(blockFailure.status, blockFailure.code, "the service is busy");
          }
          sourceFetches++;
          sourceLog.push({ source: new URL(source).pathname, dest: blobName });
          if (blockDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, blockDelayMs));
          const sourceRange = request.headers.get("x-ms-source-range");
          const headers = new Headers();
          if (sourceRange) headers.set("Range", sourceRange);
          const response = await fetch(source, { headers });
          if (!response.ok) {
            return xmlError(403, "CannotVerifyCopySource", `source returned ${response.status}`);
          }
          body = new Uint8Array(await response.arrayBuffer());
        } else {
          body = new Uint8Array(await request.arrayBuffer());
        }
        const entry =
          blob ??
          ({
            content: new Uint8Array(0),
            metadata: {},
            contentType: "application/octet-stream",
            tier: "Hot",
            etag: md5(body),
            lastModified: now(),
            uncommitted: new Map<string, Uint8Array>(),
          } satisfies MockBlob);
        entry.uncommitted.set(blockId, body);
        store.set(blobName, entry);
        const headers = commonHeaders();
        headers.set("ETag", `"0x8D${entry.etag}"`);
        headers.set("Last-Modified", entry.lastModified);
        headers.set("Content-Length", "0");
        return new Response(null, { status: 201, headers });
      }

      // Put Block List
      if (request.method === "PUT" && comp === "blocklist") {
        const xml = await request.text();
        const ids = [...xml.matchAll(/<(?:Latest|Committed|Uncommitted)>([^<]*)<\//g)].map(
          (match) => match[1]!,
        );
        const entry =
          blob ??
          ({
            content: new Uint8Array(0),
            metadata: {},
            contentType: "application/octet-stream",
            tier: "Hot",
            etag: "",
            lastModified: now(),
            uncommitted: new Map<string, Uint8Array>(),
          } satisfies MockBlob);
        const parts: Uint8Array[] = [];
        for (const id of ids) {
          const part = entry.uncommitted.get(id);
          if (!part) {
            return xmlError(400, "InvalidBlockList", `block ${id} was never staged`);
          }
          parts.push(part);
        }
        const total = parts.reduce((sum, part) => sum + part.length, 0);
        const content = new Uint8Array(total);
        let offset = 0;
        for (const part of parts) {
          content.set(part, offset);
          offset += part.length;
        }
        entry.content = content;
        entry.metadata = metadataFromHeaders(request.headers);
        entry.contentType = request.headers.get("x-ms-blob-content-type") ?? "application/octet-stream";
        entry.tier = request.headers.get("x-ms-access-tier") ?? "Hot";
        entry.etag = md5(content);
        entry.lastModified = now();
        entry.uncommitted.clear();
        store.set(blobName, entry);
        const headers = commonHeaders();
        headers.set("ETag", `"0x8D${entry.etag}"`);
        headers.set("Last-Modified", entry.lastModified);
        headers.set("Content-Length", "0");
        return new Response(null, { status: 201, headers });
      }

      // Set Blob Metadata
      if (request.method === "PUT" && comp === "metadata") {
        if (!blob) return xmlError(404, "BlobNotFound", `${blobName} not found`);
        blob.metadata = metadataFromHeaders(request.headers);
        blob.lastModified = now();
        const headers = commonHeaders();
        headers.set("ETag", `"0x8D${blob.etag}"`);
        headers.set("Last-Modified", blob.lastModified);
        return new Response(null, { status: 200, headers });
      }

      // Put Blob / Put Blob From URL
      if (request.method === "PUT") {
        const source = request.headers.get("x-ms-copy-source");
        let content: Uint8Array;
        if (source) {
          const failure = blobName ? copyFailures.get(blobName) : undefined;
          if (failure && failure.count > 0) {
            failure.count--;
            failedCopies++;
            return xmlError(failure.status, failure.code, "the service is busy");
          }
          sourceFetches++;
          sourceLog.push({ source: new URL(source).pathname, dest: blobName });
          if (blockDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, blockDelayMs));
          const sourceRange = request.headers.get("x-ms-source-range");
          const headers = new Headers();
          if (sourceRange) headers.set("Range", sourceRange);
          const response = await fetch(source, { headers });
          if (!response.ok) {
            return xmlError(403, "CannotVerifyCopySource", `source returned ${response.status}`);
          }
          const sourceEtag = response.headers.get("etag");
          const condition = request.headers.get("x-ms-source-if-match");
          if (condition && sourceEtag && condition.replace(/"/g, "") !== sourceEtag.replace(/"/g, "")) {
            return xmlError(412, "SourceConditionNotMet", "the source ETag does not match");
          }
          content = new Uint8Array(await response.arrayBuffer());
        } else {
          content = new Uint8Array(await request.arrayBuffer());
        }
        const entry: MockBlob = {
          content,
          metadata: metadataFromHeaders(request.headers),
          contentType: request.headers.get("x-ms-blob-content-type") ?? "application/octet-stream",
          tier: request.headers.get("x-ms-access-tier") ?? "Hot",
          etag: md5(content),
          lastModified: now(),
          uncommitted: new Map(),
        };
        store.set(blobName, entry);
        const headers = commonHeaders();
        headers.set("ETag", `"0x8D${entry.etag}"`);
        headers.set("Last-Modified", entry.lastModified);
        headers.set("Content-Length", "0");
        return new Response(null, { status: 201, headers });
      }

      // Get Blob Properties / Get Block List
      if (request.method === "GET" || request.method === "HEAD") {
        if (comp === "blocklist") {
          const entry = blob ?? {
            content: new Uint8Array(0),
            metadata: {},
            contentType: "application/octet-stream",
            tier: "Hot",
            etag: "",
            lastModified: now(),
            uncommitted: new Map<string, Uint8Array>(),
          };
          const listType = url.searchParams.get("blocklisttype") ?? "committed";
          const blocks =
            listType === "uncommitted"
              ? [...entry.uncommitted.entries()].map(
                  ([name, data]) =>
                    `<Block><Name>${escapeXml(name)}</Name><Size>${data.length}</Size></Block>`,
                )
              : [];
          const xml = `<?xml version="1.0" encoding="utf-8"?>
<BlockList>
  <UncommittedBlocks>
    ${blocks.join("\n    ")}
  </UncommittedBlocks>
</BlockList>`;
          const headers = commonHeaders();
          headers.set("Content-Type", "application/xml");
          return new Response(xml, { status: 200, headers });
        }
        if (!blob) return xmlError(404, "BlobNotFound", `${blobName} not found`);
        const headers = commonHeaders();
        headers.set("Content-Length", String(blob.content.length));
        headers.set("ETag", `"0x8D${blob.etag}"`);
        headers.set("Last-Modified", blob.lastModified);
        headers.set("Content-Type", blob.contentType);
        headers.set("x-ms-blob-type", "BlockBlob");
        headers.set("x-ms-access-tier", blob.tier);
        headers.set("x-ms-server-encrypted", "true");
        headers.set("Accept-Ranges", "bytes");
        for (const [key, value] of Object.entries(blob.metadata)) {
          headers.set(`x-ms-meta-${key}`, value);
        }
        return new Response(null, { status: 200, headers });
      }

      // Delete Blob
      if (request.method === "DELETE") {
        store.delete(blobName);
        const headers = commonHeaders();
        return new Response(null, { status: 202, headers });
      }

      return xmlError(400, "InvalidUri", "unsupported operation");
    },
  });

  const key = Buffer.from("mock-account-key").toString("base64");

  return {
    url: `http://127.0.0.1:${server.port}`,
    connectionString: `DefaultEndpointsProtocol=http;AccountName=${account};AccountKey=${key};BlobEndpoint=http://127.0.0.1:${server.port}/${account}`,
    blobs() {
      const out = new Map<string, MockBlob>();
      for (const store of containers.values()) {
        for (const [name, blob] of store) out.set(name, blob);
      }
      return out;
    },
    blob(name) {
      for (const store of containers.values()) {
        const found = store.get(name);
        if (found) return found;
      }
      return undefined;
    },
    getSourceFetches() {
      return sourceFetches;
    },
    fetchedSources() {
      return [...sourceLog];
    },
    failBlockAt(n) {
      failBlockAt = n;
      failBlockCounter = 0;
    },
    failCopiesOf(blobName, count, status, code) {
      copyFailures.set(blobName, { count, status, code });
    },
    failBlocksOf(blobName, count, status, code) {
      blockFailures.set(blobName, { count, status, code });
    },
    getFailedCopies() {
      return failedCopies;
    },
    getFailedBlocks() {
      return failedBlocks;
    },
    setBlockDelay(ms) {
      blockDelayMs = ms;
    },
    stagedBlockCount(name) {
      for (const store of containers.values()) {
        const found = store.get(name);
        if (found) return found.uncommitted.size;
      }
      return 0;
    },
    async putBlob(name, body = new Uint8Array(0)) {
      const response = await fetch(`${server.url}/${account}/dest/${name}`, {
        method: "PUT",
        body,
      });
      if (!response.ok) throw new Error(`mock put failed: ${response.status}`);
    },
    async deleteBlob(name) {
      const response = await fetch(`${server.url}/${account}/dest/${name}`, {
        method: "DELETE",
      });
      if (!response.ok && response.status !== 404) {
        throw new Error(`mock delete failed: ${response.status}`);
      }
    },
    async archiveBlob(name) {
      const response = await fetch(
        `${server.url}/${account}/dest/${name}?comp=tier`,
        {
          method: "PUT",
          headers: { "x-ms-access-tier": "Archive" },
        },
      );
      if (!response.ok) throw new Error(`mock archive failed: ${response.status}`);
    },
    completeRehydration(name) {
      const found = this.blob(name);
      if (!found) throw new Error(`mock: no blob ${name}`);
      if (found.rehydrating) {
        found.tier = found.rehydrating;
        found.rehydrating = undefined;
        found.rehydratePriority = undefined;
      }
    },
    tierRequests() {
      return [...tierLog];
    },
    resetCounters() {
      sourceFetches = 0;
      sourceLog.length = 0;
      tierLog.length = 0;
      failBlockCounter = 0;
      failBlockAt = 0;
      copyFailures.clear();
      blockFailures.clear();
      failedCopies = 0;
      failedBlocks = 0;
    },
    close() {
      server.stop(true);
    },
  };
}
