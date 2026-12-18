import path from "node:path";
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { Bitrix24Client } from "../src/integrations/bitrix24/Bitrix24Client";
import { getBitrix24Config } from "../src/integrations/bitrix24/Bitrix24Config";
import { Bitrix24PaymentScheduleSyncService } from "../src/integrations/bitrix24/Bitrix24PaymentScheduleSyncService";
import { getCalculatorInquiryDatabasePool } from "../src/inquiries/repositories/PostgresCalculatorInquiryDatabase";
import { runPaymentScheduleWithDealLock } from "../src/lib/payment-schedule-deal-lock";
import { createPaymentScheduleManagement, currentScheduleFingerprint } from "../src/lib/payment-schedule-management";
import { pinVatManagement, runVerifiedVatWrite, type VatRowSnapshot } from "./bitrix24/vat-write-safety";
import {
  VAT_CHANGER_USER_FIELDS,
  getEntityId,
  getUserFieldName,
  getUserFieldXmlId,
} from "./bitrix24/blueprint";
import { ProvisionerBitrixClient } from "./bitrix24/client";
import { loadProvisionerEnv } from "./bitrix24/env";
import { writeJson, writeText } from "./bitrix24/io";
import { Bitrix24Provisioner } from "./bitrix24/provisioner";
import type {
  BitrixUserField,
  PlanAction,
  UserFieldBlueprint,
} from "./bitrix24/types";
import {
  calculateVatChangePreservingNet,
  formatVatChangeSummary,
  isStandardPolishVatRate,
  validateVatRate,
  type VatChangePreview,
} from "../src/lib/vat-changer";
import { formatBitrixMoney } from "../src/lib/payment-schedule";

const FIELDS_CONFIRM_VALUE = "MOONGLASS-VAT-CHANGER-FIELDS";
const DEAL_CONFIRM_VALUE = "MOONGLASS-VAT-CHANGE-DEAL";
const DEAL_ENTITY_TYPE_ID = 2;
const DEAL_OWNER_TYPE = "D";

const AUDIT_FILE = "vat-changer-fields-audit.json";
const PLAN_FILE = "vat-changer-fields-plan.json";
const PLAN_MD_FILE = "vat-changer-fields-plan.md";
const VERIFY_FILE = "vat-changer-fields-verify.json";
const VERIFY_MD_FILE = "vat-changer-fields-verify.md";

const VAT_FIELDS = {
  legacyRate: "UF_CRM_DEAL_MG_VAT_RATE",
  documentRate: "UF_CRM_DEAL_MG_DOCUMENT_VAT_PERCENT",
  status: "UF_CRM_DEAL_MG_VAT_CHANGE_STATUS",
  changedAt: "UF_CRM_DEAL_MG_VAT_CHANGED_AT",
  summary: "UF_CRM_DEAL_MG_VAT_CHANGE_SUMMARY",
} as const;

const SERVER_TOTAL_GROSS = "UF_CRM_DEAL_MG_SERVER_TOTAL_GROSS";
const VAT_METADATA_FIELDS = [...Object.values(VAT_FIELDS), SERVER_TOTAL_GROSS] as const;

interface FieldStatus {
  key: string;
  entity: UserFieldBlueprint["entity"];
  alias: string;
  label: string;
  fieldName: string;
  xmlId: string;
  expectedType: string;
  status: "missing" | "ready" | "incompatible";
  fieldId?: string | number;
  actualType?: string;
}

interface VatFieldsAudit {
  generatedAt: string;
  portalHost: string;
  blueprintVersion: string;
  expectedCount: number;
  readyCount: number;
  missingCount: number;
  incompatibleCount: number;
  fields: FieldStatus[];
}

interface VatFieldsPlan {
  generatedAt: string;
  portalHost: string;
  blueprintVersion: string;
  actions: PlanAction[];
}

interface VatFieldsVerify extends VatFieldsAudit {
  ok: boolean;
}

interface ProductRowResult {
  id?: number | string;
  ownerId?: number | string;
  ownerType?: string;
  storeId?: number | string;
  xmlId?: string;
  productId?: number | string;
  productName?: string;
  price?: number | string;
  priceExclusive?: number | string;
  priceNetto?: number | string;
  priceBrutto?: number | string;
  quantity?: number | string;
  discountTypeId?: number | string;
  discountRate?: number | string;
  discountSum?: number | string;
  taxRate?: number | string | null;
  taxIncluded?: "Y" | "N" | string;
  measureCode?: number | string;
  sort?: number | string;
}

interface ProductRowsResult {
  productRows?: ProductRowResult[];
}

interface DealItemResult {
  item?: Record<string, unknown>;
}

interface FieldDefinitionItem {
  ID?: string | number;
  VALUE?: string;
  id?: string | number;
  value?: string;
}

interface FieldDefinition {
  items?: FieldDefinitionItem[];
}

