import type {
  Sandbox as ApiSandbox,
  SandboxEnv as ApiSandboxEnv,
  SandboxExpirationPolicy as ApiSandboxExpirationPolicy,
  SandboxFilesystem as ApiSandboxFilesystem,
  SandboxFirewallConfig as ApiSandboxFirewallConfig,
  SandboxLifecycle as ApiSandboxLifecycle,
  SandboxNetwork as ApiSandboxNetwork,
  SandboxPort as ApiSandboxPort,
  SandboxVolumeAttachment as ApiSandboxVolumeAttachment,
} from "@basetenlabs/client/managementapi";
import { formatDuration, parseDuration } from "./common";

/**
 * Deployment status of a sandbox. Only `DEPLOYED` sandboxes run commands.
 * Other values may be added, so do not treat this list as exhaustive.
 */
export type SandboxStatus =
  | "DEPLOYING"
  | "DEPLOYED"
  | "FAILED"
  | "DEACTIVATING"
  | "DEACTIVATED"
  | "DELETING"
  | "TERMINATED"
  | "ARCHIVING"
  | "ARCHIVED"
  | "UNARCHIVING"
  | "BUILDING"
  | "UPLOADING"
  | (string & {});

/** Value of an environment variable in a sandbox. */
export interface SandboxEnvValue {
  value: string;

  /**
   * Whether the value is a secret. Defaults to true. Secret values come back
   * masked as `"****"`.
   */
  secret?: boolean;
}

/** When a sandbox is deleted automatically, and how long its record stays after. */
export interface SandboxLifecycle {
  /**
   * Conditions for deleting the sandbox. Whichever is met first applies.
   * Replaces all previous policies when updated.
   */
  expirationPolicies?: SandboxExpirationPolicy[];

  /**
   * Milliseconds the record stays after the sandbox terminates, for log
   * access. The server defaults to 5 minutes.
   */
  terminatedRetentionMs?: number;
}

/**
 * A condition for acting on a sandbox automatically. Durations the server
 * reports in days or weeks convert at 24 hours per day.
 */
export type SandboxExpirationPolicy =
  | {
      /** After `afterMs` milliseconds without activity. */
      type: "TTL_IDLE";
      afterMs: number;
      action?: SandboxExpirationAction;
    }
  | {
      /** `afterMs` milliseconds after creation, regardless of activity. */
      type: "TTL_MAX_AGE";
      afterMs: number;
      action?: SandboxExpirationAction;
    }
  | {
      /** At a fixed time. */
      type: "DATE";
      at: Date;
      action?: SandboxExpirationAction;
    };

/**
 * What an expiration policy does when met. `DELETE` when unset. Other values
 * may be added, so do not treat this list as exhaustive.
 */
export type SandboxExpirationAction = "DELETE" | (string & {});

/** A port the sandbox exposes. */
export interface SandboxPort {
  /** Port number in the sandbox, 1 to 65535. */
  target: number;
  name?: string;
  protocol?: SandboxPortProtocol;
}

/** Protocol of a sandbox port. Other values may be added, so do not treat this list as exhaustive. */
export type SandboxPortProtocol = "HTTP" | "TCP" | "UDP" | "TLS" | (string & {});

/**
 * Filesystem configuration of a sandbox, fixed at creation. The filesystem is
 * held in memory, so files written count against the sandbox's memory.
 */
export interface SandboxFileSystemOptions {
  /**
   * Maximum memory the filesystem can use. A percentage of the sandbox's
   * memory such as `"80%"`, a size such as `"2Gi"`, or a number of megabytes.
   * The server defaults to 80%.
   */
  maxMemoryUsage?: string | number;
}

/** A persistent volume mounted in a sandbox, fixed at creation. */
export interface SandboxVolumeMount {
  /** Name of the volume. */
  name: string;

  /** Absolute path the volume is mounted at. */
  mountPath: string;

  /** Whether the volume is mounted read-only. Defaults to false. */
  readOnly?: boolean;
}

/**
 * Network configuration of a sandbox, fixed at creation. Setting any of it
 * requires the sandbox network feature for the team; without it, creation
 * fails with a `SandboxApiError` with status 403.
 */
export interface SandboxNetwork {
  /**
   * Restricts outbound traffic to the platform proxy. Enforced on the host,
   * so processes that ignore the proxy settings cannot bypass it.
   */
  firewall?: SandboxNetworkFirewall;

  /** Routes the sandbox's HTTP traffic through the platform proxy. */
  proxy?: SandboxNetworkProxy;
}

/** Firewall applied to a sandbox's outbound traffic. */
export interface SandboxNetworkFirewall {
  /**
   * Rulesets to apply. `default` applies no restriction; `proxy` allows
   * outbound traffic only to the platform proxy and requires
   * {@link SandboxNetwork.proxy}.
   */
  rulesets?: SandboxNetworkFirewallRuleset[];
}

/**
 * A firewall ruleset. Other values may be added, so do not treat this list as
 * exhaustive.
 */
export type SandboxNetworkFirewallRuleset = "default" | "proxy" | (string & {});

