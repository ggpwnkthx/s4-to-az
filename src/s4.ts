/**
 * MEGA S4 access: listing, stat and presigning.
 *
 * We sign the requests ourselves (see sigv4.ts) instead of using Bun's
 * S3Client, because Bun signs with "UNSIGNED-PAYLOAD" while MEGA computes
 * the SHA-256 of the request body. The signatures then differ and S4 answers
 * "SignatureDoesNotMatch".
 *
 * Both addressing styles are supported:
 *
 *   path     https://s3.g.megas4.com/eclatech/videos/clip.mp4
 *   virtual  https://eclatech.s3.g.megas4.com/videos/clip.mp4
 */

import {
  EMPTY_PAYLOAD_SHA256,
  UNSIGNED_PAYLOAD,
  encodePath,
  presignUrl,
  signRequest,
  type Credentials,
} from "./sigv4.ts";
import type { S4Object } from "./plan.ts";

export type S4Style = "path" | "virtual";
export type PayloadHash = typeof EMPTY_PAYLOAD_SHA256 | typeof UNSIGNED_PAYLOAD;

export interface S4Options {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** How the bucket is addressed in the host name. */
  style?: S4Style;
}

export interface PresignedUrl {
  url: string;
  /** Epoch milliseconds when the URL stops working. */
  expiresAt: number;
}

/** Refresh a presigned URL once it is within this window of expiring. */
export const PRESIGN_REFRESH_WINDOW_MS = 10 * 60 * 1000;

export class S4Error extends Error {
  constructor(
    message: string,
    public override readonly cause?: unknown,
    /** The HTTP status the server answered with, when there was one. */
    public readonly statusCode?: number,
  ) {
    super(message);
    this.name = "S4Error";
  }
}

export class S4 {
  private readonly origin: string;
  private readonly host: string;
  private readonly style: S4Style;
  private readonly credentials: Credentials;

  constructor(private readonly options: S4Options) {
    const url = new URL(options.endpoint);
    // A bucket cannot be part of an IP address, so an IP endpoint always
    // uses the path style.
    const isIpAddress = /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname) || url.hostname.includes(":");
    this.style = options.style === "path" || isIpAddress ? "path" : (options.style ?? "virtual");
    // An endpoint that already carries the bucket is used as it is.
    this.host = url.hostname.startsWith(`${options.bucket}.`)
      ? url.host
      : this.style === "virtual"
        ? `${options.bucket}.${url.host}`
        : url.host;
    // The origin has to carry the bucket too, otherwise the presigned URL
    // would point at the wrong host.
    this.origin = `${url.protocol}//${this.host}`;
    this.credentials = {
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
      region: options.region,
      service: "s3",
    };
  }

  get bucket(): string {
    return this.options.bucket;
  }

  /** The host the requests are sent to. */
  get endpointHost(): string {
    return this.host;
  }

  /** The addressing style that is actually used. */
  get addressingStyle(): S4Style {
    return this.style;
  }

  /** The path of an object, depending on the addressing style. */
  private objectPath(key: string): string {
    const encoded = encodePath(key);
    return this.style === "virtual" ? `/${encoded}` : `/${encodePath(this.options.bucket)}/${encoded}`;
  }

  /**
   * Send a signed GET request and return the response.
   */
  private async send(
    pathname: string,
    query: Record<string, string> = {},
  ): Promise<Response> {
    const { headers, url } = signRequest({
      method: "GET",
      pathname,
      origin: this.origin,
      host: this.host,
      query,
      credentials: this.credentials,
      date: new Date(),
      payloadHash: EMPTY_PAYLOAD_SHA256,
    });

    const response = await fetch(url, { headers });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new S4Error(
        describeError(response.status, body, this.options.bucket),
        undefined,
        response.status,
      );
    }
    return response;
  }

  /**
   * List one page of the bucket. Used for the credential preflight.
   */
  async listPage(prefix?: string, maxKeys = 1): Promise<S4Object[]> {
    const response = await this.send(this.objectPath(""), {
      "list-type": "2",
      "max-keys": String(maxKeys),
      ...(prefix ? { prefix } : {}),
    });
    const xml = await response.text();
    return parseListResult(xml).objects;
  }

  /**
   * Stream every object in the bucket (optionally under a prefix).
   */
  async *list(prefix?: string): AsyncGenerator<S4Object> {
    let continuationToken: string | undefined;
    do {
      const response = await this.send(this.objectPath(""), {
        "list-type": "2",
        ...(prefix ? { prefix } : {}),
        ...(continuationToken ? { "continuation-token": continuationToken } : {}),
      });
      const xml = await response.text();
      const page = parseListResult(xml);
      for (const object of page.objects) {
        yield object;
      }
      continuationToken = page.truncated ? page.nextToken : undefined;
      if (page.truncated && !continuationToken) {
        throw new S4Error("S4 listing was truncated but no continuation token was returned");
      }
    } while (continuationToken);
  }

  /**
   * Create a presigned GET URL for an object.
   */
  presignGet(
    key: string,
    expiresInSeconds: number,
    payloadHash: PayloadHash = UNSIGNED_PAYLOAD,
  ): PresignedUrl {
    const { url, expiresAt } = presignUrl({
      method: "GET",
      pathname: this.objectPath(key),
      origin: this.origin,
      host: this.host,
      credentials: this.credentials,
      date: new Date(),
      expiresInSeconds,
      payloadHash,
    });
    return { url, expiresAt };
  }

  /**
   * Stat a single object (used to detect changes that happen mid-copy).
   */
  async head(key: string): Promise<{ size: number; etag: string; lastModified: string }> {
    const { headers, url } = signRequest({
      method: "HEAD",
      pathname: this.objectPath(key),
      origin: this.origin,
      host: this.host,
      credentials: this.credentials,
      date: new Date(),
      payloadHash: EMPTY_PAYLOAD_SHA256,
    });
    const response = await fetch(url, { method: "HEAD", headers });
    if (!response.ok) {
      throw new S4Error(
        `could not stat "${key}": ${response.status} ${response.statusText}`,
        undefined,
        response.status,
      );
    }
    return {
      size: Number(response.headers.get("content-length") ?? "0"),
      etag: response.headers.get("etag") ?? "",
      lastModified: response.headers.get("last-modified") ?? "",
    };
  }
}

