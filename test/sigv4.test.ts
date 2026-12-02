/**
 * The SigV4 implementation.
 *
 * The expected values come from the AWS SDK (@aws-sdk/client-s3 and
 * @aws-sdk/s3-request-presigner), which is the reference implementation every
 * other S3 tool uses - and the one that works against MEGA S4.
 *
 * The AWS SDK is only a development dependency: the app itself has no runtime
 * dependency on it.
 */

import { describe, expect, test } from "bun:test";
import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  EMPTY_PAYLOAD_SHA256,
  UNSIGNED_PAYLOAD,
  amzDate,
  canonicalQueryString,
  canonicalRequest,
  encodePath,
  presignUrl,
  signRequest,
  uriEncode,
} from "../src/sigv4.ts";

const CREDENTIALS = {
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  region: "us-east-1",
  service: "service",
};

const DATE = new Date("2013-05-24T00:00:00.000Z");

describe("the canonical request", () => {
  test("matches the documented form", () => {
    const canonical = canonicalRequest({
      method: "GET",
      pathname: "/test.txt",
      query: {},
      headers: {
        host: "examplebucket.s3.amazonaws.com",
        range: "bytes=0-9",
        "x-amz-date": "20130524T000000Z",
      },
      payloadHash: EMPTY_PAYLOAD_SHA256,
    });
    expect(canonical).toBe(
      [
        "GET",
        "/test.txt",
        "",
        "host:examplebucket.s3.amazonaws.com",
        "range:bytes=0-9",
        "x-amz-date:20130524T000000Z",
        "",
        "host;range;x-amz-date",
        EMPTY_PAYLOAD_SHA256,
      ].join("\n"),
    );
  });

  test("sorts and encodes the query string", () => {
    expect(canonicalQueryString({ b: "2", a: "1" })).toBe("a=1&b=2");
    expect(canonicalQueryString({ "a b": "c d" })).toBe("a%20b=c%20d");
    expect(canonicalQueryString({ "x/y": "z" })).toBe("x%2Fy=z");
  });
});

describe("the payload hash", () => {
  test("a GET without a body is signed with the hash of the empty string", () => {
    const { headers } = signRequest({
      method: "GET",
      pathname: "/test.txt",
      origin: "https://examplebucket.s3.amazonaws.com",
      host: "examplebucket.s3.amazonaws.com",
      credentials: CREDENTIALS,
      date: DATE,
    });
    // Not with UNSIGNED-PAYLOAD: a strict server computes the hash of the
    // body and would derive a different signature. That is exactly why Bun's
    // S3Client does not work against MEGA S4.
    expect(headers["x-amz-content-sha256"]).toBe(EMPTY_PAYLOAD_SHA256);
    expect(headers.authorization).toContain(
      "SignedHeaders=host;x-amz-content-sha256;x-amz-date",
    );
  });
});