/**
 * Platform proxy settings. Domains may use wildcards such as
 * `*.example.com`.
 *
 * The domain filters apply only to traffic that goes through the proxy, which
 * a process can avoid by ignoring the proxy environment variables. To enforce
 * them on every process, also set the `proxy` ruleset in
 * {@link SandboxNetwork.firewall}.
 *
 * On creation, an unset field and an empty one mean the same. In
 * {@link SandboxInfo}, every field is set, and is empty when there is nothing
 * configured.
 */
export interface SandboxNetworkProxy {
  /**
   * When not empty, only these domains are reachable through the proxy. Cannot
   * be combined with `forbiddenDomains`.
   */
  allowedDomains?: string[];

  /**
   * Domains not reachable through the proxy. Cannot be combined with
   * `allowedDomains`.
   */
  forbiddenDomains?: string[];

  /**
   * Domains reached directly rather than through the proxy. Localhost, private
   * ranges, `.local` and `.internal` always bypass it. Do not combine with the
   * `proxy` firewall ruleset, which blocks direct connections to these domains.
   */
  bypass?: string[];

  /** Headers and body fields to inject into requests, by destination. */
  routing?: SandboxNetworkProxyRoutingRule[];
}

/**
 * Headers and body fields the proxy injects into requests to some destinations.
 *
 * On creation, an unset field and an empty one mean the same. In
 * {@link SandboxInfo}, every field but `secrets` is set, and is empty when
 * there is nothing configured.
 */
export interface SandboxNetworkProxyRoutingRule {
  /** Domains the rule applies to. `["*"]` applies it to every destination. */
  destinations?: string[];

  /** Headers to inject. Values may reference a secret as `{{SECRET:name}}`. */
  headers?: Record<string, string>;

  /** Body fields to inject. Values may reference a secret as `{{SECRET:name}}`. */
  body?: Record<string, string>;

  /**
   * Secret values by name, for `headers` and `body` to reference. Write-only:
   * never returned, so always unset in {@link SandboxInfo}.
   */
  secrets?: Record<string, string>;
}

/** A sandbox as last reported by the control plane. */
export interface SandboxInfo {
  /** Unique name of the sandbox, assigned by the server when not given at creation. */
  name: string;

  /** Base URL of the sandbox's execution API, once it has one. */
  url?: string;

  status: SandboxStatus;

  /** Image reference, including its tag. */
  image?: string;

  /** Memory in megabytes. */
  memory?: number;

  /** Number of vCPUs the sandbox runs with. */
  cpu?: number;

  region?: string;

  /**
   * Environment variables, by name. Secret values are masked, so passing
   * these back to an update overwrites their real values with the masks.
   */
  envs: Record<string, SandboxEnvValue>;
  labels: Record<string, string>;

  /** Caller-owned identifier for external lookups. */
  externalId?: string;

  lifecycle?: SandboxLifecycle;
  ports: SandboxPort[];
  filesystem?: SandboxFileSystemOptions;

  /** Persistent volumes mounted in the sandbox. */
  volumes: SandboxVolumeMount[];

  /** Network configuration, without the routing rules' secrets. */
  network?: SandboxNetwork;

  createdAt: Date;
  updatedAt?: Date;
  createdBy?: string;
  updatedBy?: string;
  lastUsedAt?: Date;

  /** Milliseconds left before automatic deletion, when expiration is configured. */
  expiresInMs?: number;
}

/** Converts the control plane's sandbox record. */
export function sandboxInfoFromApi(sandbox: ApiSandbox): SandboxInfo {
  return {
    name: sandbox.name,
    url: sandbox.url,
    status: sandbox.status,
    image: sandbox.image,
    memory: sandbox.memory,
    cpu: sandbox.cpu,
    region: sandbox.region,
    envs: sandboxEnvsFromApi(sandbox.envs),
    labels: { ...sandbox.labels },
    externalId: sandbox.external_id,
    lifecycle:
      sandbox.lifecycle === undefined ? undefined : sandboxLifecycleFromApi(sandbox.lifecycle),
    ports: sandboxPortsFromApi(sandbox.ports),
    filesystem:
      sandbox.filesystem === undefined
        ? undefined
        : { maxMemoryUsage: sandbox.filesystem.max_memory_usage },
    volumes: (sandbox.volumes ?? []).map((volume) => ({
      name: volume.name,
      mountPath: volume.mount_path,
      readOnly: volume.read_only,
    })),
    network: sandbox.network === undefined ? undefined : sandboxNetworkFromApi(sandbox.network),
    createdAt: new Date(sandbox.created_at),
    updatedAt: optionalDate(sandbox.updated_at),
    createdBy: sandbox.created_by,
    updatedBy: sandbox.updated_by,
    lastUsedAt: optionalDate(sandbox.last_used_at),
    expiresInMs: sandbox.expires_in === undefined ? undefined : sandbox.expires_in * 1000,
  };
}

