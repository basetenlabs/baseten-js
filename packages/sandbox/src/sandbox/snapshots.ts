import { callControlPlane } from "../client";
import type { CallOptions } from "../common";
import { type SnapshotInfo, snapshotInfoFromApi } from "../snapshots";
import { requireSandboxName, type SandboxManagementContext } from "./context";

/** Request for {@link SandboxSnapshots.create}. */
export interface SandboxSnapshotCreateRequest {
  /**
   * Name of the snapshot, unique among the sandbox's snapshots: lowercase
   * letters, digits, and hyphens, starting and ending with a letter or digit,
   * at most 63 characters. The server names it after its id when unset.
   */
  name?: string;
  callOptions?: CallOptions;
}

/** Request for {@link SandboxSnapshots.list}. */
export interface SandboxSnapshotListRequest {
  callOptions?: CallOptions;
}

/** Request for {@link SandboxSnapshots.delete}. */
export interface SandboxSnapshotDeleteRequest {
  /** Identifier of the snapshot, or its name among the sandbox's snapshots. */
  id: string;
  callOptions?: CallOptions;
}

/** Request for {@link SandboxSnapshots.restore}. */
export interface SandboxSnapshotRestoreRequest {
  /**
   * Identifier of the snapshot, or its name among the sandbox's snapshots. A
   * snapshot of another sandbox of the team, taken in the same region, can be
   * restored by its identifier.
   */
  id: string;
  callOptions?: CallOptions;
}

/**
 * Snapshots of a sandbox's memory and filesystem. Obtained from
 * {@link Sandbox.snapshots}. A snapshot belongs to the team and outlives the
 * sandbox; {@link SandboxClient.snapshots} reads and deletes any of the
 * team's, and {@link SandboxClient.fork} starts a new sandbox from one.
 * Snapshots need the sandbox's name, so every call fails on a sandbox from
 * {@link SandboxClient.sandboxFromUrl}.
 */
export class SandboxSnapshots {
  readonly #context: SandboxManagementContext;

  /** @internal Obtained from {@link Sandbox.snapshots}. */
  constructor(context: SandboxManagementContext) {
    this.#context = context;
  }

  /**
   * Captures the sandbox's current memory and filesystem as a snapshot. The
   * sandbox keeps running unchanged. A team holds at most 20 snapshots and a
   * sandbox at most 5. A sandbox that mounts a persistent volume cannot be
   * snapshotted, and the server answers 409.
   */
  async create(request: SandboxSnapshotCreateRequest = {}): Promise<SnapshotInfo> {
    const sandboxName = requireSandboxName(this.#context, "snapshots");
    const snapshot = await callControlPlane(() =>
      this.#context.api(request.callOptions?.signal).createSandboxInstanceSnapshot({
        sandbox_name: sandboxName,
        params: { team_id: this.#context.teamId },
        request: { name: request.name },
      }),
    );
    return snapshotInfoFromApi(snapshot);
  }

  /**
   * Lists the snapshots taken from the sandbox. A sandbox holds few enough
   * that the server returns them all at once. Fails with a 404
   * {@link SandboxApiError} when the team has no sandbox under this name.
   * Snapshots of a deleted sandbox leave this list; list them with
   * {@link SandboxClient.snapshots} instead.
   */
  async *list(
    request: SandboxSnapshotListRequest = {},
  ): AsyncGenerator<SnapshotInfo, void, undefined> {
    const sandboxName = requireSandboxName(this.#context, "snapshots");
    // The endpoint takes no cursor and always answers one whole page.
    const page = await callControlPlane(() =>
      this.#context.api(request.callOptions?.signal).listSandboxInstanceSnapshots({
        sandbox_name: sandboxName,
        params: { team_id: this.#context.teamId },
      }),
    );
    for (const snapshot of page.items) yield snapshotInfoFromApi(snapshot);
  }

  /**
   * Deletes one of the sandbox's snapshots for the whole team, as
   * {@link SnapshotClient.delete} does, but also by name. Sandboxes already
   * forked from it keep running. Returns the deleted snapshot.
   */
  async delete(request: SandboxSnapshotDeleteRequest): Promise<SnapshotInfo> {
    const sandboxName = requireSandboxName(this.#context, "snapshots");
    const deleted = await callControlPlane(() =>
      this.#context.api(request.callOptions?.signal).deleteSandboxInstanceSnapshot({
        sandbox_name: sandboxName,
        snapshot_id: request.id,
        params: { team_id: this.#context.teamId },
      }),
    );
    return snapshotInfoFromApi(deleted);
  }

  /**
   * Puts the sandbox back in the state a snapshot holds, in place. The
   * sandbox keeps its name, URL, and previews, and loses everything it did
   * since the snapshot was taken. A stopped or archived sandbox cannot be
   * restored, and the server answers 409. Returns the snapshot once the restore is requested, so check
   * the sandbox's status before using it. To start a new sandbox from a
   * snapshot instead, use {@link SandboxClient.fork}.
   */
  async restore(request: SandboxSnapshotRestoreRequest): Promise<SnapshotInfo> {
    const sandboxName = requireSandboxName(this.#context, "snapshots");
    const restored = await callControlPlane(() =>
      this.#context.api(request.callOptions?.signal).restoreSandboxInstanceSnapshot({
        sandbox_name: sandboxName,
        snapshot_id: request.id,
        params: { team_id: this.#context.teamId },
      }),
    );
    return snapshotInfoFromApi(restored);
  }
}
