import { consumeRequestRateLimit } from "@/security/request-rate-limit";
import { randomUUID } from "node:crypto";
import { readOptionalContactAttribution } from "@/inquiries/validators/inquiry-attribution-validator";
import { ContactInquiryBitrix24SyncService } from "@/inquiries/sync/ContactInquiryBitrix24SyncService";
import {
  ContactInquiryRepository,
  type ContactInquiryTopic,
} from "@/inquiries/repositories/ContactInquiryRepository";

interface ContactPayload {
  name: string;
  email: string;
  phone: string;
  topic: string;
  message: string;
  website: string;
}

const MAX_NAME_LENGTH = 120;
const MAX_EMAIL_LENGTH = 254;
const MAX_PHONE_LENGTH = 40;
const MAX_MESSAGE_LENGTH = 2000;

const TOPICS: Record<string, string> = {
  general: "Zapytanie ogólne",
  winter_garden: "Ogród zimowy",
  terrace_roof: "Zadaszenie tarasu",
  calculator: "Konfiguracja z kalkulatora",
  other: "Inny temat",
};

export const runtime = "nodejs";

const CONTACT_RATE_LIMIT = {
  bucket: "contact-form",
  limit: 5,
  windowMs: 15 * 60 * 1000,
} as const;

export async function POST(request: Request): Promise<Response> {
  const rateLimit = consumeRequestRateLimit(request, CONTACT_RATE_LIMIT);

  if (!rateLimit.allowed) {
    return Response.json(
      {
        success: false,
        message: "Wysłano zbyt wiele wiadomości. Spróbuj ponownie później.",
      },
      {
        status: 429,
        headers: {
          "Retry-After": String(rateLimit.retryAfterSeconds),
          "Cache-Control": "no-store",
        },
      }
    );
  }

  let payload: unknown;

  try {
    payload = await request.json();
  } catch {
    return Response.json(
      {
        success: false,
        message: "Nieprawidłowy format wiadomości.",
      },
      { status: 400 }
    );
  }

  const validation = validatePayload(payload);

  if (!validation.success) {
    return Response.json(
      {
        success: false,
        message: validation.message,
      },
      { status: 400 }
    );
  }

  const data = validation.data;

  // Honeypot — bot wypełni ukryte pole.
  if (data.website.length > 0) {
    return Response.json({
      success: true,
      message: "Wiadomość została wysłana.",
    });
  }

  const databaseEnabled =
    process.env.CONTACT_INQUIRY_DATABASE_ENABLED === "true";

  let repository: ContactInquiryRepository | undefined;
  let inquiryId: string | undefined;

  const acceptedResponse = () => Response.json({
    success: true,
    message: "Wiadomość została przyjęta.",
  });

  if (databaseEnabled) {
    const rawId = (payload as Record<string, unknown>).submissionId;

    if (
      rawId !== undefined &&
      (
        typeof rawId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(rawId)
      )
    ) {
      return Response.json({
        success: false,
        message: "Nieprawidłowy identyfikator zgłoszenia.",
      }, { status: 400 });
    }

    inquiryId = "contact_" + (
      typeof rawId === "string"
        ? rawId.toLowerCase()
        : randomUUID()
    );

    const topic = (
      Object.prototype.hasOwnProperty.call(TOPICS, data.topic)
        ? data.topic
        : "general"
    ) as ContactInquiryTopic;

    repository = new ContactInquiryRepository();

    try {
      await repository.save({
        id: inquiryId,
        receivedAt: new Date().toISOString(),
        customer: {
          name: data.name,
          email: data.email,
          phone: data.phone,
        },
        topic,
        message: data.message,
        attribution: readOptionalContactAttribution(payload as Record<string, unknown>),
      });
    } catch (error) {
      const conflict =
        error instanceof Error &&
        error.message === "CONTACT_INQUIRY_ID_CONFLICT";

      console.error("Contact inquiry persistence failed", {
        inquiryId,
        conflict,
      });

      return Response.json({
        success: false,
        message: conflict
          ? "Zmieniono treść zgłoszenia. Wyślij formularz ponownie."
          : "Nie udało się zapisać zgłoszenia. Spróbuj ponownie.",
      }, { status: conflict ? 409 : 503 });
    }
  }

  // A durable submission is already stored. CRM must not change its HTTP outcome.
  // Await the operation: an unawaited promise can be lost when the request ends.
  if (repository && inquiryId && process.env.CONTACT_INQUIRY_BITRIX24_ENABLED === "true") {
    try {
      const result = await new ContactInquiryBitrix24SyncService().syncInquiry(inquiryId);
      if (result.status === "failed") {
        console.error("Contact inquiry CRM synchronization failed", { inquiryId });
      }
    } catch {
      console.error("Contact inquiry CRM synchronization interrupted", { inquiryId });
    }
  }

  const sendEmail = (
    channel: "internal" | "customer",
    options: RequestInit
  ): Promise<Response> => {
    if (repository && inquiryId) {
      return sendStoredContactEmail(
        repository, inquiryId, channel, options
      );
    }

    return fetch("https://api.resend.com/emails", options);
  };

  const apiKey = process.env.RESEND_API_KEY;

  const from =
    process.env.CONTACT_FORM_FROM ??
    process.env.CALCULATOR_INQUIRY_NOTIFICATION_FROM;

  const recipients = parseRecipients(
    process.env.CONTACT_FORM_TO ??
      process.env.CALCULATOR_INQUIRY_NOTIFICATION_TO
  );

  if (!apiKey || !from || recipients.length === 0) {
    console.error("Contact form email configuration is incomplete.");

    if (repository) {
      return acceptedResponse();
    }

    return Response.json(
      {
        success: false,
        message:
          "Formularz jest chwilowo niedostępny. Skontaktuj się z nami telefonicznie lub e-mailem.",
      },
      { status: 500 }
    );
  }

  const topicLabel =
    Object.prototype.hasOwnProperty.call(TOPICS, data.topic)
      ? TOPICS[data.topic]
      : TOPICS.general;

  const response = await sendEmail("internal", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: recipients,
      reply_to: data.email,
      subject: `MoonGlass — nowe zapytanie: ${topicLabel}`,
      text: [
        "Nowe zapytanie ze strony MoonGlass",
        "",
        `Imię i nazwisko: ${data.name}`,
        `Telefon: ${data.phone}`,
        `E-mail: ${data.email}`,
        `Temat: ${topicLabel}`,
        "",
        "Wiadomość:",
        data.message,
      ].join("\n"),
      html: `
        <h2>Nowe zapytanie ze strony MoonGlass</h2>

        <p><strong>Imię i nazwisko:</strong> ${escapeHtml(data.name)}</p>
        <p><strong>Telefon:</strong> ${escapeHtml(data.phone)}</p>
        <p><strong>E-mail:</strong> ${escapeHtml(data.email)}</p>
        <p><strong>Temat:</strong> ${escapeHtml(topicLabel)}</p>

        <hr />

        <p><strong>Wiadomość:</strong></p>
        <p>${escapeHtml(data.message).replace(/\n/g, "<br />")}</p>
      `,
    }),
  });