interface DealFieldsResult {
  fields?: Record<string, FieldDefinition>;
}

interface PreparedDealVatChange {
  dealId: number;
  currency: string;
  preview: VatChangePreview;
  originalRows: ProductRowResult[];
}

async function main(): Promise<void> {
  const command = process.argv[2];
  const confirmValue = readArgument("--confirm");
  const env = loadProvisionerEnv();
  const provisioner = new Bitrix24Provisioner(process.cwd(), env);
  const client = new ProvisionerBitrixClient(
    env.webhookUrl,
    env.requestTimeoutMs,
    env.retryCount
  );

  if (command === "audit") {
    const audit = await buildAudit(provisioner);
    saveAudit(env.reportDir, audit);
    printAudit(audit);
    return;
  }

  if (command === "plan") {
    const audit = await buildAudit(provisioner);
    saveAudit(env.reportDir, audit);
    const plan = buildPlan(audit);
    savePlan(env.reportDir, plan);
    console.log("Plan D6.5.3 — zmieniarka VAT gotowy.");
    console.log(
      `Zmiany: ${plan.actions.filter((item) => item.kind === "create").length}, ostrzeżenia: ${plan.actions.filter((item) => item.kind === "warning").length}`
    );
    console.log(`Raport: ${env.reportDir}`);
    return;
  }

  if (command === "apply") {
    if (confirmValue !== FIELDS_CONFIRM_VALUE) {
      throw new Error(
        `Tryb apply wymaga potwierdzenia: npm run bitrix:vat:apply -- --confirm=${FIELDS_CONFIRM_VALUE}`
      );
    }

    const before = await buildAudit(provisioner);
    saveAudit(env.reportDir, before);
    assertNoIncompatibleFields(before);

    let created = 0;
    for (const desired of VAT_CHANGER_USER_FIELDS) {
      const status = before.fields.find(
        (item) => item.entity === desired.entity && item.alias === desired.alias
      );
      if (!status || status.status !== "missing") continue;

      const result = await client.call<{ field?: BitrixUserField }>(
        "userfieldconfig.add",
        {
          moduleId: "crm",
          field: createUserFieldPayload(desired),
        }
      );
      if (!result.field) {
        throw new Error(
          `Bitrix24 nie zwrócił utworzonego pola ${getUserFieldName(desired)}.`
        );
      }
      created += 1;
    }

    const verify = await buildVerify(provisioner);
    saveVerify(env.reportDir, verify);
    if (!verify.ok) {
      throw new Error(
        `D6.5.3 nie zostało zakończone: brakujące pola ${verify.missingCount}, konflikty ${verify.incompatibleCount}.`
      );
    }

    const baseVerify = await provisioner.verify();
    if (!baseVerify.ok) {
      throw new Error(
        `Pola VAT utworzono, ale pełna weryfikacja wykryła ${baseVerify.remainingActions.length} działań.`
      );
    }

    console.log("Pola zmieniarki VAT D6.5.3 zostały zastosowane.");
    console.log(`Utworzono: ${created}, gotowe: ${verify.readyCount}/${verify.expectedCount}`);
    console.log(`Raporty i mapowanie: ${env.reportDir}`);
    return;
  }

  if (command === "verify") {
    const verify = await buildVerify(provisioner);
    saveVerify(env.reportDir, verify);
    console.log(verify.ok ? "Weryfikacja D6.5.3 OK." : "Weryfikacja D6.5.3 wykryła problemy.");
    console.log(
      `Pola: ${verify.readyCount}/${verify.expectedCount}, brakujące: ${verify.missingCount}, konflikty: ${verify.incompatibleCount}`
    );
    console.log(`Raport: ${env.reportDir}`);
    if (!verify.ok) process.exitCode = 2;
    return;
  }

  if (command === "preview") {
    const dealId = readPositiveIntegerArgument("--deal-id");
    const prepared = await prepareDealVatChange(client, dealId);
    const outputPath = path.join(
      env.reportDir,
      `vat-change-deal-${dealId}-preview.json`
    );
    writeJson(outputPath, buildPreviewReport(prepared));
    printPreview(prepared);
    console.log(`Raport: ${outputPath}`);
    return;
  }

  if (command === "set") {
    if (confirmValue !== DEAL_CONFIRM_VALUE) {
      throw new Error(
        `Tryb set wymaga potwierdzenia: npm run bitrix:vat:set -- --deal-id=3 --rate=23 --expected-db=HASH --confirm=${DEAL_CONFIRM_VALUE}`
      );
    }

    const dealId = readPositiveIntegerArgument("--deal-id");
    // Restricted rollout: explicitly select one dedicated test deal in the
    // invoking environment. No general production VAT writes yet.
    if (process.env.MOONGLASS_VAT_PILOT_DEAL_ID !== String(dealId)) {
      throw new Error("VAT_SET_PILOT_ONLY: set MOONGLASS_VAT_PILOT_DEAL_ID for a dedicated test deal.");
    }
    const expectedDb = readArgument("--expected-db");
    if (!expectedDb || !/^[a-f0-9]{64}$/.test(expectedDb)) {
      throw new Error("VAT_EXPECTED_DATABASE_REQUIRED");
    }
    const config = getBitrix24Config();
    if (!config.enabled || config.dealEntityTypeId !== DEAL_ENTITY_TYPE_ID ||
        config.dealOwnerType !== DEAL_OWNER_TYPE ||
        config.webhookUrl.trim().replace(/\/+$/, "") !== env.webhookUrl) {
      throw new Error("VAT_BITRIX_CONFIG_MISMATCH");
    }
    const verify = await buildVerify(provisioner);
    saveVerify(env.reportDir, verify);
    if (!verify.ok) throw new Error("Najpierw zastosuj i zweryfikuj pola D6.5.3.");

    const service = new Bitrix24PaymentScheduleSyncService(new Bitrix24Client(config), config);
    const pool = getCalculatorInquiryDatabasePool();
    const pendingPath = path.join(env.reportDir, `vat-change-deal-${dealId}-PENDING.json`);
    const runId = `${fileTimestamp(new Date())}-${randomUUID()}`;
    const resultPath = path.join(env.reportDir, `vat-change-deal-${dealId}-result-${runId}.json`);
    let journalCreated = false;
    let resultReport: Record<string, unknown> | undefined;
    try {
      await runPaymentScheduleWithDealLock(() => pool, dealId, true, async (assertLockHealthy, lockedClient) => {
        if (!lockedClient) throw new Error("VAT_LOCKED_CLIENT_REQUIRED");
        const identity = (await lockedClient.query(
          "SELECT current_database() AS db,current_user AS role_name,inet_server_addr()::text AS addr,inet_server_port() AS port"
        )).rows[0];
        if (!identity || typeof identity.db !== "string" || typeof identity.role_name !== "string" ||
            createHash("sha256").update(JSON.stringify([identity.db, identity.role_name, identity.addr, identity.port])).digest("hex") !== expectedDb) {
          throw new Error("VAT_DATABASE_IDENTITY_MISMATCH");
        }
        const query = (sql: string, values: (string | number)[]) => {
          assertLockHealthy();
          return lockedClient.query(sql, values);
        };
        const registry = createPaymentScheduleManagement(client.portalHost, query, query);
        const management = await pinVatManagement(registry, dealId);
        const paymentOptions = { webhookSafety: true, management, assertWriteAllowed: assertLockHealthy };
        if (fs.existsSync(pendingPath)) throw new Error("VAT_PENDING_MANUAL_REVIEW: " + pendingPath);
        const prepared = await prepareDealVatChange(client, dealId);
        if (prepared.currency !== "PLN") throw new Error("VAT_PILOT_PLN_ONLY");
        const isCustom = !isStandardPolishVatRate(prepared.preview.newVatRate);
        if (isCustom && !hasArgument("--allow-custom-rate")) {
          throw new Error("Niestandardowa stawka VAT wymaga --allow-custom-rate i potwierdzenia księgowego.");
        }
        const originalRows = prepared.originalRows.map(row => snapshotVatRow(row, dealId));
        const targetRows = originalRows.map((row, i) => ({
          ...row,
          gross: prepared.preview.rows[i].newUnitGross,
          vat: prepared.preview.newVatRate,
        }));
        const definitions = await readDealFieldDefinitions(client);
        const legacyLabel = [8, 23].includes(prepared.preview.newVatRate)
          ? `${prepared.preview.newVatRate}%` : "Indywidualna";
        const fields: Record<string, unknown> = {
          [VAT_FIELDS.legacyRate]: getEnumValueId(definitions, VAT_FIELDS.legacyRate, legacyLabel),
          [VAT_FIELDS.documentRate]: prepared.preview.newVatRate,
          [VAT_FIELDS.status]: getEnumValueId(definitions, VAT_FIELDS.status, "Przeliczono — do weryfikacji"),
          [VAT_FIELDS.changedAt]: new Date().toISOString(),
          [VAT_FIELDS.summary]: formatVatChangeSummary(prepared.preview),
          [SERVER_TOTAL_GROSS]: formatBitrixMoney(prepared.preview.totals.newGross, prepared.currency),
        };
        // Read original metadata using the same API as the metadata write.
        const originalMetaDeal = await client.call<Record<string, unknown>>("crm.deal.get", { id: dealId });
        const originalMetadata = snapshotVatMetadata(originalMetaDeal);
        const targetMetadata = snapshotVatMetadata(fields);
        if (hasArgument("--from-deal") && readArgument("--rate") === undefined &&
            originalMetadata[VAT_FIELDS.documentRate] !== String(prepared.preview.newVatRate)) {
          throw new Error("VAT_REQUESTED_RATE_CHANGED");
        }

        await runVerifiedVatWrite({
          dealId, currency: prepared.currency,
          originalGross: prepared.preview.totals.currentGross,
          newGross: prepared.preview.totals.newGross,
          originalRows, targetRows, originalMetadata, targetMetadata,
        }, {
          read: async () => {
            const rows = await readProductRows(client, dealId);
            const deal = await client.call<Record<string, unknown>>("crm.deal.get", { id: dealId });
            const payment = await service.syncDeal(dealId, { apply: false, ...paymentOptions });
            // Do not mix snapshots representing different amounts or stages.
            if (Number(deal.CATEGORY_ID) !== payment.categoryId ||
                String(deal.STAGE_ID) !== payment.decision?.stage.statusId ||
                String(deal.CURRENCY_ID) !== payment.decision?.currency ||
                parseMoney(deal.OPPORTUNITY) !== payment.decision?.totalGross) {
              throw new Error("VAT_DEAL_SNAPSHOT_CHANGED");
            }
            return { rows: rows.map(row => snapshotVatRow(row, dealId)), payment,
              metadata: snapshotVatMetadata(deal),
              registryFingerprint: await management.read(dealId),
              scheduleFingerprint: currentScheduleFingerprint(deal, dealId) };
          },
          beforeWrite: baselineFingerprint => {
            assertLockHealthy();
            fs.mkdirSync(env.reportDir, { recursive: true });
            fs.writeFileSync(pendingPath, JSON.stringify({
              runId, status: "PENDING_MANUAL_REVIEW_IF_NOT_COMPLETED",
              generatedAt: new Date().toISOString(), portalHost: client.portalHost,
              dealId, baselineFingerprint, originalRows: prepared.originalRows, originalMetadata,
              targetRows, targetMetadata, ...buildPreviewReport(prepared),
            }, null, 2), { encoding: "utf8", flag: "wx" });
            journalCreated = true;
          },
          writeRow: async row => {
            assertLockHealthy();
            // Update existing row by ID, never replace/delete the collection.
            const result = await client.call<{ productRow?: ProductRowResult }>(
              "crm.item.productrow.update", {
                id: row.id, fields: { price: row.gross, taxRate: row.vat, taxIncluded: row.taxIncluded },
              });
            if (Number(result?.productRow?.id) !== row.id) throw new Error("VAT_ROW_WRITE_UNVERIFIED");
          },
          writeMetadata: async () => {
            assertLockHealthy();
            const result = await client.call<boolean>("crm.deal.update", { id: dealId, fields });
            if (result !== true) throw new Error("VAT_METADATA_WRITE_UNVERIFIED");
          },
          syncPayment: expectedDeal => service.syncDeal(dealId, { apply: true, expectedDeal, ...paymentOptions }),
        });
        const verifiedFingerprint = await management.read(dealId);
        resultReport = {
          scheduleFingerprint: verifiedFingerprint,
          generatedAt: new Date().toISOString(), portalHost: client.portalHost,
          runId, dealId, status: "VERIFIED",
          pendingPath, customRate: isCustom, ...buildPreviewReport(prepared),
        };
        console.log(formatVatApplyMode(prepared.originalRows));
      });
      if (!resultReport) throw new Error("VAT_RESULT_MISSING");
      writeJson(resultPath, resultReport);
      // Only clear the pending marker after the database lock completed.
      fs.renameSync(pendingPath, path.join(env.reportDir, `vat-change-deal-${dealId}-verified-${runId}.json`));
      console.log(`VAT w Dealu #${dealId} — pozycje, kwota, raty i rejestr zweryfikowane. Raport: ${resultPath}`);
    } catch (error) {
      if (journalCreated) {
        console.error("VAT_MANUAL_REVIEW_REQUIRED: " + pendingPath + " — nie ponawiaj ani nie przywracaj automatycznie.");
      }
      throw error;
    } finally {
      await pool.end();
    }
    return;
  }

  throw new Error(
    "Nieznane polecenie. Dostępne: audit, plan, apply, verify, preview, set."
  );
}

