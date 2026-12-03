import { describe, expect, it } from "vitest";
import {
  findIgnoredColumns,
  parseInventoryRows,
  parseLeadRows,
  parseNumberLoose,
  parseDateLoose,
} from "@/lib/bulkImport";
import { parseDelimitedText } from "@/lib/csv";
import type { FieldDefinition, PipelineStage, Project } from "@/types";

const stages = [
  { id: "s-new", label: "New", kind: "entry", color: "#888", sort_order: 0 },
] as PipelineStage[];
const projects = [{ id: "p1", name: "Anand Prime" }] as Project[];

describe("dates", () => {
  it.each([
    ["2024-06-15", "2024-06-15"],
    ["15/06/2024", "2024-06-15"],
    ["05/06/2024", "2024-06-05"], // DD/MM, never US order
    ["5-6-2024", "2024-06-05"],
    ["15.06.2024", "2024-06-15"],
    ["15 Jun 2024", "2024-06-15"],
    ["45458", "2024-06-15"], // Excel serial
  ])("parses %s", (raw, out) => {
    expect(parseDateLoose(raw)).toBe(out);
  });
  it("rejects impossible dates", () => {
    expect(parseDateLoose("31/02/2024")).toBeNull();
    expect(parseDateLoose("garbage")).toBeNull();
  });
});

describe("numbers", () => {
  it.each([
    ["1850", 1850],
    ["1,850 sqft", 1850],
    ["28,50,000", 2850000],
    ["₹2.8 Cr", 28000000],
    ["85 lakh", 8500000],
    ["85L", 8500000],
  ])("parses %s", (raw, n) => {
    expect(parseNumberLoose(raw)).toBe(n);
  });
  it("rejects junk", () => {
    expect(parseNumberLoose("abc")).toBeNull();
    expect(parseNumberLoose("Infinity")).toBeNull();
    expect(parseNumberLoose("0x10")).toBeNull();
  });
});

describe("lead normalisation", () => {
  it("maps header aliases", () => {
    const { valid, errors } = parseLeadRows(
      [{ full_name: "A  B", mobile: "98765 43210", lead_source: "facebook" }],
      stages,
      []
    );
    expect(errors).toEqual([]);
    expect(valid[0]).toMatchObject({ name: "A B", phone: "9876543210", source: "Meta" });
  });
  it("normalises source variants", () => {
    const r = parseLeadRows([{ name: "A", source: "99 Acres" }, { name: "B", source: "walkin" }], stages, []);
    expect(r.valid.map((v) => v.source)).toEqual(["99acres", "Walk-in"]);
  });
  it("lowercases email, drops invalid with warning", () => {
    const r = parseLeadRows([{ name: "A", email: "A@X.COM" }, { name: "B", email: "nope" }], stages, []);
    expect(r.valid[0].email).toBe("a@x.com");
    expect(r.valid[1].email).toBeNull();
    expect(r.warnings.some((w) => w.row === 3)).toBe(true);
  });
  it("warns when no phone", () => {
    const r = parseLeadRows([{ name: "A" }], stages, []);
    expect(r.valid).toHaveLength(1);
    expect(r.warnings[0].message).toMatch(/phone/i);
  });
  it("skips duplicate phones within file and vs existing", () => {
    const r = parseLeadRows(
      [
        { name: "A", phone: "9876543210" },
        { name: "B", phone: "+91 98765 43210" },
        { name: "C", phone: "9811111111" },
      ],
      stages,
      [],
      ["09811111111"]
    );
    expect(r.valid.map((v) => v.name)).toEqual(["A"]);
    expect(r.errors).toHaveLength(2);
    expect(r.errors[0].message).toMatch(/duplicate/i);
  });
  it("matches select options case-insensitively", () => {
    const f = [{ field_key: "facing", label: "Facing", field_type: "select", options: ["East", "West"] }] as FieldDefinition[];
    const r = parseLeadRows([{ name: "A", facing: "east" }], stages, f);
    expect(r.valid[0].custom_data).toMatchObject({ facing: "East" });
  });
  it("parses DD/MM date", () => {
    const r = parseLeadRows([{ name: "A", acquired_date: "05/06/2024" }], stages, []);
    expect(r.valid[0].acquired_date).toBe("2024-06-05");
  });
});

describe("inventory normalisation", () => {
  it("parses formatted price/area and flags duplicate units", () => {
    const r = parseInventoryRows(
      [
        { unit_number: "A-1", project: "anand prime", price: "₹2.8 Cr", area: "1,850 sqft" },
        { unit_number: "a-1", project: "Anand Prime" },
      ],
      projects,
      []
    );
    expect(r.valid[0]).toMatchObject({ price: 28000000, area_sqft: 1850 });
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0].message).toMatch(/duplicate/i);
  });
});

describe("ignored columns", () => {
  it("lists unrecognised headers", () => {
    expect(findIgnoredColumns(["name", "mobile", "zodiac"], "lead", [])).toEqual(["zodiac"]);
  });
});

describe("csv", () => {
  it("keeps quoted multi-line cells in one row", () => {
    const { rows } = parseDelimitedText('name,remarks\nA,"line1\nline2"\nB,ok');
    expect(rows).toHaveLength(2);
    expect(rows[0].remarks).toBe("line1\nline2");
  });
  it("keeps first non-empty value for duplicate headers", () => {
    const { rows } = parseDelimitedText("name,phone,phone\nA,,9876543210");
    expect(rows[0].phone).toBe("9876543210");
  });
});