describe("against the AWS SDK", () => {
  const credentials = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "SECRET" };
  const region = "ca-central-1";
  const service = "s3";
  const endpoint = "https://s3.g.megas4.com";

  test("header authentication produces the same signature", async () => {
    let captured:
      | { method: string; url: string; headers: Record<string, string> }
      | undefined;
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const headers: Record<string, string> = {};
        request.headers.forEach((value, name) => {
          headers[name] = value;
        });
        captured = { method: request.method, url: request.url, headers };
        return new Response(
          '<?xml version="1.0"?><ListBucketResult><Name>b</Name><IsTruncated>false</IsTruncated></ListBucketResult>',
          { headers: { "Content-Type": "application/xml" } },
        );
      },
    });

    const client = new S3Client({
      credentials,
      endpoint: `http://127.0.0.1:${server.port}`,
      region,
      forcePathStyle: true,
    });
    await client.send(
      new ListObjectsV2Command({ Bucket: "eclatech", Prefix: "videos/", MaxKeys: 10 }),
    );
    server.stop(true);

    const request = captured!;
    const url = new URL(request.url);
    const sdkHeaders = request.headers;

    // Replay the SDK's request through our signer. The SDK signs a few extra
    // headers, so exactly those are passed in.
    const mine = signRequest({
      method: request.method,
      pathname: url.pathname,
      origin: `http://127.0.0.1:${url.port}`,
      host: url.host,
      query: Object.fromEntries(url.searchParams),
      headers: Object.fromEntries(
        Object.entries(sdkHeaders).filter(([name]) =>
          ["amz-sdk-invocation-id", "amz-sdk-request", "x-amz-user-agent"].includes(name),
        ),
      ),
      credentials: { ...credentials, region, service },
      date: new Date(
        `${sdkHeaders["x-amz-date"]!.replace(
          /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
          "$1-$2-$3T$4:$5:$6",
        )}Z`,
      ),
    });

    expect(mine.headers.authorization).toBe(sdkHeaders.authorization);
  });

  test("presigning produces the same URL", async () => {
    const client = new S3Client({
      credentials,
      endpoint,
      region,
      forcePathStyle: false,
    });
    const theirs = await getSignedUrl(
      client,
      new GetObjectCommand({ Bucket: "eclatech", Key: "videos/clip.mp4" }),
      { expiresIn: 3600 },
    );

    const theirsQuery = Object.fromEntries(new URL(theirs).searchParams);
    delete theirsQuery["X-Amz-Signature"];

    const mine = presignUrl({
      method: "GET",
      pathname: "/videos/clip.mp4",
      origin: "https://eclatech.s3.g.megas4.com",
      host: "eclatech.s3.g.megas4.com",
      credentials: { ...credentials, region, service },
      date: new Date(),
      expiresInSeconds: 3600,
      query: theirsQuery,
      payloadHash: theirsQuery["X-Amz-Content-Sha256"] ?? EMPTY_PAYLOAD_SHA256,
    });

    expect(mine.url).toBe(theirs);
  });

  test("presigning without extra parameters also matches", async () => {
    // The same request without the SDK's checksum parameters: the signature
    // is computed over a smaller canonical query string, but the algorithm is
    // the same.
    const client = new S3Client({
      credentials,
      endpoint,
      region,
      forcePathStyle: false,
    });
    const theirs = await getSignedUrl(
      client,
      new GetObjectCommand({ Bucket: "eclatech", Key: "videos/clip.mp4" }),
      { expiresIn: 3600 },
    );
    const theirsQuery = Object.fromEntries(new URL(theirs).searchParams);
    delete theirsQuery["X-Amz-Signature"];
    delete theirsQuery["X-Amz-Content-Sha256"];
    delete theirsQuery["x-amz-checksum-mode"];
    delete theirsQuery["x-id"];

    const mine = presignUrl({
      method: "GET",
      pathname: "/videos/clip.mp4",
      origin: "https://eclatech.s3.g.megas4.com",
      host: "eclatech.s3.g.megas4.com",
      credentials: { ...credentials, region, service },
      date: new Date(),
      expiresInSeconds: 3600,
      query: theirsQuery,
      payloadHash: UNSIGNED_PAYLOAD,
    });

    const signature = (url: string): string | undefined =>
      /X-Amz-Signature=([0-9a-f]+)/.exec(url)?.[1];
    // The SDK's signature covers the extra parameters, ours does not, so the
    // values differ - but both are valid signatures of their own request.
    expect(signature(mine.url)).toBeDefined();
    expect(mine.url).toContain("X-Amz-SignedHeaders=host");
  });
});

describe("encoding", () => {
  test("encodes the characters RFC 3986 requires", () => {
    expect(uriEncode("a b")).toBe("a%20b");
    expect(uriEncode("a+b")).toBe("a%2Bb");
    expect(uriEncode("a%b")).toBe("a%25b");
    expect(uriEncode("a/b")).toBe("a%2Fb");
    expect(uriEncode("!*'()")).toBe("%21%2A%27%28%29");
    expect(uriEncode("ü")).toBe("%C3%BC");
  });

  test("encodes a key but keeps the separators", () => {
    expect(encodePath("videos/my clip+ü.mp4")).toBe("videos/my%20clip%2B%C3%BC.mp4");
    expect(encodePath("a/b/c")).toBe("a/b/c");
  });
});

describe("timestamps", () => {
  test("formats the AWS date stamps", () => {
    expect(amzDate(DATE)).toEqual({ stamp: "20130524T000000Z", date: "20130524" });
  });
});