async function prepareDealVatChange(
  client: ProvisionerBitrixClient,
  dealId: number
): Promise<PreparedDealVatChange> {
  const [dealResult, rows] = await Promise.all([
    client.call<DealItemResult>("crm.item.get", {
      entityTypeId: DEAL_ENTITY_TYPE_ID,
      id: dealId,
      useOriginalUfNames: "Y",
    }),
    readProductRows(client, dealId),
  ]);

  const deal = dealResult.item;
  if (!deal) throw new Error(`Nie udało się odczytać Deala #${dealId}.`);
  if (rows.length === 0) {
    throw new Error(`Deal #${dealId} nie ma pozycji produktowych.`);
  }

  const rate = readRequestedRate(deal);
  const vatInputRows = rows.map((row, index) => {
    assertSupportedProductRow(row, index);
    const currentVatRate = parseVatRate(row.taxRate);
    // W crm.item.productrow.* pole `price` jest końcową ceną jednostkową
    // zawierającą rabat i podatek niezależnie od TAX_INCLUDED. Cena netto po
    // rabacie jest zwracana jako priceExclusive. Brak rabatów jest wymagany
    // przez assertSupportedProductRow, więc priceExclusive jest tutaj
    // właściwą ceną netto do zachowania.
    const storedPrice = parseMoney(row.price);
    const unitGross = storedPrice;
    const unitNet = readProductRowNetPrice(
      row,
      storedPrice,
      currentVatRate
    );

    return {
      index: index + 1,
      productName: String(row.productName ?? `Pozycja ${index + 1}`),
      unitGross,
      unitNet,
      quantity: parsePositiveNumber(row.quantity ?? 1, "Ilość"),
      currentVatRate,
    };
  });
  const preview = calculateVatChangePreservingNet(vatInputRows, rate);

  return {
    dealId,
    currency: readCurrency(deal, "PLN"),
    preview,
    originalRows: rows,

  };
}

