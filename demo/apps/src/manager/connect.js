// The company manager with everything it talks to inside the cluster.
import { addressesOf, internal } from "../shared/addresses.js";
import { createCluster } from "./cluster.js";
import { createManager } from "./company.js";
import { createKeycloak } from "./keycloak.js";
import { createMarketplace } from "./marketplace.js";

export function connect({ call, report }) {
  const addresses = addressesOf(process.env.DEMO_DOMAIN);
  const cluster = createCluster();
  const readPassword = async () => {
    const secret = await cluster.get("Secret", "companies", "issuance-secret");
    return Buffer.from(secret.data["keycloak-admin"], "base64").toString("utf8");
  };
  const keycloak = createKeycloak({ call, baseUrl: internal.companiesKeycloak, readPassword, providerDid: addresses.providerDid });
  const marketplace = createMarketplace({ call, baseUrl: internal.tmForum, brokerUrl: internal.marketplaceBroker, contractsUrl: internal.marketplaceContracts, addresses });
  return { addresses, marketplace, manager: createManager({ addresses, services: internal, cluster, keycloak, marketplace, call, report }) };
}
