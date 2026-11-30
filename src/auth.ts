import type {
  CredentialStore,
  CoordinatedCredentialStore,
  CredentialSummary,
  LoginAttempt,
  LoginState,
  OAuthCredential,
  ProviderAdapter,
  ProviderId,
  ProviderLogin,
  ProviderModels,
  ProviderSummary,
  ProviderUsage,
  ResetCreditResult,
  ResetCreditUse,
  Session,
  SubscriptionAccountDetails,
} from "./types.js";
import { mergeObservedUsage } from "./usage.js";
import { errorMessage } from "./utils.js";

type AttemptRecord = {
  id: string;
  provider: ProviderId;
  accountKey: string;
  scope: string;
  generation: number;
  state: LoginState;
  error: string | null;
  abort: AbortController;
  promise: Promise<Session>;
};

type CacheEntry<T> = {
  expiresAt: number;
  value: T;
};

export interface SubscriptionAuthOptions {
  refreshTimeoutMs?: number;
  /** Successful usage snapshots stay in memory briefly; credentials never do. */
  usageCacheTtlMs?: number;
  /** Successful model catalogs stay in memory briefly; credentials never do. */
  modelsCacheTtlMs?: number;
}

export const DEFAULT_ACCOUNT = "default";
const ACCOUNT_STORAGE_PREFIX = "$subscription-account$";
const LOGIN_ATTEMPT_RETENTION_MS = 5 * 60_000;

function isCoordinatedStore(store: CredentialStore): store is CoordinatedCredentialStore {
  return (
    "readVersioned" in store &&
    "replaceCredential" in store &&
    "claimRefresh" in store &&
    "commitRefresh" in store
  );
}

function normalizeAccountKey(value: unknown): string {
  if (value == null) return DEFAULT_ACCOUNT;
  if (typeof value !== "string") throw new Error("account must be a string");
  const account = value.trim();
  const hasControlCharacter = [...account].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
  if (!account || account.length > 128 || hasControlCharacter) {
    throw new Error("account must be 1-128 characters without control characters");
  }
  return account;
}

function createRequest(input: string | URL | Request, init?: RequestInit): Request {
  return new Request(
    input,
    init?.body instanceof ReadableStream
      ? ({ ...init, duplex: "half" } as RequestInit & { duplex: "half" })
      : init,
  );
}

function credentialKey(provider: ProviderId, accountKey: string): ProviderId {
  if (accountKey === DEFAULT_ACCOUNT) return provider;
  return `${ACCOUNT_STORAGE_PREFIX}${Buffer.from(JSON.stringify([provider, accountKey])).toString("base64url")}`;
}

function accountFromCredentialKey(provider: ProviderId, key: string): string | null {
  if (key === provider) return DEFAULT_ACCOUNT;
  if (!key.startsWith(ACCOUNT_STORAGE_PREFIX)) return null;
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(key.slice(ACCOUNT_STORAGE_PREFIX.length), "base64url").toString("utf8"),
    );
    return Array.isArray(parsed) && parsed[0] === provider && typeof parsed[1] === "string"
      ? parsed[1]
      : null;
  } catch {
    return null;
  }
}

function session(
  provider: ProviderId,
  accountKey: string,
  credential: OAuthCredential | null,
): Session {
  return credential
    ? {
        provider,
        accountKey,
        authenticated: credential.metadata?.reauthRequired !== true,
        reauthRequired: credential.metadata?.reauthRequired === true,
        expiresAt: credential.expiresAt,
        needsRefresh: credential.expiresAt <= Date.now(),
        account: credential.account,
      }
    : { provider, accountKey, authenticated: false };
}

