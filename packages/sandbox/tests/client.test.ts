import { WorkloadIdentityCredentials } from "@basetenlabs/client";
import { describe, expect, it } from "vitest";
import {
  Sandbox,
  SandboxApiError,
  SandboxClient,
  SandboxCreateResult,
  type SandboxForkRequest,
  type SandboxInfo,
} from "../src/index";

interface Recorded {
  method: string;
  path: string;
  query: URLSearchParams;
  authorization: string | null;
  body: unknown;
}

// Serves /v1/token, minting "token-1", "token-2", ..., and hands every other
// request to route. Records every request but the mints, whose Authorization
// is recorded apart.
function fakeServer(route: (request: Recorded) => unknown): {
  fetch: typeof fetch;
  requests: Recorded[];
  mints: () => number;
  mintAuthorizations: (string | null)[];
} {
  const requests: Recorded[] = [];
  const mintAuthorizations: (string | null)[] = [];
  let mints = 0;
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === "/v1/token") {
      mints++;
      mintAuthorizations.push(request.headers.get("authorization"));
      return Response.json({
        token: `token-${mints}`,
        expires_at: new Date(Date.now() + 300_000).toISOString(),
        teams: [],
      });
    }
    const text = await request.text();
    const recorded: Recorded = {
      method: request.method,
      path: url.pathname,
      query: url.searchParams,
      authorization: request.headers.get("authorization"),
      body: text === "" ? undefined : JSON.parse(text),
    };
    requests.push(recorded);
    const routed = route(recorded);
    if (routed instanceof Response) return routed;
    // The spec's success codes: create is 201; delete, archive and unarchive are 202.
    const accepted = request.method === "DELETE" || /\/(un)?archive$/.test(url.pathname);
    const status = accepted ? 202 : request.method === "POST" ? 201 : 200;
    return Response.json(routed, { status });
  };
  return { fetch: fetchImpl as typeof fetch, requests, mints: () => mints, mintAuthorizations };
}

// Credentials whose exchanges go to their own fake endpoint, each issuing
// "access-1", "access-2", ...
function workloadIdentityCredentials(): WorkloadIdentityCredentials {
  let exchanges = 0;
  return new WorkloadIdentityCredentials({
    trustRuleId: "rule-1",
    identityToken: () => "jwt",
    baseUrlOverride: "https://exchange.test",
    fetch: (async () =>
      Response.json({
        access_token: `access-${++exchanges}`,
        token_type: "Bearer",
        expires_in: 3600,
      })) as typeof fetch,
  });
}

function apiSandbox(name: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    url: `https://sbx-${name}.b10.run`,
    status: "DEPLOYED",
    created_at: "2026-09-16T21:26:58Z",
    ...extra,
  };
}