if (!response.ok) {
  console.error("Contact form Resend error:", {
    status: response.status,
  });

  if (!repository) {
    return Response.json({
      success: false,
      message: "Nie udało się wysłać wiadomości. Spróbuj ponownie później.",
    }, { status: 500 });
  }
}

// Automatyczne potwierdzenie dla klienta.
// Ewentualny błąd tego maila nie powoduje błędu formularza,
// ponieważ wiadomość do MoonGlass została już poprawnie dostarczona.
try {
  const confirmationResponse = await sendEmail("customer", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: [data.email],
      reply_to: "biuro@moonglass.pl",
      subject: "Otrzymaliśmy Twoje zapytanie | MoonGlass",
      text: [
        `Dzień dobry ${data.name},`,
        "",
        "dziękujemy za kontakt z MoonGlass.",
        "Otrzymaliśmy Twoje zapytanie i skontaktujemy się z Tobą możliwie szybko.",
        "",
        `Temat: ${topicLabel}`,
        "",
        "Pozdrawiamy,",
        "Zespół MoonGlass",
        "tel. +48 533 850 226",
        "e-mail: biuro@moonglass.pl",
        "www.moonglass.pl",
      ].join("\n"),
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 620px; margin: 0 auto; color: #202421;">
          <h2 style="color: #062c25;">Dziękujemy za kontakt z MoonGlass</h2>

          <p>Dzień dobry ${escapeHtml(data.name)},</p>

          <p>
            Otrzymaliśmy Twoje zapytanie i skontaktujemy się z Tobą
            możliwie szybko.
          </p>

          <p>
            <strong>Temat:</strong> ${escapeHtml(topicLabel)}
          </p>

          <hr style="border: 0; border-top: 1px solid #ddd; margin: 28px 0;" />

          <p style="margin-bottom: 4px;"><strong>Zespół MoonGlass</strong></p>
          <p style="margin: 4px 0;">tel. +48 533 850 226</p>
          <p style="margin: 4px 0;">
            <a href="mailto:biuro@moonglass.pl">biuro@moonglass.pl</a>
          </p>
          <p style="margin: 4px 0;">www.moonglass.pl</p>
        </div>
      `,
    }),
  });

  if (!confirmationResponse.ok) {

    console.error("Contact form confirmation email error:", {
      status: confirmationResponse.status,
    });
  }
} catch (error) {
  console.error("Contact form confirmation email exception:", error);
}

if (repository) {
  return acceptedResponse();
}

return Response.json({
  success: true,
  message: "Wiadomość została wysłana.",
});
}

function validatePayload(
  payload: unknown
):
  | { success: true; data: ContactPayload }
  | { success: false; message: string } {
  if (
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload)
  ) {
    return {
      success: false,
      message: "Nieprawidłowe dane formularza.",
    };
  }

  const value = payload as Record<string, unknown>;

  const name = normalizeString(value.name);
  const email = normalizeString(value.email);
  const phone = normalizeString(value.phone);
  const topic = normalizeString(value.topic);
  const message = normalizeString(value.message);
  const website = normalizeString(value.website);

  if (!name || name.length > MAX_NAME_LENGTH) {
    return {
      success: false,
      message: "Podaj poprawne imię i nazwisko.",
    };
  }

  if (
    !email ||
    email.length > MAX_EMAIL_LENGTH ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
  ) {
    return {
      success: false,
      message: "Podaj poprawny adres e-mail.",
    };
  }

  if (!phone || phone.length > MAX_PHONE_LENGTH) {
    return {
      success: false,
      message: "Podaj numer telefonu.",
    };
  }

  if (!message || message.length > MAX_MESSAGE_LENGTH) {
    return {
      success: false,
      message: "Wiadomość jest pusta lub zbyt długa.",
    };
  }

  return {
    success: true,
    data: {
      name,
      email,
      phone,
      topic,
      message,
      website,
    },
  };
}

function normalizeString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function parseRecipients(value: string | undefined): string[] {
  if (!value) {
    return [];
  }

  return value
    .split(",")
    .map((recipient) => recipient.trim())
    .filter(Boolean);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

async function sendStoredContactEmail(
  repository: ContactInquiryRepository,
  id: string,
  channel: "internal" | "customer",
  options: RequestInit
): Promise<Response> {
  try {
    if (!(await repository.claimEmail(id, channel))) {
      // Already handled or requires review.
      return new Response(null, { status: 204 });
    }
  } catch {
    console.error("Contact email claim failed", { id, channel });
    return new Response(null, { status: 503 });
  }

  async function record(
    status: "accepted" | "failed" | "manual_review",
    providerId: string | null,
    error: string | null
  ) {
    try {
      await repository.finishEmail(
        id, channel, status, providerId, error
      );
    } catch {
      console.error("Contact email status persistence failed", {
        id, channel
      });
    }
  }

  let response: Response;

  try {
    response = await fetch("https://api.resend.com/emails", {
      ...options,
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    await record(
      "manual_review", null, "EMAIL_TRANSPORT_UNCERTAIN"
    );

    return new Response(null, { status: 502 });
  }

  if (!response.ok) {
    const uncertain =
      response.status >= 500 ||
      response.status === 408 ||
      response.status === 409;

    await record(
      uncertain ? "manual_review" : "failed",
      null,
      "RESEND_HTTP_" + response.status
    );

    return response;
  }

  let providerId: string | null = null;

  try {
    const result = await response.clone().json();

    if (typeof result.id === "string" && result.id.trim()) {
      providerId = result.id;
    }
  } catch {
    // Successful HTTP status alone is not sufficient.
  }

  if (providerId) {
    await record("accepted", providerId, null);
  } else {
    await record(
      "manual_review", null, "EMAIL_RESULT_UNVERIFIED"
    );
  }

  return response;
}