function buildPreviewReport(prepared: PreparedDealVatChange): Record<string, unknown> {
  return {
    generatedAt: new Date().toISOString(),
    dealId: prepared.dealId,
    currency: prepared.currency,
    mode: getVatPriceModel(prepared.originalRows),
    standardRate: isStandardPolishVatRate(prepared.preview.newVatRate),
    preview: prepared.preview,
  };
}

function formatVatApplyMode(rows: ProductRowResult[]): string {
  const mode = getVatPriceModel(rows);

  if (mode === "net-price-tax-not-included") {
    return "Tryb: zachowano ceny netto; zaktualizowano stawkę VAT i techniczną cenę brutto wymaganą przez API Bitrix24.";
  }

  if (mode === "gross-price-tax-included") {
    return "Tryb zgodności wstecznej: zachowano netto i przeliczono ceny brutto zapisane w pozycjach.";
  }

  return "Tryb mieszany: zachowano netto każdej pozycji zgodnie z jej TAX_INCLUDED.";
}

function getVatPriceModel(rows: ProductRowResult[]): string {
  const models = new Set(rows.map((row) => normalizeTaxIncluded(row.taxIncluded)));

  if (models.size === 1 && models.has("N")) {
    return "net-price-tax-not-included";
  }

  if (models.size === 1 && models.has("Y")) {
    return "gross-price-tax-included";
  }

  return "mixed-preserve-net";
}

