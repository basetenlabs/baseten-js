import { describe, expect, it } from "vitest";
import { SandboxApiError, SandboxClient, type SnapshotInfo } from "../src/index";

interface Recorded {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

// Serves /v1/token and hands every other request to route, recording it.
function fakeServer(route: (request: Recorded) => Response): {
  client: SandboxClient;
  requests: Recorded[];
} {
  const requests: Recorded[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === "/v1/token") {
      return Response.json({
        token: "token",
        expires_at: new Date(Date.now() + 300_000).toISOString(),
        teams: [],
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
  const client = new SandboxClient({ apiKey: "test-key", fetch: fetchImpl as typeof fetch });
  return { client, requests };
}

const SNAPSHOTS = "/v1/sandboxes/snapshots";

const apiSnapshot = {
  id: "6f1c2b9e",
  name: "before-migration",
  sandbox_name: "sb",
  sandbox_deleted: false,
  status: "READY",
  region: "us-pdx-1",
  image: "baseten/base-image:latest",
  memory: 4096,
  created_at: "2026-09-16T22:02:11Z",
  created_by: "me",
};

const snapshotInfo: SnapshotInfo = {
  id: "6f1c2b9e",
  name: "before-migration",
  sandboxName: "sb",
  sandboxDeleted: false,
  status: "READY",
  region: "us-pdx-1",
  image: "baseten/base-image:latest",
  memory: 4096,
  createdAt: new Date("2026-09-16T22:02:11Z"),
  createdBy: "me",
};

describe("SnapshotClient", () => {
  it("gets info and maps the record", async () => {
    const server = fakeServer(() => Response.json(apiSnapshot));
    const info = await server.client
      .withOptions({ teamId: "team-1" })
      .snapshots.getInfo({ id: "6f1c2b9e" });
    const request = server.requests[0]!;
    expect(`${request.method} ${request.path}`).toBe(`GET ${SNAPSHOTS}/6f1c2b9e`);
    expect(request.query.get("team_id")).toBe("team-1");
    expect(info).toEqual(snapshotInfo);
  });

  it("maps every field of the record", async () => {
    const server = fakeServer(() => Response.json(apiSnapshot));
    const info = await server.client.snapshots.getInfo({ id: "6f1c2b9e" });
    const camel = (key: string) => key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
    expect(Object.keys(info).sort()).toEqual(Object.keys(apiSnapshot).map(camel).sort());
  });

  it("maps a record without optional fields", async () => {
    const server = fakeServer(() =>
      Response.json({ id: "s1", name: "s1", status: "PENDING", created_at: "" }),
    );
    expect(await server.client.snapshots.getInfo({ id: "s1" })).toEqual<SnapshotInfo>({
      id: "s1",
      name: "s1",
      sandboxName: undefined,
      sandboxDeleted: false,
      status: "PENDING",
      region: undefined,
      image: undefined,
      memory: undefined,
      createdAt: undefined,
      createdBy: undefined,
    });
  });

  it("lists across pages", async () => {
    const pages = [
      { items: [{ ...apiSnapshot, id: "a" }], pagination: { has_more: true, cursor: "c1" } },
      { items: [{ ...apiSnapshot, id: "b" }], pagination: { has_more: false } },
    ];
    const server = fakeServer(() => Response.json(pages.shift()));
    const ids: string[] = [];
    for await (const snapshot of server.client.snapshots.list({ pageSize: 1 })) {
      ids.push(snapshot.id);
    }
    expect(ids).toEqual(["a", "b"]);
    const [first, second] = server.requests;
    expect(`${first!.method} ${first!.path}`).toBe(`GET ${SNAPSHOTS}`);
    expect(first!.query.get("limit")).toBe("1");
    expect(first!.query.has("cursor")).toBe(false);
    expect(second!.query.get("cursor")).toBe("c1");
  });

  it("deletes, returning the deleted snapshot", async () => {
    const server = fakeServer(() => Response.json(apiSnapshot));
    expect(await server.client.snapshots.delete({ id: "6f1c2b9e" })).toEqual(snapshotInfo);
    const request = server.requests[0]!;
    expect(`${request.method} ${request.path}`).toBe(`DELETE ${SNAPSHOTS}/6f1c2b9e`);
  });

  it("throws API errors", async () => {
    const server = fakeServer(() =>
      Response.json({ code: "NOT_FOUND", message: "no snapshot" }, { status: 404 }),
    );
    const error = await server.client.snapshots.delete({ id: "gone" }).catch((err) => err);
    expect(error).toBeInstanceOf(SandboxApiError);
    expect((error as SandboxApiError).status).toBe(404);
  });
});
