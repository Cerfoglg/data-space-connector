// Every address of the demo follows from its domain. The names are the ones in demo/values.

export function addressesOf(domain) {
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(domain ?? "")) throw new Error("DEMO_DOMAIN is not a domain name");
  return Object.freeze({
    portal: `https://${domain}`,
    wallet: `https://wallet.${domain}`,
    marketplace: `https://marketplace.${domain}`,
    marketplaceVerifier: `https://marketplace-verifier.${domain}`,
    companies: `https://companies.${domain}`,
    data: `https://provider-data.${domain}`,
    contracts: `https://provider-contracts.${domain}`,
    providerVerifier: `https://provider-verifier.${domain}`,
    trustAnchor: `https://trust-anchor.${domain}`,
    marketplaceDid: `did:web:marketplace.${domain}`,
    providerDid: `did:web:provider.${domain}`,
    companyDid: (id) => `did:web:companies.${domain}:${id}`,
  });
}

// The same services from inside the cluster. None of these is reachable from outside without a login.
export const internal = Object.freeze({
  companiesKeycloak: "http://companies-keycloak.companies:8080",
  marketplaceVerifier: "http://verifier.marketplace:3000",
  providerVerifier: "http://verifier.provider:3000",
  trustAnchor: "http://tir.trust-anchor:8080",
  tmForum: "http://tm-forum-api-svc.marketplace:8080/tmf-api",
  marketplaceBroker: "http://data-service-scorpio.marketplace:9090",
  marketplaceContracts: "http://contract-management.marketplace:8080",
  dataService: "http://data-service-scorpio.provider:9090",
  policies: "http://odrl-pap.provider:8080",
  trustedIssuers: "http://trusted-issuers-list.provider:8080",
});
