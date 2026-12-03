import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { getCalculatorInquiryDatabasePool } from "@/inquiries/repositories/PostgresCalculatorInquiryDatabase";

export interface ContactGuardIdentity { email: string; phone: string }
export interface ContactGuardLease {
  readonly token: string;
  readonly keys: readonly string[];
  readonly knownContactId?: number;
}
export type ContactGuardReservation =
  | { status: "reserved"; lease: ContactGuardLease }
  | { status: "busy" | "review" | "conflict" };

type QueryClient = Pick<PoolClient, "query">;
type TransactionRunner = <T>(operation: (client: QueryClient) => Promise<T>) => Promise<T>;

// No network retry around a transaction with an uncertain commit result.
async function runTransaction<T>(operation: (client: QueryClient) => Promise<T>): Promise<T> {
  const client = await getCalculatorInquiryDatabasePool().connect();
  let destroy = false;
  try {
    await client.query("begin");
    const result = await operation(client);
    await client.query("commit");
    return result;
  } catch (error) {
    try { await client.query("rollback"); }
    catch { destroy = true; }
    throw error;
  } finally {
    client.release(destroy);
  }
}

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function contactIdentityKeys(identity: ContactGuardIdentity): string[] {
  const email = identity.email.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.includes("\0")) {
    throw new Error("CONTACT_GUARD_INVALID_EMAIL");
  }
  const keys = ["email:" + hash(email)];
  const phone = identity.phone.trim();
  if (phone) {
    // Support Polish national numbers and explicit international prefixes.
    // Do not guess extensions, letters or nonstandard formats.
    if (!/^\+?[0-9 ().-]+$/.test(phone)) throw new Error("CONTACT_GUARD_INVALID_PHONE");
    let digits = phone.replace(/[^0-9]/g, "");
    const international = phone.startsWith("+") || digits.startsWith("00");
    if (!phone.startsWith("+") && digits.startsWith("00")) digits = digits.slice(2);
    if (!international && /^[1-9][0-9]{8}$/.test(digits)) digits = "48" + digits;
    if (!/^[1-9][0-9]{6,14}$/.test(digits)) throw new Error("CONTACT_GUARD_INVALID_PHONE");
    keys.push("phone:" + hash(digits));
  }
  return keys.sort();
}

function positiveId(raw: unknown): number {
  const id = typeof raw === "number" || (typeof raw === "string" && /^\d+$/.test(raw)) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("CONTACT_GUARD_INVALID_CRM_ID");
  return id;
}

interface GuardRow { state: "idle" | "reserved" | "review"; crm_contact_id: string | number | null }

export class Bitrix24ContactIdentityGuard {
  constructor(private readonly run: TransactionRunner = runTransaction) {}

  async reserve(identity: ContactGuardIdentity): Promise<ContactGuardReservation> {
    const keys = contactIdentityKeys(identity);
    const token = randomUUID();
    return this.run<ContactGuardReservation>(async client => {
      const rows: GuardRow[] = [];
      // All callers acquire row locks in the same order. No CRM calls inside a DB transaction.
      for (const key of keys) {
        await client.query("insert into crm_contact_identity_guard(identity_key) values ($1) on conflict do nothing", [key]);
        const result = await client.query<GuardRow>("select state, crm_contact_id from crm_contact_identity_guard where identity_key = $1 for update", [key]);
        if (result.rows.length !== 1) throw new Error("CONTACT_GUARD_LOOKUP_UNVERIFIED");
        rows.push(result.rows[0]);
      }
      if (rows.some(row => row.state === "review")) return {status: "review"};
      if (rows.some(row => row.state === "reserved")) return {status: "busy"};
      if (rows.some(row => row.state !== "idle")) throw new Error("CONTACT_GUARD_INVALID_STATE");
      const ids = new Set(rows.filter(row => row.crm_contact_id !== null).map(row => positiveId(row.crm_contact_id)));
      if (ids.size > 1) return {status: "conflict"};
      for (const key of keys) {
        const result = await client.query(`update crm_contact_identity_guard
          set state = 'reserved', reservation_token = $2::uuid, updated_at = now()
          where identity_key = $1 and state = 'idle' returning identity_key`, [key, token]);
        if (result.rows.length !== 1) throw new Error("CONTACT_GUARD_RESERVATION_UNVERIFIED");
      }
      return {status: "reserved", lease: {token, keys, knownContactId: [...ids][0]}};
    });
  }

  // Call only after CRM has verified the identity and contact ID.
  async complete(lease: ContactGuardLease, contactId: number): Promise<void> {
    await this.finish(lease, "complete", positiveId(contactId));
  }

  // Call only if no contact-creating write was attempted.
  async releaseWithoutWrite(lease: ContactGuardLease): Promise<void> {
    await this.finish(lease, "release");
  }

  // A contact may exist even if the API call timed out. Do not retry automatically.
  async markReview(lease: ContactGuardLease): Promise<void> {
    await this.finish(lease, "review");
  }

  private async finish(lease: ContactGuardLease, action: "complete" | "release" | "review", contactId?: number): Promise<void> {
    const keys = [...new Set(lease.keys)].sort();
    if (keys.length < 1 || keys.length > 2 || keys.some(k => !/^(email|phone):[0-9a-f]{64}$/.test(k))) {
      throw new Error("CONTACT_GUARD_INVALID_LEASE");
    }
    await this.run(async client => {
      // Verify ownership of ALL keys, not only the ones supplied by a stale caller.
      const owned = await client.query<{identity_key: string}>(`select identity_key from crm_contact_identity_guard
        where reservation_token = $1::uuid and state = 'reserved' order by identity_key for update`, [lease.token]);
      if (owned.rows.length !== keys.length || owned.rows.some((row, i) => row.identity_key !== keys[i])) {
        throw new Error("CONTACT_GUARD_LEASE_NOT_OWNED");
      }
      for (const key of keys) {
        const result = action === "complete"
          ? await client.query(`update crm_contact_identity_guard
              set state = 'idle', reservation_token = null, crm_contact_id = $3, updated_at = now()
              where identity_key = $1 and reservation_token = $2::uuid and state = 'reserved'
                and (crm_contact_id is null or crm_contact_id = $3) returning identity_key`, [key, lease.token, contactId])
          : await client.query(`update crm_contact_identity_guard
              set state = $3, reservation_token = case when $3 = 'review' then reservation_token else null end, updated_at = now()
              where identity_key = $1 and reservation_token = $2::uuid and state = 'reserved' returning identity_key`,
              [key, lease.token, action === "review" ? "review" : "idle"]);
        if (result.rows.length !== 1) throw new Error("CONTACT_GUARD_FINALIZATION_UNVERIFIED");
      }
    });
  }
}
