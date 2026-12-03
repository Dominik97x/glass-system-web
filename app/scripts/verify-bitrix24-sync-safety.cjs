const assert = require("node:assert/strict");

const { Bitrix24Client } =
  require("../src/integrations/bitrix24/Bitrix24Client.ts");

const { CalculatorInquiryBitrix24SyncService } =
  require("../src/inquiries/sync/CalculatorInquiryBitrix24SyncService.ts");

process.env.BITRIX24_PROTECTED_CONTACT_IDS = "63";
process.env.CONTACT_FORM_FROM = "MoonGlass <system@example.invalid>";
process.env.CONTACT_FORM_TO = "office@example.invalid";
process.env.CALCULATOR_INQUIRY_NOTIFICATION_FROM = "";
process.env.CALCULATOR_INQUIRY_NOTIFICATION_TO = "";

let passed = 0;

function pass(name) {
  passed++;
  console.log("PASS", name);
}

async function testApi(method, shouldRetry, transportError = false) {
  let calls = 0;

  globalThis.fetch = async () => {
    calls++;

    if (calls === 1) {
      if (transportError) {
        throw new Error("Simulated connection loss");
      }

      return new Response(
        JSON.stringify({ error: "INTERNAL_SERVER_ERROR" }),
        { status: 503 }
      );
    }

    return new Response(
      JSON.stringify({ result: true }),
      { status: 200 }
    );
  };

  const client = new Bitrix24Client({
    enabled: true,
    webhookUrl: "https://example.invalid/rest/test",
    requestTimeoutMs: 1000,
    retryCount: 1
  });

  if (shouldRetry) {
    await client.call(method, {});
  } else {
    await assert.rejects(() => client.call(method, {}));
  }

  assert.equal(calls, shouldRetry ? 2 : 1);

  pass("API " + method + (transportError ? " NETWORK" : ""));
}

const inquiry = {
  id: "inq_regression_test",
  customer: {
    name: "Test Customer",
    email: "customer@example.invalid",
    phone: "123456789"
  }
};

