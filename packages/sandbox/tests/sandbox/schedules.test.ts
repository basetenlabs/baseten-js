import { describe, expect, it } from "vitest";
import {
  type Sandbox,
  SandboxApiError,
  SandboxClient,
  type SandboxScheduleExecutionInfo,
  type SandboxScheduleInfo,
} from "../../src/index";

interface Recorded {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
}

const SCHEDULES_PATH = "/v1/sandboxes/instances/sb/schedules";
const EXECUTIONS_PATH = "/v1/sandboxes/instances/sb/schedule_executions";

const apiSchedule = {
  id: "schedule-0",
  sandbox_name: "sb",
  type: "CRON",
  value: "0 8 * * 1-5",
  input: {
    command: "python train.py",
    name: "training-job",
    envs: [{ name: "API_TOKEN", value: "****", secret: true }],
    working_dir: "/app",
    keep_alive: false,
    timeout: 3600,
  },
  max_executions_retained: 100,
  created_at: "2026-09-16T22:02:11Z",
  updated_at: "2026-09-18T09:30:00Z",
  created_by: "sandbox-automation",
  updated_by: "someone",
};

const scheduleInfo: SandboxScheduleInfo = {
  id: "schedule-0",
  sandboxName: "sb",
  trigger: { type: "CRON", expression: "0 8 * * 1-5" },
  input: {
    command: "python train.py",
    name: "training-job",
    envs: { API_TOKEN: { value: "****", secret: true } },
    workingDir: "/app",
    keepAlive: false,
    timeoutMs: 3_600_000,
  },
  maxExecutionsRetained: 100,
  createdAt: new Date("2026-09-16T22:02:11Z"),
  updatedAt: new Date("2026-09-18T09:30:00Z"),
  createdBy: "sandbox-automation",
  updatedBy: "someone",
};

const apiExecution = {
  id: "00000000000000000042",
  schedule_id: "schedule-0",
  sandbox_name: "sb",
  status: "SUCCEEDED",
  status_code: 200,
  executed_at: "2026-09-17T08:00:00Z",
  process_name: "training-job-42",
  error: "",
  timeout: 3600,
};

const camel = (key: string) => key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

// A sandbox named "sb" in team "team-1" whose control plane requests go to
// route, recorded first. Getting the sandbox itself is answered and not
// recorded.
async function fakeSchedules(route: (request: Recorded) => Response) {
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
  return { client, schedules: sandbox.schedules, requests };
}

