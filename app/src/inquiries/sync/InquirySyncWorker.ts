import { validateInquiryQueuePolicy, type InquiryQueuePolicy, type InquiryQueueSource, type InquiryQueueSnapshot } from "./InquirySyncQueue";

export const INQUIRY_WORKER_MAX_ATTEMPTS = 5;
export const INQUIRY_WORKER_BATCH_SIZE = 5;

export function getInquiryWorkerPolicy(): InquiryQueuePolicy {
  return validateInquiryQueuePolicy({
    notBefore: process.env.BITRIX24_RETRY_NOT_BEFORE ?? "",
    maxAttempts: INQUIRY_WORKER_MAX_ATTEMPTS,
    limit: INQUIRY_WORKER_BATCH_SIZE,
  });
}

// Also enforce the worker policy for direct submissions when the worker is enabled.
// An explicit policy is useful for isolated tests and the batch executor.
export function resolveInquiryClaimPolicy(policy?: InquiryQueuePolicy): InquiryQueuePolicy | undefined {
  if (process.env.INQUIRY_SYNC_WORKER_ENABLED === "true") {
    const configured = getInquiryWorkerPolicy();
    if (policy) {
      const supplied = validateInquiryQueuePolicy(policy);
      if (supplied.notBefore !== configured.notBefore || supplied.maxAttempts !== configured.maxAttempts || supplied.limit !== configured.limit) {
        throw new Error("WORKER_CLAIM_POLICY_MISMATCH");
      }
    }
    return configured;
  }
  return policy ? validateInquiryQueuePolicy(policy) : undefined;
}

type SyncStatus = "skipped" | "busy" | "synced" | "failed";
interface WorkerDependencies {
  inspect(source: InquiryQueueSource, policy: InquiryQueuePolicy): Promise<InquiryQueueSnapshot>;
  sync(source: InquiryQueueSource, id: string, policy: InquiryQueuePolicy): Promise<{ status: SyncStatus }>;
}
interface WorkerResult {
  planned: number;
  attempted: number;
  synced: number;
  failed: number;
  busy: number;
  skipped: number;
  interrupted: number;
  aborted: boolean;
}

export function assertInquiryWorkerEnvironment(env: NodeJS.ProcessEnv, config: { enabled: boolean; retryDelayMinutes: number }): void {
  if (env.INQUIRY_SYNC_WORKER_ENABLED !== "true") throw new Error("WORKER_DISABLED");
  if (env.BITRIX24_CONTACT_IDENTITY_GUARD_ENABLED !== "true") throw new Error("WORKER_CONTACT_GUARD_REQUIRED");
  if (env.CALCULATOR_INQUIRY_REPOSITORY !== "database" || env.CONTACT_INQUIRY_DATABASE_ENABLED !== "true" || env.CONTACT_INQUIRY_BITRIX24_ENABLED !== "true" || !config.enabled) throw new Error("WORKER_INTEGRATIONS_NOT_ENABLED");
  const ids = (env.BITRIX24_PROTECTED_CONTACT_IDS ?? "").split(",").map(x => x.trim()).filter(Boolean).map(Number);
  if (!ids.includes(63) || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error("WORKER_PROTECTED_CONTACT_REQUIRED");
  if (!Number.isFinite(config.retryDelayMinutes) || config.retryDelayMinutes < 15) throw new Error("WORKER_RETRY_DELAY_TOO_SHORT");
  validateInquiryQueuePolicy({notBefore: env.BITRIX24_RETRY_NOT_BEFORE ?? "", maxAttempts: INQUIRY_WORKER_MAX_ATTEMPTS, limit: INQUIRY_WORKER_BATCH_SIZE});
}

// One bounded pass. No timer, no reset, no takeover of processing records.
export async function runInquirySyncWorker(input: InquiryQueuePolicy, deps: WorkerDependencies): Promise<WorkerResult> {
  const policy = validateInquiryQueuePolicy(input);
  if (policy.maxAttempts > INQUIRY_WORKER_MAX_ATTEMPTS || policy.limit > INQUIRY_WORKER_BATCH_SIZE) throw new Error("WORKER_BATCH_POLICY_EXCEEDED");
  const sources = ["calculator", "contact"] as const;
  const snapshots = await Promise.all(sources.map(source => deps.inspect(source, policy)));
  const candidates = snapshots.map((snapshot, index) => {
    const ids = snapshot?.readyIds;
    const prefix = index === 0 ? "inq_" : "contact_";
    if (!Array.isArray(ids) || ids.length > policy.limit || new Set(ids).size !== ids.length || ids.some(id => typeof id !== "string" || !id.startsWith(prefix) || id.length > 200)) throw new Error("WORKER_PLAN_UNVERIFIED");
    return ids.slice();
  });
  const batch: Array<{ source: InquiryQueueSource; id: string }> = [];
  // Alternate sources so a calculator backlog does not starve the contact form.
  while (batch.length < policy.limit && candidates.some(ids => ids.length)) {
    for (let i = 0; i < sources.length && batch.length < policy.limit; i++) {
      const id = candidates[i].shift();
      if (id !== undefined) batch.push({ source: sources[i], id });
    }
  }
  const report: WorkerResult = {planned: batch.length, attempted: 0, synced: 0, failed: 0, busy: 0, skipped: 0, interrupted: 0, aborted: false};
  for (const candidate of batch) {
    report.attempted++;
    try {
      const result = await deps.sync(candidate.source, candidate.id, policy);
      switch (result.status) {
        case "synced": report.synced++; break;
        case "failed": report.failed++; break;
        case "busy": report.busy++; break;
        case "skipped": report.skipped++; report.aborted = true; break;
        default: throw new Error("WORKER_RESULT_UNVERIFIED");
      }
    } catch {
      // Do not immediately retry an operation with an unknown outcome.
      report.interrupted++;
      report.aborted = true;
    }
    if (report.aborted) break;
  }
  return report;
}
