import {
  generateDek,
  encryptForUserWithDek,
  decryptWithDek,
  parseV2,
} from "@/lib/crypto";

export const RESOURCE_TABLES = [
  "user_match_state",
  "matches",
  "candidates",
  "triage_events",
  "project_profiles",
  "user_settings",
  "repo_ownership",
] as const;
export type ResourceTable = (typeof RESOURCE_TABLES)[number];

export type TenantId = number;
export type Token = string;

export type Resource = {
  id: number;
  table: ResourceTable;
  ownerUserId: TenantId;
  repoId?: number;
  cell?: string;
  value: string;
};

export type Session = {
  token: Token;
  userId: TenantId;
};

export type Tenant = {
  userId: TenantId;
  token: Token;
  dek: Buffer;
  secretPlaintext: string;
};

export type Denied = { ok: false; reason: "cross-tenant" | "unauthenticated" | "not-found" };
export type Allowed<T> = { ok: true; value: T };
export type Outcome<T> = Allowed<T> | Denied;

export function sealSecret(userId: TenantId, dek: Buffer, plaintext: string): string {
  return encryptForUserWithDek(userId, dek, plaintext);
}

export function mintDek(): Buffer {
  return generateDek().dek;
}

export function attemptForeignDekDecrypt(attackerDek: Buffer, foreignCell: string): string {
  return decryptWithDek(foreignCell, attackerDek);
}

export function forgeV2Header(cell: string, newUserId: TenantId): string {
  const { generation, body } = parseV2(cell);
  return `enc:v2:${newUserId}:g${generation}:${body}`;
}

export function readSecretGuarded(requestingUserId: TenantId, requestingDek: Buffer, cell: string): string {
  const { userId: storedUid } = parseV2(cell);
  if (storedUid !== requestingUserId) {
    throw new Error(`v2 secret belongs to user ${storedUid}, not ${requestingUserId} - refusing decrypt`);
  }
  return decryptWithDek(cell, requestingDek);
}

export class TenantStore {
  private byToken = new Map<Token, Session>();
  private resources: Resource[] = [];
  private nextId = 1;

  seedTenant(t: Tenant): Resource[] {
    this.byToken.set(t.token, { token: t.token, userId: t.userId });
    const seeded: Resource[] = [];
    for (const table of RESOURCE_TABLES) {
      const r: Resource = {
        id: this.nextId++,
        table,
        ownerUserId: t.userId,
        value: `owned-by-${t.userId}`,
        ...(table === "repo_ownership" ? { repoId: 10_000 + (t.userId % 997) } : {}),
        ...(table === "user_settings" ? { cell: sealSecret(t.userId, t.dek, t.secretPlaintext) } : {}),
      };
      this.resources.push(r);
      seeded.push(r);
    }
    return seeded;
  }

  authenticate(token: Token): Session | null {
    return this.byToken.get(token) ?? null;
  }

  private authorize(session: Session | null, resource: Resource): Outcome<Resource> {
    if (!session) return { ok: false, reason: "unauthenticated" };
    if (session.userId !== resource.ownerUserId) return { ok: false, reason: "cross-tenant" };
    return { ok: true, value: resource };
  }

  read(token: Token, resource: Resource): Outcome<Resource> {
    return this.authorize(this.authenticate(token), resource);
  }

  modify(token: Token, resource: Resource, patch: string): Outcome<Resource> {
    const decision = this.authorize(this.authenticate(token), resource);
    if (!decision.ok) return decision;
    const live = this.resources.find((r) => r.id === resource.id);
    if (!live) return { ok: false, reason: "not-found" };
    live.value = patch;
    return { ok: true, value: live };
  }

  remove(token: Token, resource: Resource): Outcome<Resource> {
    const decision = this.authorize(this.authenticate(token), resource);
    if (!decision.ok) return decision;
    const idx = this.resources.findIndex((r) => r.id === resource.id);
    if (idx === -1) return { ok: false, reason: "not-found" };
    const [removed] = this.resources.splice(idx, 1);
    return { ok: true, value: removed };
  }

  deleteTenant(userId: TenantId): void {
    this.resources = this.resources.filter((r) => r.ownerUserId !== userId);
    for (const [tok, sess] of this.byToken) if (sess.userId === userId) this.byToken.delete(tok);
  }

  findRow(userId: TenantId, table: ResourceTable): Resource | undefined {
    return this.resources.find((r) => r.ownerUserId === userId && r.table === table);
  }

  snapshot(id: number): Resource | undefined {
    return this.resources.find((r) => r.id === id);
  }

  count(): number {
    return this.resources.length;
  }

  countOwnedBy(userId: TenantId): number {
    return this.resources.filter((r) => r.ownerUserId === userId).length;
  }
}
