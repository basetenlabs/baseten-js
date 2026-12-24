import { SandboxClient as SandboxApiClientOwner } from "@basetenlabs/client";
import type { ApiClient as ManagementApiClient } from "@basetenlabs/client/managementapi";
import type { ApiClient as SandboxApiClient } from "@basetenlabs/client/sandboxapi";
import type { SandboxRetryOptions } from "../common";
import { resolveRetryOptions } from "../retry";
import { type SandboxContext, type SandboxManagementContext, sandboxRequester } from "./context";
import { SandboxDrives } from "./drives";
import { SandboxFileSystem } from "./fs";
import { SandboxPreviews } from "./previews";
import { SandboxProcess } from "./process";
import { SandboxSchedules } from "./schedules";
import { SandboxSnapshots } from "./snapshots";

/** @internal What a {@link SandboxClient} builds a {@link Sandbox} from. */
export interface SandboxOptions {
  /** Empty for a sandbox from {@link SandboxClient.sandboxFromUrl}. */
  name: string;
  url: string;

  /** The client's fetch, which authenticates each request. */
  fetchWithAuth: typeof fetch;
  headers: Record<string, string> | undefined;
  retries: SandboxRetryOptions | undefined;

  /** The client's generated management client, sending the given signal on every request. */
  managementApi(signal: AbortSignal | undefined): ManagementApiClient;
  teamId: string | undefined;
}

/**
 * One sandbox, reached directly at its own URL.
 *
 * Get one from {@link SandboxClient.create}, {@link SandboxClient.get}, or
 * {@link SandboxClient.sandboxFromUrl}.
 */
export class Sandbox {
  readonly #name: string;
  readonly #url: string;
  readonly #context: SandboxContext;
  readonly #management: SandboxManagementContext;
  #fs?: SandboxFileSystem;
  #process?: SandboxProcess;
  #previews?: SandboxPreviews;
  #drives?: SandboxDrives;
  #snapshots?: SandboxSnapshots;
  #schedules?: SandboxSchedules;

  /** @internal Built by {@link SandboxClient}. */
  constructor(options: SandboxOptions) {
    this.#name = options.name;
    this.#url = options.url;
    this.#management = {
      sandboxName: options.name,
      api: options.managementApi,
      teamId: options.teamId,
    };
    const { fetchWithAuth, headers } = options;
    const baseUrl = options.url.replace(/\/+$/, "");
    // An empty token leaves Authorization to fetchWithAuth.
    const newApi = (fetchForCall: typeof fetch) =>
      new SandboxApiClientOwner({ token: "", baseUrl, fetch: fetchForCall, headers }).api;
    const unsignaledApi = newApi(fetchWithAuth);
    this.#context = {
      api(signal) {
        if (signal === undefined) return unsignaledApi;
        return newApi((input, init) => fetchWithAuth(input, { ...init, signal }));
      },
      request: sandboxRequester(baseUrl, fetchWithAuth, headers),
      retries: resolveRetryOptions(options.retries),
    };
  }

  /**
   * Name of the sandbox. Empty for a sandbox from
   * {@link SandboxClient.sandboxFromUrl}.
   */
  get name(): string {
    return this.#name;
  }

  /** Base URL of the sandbox's execution API. */
  get url(): string {
    return this.#url;
  }

  /**
   * The generated client for this sandbox's execution API, for operations
   * this SDK does not wrap.
   *
   * The generated API surface is not covered by stability guarantees and may
   * change between versions.
   */
  get rawApi(): SandboxApiClient {
    return this.#context.api(undefined);
  }

  /** Files and directories in the sandbox. */
  get fs(): SandboxFileSystem {
    return (this.#fs ??= new SandboxFileSystem(this.#context));
  }

  /** Processes in the sandbox. */
  get process(): SandboxProcess {
    return (this.#process ??= new SandboxProcess(this.#context));
  }

  /**
   * The sandbox's previews, which expose its ports on HTTPS URLs. Every call
   * fails on a sandbox from {@link SandboxClient.sandboxFromUrl}, which has no
   * name.
   */
  get previews(): SandboxPreviews {
    return (this.#previews ??= new SandboxPreviews(this.#management));
  }

  /**
   * Snapshots of the sandbox's memory and filesystem, to restore it in place
   * or fork new sandboxes from. Every call fails on a sandbox from
   * {@link SandboxClient.sandboxFromUrl}, which has no name.
   */
  get snapshots(): SandboxSnapshots {
    return (this.#snapshots ??= new SandboxSnapshots(this.#management));
  }

  /**
   * Commands the platform runs in the sandbox on a schedule. Every call fails
   * on a sandbox from {@link SandboxClient.sandboxFromUrl}, which has no name.
   */
  get schedules(): SandboxSchedules {
    return (this.#schedules ??= new SandboxSchedules(this.#management));
  }

  /** Drives mounted in the sandbox. */
  get drives(): SandboxDrives {
    return (this.#drives ??= new SandboxDrives(this.#context));
  }

  /** Code editing helpers. Not implemented yet. */
  get codegen() {
    throw new Error("Sandbox.codegen is not implemented yet");
  }

  /** Sandbox system operations. Not implemented yet. */
  get system() {
    throw new Error("Sandbox.system is not implemented yet");
  }

  /** Network access to ports in the sandbox. Not implemented yet. */
  get network() {
    throw new Error("Sandbox.network is not implemented yet");
  }
}