function readProductRowNetPrice(
  row: ProductRowResult,
  storedGrossPrice: number,
  vatRate: number
): number {
  const exclusive = parseOptionalMoney(row.priceExclusive);

  if (exclusive !== null) {
    return exclusive;
  }

  return roundMoney(storedGrossPrice / (1 + vatRate / 100));
}

function parseOptionalMoney(value: unknown): number | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  return parseMoney(value);
}

function assertSupportedProductRow(row: ProductRowResult, index: number): void {
  normalizeTaxIncluded(row.taxIncluded);
  const discountRate = Number(row.discountRate ?? 0);
  const discountSum = Number(row.discountSum ?? 0);
  if (Math.abs(discountRate) > 0.0001 || Math.abs(discountSum) > 0.0001) {
    throw new Error(
      `Pozycja ${index + 1} ma rabat zapisany bezpośrednio w wierszu produktu. Najpierw usuń rabat wiersza albo zastosuj odrębny mechanizm rabatowy.`
    );
  }
}

function normalizeTaxIncluded(value: unknown): "Y" | "N" {
  const normalized = String(value ?? "N").trim().toUpperCase();

  if (normalized === "Y" || normalized === "N") {
    return normalized;
  }

  throw new Error(
    `Nieobsługiwana wartość TAX_INCLUDED: ${String(value)}. Oczekiwano Y albo N.`
  );
}

function readRequestedRate(deal: Record<string, unknown>): number {
  const argument = readArgument("--rate");
  if (argument !== undefined) {
    return validateVatRate(parseDecimal(argument, "--rate"));
  }
  if (hasArgument("--from-deal")) {
    const raw = getRecordValue(deal, VAT_FIELDS.documentRate);
    if (raw === undefined || raw === null || raw === "") {
      throw new Error(
        `Pole „VAT dokumentu / produktów [%]” w Dealu jest puste. Uzupełnij je albo podaj --rate=23.`
      );
    }
    return validateVatRate(parseDecimal(String(raw), VAT_FIELDS.documentRate));
  }
  throw new Error("Podaj --rate=23 albo --from-deal.");
}

async function readDealFieldDefinitions(
  client: ProvisionerBitrixClient
): Promise<Record<string, FieldDefinition>> {
  const result = await client.call<DealFieldsResult>("crm.item.fields", {
    entityTypeId: DEAL_ENTITY_TYPE_ID,
    useOriginalUfNames: "Y",
  });
  return result.fields ?? {};
}

