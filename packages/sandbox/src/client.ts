import { type Credentials, ManagementClient } from "@basetenlabs/client";
import type {
  ForkSandboxRequest as ApiForkSandboxRequest,
  ApiClient as ManagementApiClient,
} from "@basetenlabs/client/managementapi";
import { authenticatedFetch, type SandboxTokenProvider, TokenSource } from "./auth";
import type { CallOptions, SandboxRetryOptions } from "./common";
import { toSandboxApiError } from "./errors";
import { ImageClient } from "./images/images";
import {
  type SandboxEnvValue,
  type SandboxFileSystemOptions,
  type SandboxInfo,
  type SandboxLifecycle,
  type SandboxNetwork,
  sandboxNetworkToApi,
  type SandboxPort,
  sandboxEnvsToApi,
  sandboxFileSystemToApi,
  sandboxInfoFromApi,
  sandboxLifecycleToApi,
  sandboxPortsToApi,
  type SandboxStatus,
  type SandboxVolumeMount,
  sandboxVolumesToApi,
} from "./info";
import { Sandbox, type SandboxOptions } from "./sandbox/sandbox";
import { SnapshotClient } from "./snapshots";
import { Transport } from "./transport";
import { VolumeClient } from "./volumes";

/** Options for {@link SandboxClient}. */
export interface SandboxClientOptions {
  /**
   * API key for authentication. Exactly one of apiKey, {@link credentials},
   * and {@link tokenProvider} is required. Empty counts as unset beside
   * either of the others; alone, it is the advanced opt-out from sending
   * Authorization.
   */
  apiKey?: string;

  /**
   * Supplies short-lived access tokens instead of an API key, for example
   * `WorkloadIdentityCredentials` from `@basetenlabs/client`. Sandbox tokens
   * are requested with them. The credentials get their access tokens through
   * their own `fetch` and `baseUrlOverride`, not this client's.
   */
  credentials?: Credentials;

  /**
   * Returns the bearer token for each request, instead of one requested with
   * an API key or credentials.
   */
  tokenProvider?: SandboxTokenProvider;

  /**
   * Team to act in. Unset uses the caller's only team, and is an error for
   * callers in more than one team.
   */
  teamId?: string;

  /** Explicit base URL override for the management API, or undefined to use the default. */
  baseUrlOverride?: string;

  /**
   * Custom fetch implementation. Defaults to defaultFetch, which does not
   * follow redirects. A custom fetch should also not follow redirects.
   */
  fetch?: typeof fetch;

  /** Additional headers to send on every request. */
  headers?: Record<string, string>;

  /**
   * Whether to send requests on Node through the optional undici package.
   *
   * With undici, requests use HTTP/2 with flow control windows sized for
   * large downloads. Without it, they use Node's own fetch: HTTP/1.1 before
   * Node 26, and from Node 26 on, HTTP/2 with small windows that slow large
   * downloads. Supported undici versions are 7.19.0 and newer 7.x, plus 8.x on
   * Node 26 and newer. Other versions count as not installed.
   *
   * With undici on Linux, sandbox hostnames are also resolved with
   * node:dns's `Resolver`, unless {@link nodeUndiciDefaultHostResolve} is
   * set. See there.
   *
   * When unset, undici is used if a supported version is installed and the
   * app has not set its own global dispatcher, such as a proxy. A plain undici
   * `Agent` set as the global dispatcher cannot be told apart from the one
   * undici installs itself, so an app that customizes one should pass `false`
   * or its own `fetch` to keep it in charge. The app's own fetch is left
   * unchanged. `true` requires undici and fails requests with an
   * error saying why it cannot be used. `false` never loads it. Has no effect
   * outside Node, or when `fetch` is supplied.
   */
  nodeUndici?: boolean;