/** Converts environment variables to the control plane's form. */
export function sandboxEnvsToApi(envs: Record<string, SandboxEnvValue>): ApiSandboxEnv[] {
  return Object.entries(envs).map(([name, { value, secret }]) => ({ name, value, secret }));
}

/** Converts a lifecycle to the control plane's form. */
export function sandboxLifecycleToApi(lifecycle: SandboxLifecycle): ApiSandboxLifecycle {
  return {
    expiration_policies: lifecycle.expirationPolicies?.map(expirationPolicyToApi),
    terminated_retention:
      lifecycle.terminatedRetentionMs === undefined
        ? undefined
        : formatDuration(lifecycle.terminatedRetentionMs),
  };
}

/** Converts ports to the control plane's form. */
export function sandboxPortsToApi(ports: SandboxPort[]): ApiSandboxPort[] {
  // The generated type lists only the known protocols; others pass through.
  return ports.map(({ target, name, protocol }) => ({
    target,
    name,
    protocol: protocol as ApiSandboxPort["protocol"],
  }));
}

/** Converts a filesystem configuration to the control plane's form. */
export function sandboxFileSystemToApi(filesystem: SandboxFileSystemOptions): ApiSandboxFilesystem {
  return { max_memory_usage: filesystem.maxMemoryUsage };
}

/** Converts volume mounts to the control plane's form. */
export function sandboxVolumesToApi(volumes: SandboxVolumeMount[]): ApiSandboxVolumeAttachment[] {
  return volumes.map((volume) => ({
    name: volume.name,
    mount_path: volume.mountPath,
    read_only: volume.readOnly,
  }));
}

/** Converts a network configuration to the control plane's form. */
export function sandboxNetworkToApi(network: SandboxNetwork): ApiSandboxNetwork {
  const { firewall, proxy } = network;
  return {
    // The generated type lists only the known rulesets; others pass through.
    firewall:
      firewall === undefined
        ? undefined
        : { rulesets: firewall.rulesets as ApiSandboxFirewallConfig["rulesets"] },
    proxy:
      proxy === undefined
        ? undefined
        : {
            allowed_domains: proxy.allowedDomains,
            forbidden_domains: proxy.forbiddenDomains,
            bypass: proxy.bypass,
            routing: proxy.routing?.map(({ destinations, headers, body, secrets }) => ({
              destinations,
              headers,
              body,
              secrets,
            })),
          },
  };
}

function sandboxNetworkFromApi(network: ApiSandboxNetwork): SandboxNetwork {
  const { firewall, proxy } = network;
  return {
    firewall: firewall === undefined ? undefined : { rulesets: firewall.rulesets },
    proxy:
      proxy === undefined
        ? undefined
        : {
            allowedDomains: proxy.allowed_domains ?? [],
            forbiddenDomains: proxy.forbidden_domains ?? [],
            bypass: proxy.bypass ?? [],
            routing: (proxy.routing ?? []).map(({ destinations, headers, body }) => ({
              destinations: destinations ?? [],
              headers: headers ?? {},
              body: body ?? {},
            })),
          },
  };
}

function expirationPolicyToApi(policy: SandboxExpirationPolicy): ApiSandboxExpirationPolicy {
  // The generated type allows only DELETE; other actions pass through.
  const action = (policy.action ?? "DELETE") as "DELETE";
  if (policy.type === "DATE") {
    return { type: "DATE", action, value: policy.at.toISOString() };
  }
  return { type: policy.type, action, value: formatDuration(policy.afterMs) };
}

function sandboxLifecycleFromApi(lifecycle: ApiSandboxLifecycle): SandboxLifecycle {
  const retention = lifecycle.terminated_retention;
  return {
    expirationPolicies: lifecycle.expiration_policies?.map(expirationPolicyFromApi),
    terminatedRetentionMs:
      retention === undefined || retention === ""
        ? undefined
        : parseDuration(retention, "lifecycle terminated retention"),
  };
}

function expirationPolicyFromApi(policy: ApiSandboxExpirationPolicy): SandboxExpirationPolicy {
  if (policy.type === "DATE") {
    return { type: "DATE", at: new Date(policy.value), action: policy.action };
  }
  return {
    type: policy.type,
    afterMs: parseDuration(policy.value, `${policy.type} expiration policy`),
    action: policy.action,
  };
}

export function sandboxPortsFromApi(ports: ApiSandboxPort[] | undefined): SandboxPort[] {
  return (ports ?? []).map(({ target, name, protocol }) => ({ target, name, protocol }));
}

/** Converts environment variables from the control plane's form. */
export function sandboxEnvsFromApi(
  envs: ApiSandboxEnv[] | undefined,
): Record<string, SandboxEnvValue> {
  const result: Record<string, SandboxEnvValue> = {};
  for (const env of envs ?? []) {
    if (env.name === undefined) continue;
    result[env.name] = { value: env.value ?? "", secret: env.secret };
  }
  return result;
}

/** @internal Converts an optional timestamp, which the server may send as empty. */
export function optionalDate(value: string | undefined): Date | undefined {
  return value === undefined || value === "" ? undefined : new Date(value);
}
