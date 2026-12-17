import type { Pool, PoolClient } from "pg";

// A dedicated two-int advisory-lock namespace: MGPS (MoonGlass payment schedule).
const PAYMENT_LOCK_NAMESPACE = 0x4d475053;
const MAX_DEAL_ID = 2_147_483_647;

/**
 * Hold a transaction-scoped lock on one checked-out connection while the
 * cooperating operation runs. Never retry the external CRM operation here.
 * This does not lock Bitrix itself, nor protect against lost DB sessions.
 */
export async function runPaymentScheduleWithDealLock<T>(
  getPool: () => Pool,
  dealId: number,
  apply: boolean,
  operation: (assertLockHealthy: () => void, client?: PoolClient) => Promise<T>,
): Promise<T> {
  if (!apply) return operation(() => undefined);
  if (!Number.isSafeInteger(dealId) || dealId < 1 || dealId > MAX_DEAL_ID) {
    throw new Error("PAYMENT_LOCK_INVALID_DEAL_ID");
  }

  const client = await getPool().connect();
  let transactionOpen = false;
  let connectionFailed = false;
  let discard = false;
  const onError = () => { connectionFailed = true; };
  client.on("error", onError);

  try {
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SELECT pg_advisory_xact_lock($1::integer, $2::integer)", [
      PAYMENT_LOCK_NAMESPACE, dealId,
    ]);
    const assertLockHealthy = () => {
      if (connectionFailed) throw new Error("PAYMENT_LOCK_CONNECTION_LOST");
    };
    assertLockHealthy();

    const result = await operation(assertLockHealthy, client);
    if (connectionFailed) throw new Error("PAYMENT_LOCK_CONNECTION_LOST");
    await client.query("COMMIT");
    transactionOpen = false;
    if (connectionFailed) throw new Error("PAYMENT_LOCK_CONNECTION_LOST");
    return result;
  } catch (error) {
    // Even if COMMIT or rollback fails, never replay the CRM operation.
    discard = true;
    if (transactionOpen && !connectionFailed) {
      try { await client.query("ROLLBACK"); }
      catch { /* release(true) destroys an uncertain session */ }
    }
    throw error;
  } finally {
    client.removeListener("error", onError);
    client.release(discard || connectionFailed);
  }
}