  /**
   * Whether the undici `Agent` from {@link nodeUndici} resolves every hostname
   * with Node's default `dns.lookup`.
   *
   * When unset or `false`, on Linux, the hostnames of sandboxes this client
   * returns are resolved with node:dns's `Resolver`, which sends its A and
   * AAAA queries without Node's thread pool. `dns.lookup` runs on that pool,
   * 4 threads by default, so working with many sandboxes at once would
   * otherwise queue their lookups 4 at a time. Answers are not cached. Other
   * hostnames, other platforms, and sandbox hostnames the `Resolver` cannot
   * answer use `dns.lookup`. Sandbox hostnames resolved this way skip
   * `/etc/hosts` and nsswitch.
   *
   * `true` uses `dns.lookup` for every hostname. Has no effect when undici is
   * not used.
   */
  nodeUndiciDefaultHostResolve?: boolean;

  /** Retry budgets for transient failures. */
  retries?: SandboxRetryOptions;
}

/** Request for {@link SandboxClient.create}. */
export interface SandboxCreateRequest {
  /** Unique name of the sandbox. Assigned by the server when unset. */
  name?: string;

  /**
   * When true, return the existing live sandbox with this name, or recreate
   * it if it is failed, terminated, or being deleted. Requires `name`.
   * Existing configuration is preserved.
   */
  createIfNotExists?: boolean;

  /** Image reference including its tag. Defaults to `baseten/base-image:latest`. */
  image?: string;

  /**
   * Memory in megabytes. Defaults to 4096, or to 8192 per vCPU when only
   * `cpu` is set. When `cpu` is unset, it also sets the CPU allocation.
   */
  memory?: number;

  /** Number of vCPUs, from 1 to 32. Unset derives the CPU allocation from `memory`. */
  cpu?: number;

  /** Region to run in. Unset uses the default sandbox region. */
  region?: string;

  /** Environment variables, by name. */
  envs?: Record<string, SandboxEnvValue>;

  labels?: Record<string, string>;

  /** Caller-owned identifier for external lookups. */
  externalId?: string;

  /** When the sandbox is deleted automatically. */
  lifecycle?: SandboxLifecycle;

  ports?: SandboxPort[];

  /** Filesystem configuration, which cannot be changed after creation. */
  filesystem?: SandboxFileSystemOptions;

  /**
   * Persistent volumes to mount, each in the sandbox's region and not mounted
   * elsewhere. At most one is currently supported. They cannot be changed
   * after creation.
   */
  volumes?: SandboxVolumeMount[];

  /** Firewall and egress proxy, which cannot be changed after creation. */
  network?: SandboxNetwork;

  callOptions?: CallOptions;
}

/** Fields of {@link SandboxForkRequest} for either source. */
export interface SandboxForkRequestBase {
  /**
   * Unique name of the new sandbox. Names of failed or terminated sandboxes
   * can be reused; an active sandbox reserves its name.
   */
  name: string;

  /**
   * Environment variables added on top of the source's, by name. A variable
   * the source already has takes this value; every other one is kept.
   */
  envs?: Record<string, SandboxEnvValue>;

  /** Labels of the new sandbox. The source's labels are not copied. */
  labels?: Record<string, string>;

  /**
   * When the new sandbox is deleted automatically, replacing the source's.
   * Unset keeps the source sandbox's lifecycle, or for a snapshot, its
   * sandbox's lifecycle while that sandbox exists and the default otherwise.
   */
  lifecycle?: SandboxLifecycle;
  callOptions?: CallOptions;
}

// Each variant sets the other source to never, so TypeScript rejects a
// request with both. Those fields are hidden from the docs.
/**
 * Request for {@link SandboxClient.fork}, with exactly one source:
 *
 * - {@link SandboxForkSandboxRequest}: the current state of a running sandbox
 * - {@link SandboxForkSnapshotRequest}: the state a snapshot holds
 */
export type SandboxForkRequest = SandboxForkSandboxRequest | SandboxForkSnapshotRequest;

/** {@link SandboxForkRequest} that copies the current state of a running sandbox. */
export interface SandboxForkSandboxRequest extends SandboxForkRequestBase {
  /**
   * Name of the running sandbox to copy. It keeps running unchanged. It must
   * not mount a persistent volume, which stays attached to it.
   */
  sourceName: string;

  /** @hidden */
  snapshotId?: never;
}

/** {@link SandboxForkRequest} that starts from a snapshot. */
export interface SandboxForkSnapshotRequest extends SandboxForkRequestBase {
  /**
   * Identifier of a `READY` snapshot. Several sandboxes can be forked from
   * one snapshot at the same time.
   */
  snapshotId: string;

