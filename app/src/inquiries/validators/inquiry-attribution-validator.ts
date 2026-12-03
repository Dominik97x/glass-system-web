import type { CalculatorInquirySubmission } from "@/domain/CalculatorInquirySubmission";

interface ValidationError {
  success: false;
  message: string;
}

const MAX_ATTRIBUTION_VALUE_LENGTH = 255;
const MAX_ATTRIBUTION_URL_LENGTH = 2_048;
const MAX_FBCLID_LENGTH = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringWithinLimit(
  value: unknown,
  maximumLength: number,
  allowEmpty: boolean
): value is string {
  if (typeof value !== "string" || value.length > maximumLength) {
    return false;
  }

  return allowEmpty || value.trim().length > 0;
}

export function validateAttribution(
  value: Record<string, unknown>
):
  | ValidationError
  | { attribution?: CalculatorInquirySubmission["attribution"] } {
  if (value.attribution === undefined) {
    return { attribution: undefined };
  }

  if (!isRecord(value.attribution)) {
    return {
      success: false,
      message: "Nieprawidłowe dane źródła zapytania.",
    };
  }

  const attribution = value.attribution;

  const fields = [
    ["landingPage", MAX_ATTRIBUTION_URL_LENGTH],
    ["referrer", MAX_ATTRIBUTION_URL_LENGTH],
    ["utmSource", MAX_ATTRIBUTION_VALUE_LENGTH],
    ["utmMedium", MAX_ATTRIBUTION_VALUE_LENGTH],
    ["utmCampaign", MAX_ATTRIBUTION_VALUE_LENGTH],
    ["utmContent", MAX_ATTRIBUTION_VALUE_LENGTH],
    ["utmTerm", MAX_ATTRIBUTION_VALUE_LENGTH],
    ["fbclid", MAX_FBCLID_LENGTH],
  ] as const;

  for (const [field, maximumLength] of fields) {
    if (!isStringWithinLimit(attribution[field], maximumLength, true)) {
      return {
        success: false,
        message: `Nieprawidłowa wartość atrybucji: ${field}.`,
      };
    }
  }

  return {
    attribution: {
      landingPage: String(attribution.landingPage).trim(),
      referrer: String(attribution.referrer).trim(),
      utmSource: String(attribution.utmSource).trim(),
      utmMedium: String(attribution.utmMedium).trim(),
      utmCampaign: String(attribution.utmCampaign).trim(),
      utmContent: String(attribution.utmContent).trim(),
      utmTerm: String(attribution.utmTerm).trim(),
      fbclid: String(attribution.fbclid).trim(),
    },
  };
}

// Optional campaign data must never block a contact inquiry.
// Keep campaign fields separately; avoid copying arbitrary URL query values,
// fragments or embedded credentials into new contact records.
function cleanUrl(value: string): string {
  if (!value) return "";
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    if (url.username || url.password) return "";
    const cleaned = url.origin + url.pathname;
    return cleaned.length <= 2048 ? cleaned : "";
  } catch { return ""; }
}

export function readOptionalContactAttribution(value: Record<string, unknown>) {
  const validated = validateAttribution(value);
  if ("success" in validated || !validated.attribution) return undefined;
  const attribution = validated.attribution;
  // PostgreSQL JSONB rejects NUL and unpaired UTF-16 surrogates.
  if (Object.values(attribution).some(v => /[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(v))) return undefined;
  if (!(attribution.utmSource || attribution.utmMedium || attribution.utmCampaign ||
    attribution.utmContent || attribution.utmTerm || attribution.fbclid)) return undefined;
  return {
    ...attribution,
    landingPage: cleanUrl(attribution.landingPage),
    referrer: cleanUrl(attribution.referrer),
  };
}