async function testSync(scenario, expectedStatus, manual) {
  const calls = [];
  let failure = null;
  let successes = 0;
  let dealLookups = 0;
  let remoteFailureUpdates = 0;

  const service = Object.create(
    CalculatorInquiryBitrix24SyncService.prototype
  );

  service.isEnabled = () => true;

  service.config = {
    dealEntityTypeId: 2,
    retryDelayMinutes: 15
  };

  service.metadataResolver = {
    resolve: async () => ({ measureCode: 796 })
  };

  service.store = {
    claim: async () => inquiry,
    markFailure: async (id, message) => {
      failure = message;
    },
    markSuccess: async () => {
      if (scenario === "DATABASE_FAILURE") {
        throw new Error("Simulated database failure");
      }
      successes++;
    }
  };

  service.buildContactFields = () => ({ NAME: "Test" });
  service.buildDealFields = () => ({ title: "Test" });
  service.clearDealCloseDateSafely = async () => {};
  service.markDealAsSynced = async () => {};

  service.markDealAsFailedSafely = async () => {
    remoteFailureUpdates++;
  };

  service.setProductRows = async () => {
    if (scenario === "PRODUCT_FAILURE") {
      throw new Error("Simulated product failure");
    }
  };

  service.client = {
    async call(method, payload) {
      calls.push(method);

      switch (method) {
        case "crm.deal.list":
          dealLookups++;

          if (scenario === "READ_FAILURE") {
            throw new Error("Simulated read failure");
          }

          return {
            result:
              scenario === "EXISTING_DEAL" ||
              (
                scenario === "SECOND_LOOKUP_CONFLICT" &&
                dealLookups === 2
              )
                ? [{ ID: "241" }]
                : []
          };

        case "crm.duplicate.findbycomm":
          return {
            result: {
              CONTACT:
                scenario === "PROTECTED_CONTACT" ? [63] :
                scenario === "EXISTING_CONTACT" ? [179] :
                scenario === "PROTECTED_EMAIL" ? [777] :
                []
            }
          };

        case "crm.contact.get":
          return {
            result: {
              ID: String(payload.id),
              EMAIL: [
                {
                  VALUE: scenario === "PROTECTED_EMAIL"
                    ? "system@example.invalid"
                    : "customer@example.invalid"
                }
              ]
            }
          };

        case "crm.contact.add":
          if (scenario === "CONTACT_WRITE_FAILURE") {
            throw new Error("Simulated contact timeout");
          }
          return { result: 179 };

        case "crm.item.add":
          if (scenario === "DEAL_WRITE_FAILURE") {
            throw new Error("Simulated deal timeout");
          }
          return { result: { item: { id: 241 } } };

        default:
          throw new Error("UNEXPECTED_CALL: " + method);
      }
    }
  };

  const result = await service.syncInquiry(inquiry.id);

  assert.equal(result.status, expectedStatus);

  assert.equal(
    Boolean(failure?.startsWith("MANUAL_REVIEW_REQUIRED:")),
    manual
  );

  for (const method of [
    "crm.contact.update",
    "crm.deal.update",
    "crm.item.update"
  ]) {
    assert.equal(calls.includes(method), false);
  }

  if ([
    "EXISTING_DEAL",
    "PROTECTED_CONTACT",
    "PROTECTED_EMAIL"
  ].includes(scenario)) {
    assert.equal(calls.includes("crm.contact.add"), false);
    assert.equal(calls.includes("crm.item.add"), false);
  }

  if (scenario === "SECOND_LOOKUP_CONFLICT") {
    assert.equal(calls.includes("crm.item.add"), false);
  }

  if (scenario === "EXISTING_CONTACT") {
    assert.equal(calls.includes("crm.contact.add"), false);
  }

  if (scenario === "DATABASE_FAILURE") {
    assert.equal(remoteFailureUpdates, 0);
  }

  if (expectedStatus === "synced") {
    assert.equal(successes, 1);
    assert.equal(result.dealId, 241);
    assert.equal(result.contactId, 179);
  } else {
    assert.equal(successes, 0);
    assert.ok(failure);
  }

  pass("SYNC " + scenario);
}

async function main() {
  const realFetch = globalThis.fetch;
  const realConsoleError = console.error;

  try {
    for (const method of [
      "crm.deal.list",
      "crm.contact.get",
      "crm.duplicate.findbycomm"
    ]) {
      await testApi(method, true);
    }

    for (const method of [
      "crm.contact.add",
      "crm.deal.add",
      "crm.item.add",
      "crm.contact.update",
      "crm.item.update",
      "crm.item.productrow.set"
    ]) {
      await testApi(method, false);
    }

    await testApi("crm.deal.list", true, true);
    await testApi("crm.contact.add", false, true);
    await testApi("crm.item.add", false, true);

    globalThis.fetch = async () => {
      throw new Error("REAL_NETWORK_REQUEST_BLOCKED");
    };

    console.error = () => {};

    for (const [scenario, status, manual] of [
      ["READ_FAILURE", "failed", false],
      ["EXISTING_DEAL", "failed", true],
      ["PROTECTED_CONTACT", "failed", true],
      ["PROTECTED_EMAIL", "failed", true],
      ["CONTACT_WRITE_FAILURE", "failed", true],
      ["SECOND_LOOKUP_CONFLICT", "failed", true],
      ["DEAL_WRITE_FAILURE", "failed", true],
      ["PRODUCT_FAILURE", "failed", true],
      ["DATABASE_FAILURE", "failed", true],
      ["EXISTING_CONTACT", "synced", false],
      ["SUCCESS", "synced", false]
    ]) {
      await testSync(scenario, status, manual);
    }

    console.log("=== REGRESSION SAFETY PASS ===");
    console.log("TOTAL PASSED:", passed);

  } finally {
    globalThis.fetch = realFetch;
    console.error = realConsoleError;
  }
}

main().catch(error => {
  console.error("TEST_FAILED", error.message);
  process.exitCode = 1;
});
