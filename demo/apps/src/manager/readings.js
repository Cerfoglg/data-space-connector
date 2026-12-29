// The data that companies trade in this demo: made-up meter readings.
import { createHash } from "node:crypto";

import { dataTypeOf } from "../shared/companies.js";

const SITES = ["Main hall", "Workshop", "Warehouse", "Office", "Canteen", "Car park"];

/** NGSI-LD entities with the readings of one company. The numbers depend only on its id. */
export function readingsOf(companyId, now = new Date()) {
  const type = dataTypeOf(companyId);
  const digits = createHash("sha256").update(companyId).digest();
  const observedAt = `${now.toISOString().slice(0, 13)}:00:00Z`;
  const measured = (value, unitCode) => ({ type: "Property", value, unitCode, observedAt });
  return SITES.map((site, index) => ({
    id: `urn:ngsi-ld:${type}:${index + 1}`,
    type,
    site: { type: "Property", value: site },
    energy: measured(40 + digits[index] * 2, "KWH"),
    temperature: measured(15 + (digits[index + SITES.length] % 90) / 10, "CEL"),
  }));
}
