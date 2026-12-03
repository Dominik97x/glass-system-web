import type { CalculatorInquiryAttribution } from "@/domain/CalculatorInquiryAttribution";

import {
  runCalculatorInquiryDatabaseOperation,
} from "./PostgresCalculatorInquiryDatabase";

export type ContactInquiryTopic =
  | "general"
  | "winter_garden"
  | "terrace_roof"
  | "calculator"
  | "other";

export interface ContactInquiry {
  id: string;
  receivedAt: string;

  customer: {
    name: string;
    email: string;
    phone: string;
  };

  topic: ContactInquiryTopic;
  message: string;
  attribution?: CalculatorInquiryAttribution;
}

export class ContactInquiryRepository {
  constructor(
    private readonly run = runCalculatorInquiryDatabaseOperation
  ) {}

  async claimEmail(
    id: string,
    channel: "internal" | "customer"
  ): Promise<boolean> {
    const column = channel === "internal"
      ? "internal_email_status"
      : "customer_email_status";

    return this.run(async (pool) => {
      const result = await pool.query(
        `update contact_inquiries
          set ${column} = 'sending'
          where id = $1 and ${column} = 'pending'
          returning id`,
        [id]
      );

      return result.rows.length === 1;
    });
  }

  async finishEmail(
    id: string,
    channel: "internal" | "customer",
    status: "accepted" | "failed" | "manual_review",
    providerId: string | null,
    error: string | null
  ): Promise<void> {
    const prefix = channel === "internal"
      ? "internal_email"
      : "customer_email";

    await this.run(async (pool) => {
      await pool.query(
        `update contact_inquiries
          set
            ${prefix}_status = $2,
            ${prefix}_provider_id = $3,
            ${prefix}_error = $4
          where id = $1
            and ${prefix}_status = 'sending'`,
        [id, status, providerId, error]
      );
    });
  }

  async save(inquiry: ContactInquiry): Promise<void> {
    await this.run(async (pool) => {
      const result = await pool.query<{ id: string }>(
        `
          insert into contact_inquiries (
            id,
            received_at,
            customer_name,
            customer_email,
            customer_phone,
            topic,
            customer_message,
            attribution
          )
          values (
            $1, $2, $3, $4, $5, $6, $7, $8::jsonb
          )
          on conflict (id) do nothing
          returning id
        `,
        [
          inquiry.id,
          inquiry.receivedAt,
          inquiry.customer.name,
          inquiry.customer.email,
          inquiry.customer.phone,
          inquiry.topic,
          inquiry.message,
          inquiry.attribution
            ? JSON.stringify(inquiry.attribution)
            : null,
        ]
      );

      if (result.rows.length === 1) {
        return;
      }

      // An interrupted response may follow a successful insert.
      // Verify the existing submission without overwriting it.

      const existing = await pool.query<{ matches: boolean }>(
        `
          select (
            customer_name = $2
            and customer_email = $3
            and customer_phone = $4
            and topic = $5
            and customer_message = $6
          ) as matches
          from contact_inquiries
          where id = $1
        `,
        [
          inquiry.id,
          inquiry.customer.name,
          inquiry.customer.email,
          inquiry.customer.phone,
          inquiry.topic,
          inquiry.message,
        ]
      );

      if (existing.rows[0]?.matches !== true) {
        throw new Error("CONTACT_INQUIRY_ID_CONFLICT");
      }
    });
  }
}
