import type {
  SandboxSchedule as ApiSandboxSchedule,
  SandboxScheduleExecution as ApiSandboxScheduleExecution,
  SandboxScheduleInput as ApiSandboxScheduleInput,
} from "@basetenlabs/client/managementapi";
import { callControlPlane, paginate } from "../client";
import { type CallOptions, formatDuration, parseDuration } from "../common";
import { optionalDate, type SandboxEnvValue, sandboxEnvsFromApi, sandboxEnvsToApi } from "../info";
import { requireSandboxName, type SandboxManagementContext } from "./context";

/**
 * When a schedule runs its command. Times are in UTC. A `SLEEP` schedule is
 * stored as `AT` the time it resolves to, so it reads back as `AT`.
 */
export type SandboxScheduleTrigger =
  | {
      /** Repeatedly, on a 5-field cron expression in UTC, such as `"0 8 * * 1-5"`. */
      type: "CRON";
      expression: string;
    }
  | {
      /** Once, at a future time. */
      type: "AT";
      at: Date;
    }
  | {
      /** Once, `afterMs` milliseconds after the schedule is created or updated. */
      type: "SLEEP";
      afterMs: number;
    };

/** The command a schedule runs in the sandbox. */
export interface SandboxScheduleInput {
  /** Shell command to run. */
  command: string;

  /** Name of the process each run starts, suffixed with the run's id. Defaults to the schedule's id. */
  name?: string;

  /**
   * Environment variables of the process, by name. Every value is stored
   * encrypted and comes back as `"****"` with `secret` true, whatever
   * `secret` was sent.
   */
  envs?: Record<string, SandboxEnvValue>;

  /** Directory to run the command in. */
  workingDir?: string;

  /** Keeps the sandbox from going on standby while the process runs. Defaults to true. */
  keepAlive?: boolean;

  /**
   * Milliseconds after which the process is killed, rounded up to whole
   * seconds. 0 means never. Defaults to 600s.
   */
  timeoutMs?: number;
}

/**
 * A trigger of a type this version of the SDK does not know, which a newer
 * server can send. It can be read but not sent back in a create or update.
 */
export interface SandboxScheduleOtherTrigger {
  type: "OTHER";
  /** The type the server sent. */
  serverType: string;
  /** The trigger's value as the server sent it. */
  value: string;
}

/** A command that runs in a sandbox on a schedule, as last reported by the control plane. */
export interface SandboxScheduleInfo {
  /** Identifier of the schedule, unique in its sandbox. */
  id: string;

  /** Name of the sandbox the schedule runs in. */
  sandboxName: string;

  trigger: SandboxScheduleTrigger | SandboxScheduleOtherTrigger;

  /**
   * The command the schedule runs. Environment variable values come back
   * masked as `"****"`; sending a masked value back in
   * {@link SandboxSchedules.update} keeps the stored one.
   */
  input: SandboxScheduleInput;

  /**
   * How many past executions of this schedule are kept and listed; recording
   * a new run beyond it deletes the oldest. It does not limit how many times
   * the schedule runs.
   */
  maxExecutionsRetained?: number;

  createdAt?: Date;

  /** When the schedule was last created or changed. */
  updatedAt?: Date;

  /** Who created the schedule. Unset for schedules created before this was recorded. */
  createdBy?: string;

  /** Who last created or changed the schedule. Unset for schedules not changed since this was recorded. */
  updatedBy?: string;
}

/**
 * Whether the sandbox accepted a scheduled command, not whether the command
 * succeeded. Other values may be added, so do not treat this list as
 * exhaustive.
 */
export type SandboxScheduleExecutionStatus = "SUCCEEDED" | "FAILED" | (string & {});

/** One run of a schedule. */
export interface SandboxScheduleExecutionInfo {
  /** Identifier of the run, unique in its schedule. */
  id: string;

  /** Schedule the run belongs to. */
  scheduleId: string;

  /** Sandbox the command ran in. */
  sandboxName: string;

  status: SandboxScheduleExecutionStatus;

  /** HTTP status the sandbox answered when the command was submitted, 0 when it could not be reached. */
  statusCode?: number;

  /** When the command was submitted. */
  executedAt?: Date;

  /**
   * Name of the process the run started. Read its outcome with
   * {@link SandboxProcess.get} or {@link SandboxProcess.logs}.
   */
  processName?: string;

  /** Why the command was not accepted. Unset when it was. */
  error?: string;

  /** Milliseconds after which the run's process is killed. Unset or 0 when never. */
  timeoutMs?: number;
}

/** Request for {@link SandboxSchedules.create}. */
export interface SandboxScheduleCreateRequest {
  trigger: SandboxScheduleTrigger;
  input: SandboxScheduleInput;

  /**
   * How many past executions are kept, from 1 to 1000. It does not limit how
   * many times the schedule runs. The server defaults to 100.
   */
  maxExecutionsRetained?: number;
  callOptions?: CallOptions;
}

/** Request for {@link SandboxSchedules.getInfo}. */
export interface SandboxScheduleGetInfoRequest {
  /** Identifier of the schedule. */
  id: string;
  callOptions?: CallOptions;
}