export interface SubscriptionAccount {
  readonly provider: ProviderId;
  readonly accountKey: string;
  signIn(options?: Record<string, unknown>): Promise<LoginAttempt>;
  status(options?: { validate?: boolean }): Promise<Session>;
  signOut(): Promise<void>;
  getAccessToken(): Promise<string>;
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  proxy(path: string, init?: RequestInit): Promise<Response>;
  /** `force` reads the provider now instead of answering from the short usage cache. */
  getUsage(signal?: AbortSignal, force?: boolean): Promise<ProviderUsage | null>;
  getModels(signal?: AbortSignal, force?: boolean): Promise<ProviderModels | null>;
  /** Spend one reset credit; the next `getUsage` reads the provider again. */
  useResetCredit(use: ResetCreditUse, signal?: AbortSignal): Promise<ResetCreditResult>;
  credentialSummary(): Promise<CredentialSummary>;
  details(signal?: AbortSignal): Promise<SubscriptionAccountDetails>;
}

export class SubscriptionAuth {
  private readonly adapters = new Map<ProviderId, ProviderAdapter>();
  private readonly attempts = new Map<string, AttemptRecord>();
  private readonly generations = new Map<ProviderId, number>();
  private readonly refreshes = new Map<ProviderId, Set<AbortController>>();
  private readonly coordinatedRefreshes = new Map<ProviderId, Promise<OAuthCredential>>();
  private readonly usageCache = new Map<string, CacheEntry<ProviderUsage | null>>();
  private readonly modelsCache = new Map<string, CacheEntry<ProviderModels>>();
  private readonly usageInflight = new Map<string, Promise<ProviderUsage | null>>();
  private readonly modelsInflight = new Map<string, Promise<ProviderModels>>();
  private readonly metadataGenerations = new Map<string, number>();
  private readonly usageListeners = new Set<(usage: ProviderUsage) => void>();
  private readonly refreshTimeoutMs: number;
  private readonly usageCacheTtlMs: number;
  private readonly modelsCacheTtlMs: number;

  constructor(
    readonly store: CredentialStore,
    providers: readonly ProviderAdapter[],
    options: SubscriptionAuthOptions = {},
  ) {
    this.refreshTimeoutMs = options.refreshTimeoutMs ?? 30_000;
    this.usageCacheTtlMs = options.usageCacheTtlMs ?? 15_000;
    this.modelsCacheTtlMs = options.modelsCacheTtlMs ?? 5 * 60_000;
    for (const [name, value] of Object.entries({
      refreshTimeoutMs: this.refreshTimeoutMs,
      usageCacheTtlMs: this.usageCacheTtlMs,
      modelsCacheTtlMs: this.modelsCacheTtlMs,
    })) {
      if (!Number.isFinite(value) || value <= 0)
        throw new Error(`${name} must be greater than zero`);
    }
    for (const provider of providers) {
      if (this.adapters.has(provider.id)) throw new Error(`Duplicate provider: ${provider.id}`);
      this.adapters.set(provider.id, provider);
    }
  }

  listProviders(): ProviderSummary[] {
    return [...this.adapters.values()].map(
      ({
        id,
        name,
        loginModes,
        description,
        homepage,
        allowedHosts,
        loginFields,
        supportsFetch,
        proxyBaseUrl,
        proxy,
        getUsage,
        getModels,
        useResetCredit,
      }) => ({
        id,
        name,
        loginModes,
        description,
        homepage,
        allowedHosts,
        loginFields,
        supportsFetch: supportsFetch !== false,
        supportsProxy: Boolean(proxyBaseUrl || proxy),
        supportsUsage: Boolean(getUsage),
        supportsModels: Boolean(getModels),
        supportsResetCredits: Boolean(useResetCredit),
      }),
    );
  }

  private adapter(provider: ProviderId): ProviderAdapter {
    const adapter = this.adapters.get(provider);
    if (!adapter) throw new Error(`Unknown subscription provider: ${provider}`);
    return adapter;
  }

  private generation(scope: string): number {
    return this.generations.get(scope) ?? 0;
  }

  private advance(scope: string): number {
    const next = this.generation(scope) + 1;
    this.generations.set(scope, next);
    return next;
  }

