import {
  type Sandbox,
  SandboxApiError,
  type SandboxScheduleExecutionInfo,
  type SandboxScheduleInfo,
} from "@basetenlabs/sandbox";
import { beforeAll, describe, expect, inject, it, onTestFinished } from "vitest";
import { e2eEnabled, sandboxClient, uniqueName } from "./harness";

// Bound on a one-time schedule running after its delay. Not yet run on
// staging; the scheduler fires within about a minute of the set time.
const RUN_WAIT_MS = 150_000;
const RUN_POLL_MS = 2000;

// The delay plus the run wait.
const RUN_TEST_TIMEOUT_MS = 200_000;

describe.runIf(e2eEnabled())("SandboxSchedules", () => {
  let sandbox: Sandbox;

  beforeAll(async () => {
    sandbox = await sandboxClient().get({ name: inject("sandboxName") });
  });

  // Deletes a schedule after the test, unless the test already did or, for a
  // one-time schedule, the server removed it after its run.
  function deleteAfterTest(id: string): void {
    onTestFinished(async () => {
      await sandbox.schedules.delete({ id }).catch((err: unknown) => {
        if (!(err instanceof SandboxApiError && err.status === 404)) throw err;
      });
    });
  }

  it("creates, reads, lists, updates, and deletes a cron schedule", async ({ signal }) => {
    const started = Date.now();
    const processName = uniqueName();
    // Once a year, so it never runs during the test.
    const created = await sandbox.schedules.create({
      trigger: { type: "CRON", expression: "0 0 1 1 *" },
      input: {
        command: "echo hello",
        name: processName,
        envs: { E2E_SCHEDULE_SECRET: { value: "secret-value", secret: false } },
        workingDir: "/tmp",
        keepAlive: false,
        timeoutMs: 60_000,
      },
      maxExecutionsRetained: 3,
      callOptions: { signal },
    });
    deleteAfterTest(created.id);
    expect(created.sandboxName).toBe(sandbox.name);
    expect(created.trigger).toEqual({ type: "CRON", expression: "0 0 1 1 *" });
    expect(created.input).toMatchObject({
      command: "echo hello",
      name: processName,
      workingDir: "/tmp",
      keepAlive: false,
      timeoutMs: 60_000,
    });
    // Every value is masked as a secret, even one sent with secret false.
    expect(created.input.envs).toEqual({ E2E_SCHEDULE_SECRET: { value: "****", secret: true } });
    expect(created.maxExecutionsRetained).toBe(3);
    expectWithinRun(started, created.createdAt);
    expectWithinRun(started, created.updatedAt);

    expect(await sandbox.schedules.getInfo({ id: created.id })).toEqual(created);
    const listed: SandboxScheduleInfo[] = [];
    for await (const schedule of sandbox.schedules.list({ callOptions: { signal } })) {
      listed.push(schedule);
    }
    expect(listed.filter((s) => s.id === created.id)).toEqual([created]);

    const updated = await sandbox.schedules.update({
      id: created.id,
      trigger: { type: "CRON", expression: "0 0 2 1 *" },
      maxExecutionsRetained: 5,
      callOptions: { signal },
    });
    expect(updated.trigger).toEqual({ type: "CRON", expression: "0 0 2 1 *" });
    expect(updated.maxExecutionsRetained).toBe(5);
    // The input was not sent, so it stays.
    expect(updated.input).toEqual(created.input);

    const deleted = await sandbox.schedules.delete({ id: created.id, callOptions: { signal } });
    expect(deleted.id).toBe(created.id);
    const gone = await sandbox.schedules.getInfo({ id: created.id }).catch((err) => err);
    expect(gone).toBeInstanceOf(SandboxApiError);
    expect((gone as SandboxApiError).status).toBe(404);
  });

  it(
    "runs a one-time schedule after its delay and lists the execution",
    { timeout: RUN_TEST_TIMEOUT_MS },
    async ({ signal }) => {
      const marker = `/tmp/e2e-schedule-${uniqueName()}`;
      const processName = uniqueName();
      const created = await sandbox.schedules.create({
        trigger: { type: "SLEEP", afterMs: 5000 },
        input: { command: `sh -c 'echo ran > ${marker}'`, name: processName },
        callOptions: { signal },
      });
      deleteAfterTest(created.id);
      // A delay is stored as the time it resolves to.
      expect(created.trigger.type).toBe("AT");

      let execution: SandboxScheduleExecutionInfo | undefined;
      const begun = Date.now();
      while (execution === undefined) {
        for await (const listed of sandbox.schedules.listExecutions({ callOptions: { signal } })) {
          if (listed.scheduleId === created.id) {
            execution = listed;
            break;
          }
        }
        if (execution !== undefined) break;
        if (Date.now() - begun > RUN_WAIT_MS) {
          throw new Error(`schedule ${created.id} did not run within ${RUN_WAIT_MS}ms`);
        }
        await new Promise((resolve) => setTimeout(resolve, RUN_POLL_MS));
      }
      console.log(`schedule ran ${Date.now() - begun}ms after create`);
      expect(execution.sandboxName).toBe(sandbox.name);
      expect([execution.status, execution.statusCode, execution.error]).toEqual([
        "SUCCEEDED",
        200,
        undefined,
      ]);
      expect(execution.processName?.startsWith(processName)).toBe(true);
      expect(execution.executedAt).toBeInstanceOf(Date);

      // The execution says the sandbox accepted the command; the file says it ran.
      const process = await sandbox.process.wait({
        identifier: execution.processName!,
        callOptions: { signal },
      });
      expect(process.exitCode).toBe(0);
      expect((await sandbox.fs.read({ path: marker })).trim()).toBe("ran");
    },
  );
});

// Catches timestamp format and zone mistakes, allowing for clock skew.
function expectWithinRun(since: number, timestamp: Date | undefined): void {
  const skew = 5 * 60_000;
  expect(timestamp).toBeDefined();
  expect(timestamp!.getTime()).toBeGreaterThanOrEqual(since - skew);
  expect(timestamp!.getTime()).toBeLessThanOrEqual(Date.now() + skew);
}