  /** @hidden */
  sourceName?: never;
}

/** A newly created sandbox, with its record as of creation. */
export class SandboxCreateResult extends Sandbox {
  /** The sandbox as reported when creation returned. */
  readonly info: SandboxInfo;

  /** @internal Returned by {@link SandboxClient.create} and {@link SandboxClient.fork}. */
  constructor(options: SandboxOptions, info: SandboxInfo) {
    super(options);
    this.info = info;
  }
}

/** Request for {@link SandboxClient.getInfo}. */
export interface SandboxGetInfoRequest {
  name: string;
  callOptions?: CallOptions;
}

/**
 * Request for {@link SandboxClient.get}, by name, or from a record already
 * in hand, which needs no call.
 */
export type SandboxGetRequest =
  | { name: string; callOptions?: CallOptions }
  | { info: SandboxInfo; callOptions?: CallOptions };

/** Options for {@link SandboxClient.sandboxFromUrl}. */
export interface SandboxFromUrlOptions {
  /** Base URL of the sandbox's execution API, as reported in `SandboxInfo.url`. */
  url: string;
}

/** Request for {@link SandboxClient.list}. */
export interface SandboxListRequest {
  /** Searches sandbox names and labels. */
  query?: string;

  /** Only sandboxes with one of these statuses. Cannot be combined with `externalId`. */
  statuses?: SandboxStatus[];

  /** Only the sandbox with this external identifier. Cannot be combined with `statuses`. */
  externalId?: string;

  /** How many sandboxes to fetch per underlying request. */
  pageSize?: number;
  callOptions?: CallOptions;
}

/**
 * Request for {@link SandboxClient.update}. Unset fields stay unchanged, and
 * set ones replace their previous values, including every entry of `envs`,
 * `labels`, `ports`, and `lifecycle.expirationPolicies`. Other `lifecycle`
 * fields change only when set. At least one field must be set. Memory, CPU,
 * and filesystem cannot be changed after creation.
 */
export interface SandboxUpdateRequest {
  name: string;

  /** When the sandbox is deleted automatically. */
  lifecycle?: SandboxLifecycle;

  /** Environment variables, by name. */
  envs?: Record<string, SandboxEnvValue>;

  /** Caller-owned identifier for external lookups. */
  externalId?: string;

  labels?: Record<string, string>;
  callOptions?: CallOptions;
}

/** Request for {@link SandboxClient.delete}. */
export interface SandboxDeleteRequest {
  name: string;
  callOptions?: CallOptions;
}

/** Request for {@link SandboxClient.archive}. */
export interface SandboxArchiveRequest {
  name: string;
  callOptions?: CallOptions;
}

/** Request for {@link SandboxClient.unarchive}. */
export interface SandboxUnarchiveRequest {
  name: string;
  callOptions?: CallOptions;
}

/**
 * Client for Baseten sandboxes: creating, finding, and deleting sandboxes,
 * and getting a {@link Sandbox} to work in one.
 *
 * On Node, HTTP/2 is strongly recommended. See
 * {@link SandboxClientOptions.nodeUndici} for how the client uses it.
 */
export class SandboxClient {
  readonly #options: SandboxClientOptions;
  #transport: Transport;
  #tokens: TokenSource;
  #fetchWithAuth!: typeof fetch;
  #unsignaledApi!: ManagementApiClient;
  #images: ImageClient | undefined;
  #volumes: VolumeClient | undefined;
  #snapshots: SnapshotClient | undefined;