  private clearMetadata(scope: string): void {
    this.usageCache.delete(scope);
    this.modelsCache.delete(scope);
    this.usageInflight.delete(scope);
    this.modelsInflight.delete(scope);
    this.metadataGenerations.set(scope, (this.metadataGenerations.get(scope) ?? 0) + 1);
  }

  private cachedMetadata<T>(
    cache: Map<string, CacheEntry<T>>,
    inflight: Map<string, Promise<T>>,
    scope: string,
    ttlMs: number,
    callerSignal: AbortSignal | undefined,
    load: () => Promise<T>,
  ): Promise<T> {
    const cached = cache.get(scope);
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.value);
    if (!callerSignal) {
      const pending = inflight.get(scope);
      if (pending) return pending;
    }
    const generation = this.metadataGenerations.get(scope) ?? 0;
    let request!: Promise<T>;
    request = load()
      .then((value) => {
        if ((this.metadataGenerations.get(scope) ?? 0) === generation) {
          cache.set(scope, { value, expiresAt: Date.now() + ttlMs });
        }
        return value;
      })
      .finally(() => {
        if (inflight.get(scope) === request) inflight.delete(scope);
      });
    if (!callerSignal) inflight.set(scope, request);
    return request;
  }

  async signIn(provider: ProviderId, options?: Record<string, unknown>): Promise<LoginAttempt> {
    const adapter = this.adapter(provider);
    const accountKey = normalizeAccountKey(options?.account);
    const scope = credentialKey(provider, accountKey);
    const replace = options?.replace !== false;
    const durable = isCoordinatedStore(this.store)
      ? await this.store.readVersioned(scope)
      : undefined;
    if (!replace && (durable?.credential ?? (await this.store.read(scope)))) {
      throw new Error(`Account name ${accountKey} is already connected for ${provider}`);
    }
    const epoch = this.advance(scope);
    for (const attempt of this.attempts.values()) {
      if (attempt.scope === scope) this.cancelAttempt(attempt);
    }
    const abort = new AbortController();
    const id = crypto.randomUUID();
    const providerOptions = { ...options };
    delete providerOptions.account;
    delete providerOptions.replace;
    const login: ProviderLogin = await adapter.startLogin(abort.signal, providerOptions);
    if (this.generation(scope) !== epoch) {
      abort.abort();
      void login.complete.catch(() => {});
      throw new Error("Login cancelled");
    }
    let record: AttemptRecord;
    const promise = login.complete
      .then(async (credential) => {
        let saved: OAuthCredential | null | undefined;
        if (isCoordinatedStore(this.store)) {
          const replacement = await this.store.replaceCredential({
            provider: scope,
            credential,
            expectedGeneration: durable?.generation ?? 0,
            operationId: `login:${id}`,
          });
          if (!replacement.applied) throw new Error("Login cancelled");
          saved = replacement.record.credential;
        } else {
          saved = await this.store.modify(scope, (current) => {
            if (this.generation(scope) !== epoch) return current;
            if (current && !replace) {
              throw new Error(`Account name ${accountKey} is already connected for ${provider}`);
            }
            return credential;
          });
        }
        if (this.generation(scope) !== epoch || !saved) throw new Error("Login cancelled");
        this.clearMetadata(scope);
        record.state = "complete";
        return session(provider, accountKey, saved);
      })
      .catch((error) => {
        record.state = abort.signal.aborted ? "cancelled" : "failed";
        record.error = errorMessage(error);
        throw error;
      });
    void promise.catch(() => {});
    record = {
      id,
      provider,
      accountKey,
      scope,
      generation: epoch,
      state: "pending" satisfies LoginState,
      error: null,
      abort,
      promise,
    };
    this.attempts.set(id, record);
    void promise.then(
      () => this.expireLoginAttempt(id),
      () => this.expireLoginAttempt(id),
    );
    return {
      id,
      provider,
      accountKey,
      prompt: login.prompt,
      get state() {
        return record.state;
      },
      get error() {
        return record.error;
      },
      wait: () => record.promise,
      cancel: () => this.cancelAttempt(record),
    };
  }

  private expireLoginAttempt(id: string): void {
    const timer = setTimeout(() => this.attempts.delete(id), LOGIN_ATTEMPT_RETENTION_MS);
    timer.unref();
  }

  getLoginAttempt(
    id: string,
  ): { provider: ProviderId; accountKey: string; state: LoginState; error: string | null } | null {
    const attempt = this.attempts.get(id);
    return attempt
      ? {
          provider: attempt.provider,
          accountKey: attempt.accountKey,
          state: attempt.state,
          error: attempt.error,
        }
      : null;
  }

  cancelLoginAttempt(id: string): boolean {
    const attempt = this.attempts.get(id);
    if (!attempt || attempt.state !== "pending") return false;
    this.cancelAttempt(attempt);
    return true;
  }

  private cancelAttempt(attempt: AttemptRecord): void {
    if (attempt.state !== "pending") return;
    if (this.generation(attempt.scope) === attempt.generation) this.advance(attempt.scope);
    attempt.state = "cancelled";
    attempt.abort.abort();
  }

  async status(
    provider: ProviderId,
    options: { validate?: boolean; account?: string } = {},
  ): Promise<Session> {
    const accountKey = normalizeAccountKey(options.account);
    if (options.validate) await this.getAccessToken(provider, accountKey).catch(() => null);
    return session(
      provider,
      accountKey,
      await this.store.read(credentialKey(provider, accountKey)),
    );
  }

  async statuses(): Promise<Session[]> {
    const sessions = await Promise.all(
      [...this.adapters.keys()].map(async (provider) => {
        const accounts = await this.listAccounts(provider);
        return accounts.length ? accounts : [await this.status(provider)];
      }),
    );
    return sessions.flat();
  }

  async listAccounts(provider: ProviderId): Promise<Session[]> {
    this.adapter(provider);
    const keys = this.store.listKeys ? await this.store.listKeys() : [provider];
    const accounts = keys.flatMap((key) => {
      const account = accountFromCredentialKey(provider, key);
      return account == null ? [] : [account];
    });
    return Promise.all([...new Set(accounts)].map((account) => this.status(provider, { account })));
  }

  async signOut(provider: ProviderId, account = DEFAULT_ACCOUNT): Promise<void> {
    const accountKey = normalizeAccountKey(account);
    const scope = credentialKey(provider, accountKey);
    this.advance(scope);
    this.clearMetadata(scope);
    for (const refresh of this.refreshes.get(scope) ?? []) refresh.abort();
    for (const attempt of this.attempts.values()) {
      if (attempt.scope === scope) this.cancelAttempt(attempt);
    }
    if (isCoordinatedStore(this.store)) {
      await this.store.deleteCredential({
        provider: scope,
        operationId: `logout:${crypto.randomUUID()}`,
      });
    } else {
      await this.store.delete(scope);
    }
  }

  private async credential(
    provider: ProviderId,
    account: string,
    forceRefresh = false,
  ): Promise<OAuthCredential> {
    const adapter = this.adapter(provider);
    const accountKey = normalizeAccountKey(account);
    const scope = credentialKey(provider, accountKey);
    if (isCoordinatedStore(this.store)) {
      const pending = this.coordinatedRefreshes.get(scope);
      if (pending) return pending;
      const operation = this.coordinatedCredential(
        this.store,
        adapter,
        provider,
        accountKey,
        scope,
        forceRefresh,
      ).finally(() => {
        if (this.coordinatedRefreshes.get(scope) === operation)
          this.coordinatedRefreshes.delete(scope);
      });
      this.coordinatedRefreshes.set(scope, operation);
      return operation;
    }
    const observed = await this.store.read(scope);
    if (!observed) throw new Error(`Not authenticated with ${provider} account ${accountKey}`);
    if (observed.metadata?.reauthRequired === true) {
      throw new Error(`Session expired for ${provider} account ${accountKey}; sign in again`);
    }
    if (!forceRefresh && observed.expiresAt > Date.now()) return observed;
    const epoch = this.generation(scope);
    const refreshed = await this.store.modify(scope, async (current) => {
      if (!current) throw new Error(`Not authenticated with ${provider} account ${accountKey}`);
      if (this.generation(scope) !== epoch) return current;
      if (
        current.expiresAt > Date.now() &&
        (current.accessToken !== observed.accessToken || current.expiresAt > observed.expiresAt)
      ) {
        return current;
      }
      const abort = new AbortController();
      const active = this.refreshes.get(scope) ?? new Set<AbortController>();
      active.add(abort);
      this.refreshes.set(scope, active);
      try {
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(this.refreshTimeoutMs)]);
        const next = await adapter.refresh(current, signal);
        return this.generation(scope) === epoch ? next : current;
      } catch (error) {
        if (adapter.isPermanentRefreshError?.(error)) {
          return {
            accessToken: "",
            expiresAt: 0,
            account: current.account,
            metadata: { ...current.metadata, reauthRequired: true },
          };
        }
        throw error;
      } finally {
        active.delete(abort);
        if (active.size === 0) this.refreshes.delete(scope);
      }
    });
    if (this.generation(scope) !== epoch) {
      throw new Error(`Session changed while refreshing ${provider} account ${accountKey}`);
    }
    if (!refreshed || refreshed.metadata?.reauthRequired === true) {
      this.clearMetadata(scope);
      throw new Error(`Session expired for ${provider} account ${accountKey}; sign in again`);
    }
    this.clearMetadata(scope);
    return refreshed;
  }

  private async coordinatedCredential(
    store: CoordinatedCredentialStore,
    adapter: ProviderAdapter,
    provider: ProviderId,
    accountKey: string,
    scope: ProviderId,
    forceRefresh: boolean,
    waited = false,
  ): Promise<OAuthCredential> {
    const observed = await store.readVersioned(scope);
    const credential = observed.credential;
    if (!credential) throw new Error(`Not authenticated with ${provider} account ${accountKey}`);
    if (credential.metadata?.reauthRequired === true) {
      throw new Error(`Session expired for ${provider} account ${accountKey}; sign in again`);
    }
    if (!forceRefresh && credential.expiresAt > Date.now()) return credential;

    const claimId = crypto.randomUUID();
    const claim = await store.claimRefresh({
      provider: scope,
      expectedVersion: observed.version,
      expectedGeneration: observed.generation,
      claimId,
      operationId: `refresh-claim:${claimId}`,
      staleAfterMs: this.staleClaimMs(),
    });
    if (claim === "missing") {
      throw new Error(`Not authenticated with ${provider} account ${accountKey}`);
    }
    if (claim !== "claimed") {
      // Waits out the refresh holding the claim. One that never finishes (its process stopped
      // mid-refresh) leaves a claim the store hands over once it is older than a refresh runs.
      const deadline = Date.now() + this.staleClaimMs();
      let unchanged = false;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        const latest = await store.readVersioned(scope);
        unchanged =
          latest.version === observed.version && latest.generation === observed.generation;
        if (unchanged) continue;
        if (!latest.credential || latest.credential.metadata?.reauthRequired === true) break;
        if (latest.credential.expiresAt > Date.now()) return latest.credential;
        break;
      }
      if (unchanged && !waited)
        return this.coordinatedCredential(
          store,
          adapter,
          provider,
          accountKey,
          scope,
          forceRefresh,
          true,
        );
      throw new Error(
        `Refresh outcome is uncertain for ${provider} account ${accountKey}; sign in again`,
      );
    }

    let next: OAuthCredential;
    try {
      next = await adapter.refresh(credential, AbortSignal.timeout(this.refreshTimeoutMs));
    } catch (error) {
      if (!adapter.isPermanentRefreshError?.(error)) throw error;
      next = {
        accessToken: "",
        expiresAt: 0,
        account: credential.account,
        metadata: { ...credential.metadata, reauthRequired: true },
      };
    }
    const committed = await store.commitRefresh({
      provider: scope,
      claimId,
      expectedGeneration: observed.generation,
      credential: next,
      operationId: `refresh-commit:${claimId}`,
    });
    if (!committed.applied) {
      throw new Error(`Session changed while refreshing ${provider} account ${accountKey}`);
    }
    const saved = committed.record.credential;
    if (!saved || saved.metadata?.reauthRequired === true) {
      this.clearMetadata(scope);
      throw new Error(`Session expired for ${provider} account ${accountKey}; sign in again`);
    }
    this.clearMetadata(scope);
    return saved;
  }

  /** A refresh is aborted after `refreshTimeoutMs`; its claim lives a little past that. */
  private staleClaimMs(): number {
    return this.refreshTimeoutMs + Math.min(5_000, this.refreshTimeoutMs);
  }

  async getAccessToken(provider: ProviderId, account = DEFAULT_ACCOUNT): Promise<string> {
    const credential = await this.credential(provider, account);
    if (credential.metadata?.delegatedCli === true) {
      throw new Error(`${provider} authentication is delegated to its official CLI`);
    }
    return credential.accessToken;
  }

  async credentialSummary(
    provider: ProviderId,
    account = DEFAULT_ACCOUNT,
  ): Promise<CredentialSummary> {
    const adapter = this.adapter(provider);
    const accountKey = normalizeAccountKey(account);
    const credential = await this.store.read(credentialKey(provider, accountKey));
    if (!credential) throw new Error(`Not authenticated with ${provider} account ${accountKey}`);
    return {
      provider,
      accountKey,
      accessCredentialStored:
        Boolean(credential.accessToken) && credential.metadata?.delegatedCli !== true,
      refreshCredentialStored: Boolean(credential.refreshToken),
      automaticRefresh:
        Boolean(credential.refreshToken) || credential.metadata?.delegatedCli === true,
      expiresAt: credential.expiresAt,
      needsRefresh: credential.expiresAt <= Date.now(),
      externallyManaged: credential.metadata?.delegatedCli === true,
      reauthRequired: credential.metadata?.reauthRequired === true,
      endpoint:
        typeof adapter.proxyBaseUrl === "function"
          ? adapter.proxyBaseUrl(credential)
          : adapter.proxyBaseUrl,
      account: credential.account,
    };
  }

  async details(
    provider: ProviderId,
    account = DEFAULT_ACCOUNT,
    signal?: AbortSignal,
  ): Promise<SubscriptionAccountDetails> {
    const accountKey = normalizeAccountKey(account);
    const [session, credential, usage, models] = await Promise.all([
      this.status(provider, { account: accountKey }),
      this.credentialSummary(provider, accountKey),
      this.getUsage(provider, accountKey, signal),
      this.getModels(provider, accountKey, signal),
    ]);
    return { session, credential, usage, models };
  }

  /**
   * Calls `listener` with the usage each provider response reports about itself (for example
   * ChatGPT's rate-limit headers): only the meters that response mentions, as of its arrival.
   * The cached usage snapshot is updated too. Returns the unsubscribe function.
   */
  onUsage(listener: (usage: ProviderUsage) => void): () => void {
    this.usageListeners.add(listener);
    return () => this.usageListeners.delete(listener);
  }

  private observeUsage(
    adapter: ProviderAdapter,
    provider: ProviderId,
    accountKey: string,
    request: Request,
    response: Response,
  ): void {
    let data: ReturnType<NonNullable<ProviderAdapter["usageFromResponse"]>>;
    try {
      data = adapter.usageFromResponse?.(response, request) ?? null;
    } catch {
      return;
    }
    if (!data) return;
    const usage: ProviderUsage = { provider, accountKey, asOf: Date.now(), ...data };
    const scope = credentialKey(provider, accountKey);
    const cached = this.usageCache.get(scope);
    if (cached?.value) {
      cached.value = { ...mergeObservedUsage(cached.value, usage), asOf: usage.asOf };
    }
    for (const listener of this.usageListeners) {
      try {
        listener(usage);
      } catch {}
    }
  }

  async fetch(
    provider: ProviderId,
    input: string | URL | Request,
    init?: RequestInit,
    account = DEFAULT_ACCOUNT,
  ): Promise<Response> {
    const adapter = this.adapter(provider);
    const original = createRequest(input, init);
    const accountKey = normalizeAccountKey(account);
    const send = async (credential: OAuthCredential) => {
      const normalized = (await adapter.normalizeRequest?.(original.clone())) ?? original.clone();
      const authorized = await adapter.authorize(normalized, credential);
      const headers = new Headers(authorized.headers);
      headers.set("cache-control", "no-store");
      const request = new Request(authorized, { cache: "no-store", headers });
      const response = await globalThis.fetch(request);
      this.observeUsage(adapter, provider, accountKey, request, response);
      return adapter.normalizeResponse?.(request, response) ?? response;
    };
    if (adapter.supportsFetch === false) {
      throw new Error(`${provider} does not expose credentials for direct provider requests`);
    }
    let response = await send(await this.credential(provider, accountKey));
    if (response.status === 401) {
      await response.body?.cancel();
      response = await send(await this.credential(provider, accountKey, true));
    }
    return response;
  }

  async proxy(
    provider: ProviderId,
    account: string,
    path: string,
    init?: RequestInit,
  ): Promise<Response> {
    const adapter = this.adapter(provider);
    const accountKey = normalizeAccountKey(account);
    const credential = await this.credential(provider, accountKey);
    if (adapter.proxy) {
      const local = createRequest(`http://aisubs.local/${path.replace(/^\//, "")}`, init);
      let response = await adapter.proxy(local.clone(), credential);
      if (response.status === 401) {
        await response.body?.cancel();
        response = await adapter.proxy(
          local.clone(),
          await this.credential(provider, accountKey, true),
        );
      }
      return response;
    }
    const baseUrl =
      typeof adapter.proxyBaseUrl === "function"
        ? adapter.proxyBaseUrl(credential)
        : adapter.proxyBaseUrl;
    if (!baseUrl) throw new Error(`${provider} does not expose a direct API endpoint`);
    const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
    return this.fetch(provider, new URL(path, base), init, accountKey);
  }

  /** Build an authorized direct-provider request for transports such as WebSocket. */
  async authorizeProxyRequest(
    provider: ProviderId,
    account: string,
    path: string,
    init?: RequestInit,
  ): Promise<Request> {
    const adapter = this.adapter(provider);
    const accountKey = normalizeAccountKey(account);
    if (adapter.proxy) {
      throw new Error(`${provider} does not expose a direct transport endpoint`);
    }
    const credential = await this.credential(provider, accountKey);
    const baseUrl =
      typeof adapter.proxyBaseUrl === "function"
        ? adapter.proxyBaseUrl(credential)
        : adapter.proxyBaseUrl;
    if (!baseUrl) throw new Error(`${provider} does not expose a direct API endpoint`);
    const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
    const request = createRequest(new URL(path, base), init);
    const normalized = (await adapter.normalizeRequest?.(request.clone())) ?? request;
    return adapter.authorize(normalized, credential);
  }

  async getUsage(
    provider: ProviderId,
    account = DEFAULT_ACCOUNT,
    callerSignal?: AbortSignal,
    force = false,
  ): Promise<ProviderUsage | null> {
    const adapter = this.adapter(provider);
    if (!adapter.getUsage) return null;
    const accountKey = normalizeAccountKey(account);
    const scope = credentialKey(provider, accountKey);
    if (force) this.forgetUsage(scope);
    return this.cachedMetadata(
      this.usageCache,
      this.usageInflight,
      scope,
      this.usageCacheTtlMs,
      callerSignal,
      async () => {
        const credential = await this.credential(provider, accountKey);
        const timeout = AbortSignal.timeout(this.refreshTimeoutMs);
        const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
        const data = await adapter.getUsage!({
          credential,
          signal,
          fetch: (input, init) => this.fetch(provider, input, init, accountKey),
        });
        return data ? { provider, accountKey, asOf: Date.now(), ...data } : null;
      },
    );
  }

  async useResetCredit(
    provider: ProviderId,
    account: string,
    use: ResetCreditUse,
    callerSignal?: AbortSignal,
  ): Promise<ResetCreditResult> {
    const adapter = this.adapter(provider);
    if (!adapter.useResetCredit) throw new Error(`${adapter.name} has no usage resets`);
    const accountKey = normalizeAccountKey(account);
    const scope = credentialKey(provider, accountKey);
    const credential = await this.credential(provider, accountKey);
    const timeout = AbortSignal.timeout(this.refreshTimeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
    try {
      return await adapter.useResetCredit(
        {
          credential,
          signal,
          fetch: (input, init) => this.fetch(provider, input, init, accountKey),
        },
        use,
      );
    } finally {
      // Whatever happened, the cached usage may be out of date now.
      this.forgetUsage(scope);
    }
  }

  private forgetUsage(scope: string): void {
    this.usageCache.delete(scope);
    this.usageInflight.delete(scope);
    this.metadataGenerations.set(scope, (this.metadataGenerations.get(scope) ?? 0) + 1);
  }

  async getModels(
    provider: ProviderId,
    account = DEFAULT_ACCOUNT,
    callerSignal?: AbortSignal,
    force = false,
  ): Promise<ProviderModels | null> {
    const adapter = this.adapter(provider);
    if (!adapter.getModels) return null;
    const accountKey = normalizeAccountKey(account);
    const scope = credentialKey(provider, accountKey);
    if (force) {
      this.modelsCache.delete(scope);
      this.modelsInflight.delete(scope);
      this.metadataGenerations.set(scope, (this.metadataGenerations.get(scope) ?? 0) + 1);
    }
    return this.cachedMetadata(
      this.modelsCache,
      this.modelsInflight,
      scope,
      this.modelsCacheTtlMs,
      callerSignal,
      async () => {
        const credential = await this.credential(provider, accountKey);
        const timeout = AbortSignal.timeout(this.refreshTimeoutMs);
        const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
        const models = await adapter.getModels!({
          credential,
          signal,
          fetch: (input, init) => this.fetch(provider, input, init, accountKey),
        });
        return { provider, accountKey, asOf: Date.now(), models };
      },
    );
  }

  account(provider: ProviderId, account: string): SubscriptionAccount {
    const accountKey = normalizeAccountKey(account);
    this.adapter(provider);
    return {
      provider,
      accountKey,
      signIn: (options) => this.signIn(provider, { ...options, account: accountKey }),
      status: (options) => this.status(provider, { ...options, account: accountKey }),
      signOut: () => this.signOut(provider, accountKey),
      getAccessToken: () => this.getAccessToken(provider, accountKey),
      fetch: (input, init) => this.fetch(provider, input, init, accountKey),
      proxy: (path, init) => this.proxy(provider, accountKey, path, init),
      getUsage: (signal, force) => this.getUsage(provider, accountKey, signal, force),
      getModels: (signal, force) => this.getModels(provider, accountKey, signal, force),
      useResetCredit: (use, signal) => this.useResetCredit(provider, accountKey, use, signal),
      credentialSummary: () => this.credentialSummary(provider, accountKey),
      details: (signal) => this.details(provider, accountKey, signal),
    };
  }
}

export function createSubscriptionAuth(
  options: {
    store: CredentialStore;
    providers: readonly ProviderAdapter[];
  } & SubscriptionAuthOptions,
): SubscriptionAuth {
  return new SubscriptionAuth(options.store, options.providers, options);
}