/** Request for {@link SandboxSchedules.list}. */
export interface SandboxScheduleListRequest {
  /** How many schedules to fetch per underlying request. */
  pageSize?: number;
  callOptions?: CallOptions;
}

/** Request for {@link SandboxSchedules.update}. Unset fields stay unchanged. */
export interface SandboxScheduleUpdateRequest {
  /** Identifier of the schedule. */
  id: string;

  trigger?: SandboxScheduleTrigger;

  /**
   * The command, replacing the whole previous one, so fields left out are
   * reset to their defaults. An environment variable sent back with its
   * masked value `"****"` from {@link SandboxScheduleInfo.input} keeps its
   * stored value.
   */
  input?: SandboxScheduleInput;

  /**
   * How many past executions are kept, from 1 to 1000. Lowering it deletes
   * the oldest runs beyond the new value.
   */
  maxExecutionsRetained?: number;
  callOptions?: CallOptions;
}

/** Request for {@link SandboxSchedules.delete}. */
export interface SandboxScheduleDeleteRequest {
  /** Identifier of the schedule. */
  id: string;
  callOptions?: CallOptions;
}

/** Request for {@link SandboxSchedules.listExecutions}. */
export interface SandboxScheduleListExecutionsRequest {
  /** How many executions to fetch per underlying request. */
  pageSize?: number;
  callOptions?: CallOptions;
}

/**
 * Commands the platform runs in a sandbox on a schedule: repeatedly on a cron
 * expression, or once at a time or after a delay. The sandbox is started if
 * it is on standby. Obtained from {@link Sandbox.schedules}. Schedules need
 * the sandbox's name, so every call fails on a sandbox from
 * {@link SandboxClient.sandboxFromUrl}.
 */
export class SandboxSchedules {
  readonly #context: SandboxManagementContext;

  /** @internal Obtained from {@link Sandbox.schedules}. */
  constructor(context: SandboxManagementContext) {
    this.#context = context;
  }

  /**
   * Creates a schedule. A one-time schedule is removed once it has run, and
   * its executions stay listed. A sandbox holds at most 100 schedules.
   */
  async create(request: SandboxScheduleCreateRequest): Promise<SandboxScheduleInfo> {
    const sandboxName = requireSandboxName(this.#context, "schedules");
    const trigger = scheduleTriggerToApi(request.trigger);
    const input = scheduleInputToApi(request.input);
    const maxExecutionsRetained = checkMaxExecutionsRetained(request.maxExecutionsRetained);
    const schedule = await callControlPlane(() =>
      this.#context.api(request.callOptions?.signal).createSandboxSchedule({
        sandbox_name: sandboxName,
        params: { team_id: this.#context.teamId },
        request: { ...trigger, input, max_executions_retained: maxExecutionsRetained },
      }),
    );
    return scheduleInfoFromApi(schedule);
  }

  /** Gets a schedule's current record. */
  async getInfo(request: SandboxScheduleGetInfoRequest): Promise<SandboxScheduleInfo> {
    const sandboxName = requireSandboxName(this.#context, "schedules");
    const schedule = await callControlPlane(() =>
      this.#context.api(request.callOptions?.signal).getSandboxSchedule({
        sandbox_name: sandboxName,
        schedule_id: request.id,
        params: { team_id: this.#context.teamId },
      }),
    );
    return scheduleInfoFromApi(schedule);
  }

  /** Lists the sandbox's schedules, newest first, fetching further pages as iteration reaches them. */
  async *list(
    request: SandboxScheduleListRequest = {},
  ): AsyncGenerator<SandboxScheduleInfo, void, undefined> {
    const sandboxName = requireSandboxName(this.#context, "schedules");
    const schedules = paginate("schedule list", (cursor) =>
      this.#context.api(request.callOptions?.signal).listSandboxSchedules({
        sandbox_name: sandboxName,
        params: { team_id: this.#context.teamId, cursor, limit: request.pageSize },
      }),
    );
    for await (const schedule of schedules) yield scheduleInfoFromApi(schedule);
  }

  /** Updates a schedule, returning its record after the change. */
  async update(request: SandboxScheduleUpdateRequest): Promise<SandboxScheduleInfo> {
    const sandboxName = requireSandboxName(this.#context, "schedules");
    const trigger =
      request.trigger === undefined ? undefined : scheduleTriggerToApi(request.trigger);
    const input = request.input === undefined ? undefined : scheduleInputToApi(request.input);
    const maxExecutionsRetained = checkMaxExecutionsRetained(request.maxExecutionsRetained);
    const schedule = await callControlPlane(() =>
      this.#context.api(request.callOptions?.signal).updateSandboxSchedule({
        sandbox_name: sandboxName,
        schedule_id: request.id,
        params: { team_id: this.#context.teamId },
        request: { ...trigger, input, max_executions_retained: maxExecutionsRetained },
      }),
    );
    return scheduleInfoFromApi(schedule);
  }

