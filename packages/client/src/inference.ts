import { ApiClient } from "./inferenceapi";
import { authenticatedTransport, type Credentials } from "./credentials";

/** Options for {@link InferenceClient}. */
export interface InferenceClientOptions {
  /**
   * API key for authentication. Exactly one of apiKey and
   * {@link credentials} is required. Empty is an advanced opt-out from
   * sending Authorization.
   */
  apiKey?: string;

  /**
   * Supplies short-lived access tokens instead of an API key, for example
   * {@link WorkloadIdentityCredentials}. A token is fetched for every
   * request, and sent as "Authorization: Bearer <token>" to the client's own
   * base URL only.
   */
  credentials?: Credentials;

  /** Model ID. Mutually exclusive with chainId. */
  modelId?: string;

  /** Chain ID. Mutually exclusive with modelId. */
  chainId?: string;

  /** Environment name for regional routing (e.g. "production"). Affects the base URL hostname. */
  environment?: string;

  /**
   * Explicit base URL override. When set, modelId, chainId, and
   * environment are ignored.
   */
  baseUrlOverride?: string;

  /**
   * Custom fetch implementation. Defaults to defaultFetch, which does not
   * follow redirects. A custom fetch should also not follow redirects.
   */
  fetch?: typeof fetch;

  /** Additional headers to send on every request. */
  headers?: Record<string, string>;
}

const HOST_LABEL_PART = /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$/;
const MAX_HOST_LABEL_LENGTH = 63;

/**
 * Rejects a modelId, chainId or environment that holds anything a DNS label
 * may not. The three are joined into one label of the inference host, so a
 * ".", "/", "\\", "?", "#", "@" or ":" in one of them could move the request,
 * and the credential sent with it, to another host.
 */
function checkHostLabelPart(name: string, value: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`${name} must be a string, not ${typeof value}`);
  }
  if (!HOST_LABEL_PART.test(value)) {
    throw new Error(
      `${name} must contain only letters, digits and hyphens, and must not start or end with a hyphen: ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/** Client for the Baseten Inference API. */
export class InferenceClient {
  private readonly _options: InferenceClientOptions;
  private readonly _api: ApiClient;

  /**
   * Compute the default inference base URL.
   *
   * Exactly one of modelId or chainId must be provided. modelId, chainId and
   * environment may contain only letters, digits and hyphens, and together
   * must fit in one host name label. An empty environment means none.
   */
  static defaultBaseUrl(options: {
    modelId?: string;
    chainId?: string;
    environment?: string;
  }): string {
    const { modelId, chainId, environment } = options;
    if ((modelId == null) === (chainId == null)) {
      throw new Error("exactly one of modelId or chainId must be provided");
    }
    let label =
      modelId != null
        ? `model-${checkHostLabelPart("modelId", modelId)}`
        : `chain-${checkHostLabelPart("chainId", chainId!)}`;
    // An empty environment means none, as in the Go client.
    if (environment != null && environment !== "") {
      label += `-${checkHostLabelPart("environment", environment)}`;
    }
    if (label.length > MAX_HOST_LABEL_LENGTH) {
      throw new Error(
        `host label ${JSON.stringify(label)} is longer than ${MAX_HOST_LABEL_LENGTH} characters`,
      );
    }
    return `https://${label}.api.baseten.co`;
  }

  constructor(options: InferenceClientOptions) {
    this._options = { ...options };
    const baseUrl =
      options.baseUrlOverride ??
      InferenceClient.defaultBaseUrl({
        modelId: options.modelId,
        chainId: options.chainId,
        environment: options.environment,
      });
    this._api = new ApiClient({ baseUrl, ...authenticatedTransport(options, baseUrl) });
  }

  /** The options this client was constructed with. */
  get options(): InferenceClientOptions {
    return this._options;
  }

  /**
   * The generated API client.
   *
   * The generated API surface is not covered by stability guarantees and
   * may change between versions.
   */
  get api(): ApiClient {
    return this._api;
  }
}
