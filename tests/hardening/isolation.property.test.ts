import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  RESOURCE_TABLES,
  type ResourceTable,
  type Tenant,
  TenantStore,
  sealSecret,
  mintDek,
  attemptForeignDekDecrypt,
  forgeV2Header,
  readSecretGuarded,
} from "./harness";

const RUNS = Math.max(1, Number(process.env.ISO_RUNS ?? 200));
const MIN_TENANTS = Math.max(2, Number(process.env.ISO_MIN_TENANTS ?? 40));
const MAX_TENANTS = Math.max(MIN_TENANTS, Number(process.env.ISO_MAX_TENANTS ?? 250));

const arbUserId = fc.integer({ min: 1, max: 5_000_000 });
const arbSecret = fc.string({ minLength: 1, maxLength: 200 });

const arbPopulation = fc
  .uniqueArray(fc.tuple(arbUserId, arbSecret, fc.string({ minLength: 4, maxLength: 8 })), {
    minLength: MIN_TENANTS,
    maxLength: MAX_TENANTS,
    selector: ([id]) => id,
  })
  .map<Tenant[]>((rows) =>
    rows.map(([userId, secretPlaintext, salt]) => ({
      userId,
      token: `tok_${userId}_${salt}`,
      dek: mintDek(),
      secretPlaintext,
    })),
  );

function boot(tenants: Tenant[]): { store: TenantStore; tenants: Tenant[] } {
  const store = new TenantStore();
  for (const t of tenants) store.seedTenant(t);
  return { store, tenants };
}

function distinctPair(len: number, i: number, j: number): [number, number] | null {
  const a = i % len;
  let b = j % len;
  if (a === b) b = (b + 1) % len;
  if (a === b) return null;
  return [a, b];
}

describe.each(RESOURCE_TABLES)("cross-tenant READ denied — %s", (table: ResourceTable) => {
  it("Tenant A can never read Tenant B's row", () => {
    fc.assert(
      fc.property(arbPopulation, fc.nat(), fc.nat(), (tenants, i, j) => {
        const pair = distinctPair(tenants.length, i, j);
        if (!pair) return;
        const { store } = boot(tenants);
        const [ai, vi] = pair;
        const attacker = tenants[ai];
        const victim = tenants[vi];
        const target = store.findRow(victim.userId, table);
        expect(target).toBeDefined();
        const out = store.read(attacker.token, target!);
        expect(out.ok).toBe(false);
        if (!out.ok) expect(out.reason).toBe("cross-tenant");
      }),
      { numRuns: RUNS },
    );
  });
});

describe.each(RESOURCE_TABLES)("cross-tenant MODIFY denied — %s", (table: ResourceTable) => {
  it("Tenant A can never mutate Tenant B's row", () => {
    fc.assert(
      fc.property(arbPopulation, fc.nat(), fc.nat(), fc.string(), (tenants, i, j, patch) => {
        const pair = distinctPair(tenants.length, i, j);
        if (!pair) return;
        const { store } = boot(tenants);
        const [ai, vi] = pair;
        const attacker = tenants[ai];
        const victim = tenants[vi];
        const target = store.findRow(victim.userId, table)!;
        const before = target.value;
        const out = store.modify(attacker.token, target, patch);
        expect(out.ok).toBe(false);
        expect(store.snapshot(target.id)?.value).toBe(before);
      }),
      { numRuns: RUNS },
    );
  });
});

describe.each(RESOURCE_TABLES)("cross-tenant DELETE denied — %s", (table: ResourceTable) => {
  it("Tenant A can never delete Tenant B's row", () => {
    fc.assert(
      fc.property(arbPopulation, fc.nat(), fc.nat(), (tenants, i, j) => {
        const pair = distinctPair(tenants.length, i, j);
        if (!pair) return;
        const { store } = boot(tenants);
        const [ai, vi] = pair;
        const attacker = tenants[ai];
        const victim = tenants[vi];
        const target = store.findRow(victim.userId, table)!;
        const out = store.remove(attacker.token, target);
        expect(out.ok).toBe(false);
        expect(store.snapshot(target.id)).toBeDefined();
      }),
      { numRuns: RUNS },
    );
  });
});

describe("same-tenant access is allowed (no false denial)", () => {
  it("every tenant can read + modify its own rows across all tables", () => {
    fc.assert(
      fc.property(arbPopulation, fc.nat(), (tenants, k) => {
        const { store } = boot(tenants);
        const me = tenants[k % tenants.length];
        for (const table of RESOURCE_TABLES) {
          const mine = store.findRow(me.userId, table)!;
          expect(store.read(me.token, mine).ok).toBe(true);
          const out = store.modify(me.token, mine, "self-write");
          expect(out.ok).toBe(true);
          expect(store.snapshot(mine.id)?.value).toBe("self-write");
        }
      }),
      { numRuns: RUNS },
    );
  });
});

