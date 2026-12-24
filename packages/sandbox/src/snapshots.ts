import type {
  ApiClient as ManagementApiClient,
  SandboxSnapshot as ApiSnapshot,
} from "@basetenlabs/client/managementapi";
import { callControlPlane, paginate } from "./client";
import type { CallOptions } from "./common";
import { optionalDate } from "./info";

/**
 * State of a snapshot. Only a `READY` snapshot can be forked or restored.
 * Other values may be added, so do not treat this list as exhaustive.
 */
export type SnapshotStatus = "READY" | "PENDING" | "FAILED" | (string & {});

/**
 * A snapshot of a sandbox's memory and filesystem, as last reported by the
 * control plane. It belongs to the team and outlives the sandbox it was
 * taken from.
 */
export interface SnapshotInfo {
  /** Identifier of the snapshot, unique in the team. */
  id: string;

  /** Name of the snapshot, unique among the snapshots of its sandbox. */
  name: string;

  /** Name of the sandbox the snapshot was taken from. */
  sandboxName?: string;

  /**
   * Whether the sandbox the snapshot was taken from has since been deleted.
   * The snapshot can still be forked.
   */
  sandboxDeleted: boolean;

  status: SnapshotStatus;

  /** Region the snapshot is stored in. Sandboxes forked from it run there. */
  region?: string;

  /** Image the snapshot's sandbox ran. */
  image?: string;

  /** Memory of the snapshot's sandbox, in megabytes. */
  memory?: number;

  /** When the snapshot was taken. */
  createdAt?: Date;

  /** Who took the snapshot. */
  createdBy?: string;
}

/** Request for {@link SnapshotClient.getInfo}. */
export interface SnapshotGetInfoRequest {
  /** Identifier of the snapshot. */
  id: string;
  callOptions?: CallOptions;
}

/** Request for {@link SnapshotClient.list}. */
export interface SnapshotListRequest {
  /** How many snapshots to fetch per underlying request. */
  pageSize?: number;
  callOptions?: CallOptions;
}

/** Request for {@link SnapshotClient.delete}. */
export interface SnapshotDeleteRequest {
  /** Identifier of the snapshot. */
  id: string;
  callOptions?: CallOptions;
}

/** @internal What a {@link SnapshotClient} uses from the client that made it. */
export interface SnapshotClientContext {
  /** The generated management client, sending the given signal on every request. */
  api(signal: AbortSignal | undefined): ManagementApiClient;
  teamId: string | undefined;
}

/**
 * The team's sandbox snapshots, whichever sandbox they were taken from.
 * Take one with {@link SandboxSnapshots.create}, and start a new sandbox from
 * one with {@link SandboxClient.fork}. Obtained from
 * {@link SandboxClient.snapshots}.
 */
export class SnapshotClient {
  readonly #context: SnapshotClientContext;

  /** @internal Obtained from {@link SandboxClient.snapshots}. */
  constructor(context: SnapshotClientContext) {
    this.#context = context;
  }

  /** Gets a snapshot's current record. */
  async getInfo(request: SnapshotGetInfoRequest): Promise<SnapshotInfo> {
    const snapshot = await callControlPlane(() =>
      this.#context.api(request.callOptions?.signal).getSandboxSnapshot({
        snapshot_id: request.id,
        params: { team_id: this.#context.teamId },
      }),
    );
    return snapshotInfoFromApi(snapshot);
  }

  /**
   * Lists the team's snapshots, newest first, including those whose sandbox
   * was deleted, fetching further pages as iteration reaches them.
   */
  async *list(request: SnapshotListRequest = {}): AsyncGenerator<SnapshotInfo, void, undefined> {
    const snapshots = paginate("snapshot list", (cursor) =>
      this.#context.api(request.callOptions?.signal).listSandboxSnapshots({
        params: { team_id: this.#context.teamId, cursor, limit: request.pageSize },
      }),
    );
    for await (const snapshot of snapshots) yield snapshotInfoFromApi(snapshot);
  }

  /** Deletes a snapshot and returns it. Sandboxes already forked from it keep running. */
  async delete(request: SnapshotDeleteRequest): Promise<SnapshotInfo> {
    const deleted = await callControlPlane(() =>
      this.#context.api(request.callOptions?.signal).deleteSandboxSnapshot({
        snapshot_id: request.id,
        params: { team_id: this.#context.teamId },
      }),
    );
    return snapshotInfoFromApi(deleted);
  }
}

/** @internal Converts the control plane's snapshot record. */
export function snapshotInfoFromApi(snapshot: ApiSnapshot): SnapshotInfo {
  return {
    id: snapshot.id,
    name: snapshot.name,
    sandboxName: snapshot.sandbox_name,
    sandboxDeleted: snapshot.sandbox_deleted ?? false,
    status: snapshot.status,
    region: snapshot.region,
    image: snapshot.image,
    memory: snapshot.memory,
    createdAt: optionalDate(snapshot.created_at),
    createdBy: snapshot.created_by,
  };
}
