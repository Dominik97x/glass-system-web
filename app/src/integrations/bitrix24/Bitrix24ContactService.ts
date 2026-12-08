import type { Bitrix24Client } from "./Bitrix24Client";
import { Bitrix24ContactIdentityGuard, contactIdentityKeys, type ContactGuardLease, type ContactGuardReservation } from "./Bitrix24ContactIdentityGuard";
import type {
  Bitrix24ContactAddResponse,
  Bitrix24DuplicateSearchResult,
} from "./Bitrix24Types";

export interface Bitrix24ContactIdentity {
  email: string;
  phone: string;
}

export class Bitrix24ContactService {
  constructor(
    private readonly client: Pick<Bitrix24Client, "call">,
    private readonly identityGuard?: Bitrix24ContactIdentityGuard
  ) {}

  async ensureContact(
    customer: Bitrix24ContactIdentity,
    buildFields: () => Record<string, unknown>,
    onCrmWrite: () => void = () => {}
  ): Promise<number> {
    const guard = this.identityGuard ?? (
      process.env.BITRIX24_CONTACT_IDENTITY_GUARD_ENABLED === "true"
        ? new Bitrix24ContactIdentityGuard() : undefined
    );
    if (!guard) return this.resolveContact(customer, buildFields, onCrmWrite);

    // Validate before reserving. No CRM call on invalid identity or failed DB reservation.
    let keys: string[];
    try { keys = contactIdentityKeys(customer); }
    catch { throw new Error(REVIEW + "CONTACT_GUARD_INVALID_IDENTITY"); }
    let reservation: ContactGuardReservation;
    try { reservation = await guard.reserve(customer); }
    catch { throw new Error("CONTACT_GUARD_RESERVATION_FAILED"); }
    if (reservation.status === "busy") throw new Error("CONTACT_GUARD_BUSY");
    if (reservation.status !== "reserved") throw new Error(REVIEW + "CONTACT_GUARD_" + reservation.status.toUpperCase());
    const lease = reservation.lease;
    let wrote = false;
    let finalizing = false;
    try {
      const id = await this.resolveContact(customer, buildFields, () => {
        onCrmWrite();
        wrote = true;
      }, lease);
      await this.verifyGuardedContact(id, customer, keys);
      finalizing = true;
      await guard.complete(lease, id);
      return id;
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      const manual = wrote || finalizing || /^(MANUAL_REVIEW_REQUIRED:|PROTECTED_|INVALID_PROTECTED_CONTACT_IDS|CONTACT_VERIFICATION_FAILED|E-mail i telefon klienta)/.test(message);
      try {
        if (manual) await guard.markReview(lease);
        else await guard.releaseWithoutWrite(lease);
      } catch {
        // A commit may have succeeded. Never automatically reclaim an uncertain lease.
        throw new Error(REVIEW + "CONTACT_GUARD_FINALIZATION_UNCERTAIN");
      }
      if (manual) throw new Error(REVIEW + "CONTACT_GUARD_REVIEW_REQUIRED");
      throw error;
    }
  }

  private async verifyGuardedContact(id: number, customer: Bitrix24ContactIdentity, expectedKeys: string[]): Promise<void> {
    if (getProtectedContactIds().has(id)) throw new Error(REVIEW + "CONTACT_GUARD_PROTECTED_ID");
    const response = await this.client.call<{result?: {ID?: unknown; EMAIL?: Array<{VALUE?: unknown}>; PHONE?: Array<{VALUE?: unknown}>}}>("crm.contact.get", {id});
    const contact = response.result;
    if (!contact || strictContactId(contact.ID) !== id || !Array.isArray(contact.EMAIL)) {
      throw new Error(REVIEW + "CONTACT_GUARD_CONTACT_UNVERIFIED");
    }
    const actual = new Set<string>();
    const protectedEmails = getProtectedContactEmails();
    for (const item of contact.EMAIL) {
      if (!item || typeof item.VALUE !== "string") throw new Error(REVIEW + "CONTACT_GUARD_EMAIL_UNVERIFIED");
      if (protectedEmails.has(normalizeProtectedContactEmail(item.VALUE))) throw new Error(REVIEW + "CONTACT_GUARD_PROTECTED_EMAIL");
      try { for (const key of contactIdentityKeys({email:item.VALUE,phone:""})) actual.add(key); }
      catch { /* Invalid CRM address cannot establish identity. */ }
    }
    if (customer.phone.trim()) {
      if (!Array.isArray(contact.PHONE)) throw new Error(REVIEW + "CONTACT_GUARD_PHONE_UNVERIFIED");
      for (const item of contact.PHONE) {
        if (!item || typeof item.VALUE !== "string") throw new Error(REVIEW + "CONTACT_GUARD_PHONE_UNVERIFIED");
        try {
          for (const key of contactIdentityKeys({email:customer.email,phone:item.VALUE})) {
            if (key.startsWith("phone:")) actual.add(key);
          }
        } catch { /* Invalid CRM number cannot establish identity. */ }
      }
    }
    if (expectedKeys.some(key => !actual.has(key))) throw new Error(REVIEW + "CONTACT_GUARD_IDENTITY_MISMATCH");
  }

