import type { CallOptions } from "./common";
import {
  ApiClient,
  type Drive as ApiDrive,
  type DriveStatus as ApiDriveStatus,
} from "./managementapi";
import { TokenCache, withBearer } from "./tokenauth";

/**
 * Status of a drive. Other values may be added, so do not treat this list as
 * exhaustive.
 */
export type DriveStatus = "DEPLOYING" | "DEPLOYED" | "FAILED" | "DELETING" | (string & {});

/** A drive's record. */
export interface DriveInfo {
  /** Unique name of the drive in its team. */
  name: string;

  /** Region of the drive. Only sandboxes in the same region can mount it. */
  region: string;
  status: DriveStatus;

  /** Key-value pairs for organizing and filtering. */
  labels?: Record<string, string>;
  createdAt?: Date;
  updatedAt?: Date;

  /** Who created the drive. */
  createdBy?: string;

  /** Who last updated the drive. */
  updatedBy?: string;
}

/** Request for {@link DriveClient.create}. Unset fields use the server's defaults. */
export interface DriveCreateRequest {
  /**
   * Team to create the drive in. Unset uses the caller's only team, and is an
   * error for callers in more than one team.
   */
  teamId?: string;

  /** Unique name of the drive in its team. The server assigns one when unset. */
  name?: string;

  /**
   * Region of the drive. Defaults to the default sandbox region. Only
   * sandboxes in the same region can mount it.
   */
  region?: string;

  /** Key-value pairs for organizing and filtering. */
  labels?: Record<string, string>;
  callOptions?: CallOptions;
}

/** Request for {@link DriveClient.getInfo}. */
export interface DriveGetInfoRequest {
  /**
   * Team the drive is in. Unset uses the caller's only team, and is an error
   * for callers in more than one team.
   */
  teamId?: string;
  name: string;
  callOptions?: CallOptions;
}

/** Request for {@link DriveClient.list}. */
export interface DriveListRequest {
  /**
   * Team to list drives in. Unset uses the caller's only team, and is an
   * error for callers in more than one team.
   */
  teamId?: string;

  /** Searches drive names. */
  query?: string;

  /** Only drives with one of these statuses. */
  statuses?: DriveStatus[];

  /** How many drives to fetch per underlying request. */
  pageSize?: number;
  callOptions?: CallOptions;
}

/** Request for {@link DriveClient.update}. */
export interface DriveUpdateRequest {
  /**
   * Team the drive is in. Unset uses the caller's only team, and is an error
   * for callers in more than one team.
   */
  teamId?: string;
  name: string;

  /** Labels replacing all current ones, including when empty. */
  labels: Record<string, string>;
  callOptions?: CallOptions;
}

/** Request for {@link DriveClient.delete}. */
export interface DriveDeleteRequest {
  /**
   * Team the drive is in. Unset uses the caller's only team, and is an error
   * for callers in more than one team.
   */
  teamId?: string;
  name: string;
  callOptions?: CallOptions;
}

/**
 * Works with drives: shared storage that outlives sandboxes and that many
 * sandboxes can mount at once. Mount one in a running sandbox with the
 * sandbox package. Get it from {@link ManagementClient.drives}.
 *
 * Drives are in pre-release and may change.
 */
export class DriveClient {
  readonly #baseUrl: string;
  readonly #headers: Record<string, string>;
  readonly #fetch: typeof fetch;

  /** @internal Obtained from {@link ManagementClient.drives}. */
  constructor(options: { baseUrl: string; headers: Record<string, string>; fetch: typeof fetch }) {
    this.#baseUrl = options.baseUrl;
    this.#headers = options.headers;
    this.#fetch = driveTokenFetch(options);
  }

  /** Creates a drive. */
  async create(request: DriveCreateRequest = {}): Promise<DriveInfo> {
    const drive = await this.#api(request.callOptions?.signal).createDrive({
      params: { team_id: request.teamId },
      request: { name: request.name, region: request.region, labels: request.labels },
    });
    return driveInfoFromApi(drive);
  }

  /** Gets a drive's record. */
  async getInfo(request: DriveGetInfoRequest): Promise<DriveInfo> {
    const drive = await this.#api(request.callOptions?.signal).getDrive({
      drive_name: request.name,
      params: { team_id: request.teamId },
    });
    return driveInfoFromApi(drive);
  }

  /** Lists drive records, newest first, fetching further pages as iteration reaches them. */
  async *list(request: DriveListRequest = {}): AsyncGenerator<DriveInfo, void, undefined> {
    const api = this.#api(request.callOptions?.signal);
    // A server repeating a cursor would otherwise page forever.
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await api.listDrives({
        params: {
          team_id: request.teamId,
          q: request.query,
          // The generated type lists only the known statuses; others pass through.
          status: request.statuses as ApiDriveStatus[] | undefined,
          limit: request.pageSize,
          cursor,
        },
      });
      for (const drive of page.items) yield driveInfoFromApi(drive);
      cursor = page.pagination.has_more ? page.pagination.cursor : undefined;
      if (cursor !== undefined) {
        if (seenCursors.has(cursor)) throw new Error("drive list returned a repeated cursor");
        seenCursors.add(cursor);
      }
    } while (cursor !== undefined);
  }

  /** Replaces a drive's labels. */
  async update(request: DriveUpdateRequest): Promise<DriveInfo> {
    const drive = await this.#api(request.callOptions?.signal).updateDrive({
      drive_name: request.name,
      params: { team_id: request.teamId },
      request: { labels: request.labels },
    });
    return driveInfoFromApi(drive);
  }

  /**
   * Deletes a drive and its data. Deletion finishes in the background, and the
   * returned record has status DELETING.
   */
  async delete(request: DriveDeleteRequest): Promise<DriveInfo> {
    const drive = await this.#api(request.callOptions?.signal).deleteDrive({
      drive_name: request.name,
      params: { team_id: request.teamId },
    });
    return driveInfoFromApi(drive);
  }

  #api(signal: AbortSignal | undefined): ApiClient {
    const driveFetch = this.#fetch;
    return new ApiClient({
      baseUrl: this.#baseUrl,
      headers: this.#headers,
      fetch:
        signal === undefined ? driveFetch : (input, init) => driveFetch(input, { ...init, signal }),
    });
  }
}

