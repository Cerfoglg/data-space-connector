// What a test company is called in the different parts of the data space. Everything follows from its id.

const MAX_ID_LENGTH = 40;
// names that already mean something in a path of companies.<domain>
const RESERVED = new Set(["master", "company-template", "realms", "resources", "admin"]);

const slug = (text) =>
  String(text ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

export function isCompanyId(id) {
  return /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(id ?? "") && id.length <= MAX_ID_LENGTH && !RESERVED.has(id);
}

/** "Acme Energy" becomes "acme-energy". */
export function companyIdOf(name) {
  const id = slug(name);
  if (!isCompanyId(id) || !/^[\p{L}\p{N} .,&'()-]{1,60}$/u.test(name)) {
    throw new Error(`"${name}" cannot be a company name here. Use up to ${MAX_ID_LENGTH} letters, digits and spaces, starting with a letter.`);
  }
  return id;
}

/** The address somebody signs in with. The ending .test never belongs to a real mailbox. */
export function emailOf(person, companyId) {
  const name = slug(person);
  if (!name || !/^[\p{L}\p{M} .'-]{1,60}$/u.test(person)) {
    throw new Error(`"${person}" cannot be a person's name here. Use letters and spaces only.`);
  }
  return `${name}@${companyId}.test`;
}

export function companyIdOfEmail(email) {
  const [, id] = /^[a-z0-9][a-z0-9-]*@([a-z0-9-]+)\.test$/.exec(email ?? "") ?? [];
  return isCompanyId(id) ? id : undefined;
}

/** The company behind did:web:companies.<domain>:<id>, and undefined for every other DID. */
export function companyIdOfDid(did, addresses) {
  const id = String(did ?? "").split(":").at(-1);
  return isCompanyId(id) && did === addresses.companyDid(id) ? id : undefined;
}

/** The NGSI-LD type of a company's data, which its access rules name: "AcmeEnergyReadings". */
export function dataTypeOf(companyId) {
  return `${companyId.split("-").map((word) => word[0].toUpperCase() + word.slice(1)).join("")}Readings`;
}

export const dataPathOf = (companyId, limit = 100) => `/ngsi-ld/v1/entities?type=${dataTypeOf(companyId)}&limit=${limit}`;
