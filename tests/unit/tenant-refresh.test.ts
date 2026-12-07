import test from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { SaaSContext } from "../../src/services/saas";
import { cacheSaaSContext } from "../../src/services/offlineAuthContext";
import { setPalmyraLocalScope, clearPalmyraLocalScope } from "../../src/services/localScope";
import {
  clearActiveTenant,
  getActiveTenant,
  setActiveTenantClientForTests
} from "../../src/services/tenant";

class MemoryStorage {
  private values = new Map<string, string>();
  get length() { return this.values.size; }
  key(index: number) { return Array.from(this.values.keys())[index] ?? null; }
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, String(value)); }
  removeItem(key: string) { this.values.delete(key); }
  clear() { this.values.clear(); }
}

interface FakeAuthScript {
  getUser: (call: number) => Promise<{ data: { user: unknown }; error: unknown }>;
  getSession: (call: number) => Promise<{ data: { session: unknown }; error: unknown }>;
  table: (name: string) => Promise<{ data: unknown; error: unknown }>;
}

function makeClient(script: FakeAuthScript) {
  const calls = { getUser: 0, getSession: 0, tables: [] as string[] };
  const client = {
    auth: {
      getUser: async () => {
        calls.getUser += 1;
        return script.getUser(calls.getUser);
      },
      getSession: async () => {
        calls.getSession += 1;
        return script.getSession(calls.getSession);
      }
    },
    from: (table: string) => {
      calls.tables.push(table);
      const result = () => script.table(table);
      const builder: any = {
        select: () => builder,
        eq: () => builder,
        order: () => builder,
        limit: () => builder,
        maybeSingle: async () => result()
      };
      return builder;
    }
  };
  return { client: client as unknown as SupabaseClient, calls };
}

function seedLocalSession(userId: string, companyId: string) {
  const context = {
    authUserId: userId,
    user: { id: userId, name: "Local User", email: "local@example.test" },
    companyId,
    company: { id: companyId, name: "Local Co.", slug: "local-co", account_status: "active", default_currency_code: "CUP" },
    membershipStatus: "active",
    isOwner: true,
    deviceActive: true,
    roleKey: "admin",
    warehouseIds: ["warehouse-1"],
    subscription: null
  } as unknown as SaaSContext;
  cacheSaaSContext(context);
  setPalmyraLocalScope(userId, companyId);
}

async function withStorage(run: () => Promise<void>) {
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storage = new MemoryStorage();
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
  try {
    await run();
  } finally {
    setActiveTenantClientForTests(null);
    clearActiveTenant();
    clearPalmyraLocalScope();
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else delete (globalThis as any).localStorage;
  }
}

test("renews the stored session once before declaring a missing login", async () => {
  await withStorage(async () => {
    const { client, calls } = makeClient({
      getUser: (call) => {
        if (call === 1) return Promise.reject(new Error("Failed to fetch"));
        return Promise.resolve({ data: { user: { id: "user-1" } }, error: null });
      },
      getSession: () => Promise.resolve({ data: { session: { user: { id: "user-1" } } }, error: null }),
      table: (table) => {
        if (table === "profiles") return Promise.resolve({ data: { active_company_id: "company-1" }, error: null });
        if (table === "companies") return Promise.resolve({ data: { id: "company-1", default_currency_code: "CUP" }, error: null });
        if (table === "employees") return Promise.resolve({ data: null, error: null });
        return Promise.resolve({ data: null, error: null });
      }
    });
    setActiveTenantClientForTests(client);

    const tenant = await getActiveTenant();
    assert.equal(tenant.companyId, "company-1");
    assert.equal(tenant.authUserId, "user-1");
    assert.equal(tenant.defaultCurrencyCode, "CUP");
    assert.equal(calls.getUser, 2, "getUser must be retried after the session refresh");
    assert.equal(calls.getSession, 1);
  });
});

test("coalesces concurrent tenant resolutions into one verification", async () => {
  await withStorage(async () => {
    const { client, calls } = makeClient({
      getUser: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { data: { user: { id: "user-1" } }, error: null };
      },
      getSession: () => Promise.resolve({ data: { session: null }, error: null }),
      table: (table) => {
        if (table === "profiles") return Promise.resolve({ data: { active_company_id: "company-1" }, error: null });
        if (table === "companies") return Promise.resolve({ data: { id: "company-1", default_currency_code: "USD" }, error: null });
        return Promise.resolve({ data: null, error: null });
      }
    });
    setActiveTenantClientForTests(client);

    const [first, second, third] = await Promise.all([getActiveTenant(), getActiveTenant(), getActiveTenant()]);
    assert.equal(first.companyId, "company-1");
    assert.deepEqual(second, first);
    assert.deepEqual(third, first);
    assert.equal(calls.getUser, 1, "a burst of callers must trigger a single getUser");
  });
});

test("keeps the verified local tenant instead of showing a false sign-in error", async () => {
  await withStorage(async () => {
    seedLocalSession("user-1", "company-1");
    const { client } = makeClient({
      getUser: () => Promise.resolve({ data: { user: null }, error: { message: "Invalid Refresh Token", status: 401 } }),
      getSession: () => Promise.resolve({ data: { session: null }, error: null }),
      table: () => Promise.resolve({ data: null, error: null })
    });
    setActiveTenantClientForTests(client);

    const tenant = await getActiveTenant();
    assert.equal(tenant.companyId, "company-1");
    assert.equal(tenant.authUserId, "user-1");
  });
});

test("falls back to the verified local tenant when the cloud reports 5xx", async () => {
  await withStorage(async () => {
    seedLocalSession("user-1", "company-1");
    const { client } = makeClient({
      getUser: () => Promise.resolve({ data: { user: { id: "user-1" } }, error: null }),
      getSession: () => Promise.resolve({ data: { session: null }, error: null }),
      table: (table) =>
        table === "profiles"
          ? Promise.resolve({ data: null, error: { message: "Service Unavailable", status: 503 } })
          : Promise.resolve({ data: null, error: null })
    });
    setActiveTenantClientForTests(client);

    const tenant = await getActiveTenant(true);
    assert.equal(tenant.companyId, "company-1");
  });
});

test("still reports a genuine sign-out when nothing local was verified", async () => {
  await withStorage(async () => {
    const { client } = makeClient({
      getUser: () => Promise.resolve({ data: { user: null }, error: { message: "Auth session missing", status: 400 } }),
      getSession: () => Promise.resolve({ data: { session: null }, error: null }),
      table: () => Promise.resolve({ data: null, error: null })
    });
    setActiveTenantClientForTests(client);

    await assert.rejects(getActiveTenant(), /Debes iniciar sesión para acceder a la empresa\./);
  });
});
