import type { Bitrix24Client } from "./Bitrix24Client";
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
    private readonly client: Pick<Bitrix24Client, "call">
  ) {}

  async ensureContact(
    customer: Bitrix24ContactIdentity,
    buildFields: () => Record<string, unknown>,
    onCrmWrite: () => void = () => {}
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

      for (const id of response.result?.CONTACT ?? []) {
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
    const id = Number(response.result);

    if (!Number.isFinite(id)) {
      throw new Error("Bitrix24 nie zwrócił ID utworzonego kontaktu.");
    }

    return id;
  }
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
