// A company at the marketplace, entered through the marketplace's own TM Forum API. The API has no
// login of its own and is reachable from inside the cluster only.
import { randomUUID } from "node:crypto";

import { dataPathOf } from "../shared/companies.js";
import { accessTexts } from "../shared/rules.js";

const SCHEMAS = "https://raw.githubusercontent.com/FIWARE/contract-management/refs/heads";
const SELLER = "seller";
const EVERYTHING = "limit=1000";
// every offer has to be in a category, and a new marketplace has none
const CATEGORIES = ["Energy", "Environment", "Buildings", "Mobility"];

export function createMarketplace({ call, baseUrl, brokerUrl, contractsUrl, addresses }) {
  const organizations = `${baseUrl}/party/v4/organization`;
  const catalogue = `${baseUrl}/productCatalogManagement/v4`;
  const orders = `${baseUrl}/productOrderingManagement/v4/productOrder`;

  // where the marketplace reports the orders of this seller to
  const connector = {
    name: "contractManagement",
    value: { address: addresses.contracts, clientId: "contract-management", scope: ["external-marketplace"] },
  };

  async function find(companyId) {
    const did = addresses.companyDid(companyId);
    const { body } = await call("Looking up the company at the marketplace", `${organizations}?externalReference.name=${encodeURIComponent(did)}`);
    return body.find(({ externalReference = [] }) => externalReference.some(({ name }) => name === did));
  }

  const ownedBy = ({ id }) => ({ relatedParty = [] }) => relatedParty.some((party) => party.id === id);

  async function categories() {
    return (await call("Looking up the categories", `${catalogue}/category?${EVERYTHING}`)).body;
  }

  async function enter({ id, name }) {
    const existing = await find(id);
    const others = (existing?.partyCharacteristic ?? []).filter((characteristic) => characteristic.name !== connector.name);
    const entry = { tradingName: name, status: "validated", partyCharacteristic: [...others, connector] };
    const { body } = existing
      ? await call("Updating the company at the marketplace", `${organizations}/${existing.id}`, { method: "PATCH", json: entry })
      : await call("Entering the company at the marketplace", organizations, {
          method: "POST",
          json: { ...entry, externalReference: [{ externalReferenceType: "idm_id", name: addresses.companyDid(id) }] },
          expected: [201],
        });
    return body;
  }

  /** Gives the company something of its own, unless it has one that is in use. */
  async function provide(what, url, organization, entry) {
    const { body } = await call(`Looking up the company's ${what}`, `${url}?${EVERYTHING}`);
    if (body.some((item) => item.lifecycleStatus !== "Retired" && ownedBy(organization)(item))) return;
    const relatedParty = [{ id: organization.id, href: organization.id, role: SELLER }];
    await call(`Creating the company's ${what}`, url, { method: "POST", json: { ...entry, relatedParty }, expected: [201] });
  }

  const madeUpAddress = ({ id }) => ({
    name: "Main office",
    state: "Defined",
    contact: [{
      contactMedium: [
        { mediumType: "Email", preferred: true, characteristic: { contactType: "Email", emailAddress: `office@${id}.test` } },
        { mediumType: "PostalAddress", preferred: true, characteristic: { contactType: "PostalAddress", street1: "1 Example Street", postCode: "12345", city: "Sampletown", stateOrProvince: "Sample State", country: "DE" } },
        // one of the numbers that are set aside for films and books
        { mediumType: "TelephoneNumber", preferred: true, characteristic: { contactType: "Office", phoneNumber: "+493023125000" } },
      ],
    }],
  });

  return {
    async prepare() {
      const known = (await categories()).map(({ name }) => name);
      for (const name of CATEGORIES.filter((category) => !known.includes(category))) {
        await call("Creating a category", `${catalogue}/category`, { method: "POST", json: { name, isRoot: true, lifecycleStatus: "Launched" }, expected: [201] });
      }
    },

    /**
     * Whenever contract-management starts, it asks the marketplace to be told about orders. The
     * marketplace does not notice that it asked before, and from then on reports every order once more.
     * This leaves one registration of each kind and returns how many were too many.
     */
    async removeDoubles() {
      const { body } = await call("Reading who is told about orders", `${brokerUrl}/ngsi-ld/v1/entities?type=tm-forum-subscription&${EVERYTHING}`);
      const known = new Set();
      let removed = 0;
      // in a fixed order, so that two runs at the same time keep the same ones
      for (const { id, callback, rawQuery } of body.toSorted((a, b) => (a.id < b.id ? -1 : 1))) {
        const registration = `${callback.value} ${rawQuery.value}`;
        if (known.has(registration)) {
          await call("Removing a double registration", `${catalogue}/hub/${encodeURIComponent(id)}`, { method: "DELETE", expected: [204, 404] });
          removed += 1;
        }
        known.add(registration);
      }
      return removed;
    },

    /** Completed orders: when they were placed, and who takes part. */
    async completedOrders() {
      return (await call("Looking up the orders", `${orders}?state=completed&fields=orderDate,relatedParty&${EVERYTHING}`)).body;
    },

    /** Tells contract-management about a completed order, the way the TM Forum API does it. */
    async reportAgain({ id }) {
      const { body: order } = await call("Reading an order", `${orders}/${id}`);
      await call("Reporting an order", `${contractsUrl}/listener/event`, {
        method: "POST",
        json: { eventId: randomUUID(), eventTime: new Date().toISOString(), eventType: "ProductOrderStateChangeEvent", event: { productOrder: order } },
        expected: [200, 204],
      });
    },

    /**
     * Must happen before anybody signs in: the marketplace would otherwise make an entry of its own,
     * without the seller's connector, and remember it for two hours.
     */
    async register(company) {
      const organization = await enter(company);
      // spares visitors the marketplace's form before their first order
      await provide("billing address", `${baseUrl}/accountManagement/v4/billingAccount`, organization, madeUpAddress(company));
      // the marketplace would make one with the first offer, and call it by the company's DID
      await provide("catalogue", `${catalogue}/catalog`, organization, { name: company.name, lifecycleStatus: "Launched" });
    },

    /**
     * Takes everything the company offers off the marketplace. Nothing is deleted, because the
     * orders of other companies still refer to it.
     */
    async close({ id }) {
      const organization = await find(id);
      if (!organization) return;
      const [products, offers, catalogues] = await Promise.all(
        ["productSpecification", "productOffering", "catalog"].map(async (kind) =>
          (await call("Looking up the company's offers", `${catalogue}/${kind}?${EVERYTHING}`)).body.map((item) => ({ ...item, kind })),
        ),
      );
      const own = products.filter(ownedBy(organization));
      const ownOffers = offers.filter(({ productSpecification }) => own.some((product) => product.id === productSpecification?.id));
      for (const { kind, id: itemId } of [...ownOffers, ...own, ...catalogues.filter(ownedBy(organization))]) {
        await call("Withdrawing an offer", `${catalogue}/${kind}/${itemId}`, { method: "PATCH", json: { lifecycleStatus: "Retired" } });
      }
      await call("Closing the company at the marketplace", `${organizations}/${organization.id}`, { method: "PATCH", json: { status: "closed" } });
    },

    /** What the company has on sale under this name. Others may use the same name. */
    async offerOf(company, product) {
      const organization = await find(company.id);
      const onSale = async (kind) => (await call("Looking up the ready-made offer", `${catalogue}/${kind}?${EVERYTHING}`)).body.filter(({ name, lifecycleStatus }) => name === product && lifecycleStatus === "Launched");
      const [products, offers] = await Promise.all([onSale("productSpecification"), onSale("productOffering")]);
      const own = products.filter(ownedBy(organization)).map(({ id }) => id);
      return offers.find(({ productSpecification }) => own.includes(productSpecification?.id));
    },

    /** Puts a product on sale the way a seller does with the web pages. */
    async publish(company, { product, description, picture, category }) {
      const organization = await find(company.id);
      const { id: categoryId } = (await categories()).find(({ name }) => name === category);
      const { credentials, policy } = accessTexts(company.id, addresses);
      const setting = (id, name, value, schema) => ({
        id,
        name,
        valueType: { credentialsConfig: "credentialsConfiguration", policyConfig: "authorizationPolicy" }[id] ?? id,
        ...(schema && { "@schemaLocation": `${SCHEMAS}/${schema}` }),
        productSpecCharacteristicValue: [{ isDefault: true, value }],
      });
      const specification = await call("Creating the ready-made product", `${catalogue}/productSpecification`, {
        method: "POST",
        expected: [201],
        json: {
          name: product,
          description,
          brand: company.name,
          version: "1.0",
          lifecycleStatus: "Launched",
          relatedParty: [{ id: organization.id, href: organization.id, role: SELLER }],
          // the marketplace's first page shows only offers with a picture
          attachment: [{ name: "Profile Picture", attachmentType: "Picture", url: addresses.portal + picture }],
          productSpecCharacteristic: [
            setting("endpointUrl", "Address of the data", addresses.data + dataPathOf(company.id)),
            setting("credentialsConfig", "Credentials configuration", credentials, "main/schemas/credentials/credentialConfigCharacteristic.json"),
            setting("policyConfig", "Authorization policy", policy, "policy-support/schemas/odrl/policyCharacteristic.json"),
          ],
        },
      });
      await call("Creating the ready-made offer", `${catalogue}/productOffering`, {
        method: "POST",
        expected: [201],
        json: {
          name: product,
          description,
          version: "1.0",
          lifecycleStatus: "Launched",
          isBundle: false,
          isSellable: true,
          category: [{ id: categoryId, href: categoryId, name: category }],
          productSpecification: { id: specification.body.id, href: specification.body.id, name: product },
          // free, and completed without the seller doing anything
          productOfferingPrice: [],
          productOfferingTerm: [{ name: "procurement", description: "automatic" }],
        },
      });
    },
  };
}