  /** Stops and deletes a schedule, returning its record. Its executions stay listed until they expire. */
  async delete(request: SandboxScheduleDeleteRequest): Promise<SandboxScheduleInfo> {
    const sandboxName = requireSandboxName(this.#context, "schedules");
    const schedule = await callControlPlane(() =>
      this.#context.api(request.callOptions?.signal).deleteSandboxSchedule({
        sandbox_name: sandboxName,
        schedule_id: request.id,
        params: { team_id: this.#context.teamId },
      }),
    );
    return scheduleInfoFromApi(schedule);
  }

  /**
   * Lists the runs of the sandbox's schedules, newest first, fetching further
   * pages as iteration reaches them.
   */
  async *listExecutions(
    request: SandboxScheduleListExecutionsRequest = {},
  ): AsyncGenerator<SandboxScheduleExecutionInfo, void, undefined> {
    const sandboxName = requireSandboxName(this.#context, "schedules");
    const executions = paginate("schedule execution list", (cursor) =>
      this.#context.api(request.callOptions?.signal).listSandboxScheduleExecutions({
        sandbox_name: sandboxName,
        params: { team_id: this.#context.teamId, cursor, limit: request.pageSize },
      }),
    );
    for await (const execution of executions) yield scheduleExecutionInfoFromApi(execution);
  }
}

// Checked here, since NaN would be sent as null and the server would silently
// apply its default instead.
function checkMaxExecutionsRetained(value: number | undefined): number | undefined {
  if (value !== undefined && !(Number.isInteger(value) && value >= 1 && value <= 1000)) {
    throw new RangeError(
      `maxExecutionsRetained must be an integer from 1 to 1000, got ${String(value)}`,
    );
  }
  return value;
}

// Checked here, since NaN or a negative value would otherwise be sent as null
// or rounded, and silently change when the command runs or how long it may.
function checkMilliseconds(value: number, what: string): number {
  if (!(Number.isFinite(value) && value >= 0)) {
    throw new RangeError(`${what} must be a finite number of at least 0, got ${String(value)}`);
  }
  return value;
}

function scheduleTriggerToApi(
  trigger: SandboxScheduleTrigger,
): Pick<ApiSandboxSchedule, "type" | "value"> {
  switch (trigger.type) {
    case "CRON":
      return { type: "CRON", value: trigger.expression };
    case "AT":
      return { type: "AT", value: trigger.at.toISOString() };
    case "SLEEP":
      return {
        type: "SLEEP",
        value: formatDuration(checkMilliseconds(trigger.afterMs, "trigger.afterMs")),
      };
  }
}

function scheduleInputToApi(input: SandboxScheduleInput): ApiSandboxScheduleInput {
  return {
    command: input.command,
    name: input.name,
    envs: input.envs === undefined ? undefined : sandboxEnvsToApi(input.envs),
    working_dir: input.workingDir,
    keep_alive: input.keepAlive,
    timeout:
      input.timeoutMs === undefined
        ? undefined
        : Math.ceil(checkMilliseconds(input.timeoutMs, "input.timeoutMs") / 1000),
  };
}

function scheduleInfoFromApi(schedule: ApiSandboxSchedule): SandboxScheduleInfo {
  return {
    id: schedule.id,
    sandboxName: schedule.sandbox_name,
    trigger: scheduleTriggerFromApi(schedule),
    input: {
      command: schedule.input.command,
      name: schedule.input.name,
      envs: sandboxEnvsFromApi(schedule.input.envs),
      workingDir: schedule.input.working_dir,
      keepAlive: schedule.input.keep_alive,
      timeoutMs: secondsToMs(schedule.input.timeout),
    },
    maxExecutionsRetained: schedule.max_executions_retained,
    createdAt: optionalDate(schedule.created_at),
    updatedAt: optionalDate(schedule.updated_at),
    createdBy: schedule.created_by,
    updatedBy: schedule.updated_by,
  };
}

function scheduleTriggerFromApi(
  schedule: ApiSandboxSchedule,
): SandboxScheduleTrigger | SandboxScheduleOtherTrigger {
  switch (schedule.type) {
    case "CRON":
      return { type: "CRON", expression: schedule.value };
    case "AT":
      return { type: "AT", at: new Date(schedule.value) };
    case "SLEEP":
      return {
        type: "SLEEP",
        afterMs: parseDuration(schedule.value, `schedule ${schedule.id} sleep`),
      };
  }
  // The generated type lists every type the spec knows; a newer server may
  // send another, kept as is so one such schedule does not break a list.
  return { type: "OTHER", serverType: schedule.type, value: schedule.value };
}

function scheduleExecutionInfoFromApi(
  execution: ApiSandboxScheduleExecution,
): SandboxScheduleExecutionInfo {
  return {
    id: execution.id,
    scheduleId: execution.schedule_id,
    sandboxName: execution.sandbox_name,
    status: execution.status,
    statusCode: execution.status_code,
    executedAt: optionalDate(execution.executed_at),
    processName: execution.process_name,
    error: execution.error,
    timeoutMs: secondsToMs(execution.timeout),
  };
}

function secondsToMs(seconds: number | undefined): number | undefined {
  return seconds === undefined ? undefined : seconds * 1000;
}