  constructor(options: SandboxClientOptions) {
    this.#options = { ...options };
    this.#transport = new Transport({
      fetch: options.fetch,
      nodeUndici: options.nodeUndici,
      nodeUndiciDefaultHostResolve: options.nodeUndiciDefaultHostResolve,
    });
    this.#tokens = this.#newTokens();
    this.#authenticate();
  }

  /** The options this client was constructed with. */
  get options(): SandboxClientOptions {
    return this.#options;
  }

  /**
   * The generated management API client, authenticated for sandboxes, for
   * operations this SDK does not wrap.
   *
   * The generated API surface is not covered by stability guarantees and may
   * change between versions.
   */
  get rawApi(): ManagementApiClient {
    return this.#unsignaledApi;
  }

  /** Images that sandboxes are created from. */
  get images(): ImageClient {
    this.#images ??= new ImageClient({
      api: (signal) => this.#api(signal),
      teamId: this.#options.teamId,
      // Read on each call, since withOptions may swap the transport.
      fetch: (input, init) => this.#transport.fetch(input, init),
    });
    return this.#images;
  }

  /** Persistent volumes that sandboxes mount. */
  get volumes(): VolumeClient {
    this.#volumes ??= new VolumeClient({
      api: (signal) => this.#api(signal),
      teamId: this.#options.teamId,
    });
    return this.#volumes;
  }

  /** Snapshots of sandboxes in the team, whichever sandbox they were taken from. */
  get snapshots(): SnapshotClient {
    this.#snapshots ??= new SnapshotClient({
      api: (signal) => this.#api(signal),
      teamId: this.#options.teamId,
    });
    return this.#snapshots;
  }

  /**
   * Returns a client with the given options in place of this one's. It
   * shares this client's connections and cached token wherever the changed
   * options allow.
   */
  withOptions(options: Partial<SandboxClientOptions>): SandboxClient {
    const clone = new SandboxClient({ ...this.#options, ...options });
    clone.#shareFrom(this);
    return clone;
  }

  /** Creates a sandbox. */
  async create(request: SandboxCreateRequest = {}): Promise<SandboxCreateResult> {
    const signal = request.callOptions?.signal;
    const sandbox = await callControlPlane(() =>
      this.#api(signal).createSandbox({
        params: { team_id: this.#options.teamId },
        request: {
          name: request.name,
          create_if_not_exists: request.createIfNotExists,
          image: request.image,
          memory: request.memory,
          cpu: request.cpu,
          region: request.region,
          envs: request.envs === undefined ? undefined : sandboxEnvsToApi(request.envs),
          labels: request.labels,
          external_id: request.externalId,
          lifecycle:
            request.lifecycle === undefined ? undefined : sandboxLifecycleToApi(request.lifecycle),
          ports: request.ports === undefined ? undefined : sandboxPortsToApi(request.ports),
          filesystem:
            request.filesystem === undefined
              ? undefined
              : sandboxFileSystemToApi(request.filesystem),
          volumes: request.volumes === undefined ? undefined : sandboxVolumesToApi(request.volumes),
          network: request.network === undefined ? undefined : sandboxNetworkToApi(request.network),
        },
      }),
    );
    const info = sandboxInfoFromApi(sandbox);
    return new SandboxCreateResult(this.#sandboxOptionsFromInfo(info), info);
  }

  /**
   * Creates a sandbox from the current state of a running sandbox, or from a
   * snapshot, with its memory and filesystem. The new sandbox runs the
   * image, memory, CPU, region, and ports of the source, or of the
   * snapshot's sandbox. Check its status before using it.
   */
  async fork(request: SandboxForkRequest): Promise<SandboxCreateResult> {
    const sources = (["sourceName", "snapshotId"] as const).filter(
      (key) => request[key] !== undefined,
    );
    if (sources.length !== 1) {
      throw new TypeError(
        `a fork needs exactly one of sourceName or snapshotId, got ${sources.length === 0 ? "none" : sources.join(", ")}`,
      );
    }
    const signal = request.callOptions?.signal;
    const params = { team_id: this.#options.teamId };
    const body: ApiForkSandboxRequest = {
      name: request.name,
      envs: request.envs === undefined ? undefined : sandboxEnvsToApi(request.envs),
      labels: request.labels,
      lifecycle:
        request.lifecycle === undefined ? undefined : sandboxLifecycleToApi(request.lifecycle),
    };
    const { sourceName, snapshotId } = request;
    const sandbox = await callControlPlane(() =>
      sourceName !== undefined
        ? this.#api(signal).forkSandbox({ sandbox_name: sourceName, params, request: body })
        : this.#api(signal).forkSandboxSnapshot({
            snapshot_id: snapshotId!,
            params,
            request: body,
          }),
    );
    const info = sandboxInfoFromApi(sandbox);
    return new SandboxCreateResult(this.#sandboxOptionsFromInfo(info), info);
  }

  /** Gets a sandbox's current record. */
  async getInfo(request: SandboxGetInfoRequest): Promise<SandboxInfo> {
    const signal = request.callOptions?.signal;
    const sandbox = await callControlPlane(() =>
      this.#api(signal).getSandbox({
        sandbox_name: request.name,
        params: { team_id: this.#options.teamId },
      }),
    );
    return sandboxInfoFromApi(sandbox);
  }

  /**
   * Gets a {@link Sandbox} to work in. Fetches the sandbox's record when
   * given a name, and makes no call when given the record.
   */
  async get(request: SandboxGetRequest): Promise<Sandbox> {
    const info =
      "info" in request
        ? request.info
        : await this.getInfo({ name: request.name, callOptions: request.callOptions });
    return new Sandbox(this.#sandboxOptionsFromInfo(info));
  }

  /**
   * Gets a {@link Sandbox} for a sandbox's execution API URL, making no call.
   * Its {@link Sandbox.name} is empty.
   */
  sandboxFromUrl(options: SandboxFromUrlOptions): Sandbox {
    return new Sandbox(this.#sandboxOptions("", options.url));
  }

  /** Lists sandboxes, fetching further pages as iteration reaches them. */
  async *list(request: SandboxListRequest = {}): AsyncGenerator<SandboxInfo, void, undefined> {
    const signal = request.callOptions?.signal;
    const sandboxes = paginate("sandbox list", (cursor) =>
      this.#api(signal).listSandboxes({
        params: {
          team_id: this.#options.teamId,
          cursor,
          limit: request.pageSize,
          q: request.query,
          status: request.statuses,
          external_id: request.externalId,
        },
      }),
    );
    for await (const sandbox of sandboxes) yield sandboxInfoFromApi(sandbox);
  }

  /** Updates a sandbox's configuration, returning its record after the change. */
  async update(request: SandboxUpdateRequest): Promise<SandboxInfo> {
    const signal = request.callOptions?.signal;
    const sandbox = await callControlPlane(() =>
      this.#api(signal).updateSandbox({
        sandbox_name: request.name,
        params: { team_id: this.#options.teamId },
        request: {
          lifecycle:
            request.lifecycle === undefined ? undefined : sandboxLifecycleToApi(request.lifecycle),
          envs: request.envs === undefined ? undefined : sandboxEnvsToApi(request.envs),
          external_id: request.externalId,
          labels: request.labels,
        },
      }),
    );
    return sandboxInfoFromApi(sandbox);
  }

  /**
   * Deletes a sandbox. Deletion continues after this returns, so the
   * returned record usually shows it as still deleting.
   */
  async delete(request: SandboxDeleteRequest): Promise<SandboxInfo> {
    const signal = request.callOptions?.signal;
    const sandbox = await callControlPlane(() =>
      this.#api(signal).deleteSandbox({
        sandbox_name: request.name,
        params: { team_id: this.#options.teamId },
      }),
    );
    return sandboxInfoFromApi(sandbox);
  }

  /**
   * Archives a running sandbox: saves its filesystem and shuts it down,
   * keeping its record and name. The archive holds the filesystem only, not
   * memory or running processes, and files under `/tmp` are not kept.
   * Archiving continues after this returns, so
   * the returned record shows it as ARCHIVING; check its status until it is
   * ARCHIVED.
   */
  async archive(request: SandboxArchiveRequest): Promise<SandboxInfo> {
    const signal = request.callOptions?.signal;
    const sandbox = await callControlPlane(() =>
      this.#api(signal).archiveSandbox({
        sandbox_name: request.name,
        params: { team_id: this.#options.teamId },
      }),
    );
    return sandboxInfoFromApi(sandbox);
  }

  /**
   * Brings an archived sandbox back with its filesystem, under the same name.
   * The returned record shows it as UNARCHIVING; check its status until it is
   * DEPLOYED with this client, whose key can write sandboxes: reading it is
   * what moves it along.
   */
  async unarchive(request: SandboxUnarchiveRequest): Promise<SandboxInfo> {
    const signal = request.callOptions?.signal;
    const sandbox = await callControlPlane(() =>
      this.#api(signal).unarchiveSandbox({
        sandbox_name: request.name,
        params: { team_id: this.#options.teamId },
      }),
    );
    return sandboxInfoFromApi(sandbox);
  }

  #api(signal: AbortSignal | undefined): ManagementApiClient {
    if (signal === undefined) return this.#unsignaledApi;
    const fetchWithAuth = this.#fetchWithAuth;
    return this.#newApi((input, init) => fetchWithAuth(input, { ...init, signal }));
  }

  #newApi(fetchForCall: typeof fetch): ManagementApiClient {
    // An empty API key leaves Authorization to the given fetch.
    return new ManagementClient({
      apiKey: "",
      baseUrlOverride: this.#options.baseUrlOverride,
      fetch: fetchForCall,
      headers: this.#options.headers,
    }).api;
  }

  #newTokens(): TokenSource {
    return new TokenSource({
      apiKey: this.#options.apiKey,
      credentials: this.#options.credentials,
      tokenProvider: this.#options.tokenProvider,
      managementBaseUrlOverride: this.#options.baseUrlOverride,
      fetch: this.#transport.fetch,
      headers: this.#options.headers,
    });
  }

  #authenticate(): void {
    this.#fetchWithAuth = authenticatedFetch(this.#transport.fetch, this.#tokens);
    this.#unsignaledApi = this.#newApi(this.#fetchWithAuth);
  }

  // Adopts another client's connections and cached token where this client's
  // options would produce the same ones.
  #shareFrom(other: SandboxClient): void {
    const mine = this.#options;
    const theirs = other.#options;
    if (
      mine.fetch === theirs.fetch &&
      mine.nodeUndici === theirs.nodeUndici &&
      mine.nodeUndiciDefaultHostResolve === theirs.nodeUndiciDefaultHostResolve
    ) {
      this.#transport = other.#transport;
    }
    // The token is minted through the transport and with the headers, so a
    // clone changing either mints its own.
    if (
      mine.apiKey === theirs.apiKey &&
      mine.credentials === theirs.credentials &&
      mine.tokenProvider === theirs.tokenProvider &&
      mine.baseUrlOverride === theirs.baseUrlOverride &&
      mine.headers === theirs.headers &&
      this.#transport === other.#transport
    ) {
      this.#tokens = other.#tokens;
    } else {
      this.#tokens = this.#newTokens();
    }
    this.#authenticate();
  }

  #sandboxOptionsFromInfo(info: SandboxInfo): SandboxOptions {
    if (info.url === undefined) {
      throw new Error(`sandbox ${info.name} has no URL yet`);
    }
    return this.#sandboxOptions(info.name, info.url);
  }

  #sandboxOptions(name: string, url: string): SandboxOptions {
    this.#transport.addSandboxUrl(url);
    return {
      name,
      url,
      fetchWithAuth: this.#fetchWithAuth,
      headers: this.#options.headers,
      retries: this.#options.retries,
      managementApi: (signal) => this.#api(signal),
      teamId: this.#options.teamId,
    };
  }
}

/** @internal Runs a call to the control plane, converting its errors. */
export async function callControlPlane<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    throw toSandboxApiError(err, "control");
  }
}

/**
 * @internal Yields every item of a cursor-paginated control plane listing,
 * fetching each page as iteration reaches it. `what` names the listing in
 * errors.
 */
export async function* paginate<T>(
  what: string,
  fetchPage: (
    cursor: string | undefined,
  ) => Promise<{ items: T[]; pagination: { has_more: boolean; cursor?: string } }>,
): AsyncGenerator<T, void, undefined> {
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await callControlPlane(() => fetchPage(cursor));
    yield* page.items;
    cursor = page.pagination.has_more ? page.pagination.cursor : undefined;
    // A server repeating a cursor would otherwise page forever.
    if (cursor !== undefined) {
      if (seenCursors.has(cursor)) throw new Error(`${what} returned a repeated cursor`);
      seenCursors.add(cursor);
    }
  } while (cursor !== undefined);
}
