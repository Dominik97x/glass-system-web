import { createHash, timingSafeEqual } from "node:crypto";

type Env = Record<string, string | undefined>;
type Config = { enabled: boolean; webhookUrl: string };
type SyncResult = {
  webhookSafety?: string;
  managedSchedule?: boolean;
  applied: boolean;
  skippedOutsideSalesPipeline: boolean;
  skippedChangedBeforeWrite?: boolean;
  decision?: { action: string };
};
type Dependencies<C extends Config> = {
  getConfig: () => C;
  sync: (config: C, dealId: number, apply: boolean) => Promise<SyncResult>;
  log: (entry: Record<string, unknown>) => void;
};
type Parsed = { dealId: number; event: string; token: string; domain: string; local: boolean };

export async function handlePaymentScheduleWebhook<C extends Config>(
  request: Request, deps: Dependencies<C>, env: Env
): Promise<Response> {
  const mode = env.BITRIX24_PAYMENT_SCHEDULE_WEBHOOK_MODE?.trim() || "off";
  let parsed: Parsed;
  try { parsed = await parse(request, env.NODE_ENV); }
  catch { return Response.json({ success: false, code: "INVALID_REQUEST" }, { status: 400 }); }

  try {
    if (!parsed.local && mode !== "observe" && mode !== "pilot" && mode !== "observe_all") {
      return Response.json({ success: false, code: "DISABLED" }, { status: 503 });
    }
    const config = deps.getConfig();
    if (!config.enabled) return Response.json({ success: false, code: "DISABLED" }, { status: 503 });
    if (parsed.local) {
      const result = await deps.sync(config, parsed.dealId, false);
      return Response.json({ success: true, source: "local_test", result });
    }
    if (parsed.event !== "ONCRMDEALUPDATE") {
      return Response.json({ success: false, code: "UNSUPPORTED_EVENT" }, { status: 400 });
    }
    const token = env.BITRIX24_OUTGOING_WEBHOOK_TOKEN?.trim();
    const domain = new URL(config.webhookUrl).hostname.toLowerCase();
    if (!token || !equalSecret(token, parsed.token) || parsed.domain !== domain) {
      return Response.json({ success: false, code: "UNAUTHORIZED" }, { status: 401 });
    }
    if (mode !== "observe_all") {
      const allowed = env.BITRIX24_PAYMENT_SCHEDULE_PILOT_DEAL_ID?.trim() ?? "";
      if (!/^[1-9]\d*$/.test(allowed) || !Number.isSafeInteger(Number(allowed))) {
        return Response.json({ success: false, code: "PILOT_NOT_CONFIGURED" }, { status: 503 });
      }
      if (parsed.dealId !== Number(allowed)) {
        return Response.json({ success: true, code: "OUTSIDE_PILOT", applied: false });
      }
    }
    const result = await deps.sync(config, parsed.dealId, mode === "pilot");
    const code = result.skippedOutsideSalesPipeline ? "OUTSIDE_SALES" :
      result.skippedChangedBeforeWrite ? "CHANGED_BEFORE_WRITE" :
      result.webhookSafety && result.webhookSafety !== "ready" ? result.webhookSafety :
      result.decision?.action ?? "NO_DECISION";
    deps.log({ mode, event: parsed.event, dealId: parsed.dealId, code, applied: result.applied, ...(result.webhookSafety ? { safety: result.webhookSafety } : {}),
      ...(result.managedSchedule !== undefined ? { managedSchedule: result.managedSchedule } : {}) });
    return Response.json({ success: true, code, applied: result.applied });
  } catch {
    // Never return or log raw errors, credentials, payloads, or financial data.
    deps.log({ mode, event: parsed.local ? "LOCAL_TEST" : "ONCRMDEALUPDATE", dealId: parsed.dealId, code: "SYNC_ERROR" });
    return Response.json({ success: false, code: "SYNC_ERROR" }, { status: 500 });
  }
}

async function parse(request: Request, nodeEnv: string | undefined): Promise<Parsed> {
  if ((request.headers.get("content-type") ?? "").includes("application/json")) {
    const payload = record(await request.json());
    if (nodeEnv === "development" && payload.dealId !== undefined) {
      return { dealId: id(payload.dealId), event: "", token: "", domain: "", local: true };
    }
    const fields = record(record(payload.data).FIELDS);
    const auth = record(payload.auth);
    return { dealId: id(fields.ID), event: str(payload.event).toUpperCase(),
      token: str(auth.application_token), domain: str(auth.domain).trim().toLowerCase(), local: false };
  }
  const form = await request.formData();
  return { dealId: id(form.get("data[FIELDS][ID]") ?? form.get("data[FIELDS][Id]") ?? form.get("FIELDS[ID]")),
    event: str(form.get("event")).toUpperCase(),
    token: str(form.get("auth[application_token]") ?? form.get("application_token")),
    domain: str(form.get("auth[domain]") ?? form.get("domain")).trim().toLowerCase(), local: false };
}
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function str(value: unknown): string { return typeof value === "string" ? value : ""; }
function id(value: unknown): number {
  if ((typeof value !== "string" && typeof value !== "number") || !/^[1-9]\d*$/.test(String(value))) throw new Error("INVALID_ID");
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error("INVALID_ID");
  return n;
}
function equalSecret(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}
