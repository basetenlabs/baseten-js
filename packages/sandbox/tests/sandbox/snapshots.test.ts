import { describe, expect, it } from "vitest";
import { type Sandbox, SandboxApiError, SandboxClient, type SnapshotInfo } from "../../src/index";

interface Recorded {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

const SNAPSHOTS_PATH = "/v1/sandboxes/instances/sb/snapshots";

const apiSnapshot = {
  id: "6f1c2b9e",
  name: "before-migration",
  sandbox_name: "sb",
  status: "PENDING",
  created_at: "2026-09-16T22:02:11Z",
};

// A sandbox named "sb" in team "team-1" whose control plane requests go to
// route, recorded first. Getting the sandbox itself is answered and not
// recorded.
async function fakeSnapshots(route: (request: Recorded) => Response) {
  const requests: Recorded[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === "/v1/sandboxes/instances/sb") {
      return Response.json({
        name: "sb",
        url: "https://sb.example",
        status: "DEPLOYED",
        created_at: "2026-10-13T12:00:00Z",
      });
    }
    const text = await request.text();
    const recorded: Recorded = {
      method: request.method,
      path: url.pathname,
      query: url.searchParams,
      body: text === "" ? undefined : JSON.parse(text),
    };
    requests.push(recorded);
    return route(recorded);
  };
  const client = new SandboxClient({
    apiKey: "",
    tokenProvider: async () => "token",
    teamId: "team-1",
    fetch: fetchImpl as typeof fetch,
  });
  const sandbox: Sandbox = await client.get({ name: "sb" });
  return { client, snapshots: sandbox.snapshots, requests };
}

describe("SandboxSnapshots", () => {
  it("creates, sending only set fields, and maps the record", async () => {
    const { snapshots, requests } = await fakeSnapshots(() =>
      Response.json(apiSnapshot, { status: 201 }),
    );
    const info = await snapshots.create({ name: "before-migration" });
    await snapshots.create();
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      `POST ${SNAPSHOTS_PATH}`,
      `POST ${SNAPSHOTS_PATH}`,
    ]);
    expect(requests[0]!.query.get("team_id")).toBe("team-1");
    expect(requests.map((r) => r.body)).toEqual([{ name: "before-migration" }, {}]);
    expect(info).toEqual<SnapshotInfo>({
      id: "6f1c2b9e",
      name: "before-migration",
      sandboxName: "sb",
      sandboxDeleted: false,
      status: "PENDING",
      region: undefined,
      image: undefined,
      memory: undefined,
      createdAt: new Date("2026-09-16T22:02:11Z"),
      createdBy: undefined,
    });
  });

  it("lists the one page the server returns", async () => {
    const { snapshots, requests } = await fakeSnapshots(() =>
      Response.json({
        items: [
          { ...apiSnapshot, id: "a" },
          { ...apiSnapshot, id: "b" },
        ],
        pagination: { has_more: false },
      }),
    );
    const ids: string[] = [];
    for await (const snapshot of snapshots.list()) ids.push(snapshot.id);
    expect(ids).toEqual(["a", "b"]);
    expect(requests).toHaveLength(1);
    expect(`${requests[0]!.method} ${requests[0]!.path}`).toBe(`GET ${SNAPSHOTS_PATH}`);
    expect(requests[0]!.query.has("cursor")).toBe(false);
  });

  it("deletes by id or name, returning the deleted snapshot", async () => {
    const { snapshots, requests } = await fakeSnapshots(() =>
      Response.json({ ...apiSnapshot, status: "READY" }),
    );
    const deleted = await snapshots.delete({ id: "before-migration" });
    expect(deleted.id).toBe("6f1c2b9e");
    expect(deleted.status).toBe("READY");
    expect(`${requests[0]!.method} ${requests[0]!.path}`).toBe(
      `DELETE ${SNAPSHOTS_PATH}/before-migration`,
    );
  });

  it("restores, returning the snapshot resolved from its name", async () => {
    const { snapshots, requests } = await fakeSnapshots(() =>
      Response.json({ ...apiSnapshot, status: "READY" }, { status: 202 }),
    );
    expect(await snapshots.restore({ id: "before-migration" })).toEqual<SnapshotInfo>({
      id: "6f1c2b9e",
      name: "before-migration",
      sandboxName: "sb",
      sandboxDeleted: false,
      status: "READY",
      region: undefined,
      image: undefined,
      memory: undefined,
      createdAt: new Date("2026-09-16T22:02:11Z"),
      createdBy: undefined,
    });
    expect(`${requests[0]!.method} ${requests[0]!.path}`).toBe(
      `POST ${SNAPSHOTS_PATH}/before-migration/restore`,
    );
    expect(requests[0]!.body).toBeUndefined();
  });

  it("converts API errors", async () => {
    const { snapshots } = await fakeSnapshots(() =>
      Response.json(
        { code: "RESOURCE_BUSY", message: "archived", details: { error_code: "RESOURCE_BUSY" } },
        { status: 409 },
      ),
    );
    const err = await snapshots.restore({ id: "s1" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxApiError);
    expect((err as SandboxApiError).status).toBe(409);
    expect((err as SandboxApiError).code).toBe("RESOURCE_BUSY");
  });

  it("fails every call on a sandbox from a URL", async () => {
    const { client, requests } = await fakeSnapshots(() => Response.json({}));
    const snapshots = client.sandboxFromUrl({ url: "https://sb.example" }).snapshots;
    const calls: Record<string, () => Promise<unknown>> = {
      create: () => snapshots.create(),
      list: () => snapshots.list().next(),
      delete: () => snapshots.delete({ id: "s1" }),
      restore: () => snapshots.restore({ id: "s1" }),
    };
    for (const [name, call] of Object.entries(calls)) {
      await expect(call(), name).rejects.toThrow("sandboxFromUrl");
    }
    expect(requests).toEqual([]);
  });
});