  private async resolveContact(
    customer: Bitrix24ContactIdentity,
    buildFields: () => Record<string, unknown>,
    onCrmWrite: () => void,
    lease?: ContactGuardLease
  ): Promise<number> {
    const protectedEmails = getProtectedContactEmails();
    const protectedIds = getProtectedContactIds();

    if (
      protectedEmails.has(
        normalizeProtectedContactEmail(customer.email)
      )
    ) {
      throw new Error("PROTECTED_CUSTOMER_EMAIL");
    }

    const ids = new Set<number>();

    for (const [type, value] of [
      ["EMAIL", customer.email],
      ["PHONE", customer.phone],
    ] as const) {
      if (!value.trim()) continue;

      const response = await this.client.call<{
        result?: Bitrix24DuplicateSearchResult;
      }>("crm.duplicate.findbycomm", {
        entity_type: "CONTACT",
        type,
        values: [value],
      });

      const matches = lease ? verifiedDuplicateIds(response.result) : (response.result?.CONTACT ?? []);
      for (const id of matches) {
        const parsed = Number(id);
        if (Number.isFinite(parsed)) ids.add(parsed);
      }
    }

    if (ids.size > 1) {
      throw new Error(
        `E-mail i telefon klienta wskazują różne lub zduplikowane kontakty Bitrix24: ${[
          ...ids,
        ].join(", ")}.`
      );
    }

    const existingId = [...ids][0];
    if (lease?.knownContactId !== undefined && existingId !== lease.knownContactId) {
      throw new Error(REVIEW + "CONTACT_GUARD_KNOWN_ID_MISMATCH");
    }

    if (existingId !== undefined) {
      if (protectedIds.has(existingId)) {
        throw new Error(
          "PROTECTED_TECHNICAL_CONTACT: " + existingId
        );
      }

      const response = await this.client.call<{
        result?: {
          ID?: string | number;
          EMAIL?: Array<{ VALUE?: string }>;
        };
      }>("crm.contact.get", { id: existingId });

      const existingContact = response.result;

      if (
        !existingContact ||
        Number(existingContact.ID) !== existingId
      ) {
        throw new Error("CONTACT_VERIFICATION_FAILED");
      }

      const containsProtectedEmail =
        (existingContact.EMAIL ?? []).some((item) =>
          protectedEmails.has(
            normalizeProtectedContactEmail(item.VALUE)
          )
        );

      if (containsProtectedEmail) {
        throw new Error(
          "PROTECTED_TECHNICAL_CONTACT: " + existingId
        );
      }

      // Preserve existing CRM data and marketing consent.
      return existingId;
    }

    const fields = buildFields();

    onCrmWrite();

    const response = await this.client.call<Bitrix24ContactAddResponse>(
      "crm.contact.add",
      { fields }
    );
    const id = lease ? strictContactId(response.result) : Number(response.result);

    if (!Number.isFinite(id)) {
      throw new Error("Bitrix24 nie zwrócił ID utworzonego kontaktu.");
    }

    return id;
  }
}

const REVIEW = "MANUAL_REVIEW_REQUIRED: ";

function strictContactId(value: unknown): number {
  const id = typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value)) ? Number(value) : NaN;
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(REVIEW + "CONTACT_GUARD_INVALID_CRM_ID");
  return id;
}

function verifiedDuplicateIds(result: unknown): number[] {
  // Bitrix may represent no matches as an empty array or empty object.
  if (Array.isArray(result) && result.length === 0) return [];
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error(REVIEW + "CONTACT_GUARD_LOOKUP_UNVERIFIED");
  const value = result as Record<string, unknown>;
  if (Object.keys(value).length === 0) return [];
  if (!Array.isArray(value.CONTACT)) throw new Error(REVIEW + "CONTACT_GUARD_LOOKUP_UNVERIFIED");
  return value.CONTACT.map(strictContactId);
}

function normalizeProtectedContactEmail(
  value: unknown
): string {
  const raw = String(value ?? "").trim();
  const address = raw.match(/<([^<>]+)>\s*$/)?.[1] ?? raw;

  return address.trim().toLowerCase();
}

function getProtectedContactEmails(): Set<string> {
  const values = [
    process.env.CONTACT_FORM_FROM,
    process.env.CALCULATOR_INQUIRY_REPLY_TO,
    "biuro@moonglass.pl",
    process.env.CALCULATOR_INQUIRY_NOTIFICATION_FROM,
    ...(process.env.CONTACT_FORM_TO ?? "").split(","),
    ...(process.env.CALCULATOR_INQUIRY_NOTIFICATION_TO ?? "").split(","),
  ];

  return new Set(
    values
      .map(normalizeProtectedContactEmail)
      .filter(Boolean)
  );
}

function getProtectedContactIds(): Set<number> {
  const values = (
    process.env.BITRIX24_PROTECTED_CONTACT_IDS ?? ""
  )
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  const ids = values.map(Number);

  if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    throw new Error("INVALID_PROTECTED_CONTACT_IDS");
  }

  return new Set(ids);
}
