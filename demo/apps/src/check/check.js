// Tries the whole demo once, the way a visitor does: a new company asks for data and is refused,
// orders it at the marketplace, and gets in. Then the company is removed again.
import { setTimeout as pause } from "node:timers/promises";

import { dataPathOf } from "../shared/companies.js";
import { Visitor } from "./visitor.js";

const COMPANY = "Demo Check";

export async function checkDemo({ manager, addresses, visitor = new Visitor(), report, waitMs = 1_000 }) {
  const dataPage = (id) => `${addresses.portal}/data/${id}`;

  /** The marketplace knows the visitor by its cookie. The header says which company the visitor acts for. */
  async function marketplace(path, did, json) {
    const response = await visitor.send(addresses.marketplace + path, {
      ...(json && { method: "POST", body: JSON.stringify(json) }),
      headers: { ...(did && { "X-Organization": did }), ...(json && { "Content-Type": "application/json" }) },
    });
    if (!response.ok) throw new Error(`the marketplace answers ${path} with HTTP ${response.status}`);
    return response.json();
  }

  const expect = (condition, found) => {
    if (!condition) throw new Error(`${found}. The check stands at ${visitor.where()}`);
  };

  const { seller, offer } = await manager.readyMade();
  const facts = {};
  const steps = [
    ["A new company gets an account", async () => {
      // left over from a check that was interrupted
      if ((await manager.list()).some(({ name }) => name === COMPANY)) await manager.remove(COMPANY);
      [facts.company] = await manager.add([COMPANY]);
    }],

    ["Its employee signs in with a credential", async () => {
      const [{ email, password }] = facts.company.people;
      await visitor.open(dataPage(seller.id));
      await visitor.submit({ email }, "/sign-in");
      await visitor.submit({ username: email, password }, "/login-actions/");
      await visitor.submit({}, "/share");
      expect(visitor.address === dataPage(seller.id), "The sign-in does not end where it should");
    }],

    [`${seller.name} refuses a company without a contract`, async () => {
      expect(visitor.body.includes("403, forbidden"), "The data is open, or the page is a different one");
    }],

    ["The marketplace accepts the same credential", async () => {
      await visitor.open(`${addresses.marketplace}/login`);
      await visitor.submit({}, "/share");
      const did = addresses.companyDid(facts.company.id);
      const { organizations = [] } = await marketplace("/logintoken");
      facts.buyer = organizations.find(({ id }) => id === did);
      expect(facts.buyer?.partyId, "The marketplace does not know the company");
    }],

    [`It takes an order for "${offer.name}"`, async () => {
      const { id: did, partyId } = facts.buyer;
      const reference = (id) => ({ id, href: id });
      const [billingAccount] = await marketplace("/account/billingAccount", did);
      if (!billingAccount) throw new Error("the company has no billing address");
      await marketplace("/ordering/productOrder", did, {
        productOrderItem: [{
          id: offer.id,
          action: "add",
          productOffering: reference(offer.id),
          itemTotalPrice: [],
          product: { productCharacteristic: [{ name: "Address of the data", value: addresses.data + dataPathOf(seller.id), valueType: "endpointUrl" }] },
        }],
        relatedParty: [{ ...reference(partyId), role: "customer" }],
        priority: "4",
        billingAccount: reference(billingAccount.id),
        notificationContact: facts.company.people[0].email,
      });
    }],

    ["The contract opens the data", async () => {
      for (let attempt = 0; attempt < 45; attempt += 1) {
        await visitor.open(dataPage(seller.id));
        if (visitor.body.includes("200, OK")) return;
        await pause(waitMs);
      }
      expect(false, "The data is still closed after the order");
    }],
  ];

  try {
    for (const [name, step] of steps) {
      try {
        await step();
      } catch (error) {
        report(`failed  ${name}`);
        throw error;
      }
      report(`ok      ${name}`);
    }
  } finally {
    if (facts.company) await manager.remove(COMPANY);
  }
}