describe("SandboxClient", () => {
  it("creates with nothing set, leaving defaults to the server", async () => {
    const server = fakeServer(() => apiSandbox("sb-1", { status: "DEPLOYING" }));
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    const created = await client.create();
    expect(created).toBeInstanceOf(SandboxCreateResult);
    expect(created).toBeInstanceOf(Sandbox);
    expect(created.name).toBe("sb-1");
    expect(created.url).toBe("https://sbx-sb-1.b10.run");
    expect(created.info.status).toBe("DEPLOYING");
    const [request] = server.requests;
    expect(request!.method).toBe("POST");
    expect(request!.path).toBe("/v1/sandboxes/instances");
    expect(request!.authorization).toBe("Bearer token-1");
    expect(request!.body).toEqual({});
  });

  it("creates with every field mapped", async () => {
    const server = fakeServer(() => apiSandbox("sb-1"));
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    await client.create({
      name: "sb-1",
      image: "custom:1",
      memory: 2048,
      cpu: 1,
      region: "us-pdx-1",
      envs: { PLAIN: { value: "a" }, HIDDEN: { value: "b", secret: true } },
      labels: { team: "eng" },
      createIfNotExists: true,
      externalId: "ext-1",
      lifecycle: {
        expirationPolicies: [
          { type: "TTL_IDLE", afterMs: 86_400_000 },
          { type: "TTL_MAX_AGE", afterMs: 1500.4, action: "DELETE" },
          { type: "DATE", at: new Date("2026-09-23T21:26:58Z") },
        ],
        terminatedRetentionMs: 3_600_000,
      },
      ports: [{ target: 3000, name: "http", protocol: "HTTP" }, { target: 9000 }],
      filesystem: { maxMemoryUsage: "80%" },
      volumes: [{ name: "data", mountPath: "/data", readOnly: true }],
      network: {
        firewall: { rulesets: ["proxy"] },
        proxy: {
          allowedDomains: ["api.openai.com", "*.pythonhosted.org"],
          bypass: ["registry.npmjs.org"],
          routing: [
            {
              destinations: ["api.openai.com"],
              headers: { Authorization: "Bearer {{SECRET:openai-key}}" },
              body: { user: "sb-1" },
              secrets: { "openai-key": "sk-test" },
            },
          ],
        },
      },
    });
    expect(server.requests[0]!.body).toEqual({
      name: "sb-1",
      image: "custom:1",
      memory: 2048,
      cpu: 1,
      region: "us-pdx-1",
      envs: [
        { name: "PLAIN", value: "a" },
        { name: "HIDDEN", value: "b", secret: true },
      ],
      labels: { team: "eng" },
      create_if_not_exists: true,
      external_id: "ext-1",
      lifecycle: {
        expiration_policies: [
          { type: "TTL_IDLE", action: "DELETE", value: "86400000ms" },
          { type: "TTL_MAX_AGE", action: "DELETE", value: "1500ms" },
          { type: "DATE", action: "DELETE", value: "2026-09-23T21:26:58.000Z" },
        ],
        terminated_retention: "3600000ms",
      },
      ports: [{ target: 3000, name: "http", protocol: "HTTP" }, { target: 9000 }],
      filesystem: { max_memory_usage: "80%" },
      volumes: [{ name: "data", mount_path: "/data", read_only: true }],
      network: {
        firewall: { rulesets: ["proxy"] },
        proxy: {
          allowed_domains: ["api.openai.com", "*.pythonhosted.org"],
          bypass: ["registry.npmjs.org"],
          routing: [
            {
              destinations: ["api.openai.com"],
              headers: { Authorization: "Bearer {{SECRET:openai-key}}" },
              body: { user: "sb-1" },
              secrets: { "openai-key": "sk-test" },
            },
          ],
        },
      },
    });
  });

  it("creates with a denylist proxy", async () => {
    const server = fakeServer(() => apiSandbox("sb-1"));
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    await client.create({ network: { proxy: { forbiddenDomains: ["*.example.com"] } } });
    expect(server.requests[0]!.body).toEqual({
      network: { proxy: { forbidden_domains: ["*.example.com"] } },
    });
  });

  it("fails a network create for a team without the feature", async () => {
    const server = fakeServer(() =>
      Response.json(
        {
          code: "FORBIDDEN",
          message:
            "Sandbox network settings are not enabled for this team. Remove the network field to create the sandbox.",
          details: { error_code: "FEATURE_NOT_ENABLED", feature: "baseten-sandbox-network" },
        },
        { status: 403 },
      ),
    );
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    const err = await client
      .create({ network: { firewall: { rulesets: ["proxy"] } } })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxApiError);
    expect(err).toMatchObject({
      status: 403,
      code: "FORBIDDEN",
      details: { error_code: "FEATURE_NOT_ENABLED" },
    });
  });

  it("sends team_id on every call when set", async () => {
    const server = fakeServer((request) =>
      request.method === "GET" && request.path === "/v1/sandboxes/instances"
        ? { items: [], pagination: { has_more: false } }
        : apiSandbox("sb-1"),
    );
    const client = new SandboxClient({ apiKey: "test-key", teamId: "team-1", fetch: server.fetch });
    await client.create({ name: "sb-1" });
    await client.getInfo({ name: "sb-1" });
    for await (const _ of client.list()) {
      // Drained for the request only.
    }
    await client.update({ name: "sb-1", labels: {} });
    await client.delete({ name: "sb-1" });
    expect(server.requests.map((r) => r.query.get("team_id"))).toEqual([
      "team-1",
      "team-1",
      "team-1",
      "team-1",
      "team-1",
    ]);
  });

  it("omits team_id when unset", async () => {
    const server = fakeServer(() => apiSandbox("sb-1"));
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    await client.getInfo({ name: "sb-1" });
    expect(server.requests[0]!.query.has("team_id")).toBe(false);
  });

  it("maps the sandbox record", async () => {
    const server = fakeServer(() =>
      apiSandbox("sb-1", {
        state: "RUNNING",
        image: "blaxel/base-image:latest",
        memory: 4096,
        cpu: 2,
        region: "us-pdx-1",
        envs: [
          { name: "PLAIN", value: "a", secret: false },
          { name: "HIDDEN", secret: true },
        ],
        labels: { team: "eng" },
        external_id: "ext-1",
        lifecycle: {
          expiration_policies: [
            { type: "TTL_IDLE", action: "DELETE", value: "24h" },
            { type: "TTL_MAX_AGE", action: "DELETE", value: "7d" },
            { type: "DATE", action: "DELETE", value: "2026-09-23T21:26:58Z" },
          ],
          terminated_retention: "1h30m",
        },
        ports: [{ target: 3000, name: "http", protocol: "HTTP" }, { target: 9000 }],
        filesystem: { max_memory_usage: 2048 },
        volumes: [{ name: "data", mount_path: "/data", read_only: false }],
        // As the server returns it: secrets are write-only and never sent back.
        network: {
          firewall: { rulesets: ["proxy"] },
          proxy: {
            allowed_domains: ["api.openai.com"],
            bypass: ["registry.npmjs.org"],
            routing: [
              {
                destinations: ["api.openai.com"],
                headers: { Authorization: "Bearer {{SECRET:openai-key}}" },
              },
            ],
          },
        },
        updated_at: "2026-09-16T21:31:13Z",
        created_by: "creator",
        updated_by: "updater",
        last_used_at: "",
        expires_in: 86400,
      }),
    );
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    const info = await client.getInfo({ name: "sb-1" });
    expect(server.requests[0]!.method).toBe("GET");
    expect(server.requests[0]!.path).toBe("/v1/sandboxes/instances/sb-1");
    expect(info).toEqual<SandboxInfo>({
      name: "sb-1",
      url: "https://sbx-sb-1.b10.run",
      status: "DEPLOYED",
      image: "blaxel/base-image:latest",
      memory: 4096,
      cpu: 2,
      region: "us-pdx-1",
      envs: { PLAIN: { value: "a", secret: false }, HIDDEN: { value: "", secret: true } },
      labels: { team: "eng" },
      externalId: "ext-1",
      lifecycle: {
        expirationPolicies: [
          { type: "TTL_IDLE", action: "DELETE", afterMs: 86_400_000 },
          { type: "TTL_MAX_AGE", action: "DELETE", afterMs: 604_800_000 },
          { type: "DATE", action: "DELETE", at: new Date("2026-09-23T21:26:58Z") },
        ],
        terminatedRetentionMs: 5_400_000,
      },
      ports: [
        { target: 3000, name: "http", protocol: "HTTP" },
        { target: 9000, name: undefined, protocol: undefined },
      ],
      filesystem: { maxMemoryUsage: 2048 },
      volumes: [{ name: "data", mountPath: "/data", readOnly: false }],
      network: {
        firewall: { rulesets: ["proxy"] },
        proxy: {
          allowedDomains: ["api.openai.com"],
          forbiddenDomains: [],
          bypass: ["registry.npmjs.org"],
          routing: [
            {
              destinations: ["api.openai.com"],
              headers: { Authorization: "Bearer {{SECRET:openai-key}}" },
              body: {},
            },
          ],
        },
      },
      createdAt: new Date("2026-09-16T21:26:58Z"),
      updatedAt: new Date("2026-09-16T21:31:13Z"),
      createdBy: "creator",
      updatedBy: "updater",
      lastUsedAt: undefined,
      expiresInMs: 86_400_000,
    });
  });

  it("reads an unset proxy setting as empty", async () => {
    const server = fakeServer(() => apiSandbox("sb-1", { network: { proxy: { routing: [{}] } } }));
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    const info = await client.getInfo({ name: "sb-1" });
    expect(info.network?.proxy).toStrictEqual({
      allowedDomains: [],
      forbiddenDomains: [],
      bypass: [],
      routing: [{ destinations: [], headers: {}, body: {} }],
    });
  });

  it("maps a sandbox record without optional fields", async () => {
    const server = fakeServer(() =>
      apiSandbox("sb-1", { lifecycle: { terminated_retention: "" } }),
    );
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    const info = await client.getInfo({ name: "sb-1" });
    expect(info.lifecycle).toEqual({
      expirationPolicies: undefined,
      terminatedRetentionMs: undefined,
    });
    expect(info.ports).toEqual([]);
    expect(info.filesystem).toBeUndefined();
    expect(info.volumes).toEqual([]);
    expect(info.network).toBeUndefined();
    expect(info.expiresInMs).toBeUndefined();
  });

  it("fails to map a record with an invalid duration", async () => {
    const server = fakeServer(() =>
      apiSandbox("sb-1", {
        lifecycle: {
          expiration_policies: [{ type: "TTL_IDLE", action: "DELETE", value: "1d12h" }],
        },
      }),
    );
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    await expect(client.getInfo({ name: "sb-1" })).rejects.toThrow(
      'TTL_IDLE expiration policy is not a valid duration: "1d12h"',
    );
  });

  it("gets a sandbox by name with a call, and from a record without one", async () => {
    const server = fakeServer(() => apiSandbox("sb-1"));
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    const byName = await client.get({ name: "sb-1" });
    expect(byName.url).toBe("https://sbx-sb-1.b10.run");
    expect(server.requests).toHaveLength(1);
    const info = await client.getInfo({ name: "sb-1" });
    const fromInfo = await client.get({ info });
    expect(fromInfo.name).toBe("sb-1");
    expect(server.requests).toHaveLength(2);
  });

  it("fails to get a sandbox that has no URL yet", async () => {
    const server = fakeServer(() => apiSandbox("sb-1", { url: undefined }));
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    await expect(client.get({ name: "sb-1" })).rejects.toThrow("sandbox sb-1 has no URL yet");
  });

  it("gives sandboxes the client's cached token", async () => {
    const server = fakeServer((request) =>
      request.path.startsWith("/filesystem/")
        ? { path: "/tmp/x", content: "hello" }
        : apiSandbox("sb-1"),
    );
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    const sandbox = await client.get({ name: "sb-1" });
    await sandbox.fs.read({ path: "/tmp/x" });
    expect(server.requests.map((r) => r.authorization)).toEqual([
      "Bearer token-1",
      "Bearer token-1",
    ]);
    expect(server.mints()).toBe(1);
  });

  it("builds a sandbox from a URL without a call", async () => {
    const server = fakeServer(() => ({ path: "/tmp/x", content: "hello" }));
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    const sandbox = client.sandboxFromUrl({ url: "https://sbx-sb-1.b10.run/" });
    expect(sandbox.name).toBe("");
    expect(sandbox.url).toBe("https://sbx-sb-1.b10.run/");
    expect(server.requests).toHaveLength(0);
    expect(await sandbox.fs.read({ path: "/tmp/x" })).toBe("hello");
    expect(server.requests.map((r) => r.authorization)).toEqual(["Bearer token-1"]);
  });

  it("drops the client's token when a sandbox finds it revoked", async () => {
    let revoke = true;
    const server = fakeServer((request) => {
      if (!request.path.startsWith("/filesystem/")) return apiSandbox("sb-1");
      if (revoke) {
        revoke = false;
        return Response.json(
          { error: { code: "TOKEN_REVOKED" } },
          { status: 401, headers: { "x-blaxel-error-code": "TOKEN_REVOKED" } },
        );
      }
      return { path: "/tmp/x", content: "hello" };
    });
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    const sandbox = await client.get({ name: "sb-1" });
    expect(await sandbox.fs.read({ path: "/tmp/x" })).toBe("hello");
    await client.getInfo({ name: "sb-1" });
    expect(server.requests.map((r) => r.authorization)).toEqual([
      "Bearer token-1",
      "Bearer token-1",
      "Bearer token-2",
      "Bearer token-2",
    ]);
  });

  it("lists lazily across pages with the filters on each", async () => {
    const server = fakeServer((request) =>
      request.query.get("cursor") === null
        ? {
            items: [apiSandbox("sb-1"), apiSandbox("sb-2")],
            pagination: { has_more: true, cursor: "c1" },
          }
        : { items: [apiSandbox("sb-3")], pagination: { has_more: false } },
    );
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    const iterator = client.list({ query: "sb", statuses: ["DEPLOYED", "DEPLOYING"], pageSize: 2 });
    expect((await iterator.next()).value?.name).toBe("sb-1");
    expect((await iterator.next()).value?.name).toBe("sb-2");
    expect(server.requests).toHaveLength(1);
    expect((await iterator.next()).value?.name).toBe("sb-3");
    expect((await iterator.next()).done).toBe(true);
    expect(server.requests).toHaveLength(2);
    for (const [index, request] of server.requests.entries()) {
      expect(request.method).toBe("GET");
      expect(request.path).toBe("/v1/sandboxes/instances");
      expect(request.query.get("q")).toBe("sb");
      expect(request.query.getAll("status")).toEqual(["DEPLOYED", "DEPLOYING"]);
      expect(request.query.get("limit")).toBe("2");
      expect(request.query.get("cursor")).toBe(index === 0 ? null : "c1");
    }
  });

  it("stops listing on a repeated cursor", async () => {
    const server = fakeServer(() => ({
      items: [apiSandbox("sb-1")],
      pagination: { has_more: true, cursor: "same" },
    }));
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    const names: string[] = [];
    await expect(
      (async () => {
        for await (const info of client.list()) names.push(info.name);
      })(),
    ).rejects.toThrow("sandbox list returned a repeated cursor");
    expect(names).toEqual(["sb-1", "sb-1"]);
  });

  it("updates with every field mapped and returns the record", async () => {
    const server = fakeServer(() => apiSandbox("sb-1", { external_id: "ext-2" }));
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    const info = await client.update({
      name: "sb-1",
      lifecycle: {
        expirationPolicies: [{ type: "TTL_IDLE", afterMs: 1_800_000 }],
        terminatedRetentionMs: 300_000,
      },
      envs: { PLAIN: { value: "a" } },
      externalId: "ext-2",
      labels: { team: "infra" },
    });
    expect(server.requests[0]!.method).toBe("PATCH");
    expect(server.requests[0]!.path).toBe("/v1/sandboxes/instances/sb-1");
    expect(server.requests[0]!.body).toEqual({
      lifecycle: {
        expiration_policies: [{ type: "TTL_IDLE", action: "DELETE", value: "1800000ms" }],
        terminated_retention: "300000ms",
      },
      envs: [{ name: "PLAIN", value: "a" }],
      external_id: "ext-2",
      labels: { team: "infra" },
    });
    expect(info.name).toBe("sb-1");
    expect(info.externalId).toBe("ext-2");
  });

  it("updates only the fields that are set", async () => {
    const server = fakeServer(() => apiSandbox("sb-1"));
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    await client.update({ name: "sb-1", labels: {} });
    await client.update({ name: "sb-1", lifecycle: { expirationPolicies: [] } });
    expect(server.requests.map((r) => r.body)).toEqual([
      { labels: {} },
      { lifecycle: { expiration_policies: [] } },
    ]);
  });

  it("fails an update the server rejects", async () => {
    const server = fakeServer(() =>
      Response.json({ error: "BAD_REQUEST", message: "labels are invalid" }, { status: 400 }),
    );
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    const err = await client.update({ name: "sb-1", labels: { "": "x" } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxApiError);
    expect(err).toMatchObject({
      status: 400,
      code: "BAD_REQUEST",
      message: "sandbox API error (HTTP 400) BAD_REQUEST: labels are invalid",
    });
  });

  it("deletes and returns the record", async () => {
    const server = fakeServer(() => apiSandbox("sb-1", { status: "DELETING" }));
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    const info = await client.delete({ name: "sb-1" });
    expect(info.status).toBe("DELETING");
    expect(server.requests[0]!.method).toBe("DELETE");
    expect(server.requests[0]!.path).toBe("/v1/sandboxes/instances/sb-1");
  });

  it("archives and returns the record", async () => {
    const server = fakeServer(() => apiSandbox("sb-1", { status: "ARCHIVING" }));
    const client = new SandboxClient({ apiKey: "test-key", teamId: "team-1", fetch: server.fetch });
    const info = await client.archive({ name: "sb-1" });
    expect(info.status).toBe("ARCHIVING");
    const [request] = server.requests;
    expect(`${request!.method} ${request!.path}`).toBe("POST /v1/sandboxes/instances/sb-1/archive");
    expect(request!.query.get("team_id")).toBe("team-1");
    expect(request!.body).toBeUndefined();
  });

  it("unarchives and returns the record", async () => {
    const server = fakeServer(() => apiSandbox("sb-1", { status: "UNARCHIVING" }));
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    const info = await client.unarchive({ name: "sb-1" });
    expect(info.status).toBe("UNARCHIVING");
    expect(`${server.requests[0]!.method} ${server.requests[0]!.path}`).toBe(
      "POST /v1/sandboxes/instances/sb-1/unarchive",
    );
  });

  it("forks a sandbox, sending only set fields, and returns the new sandbox", async () => {
    const server = fakeServer(() => apiSandbox("sb-fork", { status: "DEPLOYING" }));
    const client = new SandboxClient({ apiKey: "test-key", teamId: "team-1", fetch: server.fetch });
    const forked = await client.fork({ sourceName: "sb-1", name: "sb-fork" });
    expect(forked).toBeInstanceOf(SandboxCreateResult);
    expect([forked.name, forked.url]).toEqual(["sb-fork", "https://sbx-sb-fork.b10.run"]);
    expect(forked.info.status).toBe("DEPLOYING");
    const [request] = server.requests;
    expect(`${request!.method} ${request!.path}`).toBe("POST /v1/sandboxes/instances/sb-1/fork");
    expect(request!.query.get("team_id")).toBe("team-1");
    expect(request!.body).toEqual({ name: "sb-fork" });
  });

  it("forks a snapshot with every field mapped", async () => {
    const server = fakeServer(() => apiSandbox("sb-fork"));
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    const forked = await client.fork({
      snapshotId: "6f1c2b9e",
      name: "sb-fork",
      envs: { PLAIN: { value: "a", secret: false } },
      labels: {},
      lifecycle: { expirationPolicies: [{ type: "TTL_IDLE", afterMs: 3_600_000 }] },
    });
    expect(forked.name).toBe("sb-fork");
    const [request] = server.requests;
    expect(`${request!.method} ${request!.path}`).toBe(
      "POST /v1/sandboxes/snapshots/6f1c2b9e/fork",
    );
    expect(request!.body).toEqual({
      name: "sb-fork",
      envs: [{ name: "PLAIN", value: "a", secret: false }],
      labels: {},
      lifecycle: {
        expiration_policies: [{ type: "TTL_IDLE", action: "DELETE", value: "3600000ms" }],
      },
    });
  });

  it("rejects a fork without exactly one source, before any call", async () => {
    const server = fakeServer(() => apiSandbox("sb-fork"));
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    // Casts stand in for callers the type checker does not see.
    const none = { name: "sb-fork" } as SandboxForkRequest;
    const both = { name: "sb-fork", sourceName: "sb-1", snapshotId: "s1" } as never;
    await expect(client.fork(none)).rejects.toThrow("exactly one of sourceName or snapshotId");
    await expect(client.fork(both)).rejects.toThrow("got sourceName, snapshotId");
    expect(server.requests).toEqual([]);
  });

  it("fails a fork the server rejects", async () => {
    const server = fakeServer(() =>
      Response.json(
        { code: "RESOURCE_IN_USE", message: "mounts a volume", details: {} },
        { status: 409 },
      ),
    );
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    const err = await client.fork({ sourceName: "sb-1", name: "sb-fork" }).catch((e) => e);
    expect(err).toBeInstanceOf(SandboxApiError);
    expect((err as SandboxApiError).status).toBe(409);
  });

  it("shares the cached token with a clone in another team", async () => {
    const server = fakeServer(() => apiSandbox("sb-1"));
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    const clone = client.withOptions({ teamId: "team-2" });
    await client.getInfo({ name: "sb-1" });
    await clone.getInfo({ name: "sb-1" });
    expect(server.mints()).toBe(1);
    expect(server.requests[1]!.query.get("team_id")).toBe("team-2");
    expect(client.options.teamId).toBeUndefined();
  });

  it("mints a clone's token through the clone's own fetch", async () => {
    const original = fakeServer(() => apiSandbox("sb-1"));
    const replacement = fakeServer(() => apiSandbox("sb-1"));
    const client = new SandboxClient({ apiKey: "test-key", fetch: original.fetch });
    const clone = client.withOptions({ fetch: replacement.fetch });
    await client.getInfo({ name: "sb-1" });
    await clone.getInfo({ name: "sb-1" });
    expect(original.mints()).toBe(1);
    expect(replacement.mints()).toBe(1);
  });

  it("gives a clone that changes nodeUndiciDefaultHostResolve its own connections", async () => {
    const server = fakeServer(() => apiSandbox("sb-1"));
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    const same = client.withOptions({ nodeUndiciDefaultHostResolve: undefined });
    const optedOut = client.withOptions({ nodeUndiciDefaultHostResolve: true });
    await client.getInfo({ name: "sb-1" });
    await same.getInfo({ name: "sb-1" });
    expect(server.mints()).toBe(1);
    await optedOut.getInfo({ name: "sb-1" });
    expect(server.mints()).toBe(2);
  });

  it("mints a separate token for a clone with other headers", async () => {
    const server = fakeServer(() => apiSandbox("sb-1"));
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    const clone = client.withOptions({ headers: { "x-extra": "1" } });
    await client.getInfo({ name: "sb-1" });
    await clone.getInfo({ name: "sb-1" });
    expect(server.mints()).toBe(2);
  });

  it("mints a separate token for a clone with another API key", async () => {
    const server = fakeServer(() => apiSandbox("sb-1"));
    const client = new SandboxClient({ apiKey: "test-key", fetch: server.fetch });
    const clone = client.withOptions({ apiKey: "other-key" });
    await client.getInfo({ name: "sb-1" });
    await clone.getInfo({ name: "sb-1" });
    expect(server.mints()).toBe(2);
    expect(server.requests.map((r) => r.authorization)).toEqual([
      "Bearer token-1",
      "Bearer token-2",
    ]);
  });

  it("requests sandbox tokens with credentials", async () => {
    const server = fakeServer((request) =>
      request.path.startsWith("/filesystem/")
        ? { path: "/tmp/x", content: "hello" }
        : apiSandbox("sb-1"),
    );
    const client = new SandboxClient({
      credentials: workloadIdentityCredentials(),
      fetch: server.fetch,
    });
    const sandbox = await client.get({ name: "sb-1" });
    await sandbox.fs.read({ path: "/tmp/x" });
    expect(server.mintAuthorizations).toEqual(["Bearer access-1"]);
    expect(server.requests.map((r) => r.authorization)).toEqual([
      "Bearer token-1",
      "Bearer token-1",
    ]);
  });

  it("rejects credentials alongside an Authorization header at construction", () => {
    expect(
      () =>
        new SandboxClient({
          credentials: workloadIdentityCredentials(),
          headers: { Authorization: "Bearer other" },
        }),
    ).toThrow("headers must not set Authorization when credentials is set");
  });

  it("shares the cached token with a clone with the same credentials", async () => {
    const server = fakeServer(() => apiSandbox("sb-1"));
    const client = new SandboxClient({
      credentials: workloadIdentityCredentials(),
      fetch: server.fetch,
    });
    const clone = client.withOptions({ teamId: "team-2" });
    await client.getInfo({ name: "sb-1" });
    await clone.getInfo({ name: "sb-1" });
    expect(server.mints()).toBe(1);
  });

  it("mints a separate token for a clone with other credentials", async () => {
    const server = fakeServer(() => apiSandbox("sb-1"));
    const client = new SandboxClient({
      credentials: workloadIdentityCredentials(),
      fetch: server.fetch,
    });
    const clone = client.withOptions({ credentials: workloadIdentityCredentials() });
    await client.getInfo({ name: "sb-1" });
    await clone.getInfo({ name: "sb-1" });
    expect(server.mints()).toBe(2);
    expect(server.requests.map((r) => r.authorization)).toEqual([
      "Bearer token-1",
      "Bearer token-2",
    ]);
  });
});
