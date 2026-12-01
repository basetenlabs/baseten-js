import type { DriveMountInfo, DriveMountResponse } from "@basetenlabs/client/sandboxapi";
import type { CallOptions } from "../common";
import { callSandbox, callSandboxIdempotent, type SandboxContext } from "./context";

/** A drive mounted in a sandbox. */
export interface SandboxDriveMount {
  /** Name of the mounted drive. */
  driveName: string;

  /** Folder of the drive that is mounted, `"/"` for the whole drive. */
  drivePath: string;

  /** Where the drive is mounted in the sandbox. */
  mountPath: string;

  /** Whether the mount is read-only. */
  readOnly: boolean;
}

/** Request for {@link SandboxDrives.mount}. */
export interface SandboxDriveMountRequest {
  /** Name of the drive to mount, in the sandbox's region. */
  name: string;

  /** Absolute path in the sandbox to mount the drive at, such as `"/mnt/data"`. */
  mountPath: string;

  /** Folder of the drive to mount. Unset mounts the whole drive. */
  drivePath?: string;

  /** Mounts the drive read-only. */
  readOnly?: boolean;
  callOptions?: CallOptions;
}

/** Request for {@link SandboxDrives.unmount}. */
export interface SandboxDriveUnmountRequest {
  /** Path in the sandbox the drive is mounted at. */
  mountPath: string;
  callOptions?: CallOptions;
}

/** Request for {@link SandboxDrives.listMounts}. */
export interface SandboxDriveListMountsRequest {
  callOptions?: CallOptions;
}

/**
 * Mounts drives in a running sandbox. Drives are created and managed with
 * {@link "@basetenlabs/client".DriveClient}. Get it from {@link Sandbox.drives}.
 *
 * Drives are in pre-release and may change.
 */
export class SandboxDrives {
  readonly #context: SandboxContext;

  /** @internal Obtained from {@link Sandbox.drives}. */
  constructor(context: SandboxContext) {
    this.#context = context;
  }

  /** Mounts a drive in the sandbox. The mount lasts until it is unmounted, and survives standby. */
  async mount(request: SandboxDriveMountRequest): Promise<SandboxDriveMount> {
    // Not retried, since a repeat of a mount whose response was lost would
    // fail for a path that is already mounted.
    const mounted: DriveMountResponse = await callSandbox(() =>
      this.#context.api(request.callOptions?.signal).postDrivesMount({
        request: {
          driveName: request.name,
          mountPath: request.mountPath,
          drivePath: request.drivePath,
          readOnly: request.readOnly,
        },
      }),
    );
    if (mounted.success === false) {
      throw new Error(
        `mounting drive ${request.name} at ${request.mountPath} failed: ${mounted.message ?? ""}`,
      );
    }
    return mountFromApi(mounted);
  }

  /** Unmounts a drive from the sandbox. The drive and its data are kept. */
  async unmount(request: SandboxDriveUnmountRequest): Promise<void> {
    // Not retried, since a repeat of an unmount whose response was lost would
    // fail for a path that is no longer mounted.
    const unmounted = await callSandbox(() =>
      this.#context
        .api(request.callOptions?.signal)
        .deleteDrivesMount({ mountPath: request.mountPath }),
    );
    if (unmounted.success === false) {
      throw new Error(
        `unmounting the drive at ${request.mountPath} failed: ${unmounted.message ?? ""}`,
      );
    }
  }

  /**
   * Lists the drives mounted in the sandbox. The sandbox's record does not
   * report its mounts, so this is the only way to find them.
   */
  async listMounts(request: SandboxDriveListMountsRequest = {}): Promise<SandboxDriveMount[]> {
    const listed = await callSandboxIdempotent(this.#context, request.callOptions?.signal, (api) =>
      api.getDrivesMount(),
    );
    return (listed.mounts ?? []).map(mountFromApi);
  }
}

function mountFromApi(mount: DriveMountInfo): SandboxDriveMount {
  return {
    driveName: mount.driveName ?? "",
    drivePath: mount.drivePath ?? "",
    mountPath: mount.mountPath ?? "",
    readOnly: mount.readOnly ?? false,
  };
}
