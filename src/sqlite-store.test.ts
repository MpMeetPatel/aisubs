import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test } from "vitest";
import { SubscriptionAuth } from "./auth.js";
import {
  NewerTablesError,
  SqliteApiKeyStore,
  SqliteCredentialStore,
  TABLES_VERSION,
  upgradeTables,
} from "./sqlite-store.js";
import type { OAuthCredential, ProviderAdapter } from "./types.js";

const folders: string[] = [];

afterEach(async () => {
  await Promise.all(
    folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })),
  );
});

describe("SQLite stores", () => {
  test("shares credentials across instances and isolates AISubs tables", async () => {
    const folder = await temporaryFolder();
    const database = join(folder, "installation.db");
    const first = new SqliteCredentialStore(database);
    const second = new SqliteCredentialStore(database);
    const credential = { accessToken: "secret", refreshToken: "refresh", expiresAt: 4e12 };

    await first.modify("provider", () => credential);
    expect(await second.read("provider")).toEqual(credential);
    expect(await second.listKeys()).toEqual(["provider"]);

    first.close();
    second.close();
  });

  test("does not close a host-owned connection", async () => {
    const folder = await temporaryFolder();
    const database = new DatabaseSync(join(folder, "installation.db"));
    database.exec("PRAGMA user_version = 13");
    const store = new SqliteCredentialStore(database);
    await store.modify("provider", () => ({ accessToken: "token", expiresAt: 4e12 }));

    store.close();

    expect(database.prepare("SELECT count(*) AS count FROM aisubs_credentials").get()).toEqual({
      count: 1,
    });
    expect(tablesVersion(database)).toBe(TABLES_VERSION);
    expect(database.prepare("PRAGMA user_version").get()).toEqual({ user_version: 13 });
    database.close();
  });

  test("persists and rotates standalone API keys", async () => {
    const folder = await temporaryFolder();
    const database = join(folder, "aisubs.db");
    const first = new SqliteApiKeyStore(database);
    const initial = await first.readOrCreate();
    first.close();

    const second = new SqliteApiKeyStore(database);
    expect(await second.readOrCreate()).toBe(initial);
    expect(await second.regenerate()).not.toBe(initial);
    second.close();
  });

  test("operation replays keep no token copies and cannot undo sign-out", async () => {
    const database = new DatabaseSync(":memory:");
    const store = new SqliteCredentialStore(database);
    const login = {
      provider: "provider",
      credential: credential(),
      expectedGeneration: 0,
      operationId: "login",
    };
    const saved = await store.replaceCredential(login);
    await expect(store.replaceCredential(login)).resolves.toEqual(saved);
    const refresh = {
      provider: "provider",
      claimId: "claim",
      expectedGeneration: saved.record.generation,
      credential: { ...credential(), accessToken: "fresh", refreshToken: "rotated" },
      operationId: "refresh",
    };
    await store.claimRefresh({
      ...refresh,
      expectedVersion: saved.record.version,
      operationId: "claim",
    });
    const refreshed = await store.commitRefresh(refresh);
    await expect(store.commitRefresh(refresh)).resolves.toEqual(refreshed);
    const auth = new SubscriptionAuth(store, [adapter(async () => credential())]);
    await auth.signOut("provider");

    expect(
      database
        .prepare(`SELECT count(*) AS n FROM aisubs_operations
      WHERE json_type(result_json, '$.record.credential') IS NOT NULL`)
        .get(),
    ).toEqual({ n: 0 });
    await expect(store.read("provider")).resolves.toBeNull();
    for (const replay of [store.replaceCredential(login), store.commitRefresh(refresh)]) {
      await expect(replay).resolves.toMatchObject({ applied: false, record: { credential: null } });
    }
    database.close();
  });

  test("claims one refresh across independent SDK instances", async () => {
    const folder = await temporaryFolder();
    const database = join(folder, "installation.db");
    const firstStore = new SqliteCredentialStore(database);
    const secondStore = new SqliteCredentialStore(database);
    await firstStore.modify("provider", () => expired());
    let refreshes = 0;
    const provider = adapter(async () => {
      refreshes += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { accessToken: "fresh", refreshToken: "rotated", expiresAt: 4e12 };
    });
    const first = new SubscriptionAuth(firstStore, [provider], { refreshTimeoutMs: 1_000 });
    const second = new SubscriptionAuth(secondStore, [provider], { refreshTimeoutMs: 1_000 });

    await expect(
      Promise.all([first.getAccessToken("provider"), second.getAccessToken("provider")]),
    ).resolves.toEqual(["fresh", "fresh"]);
    expect(refreshes).toBe(1);
    firstStore.close();
    secondStore.close();
  });

  test("takes over a refresh claim its stopped process left behind", async () => {
    const folder = await temporaryFolder();
    const store = new SqliteCredentialStore(join(folder, "installation.db"));
    await store.modify("provider", () => expired());
    const left = await store.readVersioned("provider");
    await expect(
      store.claimRefresh({
        provider: "provider",
        expectedVersion: left.version,
        expectedGeneration: left.generation,
        claimId: "stopped",
        operationId: "stopped",
      }),
    ).resolves.toBe("claimed");
    const provider = adapter(async () => ({
      accessToken: "fresh",
      refreshToken: "rotated",
      expiresAt: 4e12,
    }));
    const auth = new SubscriptionAuth(store, [provider], { refreshTimeoutMs: 100 });

    await expect(auth.getAccessToken("provider")).resolves.toBe("fresh");
    store.close();
  });

  test("does not let a late refresh restore a logged-out account", async () => {
    const folder = await temporaryFolder();
    const database = join(folder, "installation.db");
    const refreshingStore = new SqliteCredentialStore(database);
    const logoutStore = new SqliteCredentialStore(database);
    await refreshingStore.modify("provider", () => expired());
    const result = Promise.withResolvers<OAuthCredential>();
    const auth = new SubscriptionAuth(refreshingStore, [adapter(() => result.promise)]);
    const other = new SubscriptionAuth(logoutStore, [adapter(() => result.promise)]);

    const refresh = auth.getAccessToken("provider");
    await new Promise((resolve) => setTimeout(resolve, 10));
    await other.signOut("provider");
    result.resolve({ accessToken: "late", refreshToken: "rotated", expiresAt: 4e12 });

    await expect(refresh).rejects.toThrow("Session changed");
    await expect(refreshingStore.read("provider")).resolves.toBeNull();
    refreshingStore.close();
    logoutStore.close();
  });

  test("does not report a stale cross-process login as successful", async () => {
    const folder = await temporaryFolder();
    const database = join(folder, "installation.db");
    const firstStore = new SqliteCredentialStore(database);
    const secondStore = new SqliteCredentialStore(database);
    const firstLogin = Promise.withResolvers<OAuthCredential>();
    const secondLogin = Promise.withResolvers<OAuthCredential>();
    const provider = (complete: Promise<OAuthCredential>): ProviderAdapter => ({
      ...adapter(async () => Promise.reject(new Error("unused"))),
      async startLogin() {
        return {
          prompt: { mode: "external-token", expiresAt: 4e12 },
          complete,
        };
      },
    });
    const first = new SubscriptionAuth(firstStore, [provider(firstLogin.promise)]);
    const second = new SubscriptionAuth(secondStore, [provider(secondLogin.promise)]);

    const staleAttempt = await first.signIn("provider");
    const winningAttempt = await second.signIn("provider");
    secondLogin.resolve({ accessToken: "winner", expiresAt: 4e12 });
    await expect(winningAttempt.wait()).resolves.toMatchObject({ authenticated: true });
    firstLogin.resolve({ accessToken: "stale", expiresAt: 4e12 });

    await expect(staleAttempt.wait()).rejects.toThrow("Login cancelled");
    await expect(firstStore.read("provider")).resolves.toMatchObject({ accessToken: "winner" });
    firstStore.close();
    secondStore.close();
  });
});