function driveInfoFromApi(drive: ApiDrive): DriveInfo {
  return {
    name: drive.name,
    region: drive.region,
    status: drive.status,
    labels: drive.labels,
    createdAt: drive.created_at === undefined ? undefined : new Date(drive.created_at),
    updatedAt: drive.updated_at === undefined ? undefined : new Date(drive.updated_at),
    createdBy: drive.created_by,
    updatedBy: drive.updated_by,
  };
}

// The drive routes do not accept API keys directly, so their requests carry a
// token minted through the management API. This mirrors the token source in
// the sandbox package; keep the two in sync.
//
// TODO: Mint with a drive scope once the token endpoint has one.

// Refresh this long before the token's stated expiry, to allow for clock skew
// between this machine and the server, and for time spent in flight. Capped at
// half the token's lifetime.
const DRIVE_TOKEN_EXPIRY_LEEWAY_MS = 60_000;

// A few retries cover a new token being invalidated in the same event as the
// old one. Past that, the rejection is returned, since tokens that keep getting
// rejected point at something a new token cannot fix.
const DRIVE_TOKEN_INVALIDATION_MAX_RETRIES = 2;

// Revocation rejects every token issued before a cutoff, the time of the
// revoking event rounded up to the next whole second. A token minted right
// after the event can fall before the cutoff and be rejected too, so after the
// first resend, each one waits this long to be minted past it.
const DRIVE_TOKEN_REVOKED_RETRY_DELAY_MS = 1000;

// Bounds one token exchange, which no caller's signal reaches, so a stalled
// exchange cannot stay cached for every later caller to wait on.
const DRIVE_TOKEN_MINT_TIMEOUT_MS = 30_000;

/**
 * Wraps the management fetch to send every request with a minted token, and
 * to send it again with a new one when the server rejects the token as
 * revoked.
 */
function driveTokenFetch(options: {
  baseUrl: string;
  headers: Record<string, string>;
  fetch: typeof fetch;
}): typeof fetch {
  const base = options.fetch;
  const cache = new TokenCache({
    mint: async (signal) => {
      // The signal goes in above the management fetch, so it also stops a
      // wait for credentials' access token.
      const api = new ApiClient({
        baseUrl: options.baseUrl,
        headers: options.headers,
        fetch: (input, init) => base(input, { ...init, signal }),
      });
      const minted = await api.postToken({ request: { scopes: ["sandboxes"] } });
      return { value: minted.token, expiresAtMs: Date.parse(minted.expires_at) };
    },
    refreshLeewayMs: DRIVE_TOKEN_EXPIRY_LEEWAY_MS,
    mintTimeoutMs: DRIVE_TOKEN_MINT_TIMEOUT_MS,
    mintName: "drive token exchange",
  });
  return async (input, init) => {
    const signal = init?.signal ?? undefined;
    // A stream body can be read only once, so a request carrying one is never
    // sent again.
    const replayable =
      !(init?.body instanceof ReadableStream) && !(input instanceof Request && input.body !== null);
    for (let retry = 0; ; retry++) {
      const token = (await cache.token(signal)).value;
      // Replaces the API key the management headers carry.
      const response = await base(input, withBearer(input, init, token));
      if (!isDriveTokenRevoked(response)) return response;
      // Dropped even when the request is not sent again, so later requests do
      // not reuse it.
      cache.invalidate(token);
      if (!replayable || retry >= DRIVE_TOKEN_INVALIDATION_MAX_RETRIES) return response;
      await response.body?.cancel();
      if (retry > 0) await sleep(DRIVE_TOKEN_REVOKED_RETRY_DELAY_MS, signal);
    }
  };
}

/**
 * Reports whether the server rejected a request's token as revoked, which it
 * can do before the token's stated expiry, for example after a role change.
 * The request was rejected before any work was done, so sending it again with
 * a new token is safe even when it has side effects.
 */
function isDriveTokenRevoked(response: Response): boolean {
  return response.status === 401 && response.headers.get("x-blaxel-error-code") === "TOKEN_REVOKED";
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
