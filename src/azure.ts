/**
 * Azure Blob Storage access.
 *
 * Thin wrapper over @azure/storage-blob. Every write is a "from URL" copy so
 * the bytes never travel through this machine.
 */

import {
  BlobServiceClient,
  type BlockBlobClient,
  type BlockBlobUploadOptions,
  type ContainerClient,
} from "@azure/storage-blob";
import type { AzureBlobInfo } from "./plan.ts";

export type AccessTier = "Hot" | "Cool" | "Cold" | "Archive";

/** How urgently Azure should rehydrate an archived blob. */
export type RehydratePriority = "Standard" | "High";

export interface AzureOptions {
  connectionString: string;
  container: string;
  /** Timeout for a single Azure request, in seconds. */
  timeoutInSeconds?: number;
}

/** Default per-request timeout. */
export const DEFAULT_REQUEST_TIMEOUT_SECONDS = 600;

export interface CopyMetadataOptions {
  metadata?: Record<string, string>;
  tier?: AccessTier;
  contentType?: string;
  /** Expected source ETag, sent as x-ms-source-if-match. */
  sourceIfMatch?: string;
}

export class AzureError extends Error {
  constructor(message: string, public override readonly cause?: unknown) {
    super(message);
    this.name = "AzureError";
  }
}

export class Azure {
  private readonly service: BlobServiceClient;
  private readonly containerClient: ContainerClient;

  constructor(private readonly options: AzureOptions) {
    this.service = BlobServiceClient.fromConnectionString(options.connectionString);
    this.containerClient = this.service.getContainerClient(options.container);
  }

  /** The per-request timeout in seconds. */
  private get timeout(): number {
    return this.options.timeoutInSeconds ?? DEFAULT_REQUEST_TIMEOUT_SECONDS;
  }