describe("SQLite table versions", () => {
  test("tables from before versions count as version 1 and keep their rows", async () => {
    const database = new DatabaseSync(join(await temporaryFolder(), "app.db"));
    await new SqliteCredentialStore(database).modify("provider", () => credential());
    database.exec("DROP TABLE aisubs_meta");

    const store = new SqliteCredentialStore(database);

    expect(tablesVersion(database)).toBe(TABLES_VERSION);
    await expect(store.read("provider")).resolves.toEqual(credential());
    database.close();
  });

  test("an added step upgrades existing rows and keeps them", async () => {
    const database = new DatabaseSync(join(await temporaryFolder(), "app.db"));
    const store = new SqliteCredentialStore(database);
    await store.modify("provider", () => credential());
    await store.modify("other", () => credential());

    upgradeTables(database, [
      ...Array<string>(TABLES_VERSION - 1).fill(""),
      `ALTER TABLE aisubs_credentials ADD COLUMN label TEXT NOT NULL DEFAULT '';
        UPDATE aisubs_credentials SET label = 'Account ' || account_key;`,
    ]);

    expect(tablesVersion(database)).toBe(TABLES_VERSION + 1);
    expect(
      database.prepare("SELECT account_key, label FROM aisubs_credentials ORDER BY rowid").all(),
    ).toEqual([
      { account_key: "provider", label: "Account provider" },
      { account_key: "other", label: "Account other" },
    ]);
    await expect(store.read("provider")).resolves.toEqual(credential());
    database.close();
  });

  test("a failed step leaves the tables as they were", async () => {
    const database = new DatabaseSync(join(await temporaryFolder(), "app.db"));
    await new SqliteCredentialStore(database).modify("provider", () => credential());

    expect(() =>
      upgradeTables(database, [
        ...Array<string>(TABLES_VERSION - 1).fill(""),
        "ALTER TABLE aisubs_credentials ADD COLUMN label TEXT",
        "SELECT * FROM missing_table",
      ]),
    ).toThrow();

    expect(tablesVersion(database)).toBe(TABLES_VERSION);
    expect(columns(database, "aisubs_credentials")).not.toContain("label");
    await expect(new SqliteCredentialStore(database).read("provider")).resolves.toEqual(
      credential(),
    );
    database.close();
  });

  test("a newer version is refused and its data left unchanged", async () => {
    const database = new DatabaseSync(join(await temporaryFolder(), "app.db"));
    await new SqliteCredentialStore(database).modify("provider", () => credential());
    database.exec("UPDATE aisubs_meta SET value = 99 WHERE key = 'version'");
    const before = snapshot(database);

    expect(() => new SqliteCredentialStore(database)).toThrow(NewerTablesError);
    expect(() => new SqliteApiKeyStore(database)).toThrow(NewerTablesError);

    expect(snapshot(database)).toEqual(before);
    expect(tablesVersion(database)).toBe(99);
    database.close();
  });

  test("a full disk keeps its original error after SQLite rolls back the upgrade", async () => {
    const database = new DatabaseSync(":memory:");
    await new SqliteCredentialStore(database).modify("provider", () => credential());
    database.exec("CREATE TABLE too_large (data BLOB)");
    const pages = database.prepare("PRAGMA page_count").get() as { page_count: number };
    database.exec(`PRAGMA max_page_count = ${pages.page_count}`);

    expect(() =>
      upgradeTables(database, [
        ...Array<string>(TABLES_VERSION - 1).fill(""),
        (db) => db.prepare("INSERT INTO too_large VALUES (?)").run(new Uint8Array(100_000)),
      ]),
    ).toThrow(expect.objectContaining({ errcode: 13 }));

    expect(database.isTransaction).toBe(false);
    expect(tablesVersion(database)).toBe(TABLES_VERSION);
    await expect(new SqliteCredentialStore(database).read("provider")).resolves.toEqual(
      credential(),
    );
    database.close();
  });
});

