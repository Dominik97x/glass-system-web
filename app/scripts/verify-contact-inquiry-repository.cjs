const assert = require("node:assert/strict");

// Prevent accidental production database or HTTP access.
delete process.env.DATABASE_URL;

globalThis.fetch = async () => {
  throw new Error("REAL_NETWORK_REQUEST_BLOCKED");
};

const {
  ContactInquiryRepository
} = require("../src/inquiries/repositories/ContactInquiryRepository.ts");

let passed = 0;

function pass(name) {
  passed++;
  console.log("PASS", name);
}

const inquiry = {
  id: "contact_test_001",
  receivedAt: "2026-12-02T12:00:00.000Z",

  customer: {
    name: "Test Customer",
    email: "customer@example.invalid",
    phone: "123456789"
  },

  topic: "winter_garden",
  message: "Zapytanie testowe o ogrod zimowy.",

  attribution: {
    utmSource: "facebook",
    utmMedium: "paid",
    utmCampaign: "test_campaign"
  }
};

function createRepository(responses) {
  const calls = [];

  const repository = new ContactInquiryRepository(
    async (operation) => {
      return operation({
        async query(sql, params) {
          calls.push({
            sql: sql.replace(/\s+/g, " ").trim(),
            params
          });

          if (responses.length === 0) {
            throw new Error("UNEXPECTED_DATABASE_QUERY");
          }

          const response = responses.shift();

          if (response instanceof Error) {
            throw response;
          }

          return response;
        }
      });
    }
  );

  return { repository, calls };
}

async function main() {
  // 1. First submission.

  {
    const { repository, calls } = createRepository([
      { rows: [{ id: inquiry.id }] }
    ]);

    await repository.save(inquiry);

    assert.equal(calls.length, 1);

    assert.match(
      calls[0].sql,
      /insert into contact_inquiries/i
    );

    assert.match(
      calls[0].sql,
      /on conflict \(id\) do nothing/i
    );

    assert.deepEqual(calls[0].params, [
      inquiry.id,
      inquiry.receivedAt,
      inquiry.customer.name,
      inquiry.customer.email,
      inquiry.customer.phone,
      inquiry.topic,
      inquiry.message,
      JSON.stringify(inquiry.attribution)
    ]);

    pass("NEW_INQUIRY");
  }

  // 2. Repeated identical submission.

  {
    const { repository, calls } = createRepository([
      { rows: [] },
      { rows: [{ matches: true }] }
    ]);

    await repository.save(inquiry);

    assert.equal(calls.length, 2);

    assert.match(calls[1].sql, /^select/i);

    assert.ok(
      calls.every(call => !/^update/i.test(call.sql))
    );

    pass("IDENTICAL_SUBMISSION_PRESERVED");
  }

  // 3. Same ID, different submission.

  {
    const { repository } = createRepository([
      { rows: [] },
      { rows: [{ matches: false }] }
    ]);

    await assert.rejects(
      () => repository.save({
        ...inquiry,
        message: "Changed message"
      }),
      /CONTACT_INQUIRY_ID_CONFLICT/
    );

    pass("CONFLICTING_SUBMISSION_BLOCKED");
  }

  // 4. Missing record after an insert conflict.

  {
    const { repository } = createRepository([
      { rows: [] },
      { rows: [] }
    ]);

    await assert.rejects(
      () => repository.save(inquiry),
      /CONTACT_INQUIRY_ID_CONFLICT/
    );

    pass("MISSING_EXISTING_RECORD_BLOCKED");
  }

  // 5. Database unavailable.

  {
    const { repository } = createRepository([
      new Error("SIMULATED_DATABASE_UNAVAILABLE")
    ]);

    await assert.rejects(
      () => repository.save(inquiry),
      /SIMULATED_DATABASE_UNAVAILABLE/
    );

    pass("DATABASE_FAILURE_PROPAGATED");
  }

  // 6. Submission without marketing attribution.

  {
    const { repository, calls } = createRepository([
      { rows: [{ id: inquiry.id }] }
    ]);

    await repository.save({
      ...inquiry,
      attribution: undefined
    });

    assert.equal(calls[0].params[7], null);

    pass("OPTIONAL_ATTRIBUTION");
  }

  // 7. Marketing attribution serialization.

  {
    const { repository, calls } = createRepository([
      { rows: [{ id: inquiry.id }] }
    ]);

    await repository.save(inquiry);

    assert.deepEqual(
      JSON.parse(calls[0].params[7]),
      inquiry.attribution
    );

    pass("ATTRIBUTION_SERIALIZATION");
  }

  // 8. Customer input remains a bound SQL parameter.

  {
    const message = "Customer's message; SELECT 1;";

    const { repository, calls } = createRepository([
      { rows: [{ id: inquiry.id }] }
    ]);

    await repository.save({
      ...inquiry,
      message
    });

    assert.equal(calls[0].params[6], message);
    assert.equal(calls[0].sql.includes(message), false);

    pass("PARAMETERIZED_CUSTOMER_INPUT");
  }

  console.log("=== CONTACT REPOSITORY TESTS PASS ===");
  console.log("TOTAL PASSED:", passed);
}

main().catch(error => {
  console.error("TEST_FAILED", error.message);
  process.exitCode = 1;
});