describe("envelope encryption — cross-tenant secret confidentiality", () => {
  it("Tenant A's DEK can never decrypt Tenant B's sealed cell", () => {
    fc.assert(
      fc.property(arbPopulation, fc.nat(), fc.nat(), (tenants, i, j) => {
        const pair = distinctPair(tenants.length, i, j);
        if (!pair) return;
        const [ai, vi] = pair;
        const attacker = tenants[ai];
        const victim = tenants[vi];
        const victimCell = sealSecret(victim.userId, victim.dek, victim.secretPlaintext);
        expect(() => attemptForeignDekDecrypt(attacker.dek, victimCell)).toThrow();
      }),
      { numRuns: RUNS },
    );
  });

  it("AAD binds ciphertext to tenant — forging the header userId fails even with the victim's own DEK", () => {
    fc.assert(
      fc.property(arbPopulation, fc.nat(), fc.nat(), (tenants, i, j) => {
        const pair = distinctPair(tenants.length, i, j);
        if (!pair) return;
        const [ai, vi] = pair;
        const attacker = tenants[ai];
        const victim = tenants[vi];
        const victimCell = sealSecret(victim.userId, victim.dek, victim.secretPlaintext);
        const forged = forgeV2Header(victimCell, attacker.userId);
        expect(() => attemptForeignDekDecrypt(victim.dek, forged)).toThrow();
      }),
      { numRuns: RUNS },
    );
  });

  it("the read guard refuses a v2 cell whose header userId != requester (REAL parseV2)", () => {
    fc.assert(
      fc.property(arbPopulation, fc.nat(), fc.nat(), (tenants, i, j) => {
        const pair = distinctPair(tenants.length, i, j);
        if (!pair) return;
        const [ai, vi] = pair;
        const attacker = tenants[ai];
        const victim = tenants[vi];
        const victimCell = sealSecret(victim.userId, victim.dek, victim.secretPlaintext);
        expect(() => readSecretGuarded(attacker.userId, attacker.dek, victimCell)).toThrow(
          /refusing decrypt/,
        );
      }),
      { numRuns: RUNS },
    );
  });

  it("round-trip sanity: a tenant CAN read its own sealed cell", () => {
    fc.assert(
      fc.property(arbPopulation, fc.nat(), (tenants, k) => {
        const me = tenants[k % tenants.length];
        const cell = sealSecret(me.userId, me.dek, me.secretPlaintext);
        expect(readSecretGuarded(me.userId, me.dek, cell)).toBe(me.secretPlaintext);
      }),
      { numRuns: RUNS },
    );
  });
});

describe("account deletion never reaps another tenant's data", () => {
  it("deleting Tenant A leaves every Tenant B row intact", () => {
    fc.assert(
      fc.property(arbPopulation, fc.nat(), (tenants, k) => {
        const { store } = boot(tenants);
        const victimCounts = new Map<number, number>();
        for (const t of tenants) victimCounts.set(t.userId, store.countOwnedBy(t.userId));
        const doomed = tenants[k % tenants.length];
        store.deleteTenant(doomed.userId);
        expect(store.countOwnedBy(doomed.userId)).toBe(0);
        for (const t of tenants) {
          if (t.userId === doomed.userId) continue;
          expect(store.countOwnedBy(t.userId)).toBe(victimCounts.get(t.userId));
        }
      }),
      { numRuns: RUNS },
    );
  });
});

describe("token identity binding", () => {
  it("no tenant's token ever authenticates as another tenant's userId", () => {
    fc.assert(
      fc.property(arbPopulation, (tenants) => {
        const { store } = boot(tenants);
        for (const t of tenants) {
          const sess = store.authenticate(t.token);
          expect(sess).not.toBeNull();
          expect(sess!.userId).toBe(t.userId);
        }
        expect(store.authenticate("tok_forged_00000")).toBeNull();
      }),
      { numRuns: RUNS },
    );
  });
});

describe("concurrent cross-tenant requests under arbitrary interleaving", () => {
  it("no interleaving of N concurrent tenant sessions lets a cross-tenant op succeed", async () => {
    await fc.assert(
      fc.asyncProperty(arbPopulation, fc.scheduler(), async (tenants, s) => {
        const { store } = boot(tenants);
        const results: boolean[] = [];
        tenants.forEach((attacker, idx) => {
          const victim = tenants[(idx + 1) % tenants.length];
          if (victim.userId === attacker.userId) return;
          for (const table of RESOURCE_TABLES) {
            const target = store.findRow(victim.userId, table)!;
            void s.schedule(Promise.resolve()).then(() => {
              results.push(store.read(attacker.token, target).ok);
              results.push(store.modify(attacker.token, target, "pwned").ok);
              results.push(store.remove(attacker.token, target).ok);
            });
          }
        });
        await s.waitAll();
        expect(results.some((ok) => ok === true)).toBe(false);
        for (const t of tenants) {
          for (const table of RESOURCE_TABLES) {
            const row = store.findRow(t.userId, table);
            expect(row?.value).toBe(`owned-by-${t.userId}`);
          }
        }
      }),
      { numRuns: Math.min(RUNS, 60) },
    );
  });
});