test("upgrading old operation rows removes credentials without losing replay protection", async () => {
  const database = new DatabaseSync(":memory:");
  const store = new SqliteCredentialStore(database);
  const login = {
    provider: "provider",
    credential: credential(),
    expectedGeneration: 0,
    operationId: "login",
  };
  const saved = await store.replaceCredential(login);
  database
    .prepare("UPDATE aisubs_operations SET result_json = ? WHERE operation_id = 'login'")
    .run(JSON.stringify(saved));
  database.exec("UPDATE aisubs_meta SET value = 1 WHERE key = 'version'");

  const upgraded = new SqliteCredentialStore(database);
  expect(tablesVersion(database)).toBe(TABLES_VERSION);
  expect(
    database
      .prepare(
        `SELECT json_type(result_json, '$.record.credential') AS credential FROM aisubs_operations`,
      )
      .get(),
  ).toEqual({ credential: null });
  await expect(upgraded.replaceCredential(login)).resolves.toEqual(saved);
  await expect(upgraded.read("provider")).resolves.toEqual(credential());
  database.close();
});

function tablesVersion(database: DatabaseSync): number | undefined {
  const row = database.prepare("SELECT value FROM aisubs_meta WHERE key = 'version'").get() as
    | { value: number }
    | undefined;
  return row?.value;
}

function columns(database: DatabaseSync, table: string): string[] {
  return (database.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
    ({ name }) => name,
  );
}

function snapshot(database: DatabaseSync): unknown {
  return {
    schema: database.prepare("SELECT name, sql FROM sqlite_schema ORDER BY name").all(),
    credentials: database.prepare("SELECT * FROM aisubs_credentials").all(),
  };
}

function credential(): OAuthCredential {
  return { accessToken: "token", refreshToken: "refresh", expiresAt: 4e12 };
}

async function temporaryFolder(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "aisubs-sqlite-"));
  folders.push(folder);
  return folder;
}

function expired(): OAuthCredential {
  return { accessToken: "old", refreshToken: "refresh", expiresAt: 1 };
}

function adapter(refresh: ProviderAdapter["refresh"]): ProviderAdapter {
  return {
    id: "provider",
    name: "Provider",
    loginModes: ["device"],
    startLogin: async () => Promise.reject(new Error("unused")),
    refresh,
    authorize: (request) => request,
  };
}
