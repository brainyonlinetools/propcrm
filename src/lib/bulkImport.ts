import type {
  EntityType,
  FieldDefinition,
  InventoryInsert,
  InventoryStatus,
  LeadInsert,
  PipelineStage,
  Project,
} from "@/types";
import { LEAD_SOURCES } from "@/types";
import { assignSplitPhones } from "@/lib/phoneNumbers";
import { normalizePhoneKey, slugify } from "@/lib/utils";

export interface BulkImportResult<T> {
  valid: T[];
  errors: BulkRowError[];
  /** Non-blocking issues; rows with warnings still import. */
  warnings: BulkRowError[];
}

export interface BulkRowError {
  row: number;
  message: string;
}

const LEAD_SYSTEM_KEYS = new Set([
  "name",
  "phone",
  "alt_phone",
  "alt",
  "phone2",
  "secondary_phone",
  "email",
  "source",
  "stage",
  "stage_label",
  "project",
  "project_name",
  "project_interest",
  "acquired_date",
  "lead_date",
]);

const INVENTORY_SYSTEM_KEYS = new Set([
  "unit_number",
  "unit",
  "unit_no",
  "project",
  "project_name",
  "unit_type",
  "type",
  "area_sqft",
  "area",
  "price",
  "status",
  "acquired_date",
]);

const INVENTORY_STATUSES = new Set<InventoryStatus>([
  "available",
  "blocked",
  "booked",
  "sold",
]);


// ---------- Normalisation helpers ----------

const HEADER_ALIASES: Record<string, string> = {
  full_name: "name", fullname: "name", lead_name: "name", customer_name: "name",
  client_name: "name", contact_name: "name",
  mobile: "phone", mobile_no: "phone", mobile_number: "phone", phone_no: "phone",
  phone_number: "phone", contact: "phone", contact_no: "phone", contact_number: "phone",
  whatsapp: "phone", primary_phone: "phone",
  alternate_phone: "alt_phone", alternate_number: "alt_phone", alt_mobile: "alt_phone",
  alt_number: "alt_phone", secondary_mobile: "alt_phone",
  email_id: "email", email_address: "email", mail: "email",
  lead_source: "source", source_of_lead: "source", channel: "source",
  lead_stage: "stage", status_label: "stage", pipeline_stage: "stage",
  interested_project: "project", project_of_interest: "project",
  date: "acquired_date", lead_date: "acquired_date", date_added: "acquired_date",
  created_date: "acquired_date", acquired_on: "acquired_date",
  unit_no: "unit_number", unit_num: "unit_number", flat_no: "unit_number",
  flat_number: "unit_number", unit: "unit_number",
  area: "area_sqft", size: "area_sqft", area_sq_ft: "area_sqft", sqft: "area_sqft",
  carpet_area: "area_sqft",
  configuration_type: "unit_type", bhk: "unit_type", type: "unit_type",
  price_inr: "price", total_price: "price", asking_price: "price", cost: "price",
};

/** Map header aliases to canonical keys; first non-empty value wins. */
function canonicalizeRow(row: Record<string, string>, entity: EntityType): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(row)) {
    let canon = HEADER_ALIASES[key] ?? key;
    // Inventory-only aliases must not rewrite lead columns (they may be custom fields).
    if (entity === "lead" && (canon === "unit_number" || canon === "area_sqft" || canon === "unit_type")) {
      canon = key;
    }
    if (!out[canon]) out[canon] = val;
  }
  return out;
}

export function findIgnoredColumns(
  headers: string[],
  entity: EntityType,
  customFields: FieldDefinition[]
): string[] {
  const system = entity === "lead" ? LEAD_SYSTEM_KEYS : INVENTORY_SYSTEM_KEYS;
  const custom = new Set<string>();
  customFields.forEach((f) => {
    custom.add(f.field_key);
    custom.add(slugify(f.label));
  });
  return headers.filter((h) => {
    if (!h) return false;
    const canon = canonicalizeRow({ [h]: "x" }, entity);
    const key = Object.keys(canon)[0];
    return !system.has(h) && !system.has(key) && !custom.has(h) && !custom.has(key);
  });
}

const MONTHS = ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"];