// ------------------------------------------------------------------- parsing

interface ListResult {
  objects: S4Object[];
  truncated: boolean;
  nextToken?: string;
}

/**
 * Parse a ListObjectsV2 response. Only the fields we need are read.
 */
export function parseListResult(xml: string): ListResult {
  const objects: S4Object[] = [];
  const contents = /<Contents>([\s\S]*?)<\/Contents>/g;
  let match: RegExpExecArray | null;
  while ((match = contents.exec(xml)) !== null) {
    const block = match[1] ?? "";
    const key = readTag(block, "Key");
    if (key === undefined) continue;
    objects.push({
      key: decodeXmlEntities(key),
      size: Number(readTag(block, "Size") ?? "0"),
      etag: decodeXmlEntities(readTag(block, "ETag") ?? ""),
      lastModified: readTag(block, "LastModified") ?? "",
    });
  }

  const truncated = readTag(xml, "IsTruncated") === "true";
  const nextToken = readTag(xml, "NextContinuationToken") ?? readTag(xml, "NextMarker");

  return {
    objects,
    truncated,
    ...(nextToken ? { nextToken: decodeXmlEntities(nextToken) } : {}),
  };
}

/**
 * Read the content of the first <tag>...</tag> in a string.
 */
function readTag(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return match?.[1];
}

/**
 * Decode the XML entities that S3 uses in keys and ETags.
 */
export function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/**
 * Turn an S4 error response into a readable message.
 */
export function describeError(status: number, body: string, bucket: string): string {
  const code = readTag(body, "Code");
  const message = readTag(body, "Message");
  if (code && message) {
    const text = decodeXmlEntities(message);
    switch (code) {
      case "SignatureDoesNotMatch":
        return (
          `${code}: ${text}\n` +
          "  The access key was recognised, but the signature did not match. Either:\n" +
          "    - the secret access key is wrong (it must be different from the key id), or\n" +
          "    - the region does not match the endpoint (--s4-region must be the region\n" +
          "      of --s4-endpoint)."
        );
      case "InvalidAccessKeyId":
        return (
          `${code}: ${text}\n` +
          "  S4 does not know this access key id. Check --s4-access-key."
        );
      case "AccessDenied":
        return `${code}: ${text}\n  The key is valid but not allowed to do this.`;
      default:
        return `${code}: ${text}`;
    }
  }
  return `HTTP ${status}${body ? `: ${body.slice(0, 200)}` : ""} (bucket "${bucket}")`;
}
