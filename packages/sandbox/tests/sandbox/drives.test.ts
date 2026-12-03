import { describe, expect, it } from "vitest";
import { SandboxApiError, SandboxClient } from "../../src/index";

interface Recorded {
  method: string;
  path: string;
  body: string;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// A sandbox whose every request goes to route, recorded first.
function fakeSandbox(route: (request: Recorded) => Response) {
  const requests: Recorded[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const recorded: Recorded = {
      method: request.method,
      path: new URL(request.url).pathname,
      body: await request.text(),
    };
    requests.push(recorded);
    return route(recorded);
  };
  const sandbox = new SandboxClient({
    apiKey: "",
    tokenProvider: async () => "token",
    fetch: fetchImpl as typeof fetch,
  }).sandboxFromUrl({ url: "https://sbx.example" });
  return { sandbox, requests };
}

describe("SandboxDrives", () => {
  it("mounts sending only set fields", async () => {
    const { sandbox, requests } = fakeSandbox(() =>
      json(200, {
        success: true,
        driveName: "data",
        drivePath: "/sub",
        mountPath: "/mnt/data",
        readOnly: true,
      }),
    );
    const mount = await sandbox.drives.mount({
      name: "data",
      mountPath: "/mnt/data",
      drivePath: "/sub",
      readOnly: true,
    });
    expect(requests[0]!.method).toBe("POST");
    expect(requests[0]!.path).toBe("/drives/mount");
    expect(JSON.parse(requests[0]!.body)).toEqual({
      driveName: "data",
      drivePath: "/sub",
      mountPath: "/mnt/data",
      readOnly: true,
    });
    expect(mount).toEqual({
      driveName: "data",
      drivePath: "/sub",
      mountPath: "/mnt/data",
      readOnly: true,
    });
  });

  it("mounts omitting defaults", async () => {
    const { sandbox, requests } = fakeSandbox(() =>
      json(200, { success: true, driveName: "data", drivePath: "/", mountPath: "/mnt/data" }),
    );
    const mount = await sandbox.drives.mount({ name: "data", mountPath: "/mnt/data" });
    expect(JSON.parse(requests[0]!.body)).toEqual({ driveName: "data", mountPath: "/mnt/data" });
    expect(mount.readOnly).toBe(false);
  });

  it("fails an unsuccessful mount", async () => {
    const { sandbox } = fakeSandbox(() => json(200, { success: false, message: "blfs exited" }));
    await expect(sandbox.drives.mount({ name: "data", mountPath: "/mnt/data" })).rejects.toThrow(
      "blfs exited",
    );
  });

  it("fails a mount the API rejects", async () => {
    const { sandbox, requests } = fakeSandbox(() => json(400, { error: "bad mount path" }));
    const err = await sandbox.drives
      .mount({ name: "data", mountPath: "relative" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxApiError);
    // Not retried, since a repeat could fail for an already mounted path.
    expect(requests).toHaveLength(1);
  });

  it("unmounts escaping the mount path", async () => {
    const { sandbox, requests } = fakeSandbox(() =>
      json(200, { success: true, mountPath: "/mnt/data" }),
    );
    await sandbox.drives.unmount({ mountPath: "/mnt/data" });
    expect(requests[0]!.method).toBe("DELETE");
    // The mount path is one escaped segment.
    expect(requests[0]!.path).toBe("/drives/mount/%2Fmnt%2Fdata");
  });

  it("fails an unsuccessful unmount", async () => {
    const { sandbox } = fakeSandbox(() => json(200, { success: false, message: "not mounted" }));
    await expect(sandbox.drives.unmount({ mountPath: "/mnt/data" })).rejects.toThrow("not mounted");
  });

  it("lists mounts", async () => {
    const { sandbox, requests } = fakeSandbox(() =>
      json(200, {
        mounts: [
          { driveName: "a", drivePath: "/", mountPath: "/mnt/a", readOnly: false },
          { driveName: "b", drivePath: "/sub", mountPath: "/mnt/b", readOnly: true },
        ],
      }),
    );
    const mounts = await sandbox.drives.listMounts();
    expect(requests[0]!.method).toBe("GET");
    expect(requests[0]!.path).toBe("/drives/mount");
    expect(mounts).toEqual([
      { driveName: "a", drivePath: "/", mountPath: "/mnt/a", readOnly: false },
      { driveName: "b", drivePath: "/sub", mountPath: "/mnt/b", readOnly: true },
    ]);
  });

  it("lists no mounts", async () => {
    const { sandbox } = fakeSandbox(() => json(200, {}));
    expect(await sandbox.drives.listMounts()).toEqual([]);
  });
});
