// The access rules of the demo, written in ODRL as the FIWARE policy component reads it.
import { dataTypeOf } from "./companies.js";

const CREDENTIAL = "LegalPersonCredential";
const ROLE = "READER";

const constraint = (leftOperand, operator, rightOperand) => ({
  "@type": "odrl:Constraint",
  "odrl:leftOperand": leftOperand,
  "odrl:operator": operator,
  "odrl:rightOperand": rightOperand,
});
const all = (...constraints) => ({ "@type": "odrl:LogicalConstraint", "odrl:and": constraints });
const text = (value) => ({ "@value": value, "@type": "xsd:string" });
const issuedBy = (did) => constraint("vc:currentParty", "odrl:eq", did);
const holds = (credential) => constraint("vc:type", "odrl:hasPart", text(credential));

function rule({ uid, assigner, target, assignee, action }) {
  return {
    "@context": { odrl: "http://www.w3.org/ns/odrl/2/" },
    "@id": uid,
    "odrl:uid": uid,
    "@type": "odrl:Policy",
    "odrl:permission": {
      "odrl:assigner": assigner,
      "odrl:target": { "@type": "odrl:AssetCollection", "odrl:source": "urn:asset", "odrl:refinement": [target] },
      "odrl:assignee": { "@type": "odrl:PartyCollection", "odrl:source": "urn:user", "odrl:refinement": assignee },
      "odrl:action": action,
    },
  };
}

/** Every rule about a company's own data starts like this, so that they can be found again. */
export const rulePrefixOf = (companyId, addresses) => `${addresses.portal}/rules/${companyId}/`;

const reading = (name, companyId, addresses, assignee) =>
  rule({
    uid: `${rulePrefixOf(companyId, addresses)}${name}`,
    assigner: addresses.companyDid(companyId),
    target: constraint("ngsi-ld:entityType", "odrl:eq", dataTypeOf(companyId)),
    assignee,
    action: "odrl:read",
  });

/**
 * What a seller adds to a product, so that an order opens the data to the buyer: the credential the
 * buyer's people need, and the rule that the connector then enforces. The connector itself adds the
 * buyer to the rule, once per order.
 */
export function accessTexts(companyId, addresses) {
  return {
    credentials: {
      credentialsType: CREDENTIAL,
      claims: [{ name: "roles", path: `$.roles[?(@.target=="${addresses.providerDid}")].names[*]`, allowedValues: [ROLE] }],
    },
    policy: reading("contract", companyId, addresses, all(constraint("vc:role", "odrl:hasPart", text(ROLE)), holds(CREDENTIAL))),
  };
}

/** Lets a company read its own data, which needs no contract. */
export function ownDataRule(companyId, addresses) {
  return reading("own-data", companyId, addresses, all(issuedBy(addresses.companyDid(companyId)), holds(CREDENTIAL)));
}

/** Lets the marketplace, and nobody else, tell the connector about completed orders. */
export function ordersRule(addresses) {
  return rule({
    uid: `${addresses.portal}/rules/orders`,
    assigner: addresses.providerDid,
    target: constraint("http:path", "http:isInPath", "/order"),
    assignee: all(issuedBy(addresses.marketplaceDid), holds("MarketplaceCredential")),
    action: "odrl:use",
  });
}