function getEnumValueId(
  fields: Record<string, FieldDefinition>,
  fieldName: string,
  wantedValue: string
): string | number {
  const definition =
    fields[fieldName] ??
    Object.entries(fields).find(
      ([key]) => key.toUpperCase() === fieldName.toUpperCase()
    )?.[1];
  if (!definition) throw new Error(`Bitrix24 nie zwrócił pola ${fieldName}.`);

  const item = definition.items?.find(
    (candidate) => normalize(candidate.VALUE ?? candidate.value) === normalize(wantedValue)
  );
  const id = item?.ID ?? item?.id;
  if (id === undefined || id === null || id === "") {
    throw new Error(`Pole ${fieldName} nie ma wartości listy „${wantedValue}”.`);
  }
  return id;
}

async function readProductRows(client: ProvisionerBitrixClient, dealId: number): Promise<ProductRowResult[]> {
  const response = await client.callWithMeta<ProductRowsResult>("crm.item.productrow.list", {
    filter: { "=ownerType": DEAL_OWNER_TYPE, "=ownerId": dealId },
    order: { sort: "asc", id: "asc" }, start: 0,
  });
  const rows = response.result?.productRows;
  if (!Array.isArray(rows) || !rows.length || response.next != null ||
      response.total == null || Number(response.total) !== rows.length || rows.length > 50) {
    throw new Error("VAT_PRODUCT_ROWS_INCOMPLETE: expected one complete page (max 50 rows).");
  }
  return rows;
}

function strictNumber(value: unknown): number {
  if ((typeof value !== "number" && typeof value !== "string") ||
      String(value).trim() === "" || !Number.isFinite(Number(value))) {
    throw new Error("VAT_ROW_NUMBER_MISSING_OR_INVALID");
  }
  return Number(value);
}

function snapshotVatRow(row: ProductRowResult, dealId: number): VatRowSnapshot {
  const id = strictNumber(row.id);
  if (!Number.isSafeInteger(id) || id <= 0 ||
      Number(row.ownerId) !== dealId || row.ownerType !== "D" ||
      !["Y", "N"].includes(String(row.taxIncluded))) {
    throw new Error("VAT_ROW_IDENTITY_INVALID");
  }
  const discountRate = strictNumber(row.discountRate);
  const discountSum = strictNumber(row.discountSum);
  const gross = strictNumber(row.price);
  const net = strictNumber(row.priceExclusive);
  const quantity = strictNumber(row.quantity);
  if (discountRate !== 0 || discountSum !== 0 || gross < 0 || net < 0 || quantity <= 0 ||
      Math.abs(roundMoney(gross) - gross) > 0.000001 ||
      Math.abs(roundMoney(net) - net) > 0.000001) {
    throw new Error("VAT_ROW_UNSUPPORTED: discount, precision or price invalid.");
  }
  if (!String(row.productName ?? "").trim()) throw new Error("VAT_ROW_NAME_MISSING");
  return {
    id, ownerId: dealId, ownerType: "D",
    productId: String(row.productId ?? ""), productName: String(row.productName),
    quantity, gross: roundMoney(gross), net: roundMoney(net),
    vat: row.taxRate === null ? null : validateVatRate(strictNumber(row.taxRate)),
    taxIncluded: String(row.taxIncluded), discountRate, discountSum,
    discountTypeId: String(row.discountTypeId ?? ""), measureCode: String(row.measureCode ?? ""),
    sort: String(row.sort ?? ""), storeId: String(row.storeId ?? ""), xmlId: String(row.xmlId ?? ""),
  };
}

function snapshotVatMetadata(deal: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(VAT_METADATA_FIELDS.map(key => {
    const raw = getRecordValue(deal, key);
    if (raw === undefined) throw new Error("VAT_METADATA_FIELD_MISSING: " + key);
    if (raw === null || raw === "") return [key, ""];
    if (key === VAT_FIELDS.changedAt) {
      const ms = Date.parse(String(raw));
      if (!Number.isFinite(ms)) throw new Error("VAT_METADATA_DATE_INVALID");
      return [key, String(Math.floor(ms / 1000))];
    }
    if (key === VAT_FIELDS.documentRate) return [key, String(strictNumber(raw))];
    if (key === SERVER_TOTAL_GROSS) {
      const parts = String(raw).split("|");
      if (parts.length !== 2 || parts[1] !== "PLN") throw new Error("VAT_METADATA_CURRENCY_INVALID");
      return [key, formatBitrixMoney(strictNumber(parts[0]), "PLN")];
    }
    return [key, String(raw).replace(/\r\n/g, "\n")];
  }));
}

async function buildAudit(
  provisioner: Bitrix24Provisioner
): Promise<VatFieldsAudit> {
  const portal = await provisioner.audit({
    checkMethods: false,
    strictCriticalReads: true,
  });
  const fields = buildStatuses(portal.userFields);
  return {
    generatedAt: new Date().toISOString(),
    portalHost: portal.portalHost,
    blueprintVersion: "D6.5.3-2026-08-05",
    expectedCount: fields.length,
    readyCount: fields.filter((item) => item.status === "ready").length,
    missingCount: fields.filter((item) => item.status === "missing").length,
    incompatibleCount: fields.filter((item) => item.status === "incompatible").length,
    fields,
  };
}