describe("SandboxSchedules", () => {
  it("creates, sending only set fields, and maps the record", async () => {
    const { schedules, requests } = await fakeSchedules(() =>
      Response.json(apiSchedule, { status: 201 }),
    );
    const info = await schedules.create({
      trigger: { type: "CRON", expression: "0 8 * * 1-5" },
      input: { command: "python train.py", envs: {} },
    });
    expect(`${requests[0]!.method} ${requests[0]!.path}`).toBe(`POST ${SCHEDULES_PATH}`);
    expect(requests[0]!.query.get("team_id")).toBe("team-1");
    expect(requests[0]!.body).toEqual({
      type: "CRON",
      value: "0 8 * * 1-5",
      input: { command: "python train.py", envs: [] },
    });
    expect(info).toEqual(scheduleInfo);
  });

  it("creates with every field mapped", async () => {
    const { schedules, requests } = await fakeSchedules(() =>
      Response.json(apiSchedule, { status: 201 }),
    );
    await schedules.create({
      trigger: { type: "AT", at: new Date("2026-07-01T09:00:00Z") },
      input: {
        command: "python train.py",
        name: "training-job",
        envs: { EPOCHS: { value: "10", secret: false } },
        workingDir: "/app",
        keepAlive: false,
        timeoutMs: 1500,
      },
      maxExecutionsRetained: 5,
    });
    await schedules.create({
      trigger: { type: "SLEEP", afterMs: 1_800_000 },
      input: { command: "true", timeoutMs: 0 },
    });
    expect(requests.map((r) => r.body)).toEqual([
      {
        type: "AT",
        value: "2026-07-01T09:00:00.000Z",
        input: {
          command: "python train.py",
          name: "training-job",
          envs: [{ name: "EPOCHS", value: "10", secret: false }],
          working_dir: "/app",
          keep_alive: false,
          // Rounded up to whole seconds.
          timeout: 2,
        },
        max_executions_retained: 5,
      },
      { type: "SLEEP", value: "1800000ms", input: { command: "true", timeout: 0 } },
    ]);
  });

  it("rejects values that would silently misbehave, before any call", async () => {
    const { schedules, requests } = await fakeSchedules(() => Response.json(apiSchedule));
    const input = { command: "true" };
    const cron = { type: "CRON", expression: "* * * * *" } as const;
    const calls: Record<string, () => Promise<unknown>> = {
      "NaN sleep": () => schedules.create({ trigger: { type: "SLEEP", afterMs: NaN }, input }),
      "negative sleep": () => schedules.create({ trigger: { type: "SLEEP", afterMs: -1 }, input }),
      "infinite sleep": () =>
        schedules.create({ trigger: { type: "SLEEP", afterMs: Infinity }, input }),
      "NaN timeout": () => schedules.create({ trigger: cron, input: { ...input, timeoutMs: NaN } }),
      "negative timeout": () =>
        schedules.update({ id: "schedule-0", input: { ...input, timeoutMs: -1000 } }),
      "NaN max executions": () =>
        schedules.create({ trigger: cron, input, maxExecutionsRetained: NaN }),
      "zero max executions": () => schedules.update({ id: "schedule-0", maxExecutionsRetained: 0 }),
      "over 1000 max executions": () =>
        schedules.update({ id: "schedule-0", maxExecutionsRetained: 1001 }),
      "fractional max executions": () =>
        schedules.update({ id: "schedule-0", maxExecutionsRetained: 1.5 }),
    };
    for (const [name, call] of Object.entries(calls)) {
      await expect(call(), name).rejects.toThrow(RangeError);
    }
    expect(requests).toEqual([]);
  });

  it("gets info", async () => {
    const { schedules, requests } = await fakeSchedules(() => Response.json(apiSchedule));
    expect(await schedules.getInfo({ id: "schedule-0" })).toEqual(scheduleInfo);
    expect(`${requests[0]!.method} ${requests[0]!.path}`).toBe(`GET ${SCHEDULES_PATH}/schedule-0`);
  });

  it("maps every field of the record", async () => {
    const { schedules } = await fakeSchedules(() => Response.json(apiSchedule));
    const info = await schedules.getInfo({ id: "schedule-0" });
    // The type and value become the trigger.
    const { type: _type, value: _value, ...rest } = apiSchedule;
    expect(Object.keys(info).sort()).toEqual([...Object.keys(rest).map(camel), "trigger"].sort());
    expect(Object.keys(info.input).sort()).toEqual(
      Object.keys(apiSchedule.input)
        .map(camel)
        .map((key) => (key === "timeout" ? "timeoutMs" : key))
        .sort(),
    );
  });

  it("reads an AT schedule, which a SLEEP one becomes, as a time", async () => {
    const { schedules } = await fakeSchedules(() =>
      Response.json({
        ...apiSchedule,
        type: "AT",
        value: "2026-07-01T09:00:00Z",
        input: { command: "true" },
      }),
    );
    const info = await schedules.getInfo({ id: "schedule-0" });
    expect(info.trigger).toEqual({ type: "AT", at: new Date("2026-07-01T09:00:00Z") });
    expect(info.input).toEqual({
      command: "true",
      name: undefined,
      envs: {},
      workingDir: undefined,
      keepAlive: undefined,
      timeoutMs: undefined,
    });
  });

  it("reads a schedule type this version does not know as OTHER", async () => {
    const { schedules } = await fakeSchedules(() =>
      Response.json({ ...apiSchedule, type: "EVERY", value: "5m" }),
    );
    const info = await schedules.getInfo({ id: "schedule-0" });
    expect(info.trigger).toEqual({ type: "OTHER", serverType: "EVERY", value: "5m" });
  });

  it("lists across pages", async () => {
    const { schedules, requests } = await fakeSchedules((request) =>
      request.query.get("cursor") === null
        ? Response.json({
            items: [{ ...apiSchedule, id: "a" }],
            pagination: { has_more: true, cursor: "c1" },
          })
        : Response.json({
            items: [{ ...apiSchedule, id: "b" }],
            pagination: { has_more: false },
          }),
    );
    const ids: string[] = [];
    for await (const info of schedules.list({ pageSize: 1 })) ids.push(info.id);
    expect(ids).toEqual(["a", "b"]);
    expect(requests.map((r) => r.query.get("cursor"))).toEqual([null, "c1"]);
    expect(requests[0]!.query.get("limit")).toBe("1");
  });

  it("updates, sending only set fields", async () => {
    const { schedules, requests } = await fakeSchedules(() => Response.json(apiSchedule));
    await schedules.update({
      id: "schedule-0",
      trigger: { type: "CRON", expression: "0 9 * * 1-5" },
    });
    await schedules.update({
      id: "schedule-0",
      input: { command: "true" },
      maxExecutionsRetained: 1,
    });
    await schedules.update({ id: "schedule-0" });
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      `PATCH ${SCHEDULES_PATH}/schedule-0`,
      `PATCH ${SCHEDULES_PATH}/schedule-0`,
      `PATCH ${SCHEDULES_PATH}/schedule-0`,
    ]);
    expect(requests.map((r) => r.body)).toEqual([
      { type: "CRON", value: "0 9 * * 1-5" },
      { input: { command: "true" }, max_executions_retained: 1 },
      {},
    ]);
  });

  it("deletes, returning the record", async () => {
    const { schedules, requests } = await fakeSchedules(() => Response.json(apiSchedule));
    expect(await schedules.delete({ id: "schedule-0" })).toEqual(scheduleInfo);
    expect(`${requests[0]!.method} ${requests[0]!.path}`).toBe(
      `DELETE ${SCHEDULES_PATH}/schedule-0`,
    );
  });

  it("lists executions across pages and maps them", async () => {
    const { schedules, requests } = await fakeSchedules((request) =>
      request.query.get("cursor") === null
        ? Response.json({ items: [apiExecution], pagination: { has_more: true, cursor: "c1" } })
        : Response.json({
            items: [{ id: "1", schedule_id: "schedule-0", sandbox_name: "sb", status: "FAILED" }],
            pagination: { has_more: false },
          }),
    );
    const executions: SandboxScheduleExecutionInfo[] = [];
    for await (const execution of schedules.listExecutions({ pageSize: 1 })) {
      executions.push(execution);
    }
    expect(executions).toEqual<SandboxScheduleExecutionInfo[]>([
      {
        id: "00000000000000000042",
        scheduleId: "schedule-0",
        sandboxName: "sb",
        status: "SUCCEEDED",
        statusCode: 200,
        executedAt: new Date("2026-09-17T08:00:00Z"),
        processName: "training-job-42",
        error: "",
        timeoutMs: 3_600_000,
      },
      {
        id: "1",
        scheduleId: "schedule-0",
        sandboxName: "sb",
        status: "FAILED",
        statusCode: undefined,
        executedAt: undefined,
        processName: undefined,
        error: undefined,
        timeoutMs: undefined,
      },
    ]);
    expect(Object.keys(executions[0]!).sort()).toEqual(
      Object.keys(apiExecution)
        .map(camel)
        .map((key) => (key === "timeout" ? "timeoutMs" : key))
        .sort(),
    );
    expect(requests.map((r) => `${r.path}?cursor=${r.query.get("cursor")}`)).toEqual([
      `${EXECUTIONS_PATH}?cursor=null`,
      `${EXECUTIONS_PATH}?cursor=c1`,
    ]);
  });

  it("converts API errors", async () => {
    const { schedules } = await fakeSchedules(() =>
      Response.json({ code: "NOT_FOUND", message: "no schedule" }, { status: 404 }),
    );
    const err = await schedules.getInfo({ id: "gone" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxApiError);
    expect((err as SandboxApiError).status).toBe(404);
  });

  it("fails every call on a sandbox from a URL", async () => {
    const { client, requests } = await fakeSchedules(() => Response.json({}));
    const schedules = client.sandboxFromUrl({ url: "https://sb.example" }).schedules;
    const create = {
      trigger: { type: "CRON", expression: "* * * * *" },
      input: { command: "true" },
    } as const;
    const calls: Record<string, () => Promise<unknown>> = {
      create: () => schedules.create(create),
      getInfo: () => schedules.getInfo({ id: "schedule-0" }),
      list: () => schedules.list().next(),
      update: () => schedules.update({ id: "schedule-0" }),
      delete: () => schedules.delete({ id: "schedule-0" }),
      listExecutions: () => schedules.listExecutions().next(),
    };
    for (const [name, call] of Object.entries(calls)) {
      await expect(call(), name).rejects.toThrow("sandboxFromUrl");
    }
    expect(requests).toEqual([]);
  });
});
