import { describe, expect, it } from "vitest";
import type { DriveInfo } from "../../src/drive";
import { ManagementClient } from "../../src/management";
import { type Drive as ApiDrive, ResponseError } from "../../src/managementapi";

const DRIVE: ApiDrive = {
  name: "shared-data",
  region: "us-pdx-1",
  status: "DEPLOYED",
  labels: { project: "api-review" },
  created_at: "2026-10-12T12:00:00Z",
  updated_at: "2026-10-12T12:30:00Z",
  created_by: "creator",
  updated_by: "updater",
};

interface SentRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  authorization: string | null;
  body: unknown;
  signal: AbortSignal | undefined;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

// A management server that mints numbered tokens on /v1/token and answers every
// other request with the handler, recording each.
function driveServer(handler: (request: SentRequest, index: number) => Response) {
  const sent: SentRequest[] = [];
  let mints = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === "/v1/token") {
      mints++;
      expect(request.headers.get("authorization")).toBe("Api-Key test-key");
      expect(await request.json()).toEqual({ scopes: ["sandboxes"] });
      return json(200, {
        token: `token-${mints}`,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    const text = await request.text();
    const sentRequest: SentRequest = {
      method: request.method,
      path: url.pathname,
      query: url.searchParams,
      authorization: request.headers.get("authorization"),
      body: text === "" ? null : JSON.parse(text),
      signal: init?.signal ?? undefined,
    };
    sent.push(sentRequest);
    return handler(sentRequest, sent.length - 1);
  };
  const client = new ManagementClient({ apiKey: "test-key", fetch });
  return { drives: client.drives, sent, mints: () => mints };
}

describe("DriveClient", () => {
  it("creates", async () => {
    const { drives, sent } = driveServer(() => json(201, DRIVE));
    const info = await drives.create({
      teamId: "team-1",
      name: "shared-data",
      region: "us-pdx-1",
      labels: { project: "api-review" },
    });
    expect(info).toEqual<DriveInfo>({
      name: "shared-data",
      region: "us-pdx-1",
      status: "DEPLOYED",
      labels: { project: "api-review" },
      createdAt: new Date("2026-10-12T12:00:00Z"),
      updatedAt: new Date("2026-10-12T12:30:00Z"),
      createdBy: "creator",
      updatedBy: "updater",
    });
    expect(sent[0]!.method).toBe("POST");
    expect(sent[0]!.path).toBe("/v1/drives/instances");
    expect(sent[0]!.query.get("team_id")).toBe("team-1");
    expect(sent[0]!.body).toEqual({
      name: "shared-data",
      region: "us-pdx-1",
      labels: { project: "api-review" },
    });
  });

  it("creates sending only set fields", async () => {
    const { drives, sent } = driveServer(() => json(201, DRIVE));
    await drives.create();
    expect(sent[0]!.query.toString()).toBe("");
    expect(sent[0]!.body).toEqual({});
  });

  it("sends a minted token instead of the API key", async () => {
    const { drives, sent, mints } = driveServer(() => json(200, DRIVE));
    await drives.getInfo({ name: "shared-data" });
    await drives.getInfo({ name: "shared-data" });
    expect(sent.map((request) => request.authorization)).toEqual([
      "Bearer token-1",
      "Bearer token-1",
    ]);
    expect(mints()).toBe(1);
  });

  it("resends with a new token when the token is revoked", async () => {
    const { drives, sent, mints } = driveServer((_, index) =>
      index === 0
        ? json(401, { code: "TOKEN_REVOKED" }, { "x-blaxel-error-code": "TOKEN_REVOKED" })
        : json(201, DRIVE),
    );
    await drives.create({ name: "shared-data" });
    expect(sent.map((request) => request.authorization)).toEqual([
      "Bearer token-1",
      "Bearer token-2",
    ]);
    expect(sent[1]!.body).toEqual({ name: "shared-data" });
    expect(mints()).toBe(2);
  });

  it("sends the call's signal", async () => {
    const { drives, sent } = driveServer(() => json(200, DRIVE));
    const controller = new AbortController();
    await drives.getInfo({ name: "shared-data", callOptions: { signal: controller.signal } });
    expect(sent[0]!.signal).toBe(controller.signal);
  });

  it("gets info", async () => {
    const { drives, sent } = driveServer(() => json(200, DRIVE));
    const info = await drives.getInfo({ teamId: "team-1", name: "shared-data" });
    expect(info.name).toBe("shared-data");
    expect(sent[0]!.method).toBe("GET");
    expect(sent[0]!.path).toBe("/v1/drives/instances/shared-data");
    expect(sent[0]!.query.get("team_id")).toBe("team-1");
  });

  it("gets info not found", async () => {
    const { drives } = driveServer(() =>
      json(404, { code: "NOT_FOUND", message: "drive not found" }),
    );
    const err = await drives.getInfo({ name: "missing" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ResponseError);
    expect((err as ResponseError).statusCode).toBe(404);
  });

  it("lists every page", async () => {
    const { drives, sent } = driveServer((_, index) =>
      index === 0
        ? json(200, {
            items: [{ ...DRIVE, name: "a" }],
            pagination: { has_more: true, cursor: "c1" },
          })
        : json(200, { items: [{ ...DRIVE, name: "b" }], pagination: { has_more: false } }),
    );
    const names: string[] = [];
    for await (const info of drives.list({
      teamId: "team-1",
      query: "shared",
      statuses: ["DEPLOYED", "FAILED"],
      pageSize: 1,
    })) {
      names.push(info.name);
    }
    expect(names).toEqual(["a", "b"]);
    expect(sent[0]!.query.get("team_id")).toBe("team-1");
    expect(sent[0]!.query.get("q")).toBe("shared");
    expect(sent[0]!.query.getAll("status")).toEqual(["DEPLOYED", "FAILED"]);
    expect(sent[0]!.query.get("limit")).toBe("1");
    expect(sent[0]!.query.has("cursor")).toBe(false);
    expect(sent[1]!.query.get("cursor")).toBe("c1");
  });

  it("lists failing on a repeated cursor", async () => {
    const { drives } = driveServer(() =>
      json(200, { items: [], pagination: { has_more: true, cursor: "same" } }),
    );
    const list = async () => {
      for await (const _ of drives.list()) {
        // Iterated only to fetch pages.
      }
    };
    await expect(list()).rejects.toThrow("repeated cursor");
  });

  it("updates", async () => {
    const { drives, sent } = driveServer(() => json(200, DRIVE));
    await drives.update({ teamId: "team-1", name: "shared-data", labels: {} });
    expect(sent[0]!.method).toBe("PATCH");
    expect(sent[0]!.path).toBe("/v1/drives/instances/shared-data");
    expect(sent[0]!.query.get("team_id")).toBe("team-1");
    expect(sent[0]!.body).toEqual({ labels: {} });
  });

  it("deletes", async () => {
    const { drives, sent } = driveServer(() => json(202, { ...DRIVE, status: "DELETING" }));
    const info = await drives.delete({ teamId: "team-1", name: "shared-data" });
    expect(info.status).toBe("DELETING");
    expect(sent[0]!.method).toBe("DELETE");
    expect(sent[0]!.path).toBe("/v1/drives/instances/shared-data");
    expect(sent[0]!.query.get("team_id")).toBe("team-1");
  });

  it("maps every generated drive field", async () => {
    const { drives } = driveServer(() => json(200, DRIVE));
    const info = await drives.getInfo({ name: "shared-data" });
    const camel = (key: string) => key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
    expect(Object.keys(info).sort()).toEqual(Object.keys(DRIVE).map(camel).sort());
  });
});