async function buildVerify(
  provisioner: Bitrix24Provisioner
): Promise<VatFieldsVerify> {
  const audit = await buildAudit(provisioner);
  return {
    ...audit,
    ok: audit.missingCount === 0 && audit.incompatibleCount === 0,
  };
}

function buildStatuses(existingFields: BitrixUserField[]): FieldStatus[] {
  return VAT_CHANGER_USER_FIELDS.map((desired) => {
    const fieldName = getUserFieldName(desired);
    const xmlId = getUserFieldXmlId(desired);
    const existing = existingFields.find(
      (item) => item.fieldName === fieldName || item.xmlId === xmlId
    );
    if (!existing) {
      return {
        key: `${desired.entity}.${desired.alias}`,
        entity: desired.entity,
        alias: desired.alias,
        label: desired.label,
        fieldName,
        xmlId,
        expectedType: desired.type,
        status: "missing" as const,
      };
    }
    if (existing.userTypeId !== desired.type) {
      return {
        key: `${desired.entity}.${desired.alias}`,
        entity: desired.entity,
        alias: desired.alias,
        label: desired.label,
        fieldName,
        xmlId,
        expectedType: desired.type,
        actualType: existing.userTypeId,
        fieldId: existing.id,
        status: "incompatible" as const,
      };
    }
    return {
      key: `${desired.entity}.${desired.alias}`,
      entity: desired.entity,
      alias: desired.alias,
      label: desired.label,
      fieldName,
      xmlId,
      expectedType: desired.type,
      fieldId: existing.id,
      actualType: existing.userTypeId,
      status: "ready" as const,
    };
  });
}