  /**
   * Run an Azure call with a hard timeout. The SDK does not expose
   * `timeoutInSeconds` for every operation, so we abort the request instead.
   */
  private async withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout * 1000);
    try {
      return await fn(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  get container(): string {
    return this.options.container;
  }

  /** The account name extracted from the connection string (for logging). */
  get accountName(): string {
    const match = /AccountName=([^;]+)/i.exec(this.options.connectionString);
    return match?.[1] ?? "(unknown)";
  }

  /**
   * Make sure the destination container exists. Returns true when it was
   * created by this call.
   */
  async ensureContainer(): Promise<boolean> {
    try {
      await this.containerClient.getProperties();
      return false;
    } catch (error) {
      if (!isStatus(error, 404)) {
        throw new AzureError(
          `cannot access container "${this.options.container}": ${describe(error)}`,
          error,
        );
      }
    }
    try {
      await this.containerClient.create();
      return true;
    } catch (error) {
      if (isStatus(error, 409)) {
        // Someone else created it in the meantime - that is fine.
        return false;
      }
      throw new AzureError(
        `cannot create container "${this.options.container}": ${describe(error)}`,
        error,
      );
    }
  }

  /**
   * Check whether the destination container exists.
   */
  async containerExists(): Promise<boolean> {
    try {
      await this.containerClient.getProperties();
      return true;
    } catch (error) {
      if (isStatus(error, 404)) return false;
      throw new AzureError(
        `cannot access container "${this.options.container}": ${describe(error)}`,
        error,
      );
    }
  }

  /**
   * Stream every blob in the container (optionally under a prefix).
   */
  async *listBlobs(prefix?: string): AsyncGenerator<AzureBlobInfo> {
    for await (const blob of this.containerClient.listBlobsFlat({
      includeMetadata: true,
      prefix,
    })) {
      yield {
        name: blob.name,
        size: blob.properties?.contentLength ?? 0,
        metadata: blob.metadata as Record<string, string> | undefined,
        accessTier: blob.properties?.accessTier,
      };
    }
  }

  private blobClient(name: string): BlockBlobClient {
    return this.containerClient.getBlockBlobClient(name);
  }

  /**
   * Copy a whole object with a single Put Blob From URL request.
   */
  async putBlobFromUrl(
    name: string,
    sourceUrl: string,
    expectedSize: number,
    options: CopyMetadataOptions = {},
  ): Promise<void> {
    const request: Parameters<BlockBlobClient["syncUploadFromURL"]>[1] = {
      copySourceBlobProperties: false,
    };
    if (options.metadata) request.metadata = options.metadata;
    if (options.tier) request.tier = options.tier;
    if (options.contentType) {
      request.blobHTTPHeaders = { blobContentType: options.contentType };
    }
    if (options.sourceIfMatch) {
      request.sourceConditions = { ifMatch: options.sourceIfMatch };
    }
    try {
      await this.withTimeout((signal) =>
        this.blobClient(name).syncUploadFromURL(sourceUrl, {
          ...request,
          abortSignal: signal,
        }),
      );
    } catch (error) {
      throw new AzureError(
        `Put Blob From URL failed for "${name}" (${expectedSize} bytes): ${describe(error)}`,
        error,
      );
    }
  }

  /**
   * Create an empty blob (no bytes travel through this process).
   */
  async putEmptyBlob(name: string, options: CopyMetadataOptions = {}): Promise<void> {
    const request: BlockBlobUploadOptions = {};
    if (options.metadata) request.metadata = options.metadata;
    if (options.tier) request.tier = options.tier;
    if (options.contentType) {
      request.blobHTTPHeaders = { blobContentType: options.contentType };
    }
    try {
      await this.withTimeout((signal) =>
        this.blobClient(name).upload(new Uint8Array(0), 0, { ...request, abortSignal: signal }),
      );
    } catch (error) {
      throw new AzureError(`could not create empty blob "${name}": ${describe(error)}`, error);
    }
  }

  /**
   * Stage a single block by asking Azure to pull a byte range from the source.
   */
  async stageBlockFromUrl(
    name: string,
    blockId: string,
    sourceUrl: string,
    offset: number,
    count: number,
  ): Promise<void> {
    try {
      await this.withTimeout((signal) =>
        this.blobClient(name).stageBlockFromURL(blockId, sourceUrl, offset, count, {
          abortSignal: signal,
        }),
      );
    } catch (error) {
      throw new AzureError(
        `staging block ${blockId} of "${name}" failed: ${describe(error)}`,
        error,
      );
    }
  }

  /**
   * Commit a previously staged list of blocks into a blob.
   */
  async commitBlockList(
    name: string,
    blockIds: string[],
    options: CopyMetadataOptions = {},
  ): Promise<void> {
    const request: Parameters<BlockBlobClient["commitBlockList"]>[1] = {};
    if (options.metadata) request.metadata = options.metadata;
    if (options.tier) request.tier = options.tier;
    if (options.contentType) {
      request.blobHTTPHeaders = { blobContentType: options.contentType };
    }
    try {
      await this.withTimeout((signal) =>
        this.blobClient(name).commitBlockList(blockIds, { ...request, abortSignal: signal }),
      );
    } catch (error) {
      throw new AzureError(
        `committing ${blockIds.length} blocks for "${name}" failed: ${describe(error)}`,
        error,
      );
    }
  }

  /**
   * List the block IDs that are already staged but not yet committed.
   */
  async getUncommittedBlockIds(name: string): Promise<Set<string>> {
    try {
      const response = await this.withTimeout((signal) =>
        this.blobClient(name).getBlockList("uncommitted", { abortSignal: signal }),
      );
      const ids = new Set<string>();
      for (const block of response.uncommittedBlocks ?? []) {
        ids.add(block.name);
      }
      return ids;
    } catch (error) {
      if (isStatus(error, 404)) return new Set();
      throw new AzureError(
        `cannot list uncommitted blocks for "${name}": ${describe(error)}`,
        error,
      );
    }
  }

  /**
   * Read the properties (size, metadata) of a blob.
   */
  async getProperties(name: string): Promise<AzureBlobInfo> {
    try {
      const properties = await this.withTimeout((signal) =>
        this.blobClient(name).getProperties({ abortSignal: signal }),
      );
      return {
        name,
        size: properties.contentLength ?? 0,
        metadata: properties.metadata as Record<string, string> | undefined,
        accessTier: properties.accessTier,
      };
    } catch (error) {
      throw new AzureError(`cannot read properties of "${name}": ${describe(error)}`, error);
    }
  }

  /**
   * Change the access tier of a blob.
   *
   * Moving an archived blob to an online tier starts a rehydration, which
   * takes hours; Azure keeps answering "archived" until it has finished.
   */
  async setAccessTier(
    name: string,
    tier: AccessTier,
    rehydratePriority?: RehydratePriority,
  ): Promise<void> {
    try {
      await this.withTimeout((signal) =>
        this.blobClient(name).setAccessTier(tier, {
          ...(rehydratePriority ? { rehydratePriority } : {}),
          abortSignal: signal,
        }),
      );
    } catch (error) {
      throw new AzureError(
        `cannot set the access tier of "${name}" to ${tier}: ${describe(error)}`,
        error,
      );
    }
  }

  /**
   * Replace the metadata of a blob without touching its content.
   */
  async setMetadata(name: string, metadata: Record<string, string>): Promise<void> {
    try {
      await this.withTimeout((signal) =>
        this.blobClient(name).setMetadata(metadata, { abortSignal: signal }),
      );
    } catch (error) {
      throw new AzureError(`cannot set metadata on "${name}": ${describe(error)}`, error);
    }
  }

  /**
   * Delete a blob.
   */
  async deleteBlob(name: string): Promise<void> {
    try {
      await this.withTimeout((signal) =>
        this.blobClient(name).delete({ abortSignal: signal }),
      );
    } catch (error) {
      if (isStatus(error, 404)) return;
      throw new AzureError(`cannot delete "${name}": ${describe(error)}`, error);
    }
  }
}

/**
 * True when Azure refused a request because the destination blob is in the
 * Archive tier (HTTP 409, "This operation is not permitted on an archived
 * blob."). Retrying never helps: the blob has to be rehydrated or deleted.
 */
export function isArchivedBlobError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    const candidate = current as {
      message?: unknown;
      code?: unknown;
      errorCode?: unknown;
      cause?: unknown;
    };
    if (typeof candidate.message === "string" && candidate.message.toLowerCase().includes("archived blob")) {
      return true;
    }
    if (candidate.code === "InvalidBlobTier" || candidate.errorCode === "InvalidBlobTier") {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

export function isStatus(error: unknown, status: number): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { statusCode?: number; code?: number };
  if (typeof candidate.statusCode === "number") return candidate.statusCode === status;
  if (typeof candidate.code === "number") return candidate.code === status;
  return false;
}

export function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