function buildDate(y: number, m: number, d: number): string | null {
  if (y < 1900 || y > 2200) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** Parse common date formats to YYYY-MM-DD. Slash/dash/dot dates are DD/MM/YYYY (India). */
export function parseDateLoose(raw: string): string | null {
  const s = raw.trim();
  let m: RegExpMatchArray | null;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s].*)?$/))) {
    return buildDate(+m[1], +m[2], +m[3]);
  }
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/))) {
    const y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
    return buildDate(y, +m[2], +m[1]);
  }
  if ((m = s.match(/^(\d{1,2})[\s-]+([A-Za-z]{3})[A-Za-z]*\.?,?[\s-]+(\d{4})$/))) {
    const mi = MONTHS.indexOf(m[2].toLowerCase());
    return mi >= 0 ? buildDate(+m[3], mi + 1, +m[1]) : null;
  }
  if ((m = s.match(/^([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{1,2}),?\s+(\d{4})$/))) {
    const mi = MONTHS.indexOf(m[1].toLowerCase());
    return mi >= 0 ? buildDate(+m[3], mi + 1, +m[2]) : null;
  }
  if (/^\d{5}$/.test(s)) {
    // Excel/Sheets serial date (days since 1899-12-30)
    const dt = new Date(Date.UTC(1899, 11, 30) + Number(s) * 86400000);
    return buildDate(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
  }
  return null;
}

/** Parse numbers like "1,850 sqft", "28,50,000", "₹2.8 Cr", "85 lakh", "85L". */
export function parseNumberLoose(raw: string): number | null {
  let s = raw.trim().toLowerCase().replace(/[₹,\s]|rs\.?|inr/g, "");
  let mult = 1;
  const unit = s.match(/(crores?|cr|lakhs?|lacs?|lac|l|k)$/);
  if (unit) {
    const u = unit[1];
    mult = u.startsWith("cr") ? 1e7 : u === "k" ? 1e3 : 1e5;
    s = s.slice(0, -u.length);
  } else {
    s = s.replace(/(sqft|sq\.?ft\.?|sft|sqm)$/, "");
  }
  if (!/^-?\d*\.?\d+$/.test(s)) return null;
  const n = Number(s) * mult;
  return Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : null;
}

const SOURCE_ALIASES: Record<string, (typeof LEAD_SOURCES)[number]> = {
  meta: "Meta", facebook: "Meta", fb: "Meta", instagram: "Meta", ig: "Meta", metaads: "Meta",
  google: "Google", googleads: "Google", adwords: "Google",
  reference: "Reference", referral: "Reference", ref: "Reference", referred: "Reference",
  walkin: "Walk-in", walkins: "Walk-in",
  "99acres": "99acres", "99acre": "99acres",
  magicbricks: "MagicBricks", magicbrick: "MagicBricks",
};

function normalizeSource(raw: string): string | null {
  const key = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
  return SOURCE_ALIASES[key] ?? null;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function cleanText(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function getBulkImportTemplate(
  entityType: EntityType,
  customFields: FieldDefinition[]
): string {
  if (entityType === "lead") {
    const headers = [
      "name",
      "phone",
      "alt_phone",
      "email",
      "source",
      "stage",
      "project",
      "acquired_date",
      ...customFields.map((f) => f.field_key),
    ];
    const example: Record<string, string> = {
      name: "Rajesh Malhotra",
      phone: "9876543210",
      alt_phone: "",
      email: "rajesh@email.com",
      source: "Meta",
      stage: "New",
      project: "Anand Prime Residences",
      acquired_date: "2024-06-15",
      budget: "2.8",
      configuration: "3BHK",
    };
    customFields.forEach((f) => {
      if (!(f.field_key in example)) example[f.field_key] = "";
    });
    return [headers.join(","), headers.map((h) => example[h] ?? "").join(",")].join("\n");
  }

  const headers = [
    "unit_number",
    "project",
    "unit_type",
    "area_sqft",
    "price",
    "status",
    "acquired_date",
    ...customFields.map((f) => f.field_key),
  ];
  const example: Record<string, string> = {
    unit_number: "A-1204",
    project: "Anand Prime Residences",
    unit_type: "3BHK",
    area_sqft: "1850",
    price: "28500000",
    status: "available",
    acquired_date: "2024-03-01",
    floor: "12",
    facing: "East",
  };
  customFields.forEach((f) => {
    if (!(f.field_key in example)) example[f.field_key] = "";
  });
  return [headers.join(","), headers.map((h) => example[h] ?? "").join(",")].join("\n");
}

export function parseLeadRows(
  rows: Record<string, string>[],
  stages: PipelineStage[],
  customFields: FieldDefinition[],
  /** Phones of leads already in the DB, used to skip duplicates (unique index). */
  existingPhones: (string | null | undefined)[] = []
): BulkImportResult<LeadInsert> {
  const seenPhones = new Set(
    existingPhones.map((p) => normalizePhoneKey(p)).filter((k): k is string => !!k)
  );
  const valid: LeadInsert[] = [];
  const errors: BulkRowError[] = [];
  const warnings: BulkRowError[] = [];
  const defaultStageId =
    stages.find((s) => s.kind === "entry")?.id ?? stages[0]?.id ?? null;

  rows.forEach((rawRow, index) => {
    const rowNum = index + 2;
    const row = canonicalizeRow(rawRow, "lead");
    const name = cleanText(getValue(row, ["name"]));
    if (!name) {
      errors.push({ row: rowNum, message: "Name is required" });
      return;
    }

    const stageLabel = getValue(row, ["stage", "stage_label"]);
    const stage = stageLabel
      ? stages.find((s) => cleanText(s.label).toLowerCase() === cleanText(stageLabel).toLowerCase())
      : null;
    if (stageLabel && !stage) {
      errors.push({ row: rowNum, message: `Unknown stage "${stageLabel}"` });
      return;
    }

    const projectInterest = cleanText(getValue(row, ["project", "project_name", "project_interest"]));

    const acquiredDateRaw = getValue(row, ["acquired_date", "lead_date"]);
    const acquiredDateResult = parseAcquiredDate(acquiredDateRaw, rowNum);
    if (acquiredDateResult.error) {
      errors.push(acquiredDateResult.error);
      return;
    }

    const sourceRaw = getValue(row, ["source"]);
    const source = sourceRaw ? normalizeSource(sourceRaw) ?? "" : "";
    if (sourceRaw && !source) {
      errors.push({
        row: rowNum,
        message: `Invalid source "${sourceRaw}". Use: ${LEAD_SOURCES.join(", ")}`,
      });
      return;
    }

    const customResult = parseCustomFields(row, customFields, LEAD_SYSTEM_KEYS, rowNum);
    if (customResult.error) {
      errors.push(customResult.error);
      return;
    }

    const assigned = assignSplitPhones(
      getValue(row, ["phone"]),
      getValue(row, ["alt_phone", "alt", "phone2", "secondary_phone"])
    );
    for (const fragment of assigned.dropped) {
      warnings.push({ row: rowNum, message: `Dropped "${fragment}" (not a phone number)` });
    }
    if (!assigned.primary) {
      warnings.push({ row: rowNum, message: "No phone number" });
    } else {
      const key = normalizePhoneKey(assigned.primary);
      if (key && seenPhones.has(key)) {
        errors.push({
          row: rowNum,
          message: `Duplicate phone ${assigned.primary} (already exists or repeated in file) — skipped`,
        });
        return;
      }
      if (key) seenPhones.add(key);
    }

    const emailRaw = getValue(row, ["email"]).toLowerCase();
    let email: string | null = null;
    if (emailRaw) {
      if (EMAIL_RE.test(emailRaw)) email = emailRaw;
      else warnings.push({ row: rowNum, message: `Dropped invalid email "${emailRaw}"` });
    }

    valid.push({
      name,
      phone: assigned.primary,
      alt_phone: assigned.alt,
      email,
      source: source || null,
      stage_id: stage?.id ?? defaultStageId,
      project_interest: projectInterest || null,
      acquired_date: acquiredDateResult.value,
      custom_data: {
        ...customResult.data,
        ...(assigned.extras.length > 0 ? { additional_phones: assigned.extras } : {}),
      },
    });
  });

  return { valid, errors, warnings };
}

export function parseInventoryRows(
  rows: Record<string, string>[],
  projects: Project[],
  customFields: FieldDefinition[]
): BulkImportResult<InventoryInsert> {
  const valid: InventoryInsert[] = [];
  const errors: BulkRowError[] = [];
  const seenUnits = new Set<string>();

  rows.forEach((rawRow, index) => {
    const rowNum = index + 2;
    const row = canonicalizeRow(rawRow, "inventory");
    const unitNumber = cleanText(getValue(row, ["unit_number", "unit", "unit_no"]));
    if (!unitNumber) {
      errors.push({ row: rowNum, message: "Unit number is required" });
      return;
    }

    const projectName = getValue(row, ["project", "project_name"]);
    const project = projectName
      ? projects.find((p) => cleanText(p.name).toLowerCase() === cleanText(projectName).toLowerCase())
      : null;
    if (projectName && !project) {
      errors.push({ row: rowNum, message: `Unknown project "${projectName}"` });
      return;
    }

    const statusRaw = (getValue(row, ["status"]).toLowerCase() || "available");
    if (!INVENTORY_STATUSES.has(statusRaw as InventoryStatus)) {
      errors.push({
        row: rowNum,
        message: `Invalid status "${statusRaw}". Use: available, blocked, booked, sold`,
      });
      return;
    }

    const areaRaw = getValue(row, ["area_sqft", "area"]);
    const priceRaw = getValue(row, ["price"]);
    const area = areaRaw ? parseNumberLoose(areaRaw) : null;
    const price = priceRaw ? parseNumberLoose(priceRaw) : null;

    if (areaRaw && area === null) {
      errors.push({ row: rowNum, message: "Area must be a number" });
      return;
    }
    if (priceRaw && price === null) {
      errors.push({ row: rowNum, message: "Price must be a number" });
      return;
    }

    const customResult = parseCustomFields(row, customFields, INVENTORY_SYSTEM_KEYS, rowNum);
    if (customResult.error) {
      errors.push(customResult.error);
      return;
    }

    const acquiredDateRaw = getValue(row, ["acquired_date"]);
    const acquiredDateResult = parseAcquiredDate(acquiredDateRaw, rowNum);
    if (acquiredDateResult.error) {
      errors.push(acquiredDateResult.error);
      return;
    }

    const unitKey = `${project?.id ?? ""}|${unitNumber.toLowerCase()}`;
    if (seenUnits.has(unitKey)) {
      errors.push({ row: rowNum, message: `Duplicate unit "${unitNumber}" in file — skipped` });
      return;
    }
    seenUnits.add(unitKey);

    valid.push({
      unit_number: unitNumber,
      project_id: project?.id ?? null,
      unit_type: getValue(row, ["unit_type", "type"]) || null,
      area_sqft: area,
      price,
      status: statusRaw as InventoryStatus,
      acquired_date: acquiredDateResult.value,
      custom_data: customResult.data,
    });
  });

  return { valid, errors, warnings: [] };
}

function getValue(row: Record<string, string>, keys: string[]): string {
  for (const key of keys) {
    const val = row[key];
    if (val) return val;
  }
  return "";
}

function parseAcquiredDate(
  raw: string,
  rowNum: number
): { value: string | null; error?: BulkRowError } {
  if (!raw) return { value: null };
  const value = parseDateLoose(raw);
  if (!value) {
    return {
      value: null,
      error: { row: rowNum, message: `Invalid date "${raw}". Use DD/MM/YYYY or YYYY-MM-DD` },
    };
  }
  return { value };
}

function parseCustomFields(
  row: Record<string, string>,
  fields: FieldDefinition[],
  systemKeys: Set<string>,
  rowNum: number
): { data: Record<string, unknown>; error?: BulkRowError } {
  const data: Record<string, unknown> = {};
  const fieldByKey = new Map(fields.map((f) => [f.field_key, f]));
  const fieldByLabel = new Map(fields.map((f) => [slugify(f.label), f]));

  for (const [rawKey, rawVal] of Object.entries(row)) {
    if (!rawVal || systemKeys.has(rawKey)) continue;

    const field = fieldByKey.get(rawKey) ?? fieldByLabel.get(rawKey);
    if (!field) continue;

    const parsed = parseFieldValue(field, rawVal);
    if (parsed.error) {
      return { data, error: { row: rowNum, message: `${field.label}: ${parsed.error}` } };
    }
    data[field.field_key] = parsed.value;
  }

  for (const field of fields) {
    if (field.is_required && data[field.field_key] == null) {
      const val = row[field.field_key] ?? row[slugify(field.label)];
      if (!val) {
        return {
          data,
          error: { row: rowNum, message: `${field.label} is required` },
        };
      }
    }
  }

  return { data };
}

function parseFieldValue(
  field: FieldDefinition,
  raw: string
): { value: unknown; error?: string } {
  switch (field.field_type) {
    case "number": {
      if (!raw) return { value: null };
      const num = parseNumberLoose(raw);
      if (num === null) return { value: null, error: "must be a number" };
      return { value: num };
    }
    case "boolean": {
      const lower = raw.trim().toLowerCase();
      if (["yes", "y", "true", "1"].includes(lower)) return { value: true };
      if (["no", "n", "false", "0"].includes(lower)) return { value: false };
      return { value: null, error: "must be yes/no or true/false" };
    }
    case "multiselect":
      return { value: raw.split(";").map((s) => s.trim()).filter(Boolean) };
    case "select": {
      const options = field.options ?? [];
      if (options.length > 0) {
        const match = options.find((o) => o.trim().toLowerCase() === raw.trim().toLowerCase());
        if (!match) return { value: null, error: `must be one of: ${options.join(", ")}` };
        return { value: match };
      }
      return { value: raw };
    }
    default:
      return { value: raw };
  }
}