function buildPlan(audit: VatFieldsAudit): VatFieldsPlan {
  const actions = audit.fields.map<PlanAction>((field) => {
    if (field.status === "missing") {
      return {
        kind: "create",
        resource: "user_field",
        key: field.key,
        message: `Utworzyć pole „${field.label}” (${field.fieldName}).`,
        details: { entity: field.entity, type: field.expectedType },
      };
    }
    if (field.status === "incompatible") {
      return {
        kind: "warning",
        resource: "user_field",
        key: field.key,
        message: `Pole ${field.fieldName} ma typ ${field.actualType}, oczekiwano ${field.expectedType}.`,
        details: { fieldId: field.fieldId },
      };
    }
    return {
      kind: "reuse",
      resource: "user_field",
      key: field.key,
      message: `Pole „${field.label}” już istnieje.`,
      details: { fieldId: field.fieldId, fieldName: field.fieldName },
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    portalHost: audit.portalHost,
    blueprintVersion: audit.blueprintVersion,
    actions,
  };
}

function createUserFieldPayload(
  field: UserFieldBlueprint
): Record<string, unknown> {
  return {
    entityId: getEntityId(field.entity),
    fieldName: getUserFieldName(field),
    userTypeId: field.type,
    xmlId: getUserFieldXmlId(field),
    sort: field.sort,
    multiple: field.multiple ? "Y" : "N",
    mandatory: field.mandatory ? "Y" : "N",
    showFilter: field.showFilter === false ? "N" : "E",
    editInList: "Y",
    isSearchable: field.searchable ? "Y" : "N",
    editFormLabel: { pl: field.label, en: field.label },
    ...(field.settings ? { settings: field.settings } : {}),
    ...(field.enumValues
      ? {
          enum: field.enumValues.map((item) => ({
            xmlId: item.xmlId,
            value: item.value,
            sort: item.sort,
            def: item.default ? "Y" : "N",
          })),
        }
      : {}),
  };
}

function assertNoIncompatibleFields(audit: VatFieldsAudit): void {
  const incompatible = audit.fields.filter((item) => item.status === "incompatible");
  if (incompatible.length === 0) return;
  throw new Error(
    `Wykryto ${incompatible.length} pól o niezgodnych typach: ${incompatible
      .map((item) => `${item.fieldName} (${item.actualType} → ${item.expectedType})`)
      .join(", ")}.`
  );
}

function saveAudit(reportDir: string, audit: VatFieldsAudit): void {
  writeJson(path.join(reportDir, AUDIT_FILE), audit);
}

function savePlan(reportDir: string, plan: VatFieldsPlan): void {
  writeJson(path.join(reportDir, PLAN_FILE), plan);
  const rows = plan.actions
    .map((item) => `| ${item.kind} | ${item.key} | ${escapeMarkdown(item.message)} |`)
    .join("\n");
  writeText(
    path.join(reportDir, PLAN_MD_FILE),
    `# D6.5.3 — plan zmieniarki VAT\n\n- Portal: ${plan.portalHost}\n- Wygenerowano: ${plan.generatedAt}\n- Blueprint: ${plan.blueprintVersion}\n\n| Działanie | Klucz | Opis |\n|---|---|---|\n${rows}\n`
  );
}

function saveVerify(reportDir: string, verify: VatFieldsVerify): void {
  writeJson(path.join(reportDir, VERIFY_FILE), verify);
  const rows = verify.fields
    .map(
      (item) =>
        `| ${item.alias} | ${escapeMarkdown(item.label)} | ${item.expectedType} | ${item.status} |`
    )
    .join("\n");
  writeText(
    path.join(reportDir, VERIFY_MD_FILE),
    `# D6.5.3 — weryfikacja zmieniarki VAT\n\n- Portal: ${verify.portalHost}\n- Wynik: ${verify.ok ? "OK" : "WYMAGA UWAGI"}\n- Gotowe: ${verify.readyCount}/${verify.expectedCount}\n- Brakujące: ${verify.missingCount}\n- Konflikty: ${verify.incompatibleCount}\n\n| Alias | Etykieta | Typ | Status |\n|---|---|---|---|\n${rows}\n`
  );
}

function printAudit(audit: VatFieldsAudit): void {
  console.log("Audyt D6.5.3 — zmieniarka VAT zakończony.");
  console.log(`Portal: ${audit.portalHost}`);
  console.log(
    `Pola: ${audit.readyCount}/${audit.expectedCount}, brakujące: ${audit.missingCount}, konflikty: ${audit.incompatibleCount}`
  );
}

function printPreview(prepared: PreparedDealVatChange): void {
  console.log(`Podgląd zmiany VAT dla Deala #${prepared.dealId}.`);
  console.log(`Nowa stawka: ${prepared.preview.newVatRate}%.`);
  console.log("Tryb: zachowaj ceny netto; przelicz ceny brutto.");
  for (const row of prepared.preview.rows) {
    console.log(
      `${row.index}. ${row.productName}: ${row.unitGross.toFixed(2)} (${row.currentVatRate}%) → ${row.newUnitGross.toFixed(2)} (${row.newVatRate}%)`
    );
  }
  console.log(
    `Razem brutto: ${prepared.preview.totals.currentGross.toFixed(2)} → ${prepared.preview.totals.newGross.toFixed(2)} ${prepared.currency}`
  );
  if (!isStandardPolishVatRate(prepared.preview.newVatRate)) {
    console.log("UWAGA: stawka niestandardowa — przed zapisem wymaga potwierdzenia księgowego.");
  }
}

function readCurrency(deal: Record<string, unknown>, fallback: string): string {
  const value = getRecordValue(deal, "currencyId") ?? getRecordValue(deal, "CURRENCY_ID");
  return String(value ?? fallback ?? "PLN");
}

function getRecordValue(
  record: Record<string, unknown>,
  key: string
): unknown {
  if (key in record) return record[key];
  const wanted = key.toUpperCase();
  const found = Object.entries(record).find(([candidate]) => candidate.toUpperCase() === wanted);
  return found?.[1];
}

function parseVatRate(value: unknown): number {
  if (value === null || value === undefined || value === "") return 0;
  return validateVatRate(parseDecimal(String(value).replace(/%/g, ""), "VAT pozycji"));
}

function parseMoney(value: unknown): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Nieprawidłowa kwota.");
    return value;
  }
  const text = String(value ?? "")
    .split("|")[0]
    .replace(/\s/g, "")
    .replace(",", ".");
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) throw new Error(`Nieprawidłowa kwota: ${String(value)}`);
  return parsed;
}

function parsePositiveNumber(value: unknown, label: string): number {
  const parsed = parseDecimal(String(value), label);
  if (parsed <= 0) throw new Error(`${label} musi być większa od zera.`);
  return parsed;
}

function parseDecimal(value: string, label: string): number {
  const normalized = value.trim().replace(/\s/g, "").replace(",", ".");
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) throw new Error(`${label} musi być liczbą.`);
  return parsed;
}

function readPositiveIntegerArgument(name: string): number {
  const value = readArgument(name);
  const parsed = Number(value);
  if (!value || !Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} musi być dodatnią liczbą całkowitą.`);
  }
  return parsed;
}

function readArgument(name: string): string | undefined {
  const equalsPrefix = `${name}=`;
  const direct = process.argv.find((item) => item.startsWith(equalsPrefix));
  if (direct) return direct.slice(equalsPrefix.length);
  const index = process.argv.indexOf(name);
  if (index >= 0) return process.argv[index + 1];
  return undefined;
}

function hasArgument(name: string): boolean {
  return process.argv.includes(name);
}

function normalize(value: unknown): string {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function fileTimestamp(value: Date): string {
  return value.toISOString().replace(/[:.]/g, "-");
}

function escapeMarkdown(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
