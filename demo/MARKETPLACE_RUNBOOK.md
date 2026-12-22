# Marketplace demo runbook: MacBook and Android

This is the canonical start-to-finish procedure for recreating the local FIWARE Data Space Connector demonstration, issuing the two Marketplace credentials to an Android EUDI Wallet, buying access to the Energy Insights portal, and proving that its dashboard becomes visible only after provider fulfilment. Run every shell command from the repository root.

**No Android phone?** Skip sections 4, 6, 7, 8, and 10. Wherever a step says to scan a QR and share a credential, [continue in the browser](#continue-in-the-browser-instead-of-scanning) with an email address and password instead.

The environment and identities in this guide are for local development only. Do not use the prepared Wallet APK, test accounts, proxy, or credentials for production or personal identity data.

## 1. Check the laptop

Start Docker Desktop and give its Linux VM at least 16 GiB of memory; 24 GiB or more is recommended. The complete Marketplace flow needs:

- JDK 17 and Maven 3.6.3 or newer
- Docker Engine 27 or newer
- `kubectl` 1.31 or newer
- `curl`, `jq`, `openssl`, and `xxd`
- at least 10 GiB free disk; 20 GiB is recommended

First remove any prior cluster owned by this checkout; on the first run this is a safe no-op. Then use the read-only preflight to check the machine:

```shell
./demo/local-demo.sh down
./demo/local-demo.sh doctor
```

If several JDKs are installed, choose JDK 17 explicitly for both runners:

```shell
export DSC_DEMO_JAVA_HOME="$(/usr/libexec/java_home -v 17)"
./demo/local-demo.sh doctor
```

Keep using the scripts in this runbook. Do not mix this flow with the older direct `mvn ... -Plocal` deployment instructions because the two paths generate different kubeconfig locations and lifecycle state.

## 2. Start a clean Data Space

Start the environment:

```shell
./demo/local-demo.sh run
```

The runner performs preflight again, deploys the trust anchor plus provider and consumer, executes the canonical automated scenario, and deliberately leaves the cluster running. Expect at least 5–10 minutes, and longer for the first download. The successful run ends with:

```text
The focused local Cucumber demonstration passed. The cluster is still running for exploration.
```

Confirm that the cluster remains reachable:

```shell
./demo/local-demo.sh status
```

Run logs and post-mortems are retained under `demo/logs/`.

## 3. Verify and prepare the Marketplace

First run the non-destructive readiness check:

```shell
./demo/marketplace-demo.sh check
```

It verifies the workloads, portless proxy routes, Marketplace configuration, trusted issuers, verifier credential query, holder-proof metadata, that each `wallet-dev` client can request its Marketplace credential scope, and that the browser wallet can sign in to both apps. Its verifier/PAR probes create only short-lived authorization state; they do not change Marketplace fixture data. Do not continue until it reports:

```text
Marketplace is ready for the documented wallet demonstration.
```

Prepare the concrete Wallet-gated portal demonstration:

```shell
./demo/marketplace-demo.sh portal-prepare --reset
```

`portal-prepare --reset` intentionally replaces connector-side TMForum, PAP, trusted-issuer, agreement, and example-entity fixtures. It then:

- publishes two managed-cluster plans and `M&P Energy Insights Portal Access`;
- creates the protected `EnergyReport` data fixture;
- verifies that the Energy Insights portal and its fixture are healthy;
- verifies that the protected data endpoint rejects unauthenticated requests; and
- proves that the purchase-created portal policy is absent before checkout.

The command configures Squid for its own API calls, so it does not depend on the macOS system proxy. It does not clear Mongo-backed Marketplace accounts or carts; only recreating the cluster provides completely pristine UI state. A reset creates new offering IDs, so after resetting, hard-refresh the Marketplace and add the newly seeded product to a fresh cart rather than continuing a cart created before the reset.

Do not run `seed`, `test`, `prepare`, or `portal-prepare --reset` again between checkout and the final `portal-after` command. Reset commands erase the order and its PAP entitlement. The former `api-prepare`, `api-before`, and `api-after` names remain compatibility aliases for the corresponding `portal-*` commands.

### Show the access policy

The Marketplace product's authorization template is the standalone
[energy-insights-portal.json](../it/src/test/resources/policies/energy-insights-portal.json).
Show it directly during the demonstration:

```shell
jq . it/src/test/resources/policies/energy-insights-portal.json
```

| Policy field | Meaning in this demo |
| --- | --- |
| `odrl:target` | Entities of type `EnergyReport`; this is an entity-type restriction, not a portal URL or a single report ID. |
| `odrl:assignee` | Requires both the `READER` role and `LegalPersonCredential`. |
| `odrl:action` | Grants `odrl:read`, not write access. |
| `@id` / `odrl:uid` | Identifies the policy as `https://mp-operation.org/policy/common/energy-insights-portal`. |

The seed loads this JSON into the Product Specification's `policyConfig` characteristic without
rebuilding the policy in Java. The separate `credentialsConfig` characteristic selects `READER`
roles targeted at `did:web:mp-operations.org`. When the buyer's order becomes `completed`, Contract
Management scopes the permission to that buyer and installs it in PAP. APISIX asks OPA to evaluate
the resulting permission on each protected data request; OPA does not query the order status.

This file is the catalog template, not a buyer's active entitlement. Do not post it directly to PAP
for this demonstration: the purchase flow supplies the buyer-specific scope. The older
`it/src/test/resources/policies/energyReport.json` belongs to the general local-deployment flow
and uses `vc:any`; it is not the purchase-gated portal template.

Editing the JSON takes effect on the next seed run; it does not update an existing catalog or
installed entitlement. Use the preparation/reset step above only when starting a fresh purchase
demonstration. If you change the required role or credential type, also update the seed's
`credentialsConfig`, credential fixtures, and access assertions. The gateway route remains in
`k3s/provider.yaml`.

## 4. Build and install the local Wallet

Build the Wallet only after the cluster is running, because the helper embeds the current cluster CA:

```shell
./demo/prepare-wallet-apk.sh build
```

The output is:

```text
demo/.state/wallet/EUDI-wallet-FIWARE-local.apk
```

The first build downloads about 505 MiB and needs roughly 2 GiB of temporary space. Transfer the APK to the Galaxy phone using USB, Quick Share, or another trusted method.

For the first prepared installation:

1. If the stock or upstream EUDI test Wallet is installed, uninstall it. Android cannot replace it with this differently signed build.
2. Install `EUDI-wallet-FIWARE-local.apk`, temporarily allowing installation from the app used to open it.
3. Complete the Wallet's initial setup. A message about no Personal ID being available can be ignored for this demo.

Do not install the demo CA as a Galaxy user certificate. The stock Wallet does not use Android's user CA store; the repository-generated APK contains the correct CA in its own debug-only network configuration.

Every newly created cluster has new TLS and issuer state. After every `down` followed by `run`:

1. Run `./demo/prepare-wallet-apk.sh build` again.
2. Install the new APK over the previous prepared build. If Android reports a signature conflict, uninstall it first.
3. Delete or ignore credentials from the old cluster and issue both credentials again.

The helper normally reuses its development signing key so an update can preserve Wallet settings, but credentials issued by the previous cluster must not be reused.

## 5. Configure only the demo browser on macOS

Use a dedicated Chrome profile with a browser proxy extension such as FoxyProxy. This avoids changing the macOS system-wide proxy and disrupting other applications.

Create and enable an HTTP proxy entry with:

- host: `127.0.0.1`
- port: `8888`
- URL pattern: all URLs for the dedicated demo profile/session

Can quickly open a profile in Chrome like so:

```
open -na "Google Chrome" --args \
  --user-data-dir=/tmp/fiware-marketplace-chrome \
  --proxy-server="http://127.0.0.1:8888" \
  "https://marketplace.127.0.0.1.nip.io/"
```

Enable it only while running the demo. If using an Incognito window, explicitly allow the proxy extension in Incognito first; otherwise use the dedicated normal profile.

Open this exact Marketplace URL in the proxied browser:

```text
https://marketplace.127.0.0.1.nip.io/
```

Do not add `:8443` for interactive use. The direct `:8443` ingress can display the homepage, but Login, Register, verifier, and callback URLs are portless and require Squid.

In this local profile, **Register** is a shortcut to the consumer Keycloak credential issuer, not conventional email/password registration. **Login** displays a Wallet QR, and the Marketplace creates its local party/organization record after the first successful credential login. Seller onboarding uses the provider issuer URL in step 8.

The browser may show certificate warnings for the local Marketplace, provider/consumer Keycloak, or verifier hostnames. Accept them only for this local demo. If a login QR does not render, check for an unaccepted warning in another tab or request.

### Continue in the browser instead of scanning

The Marketplace and the portal show the same login page. Below its QR code, choose **Continue in this browser**, then:

1. Enter the email address: `employee@consumer.org` for every buyer step, `employee@provider.org` for every seller step. It decides which company's login page opens.
2. Enter the password `test` there. There is no hurry; the timer on the QR page does not apply here.
3. Check what is shared and choose **Share and sign in**. The wallet fetched the same credential a phone would hold, so policies, denial, and purchase behave the same.

The wallet remembers the account for 30 minutes. When a step changes from buyer to seller or back, log out of the Marketplace and choose **Use another account** on the share page.

## 6. Configure the Galaxy phone proxy

The phone must use the Mac's LAN address, not `127.0.0.1`—on a phone, that address means the phone itself.

Find the Mac interface used for the default route and its address:

```shell
interface=$(route -n get default | awk '/interface:/{print $2}')
ipconfig getifaddr "$interface"
```

Put the Mac and Galaxy on the same trusted Wi-Fi network. The network must not use client isolation, and the Mac firewall must allow inbound TCP port `8888` from the phone.

On the phone, open:

```text
Settings → Connections → Wi-Fi → gear beside the connected network
         → View more → Proxy → Manual
```

Set:

- Proxy host name: the Mac LAN IP printed above
- Proxy port: `8888`

Save the Wi-Fi configuration. If routing behaves unexpectedly, temporarily disable the phone VPN and mobile-data fallback. As a smoke test, open the portless Marketplace URL in the phone browser; reaching the Marketplace or its local-certificate warning proves that the phone can reach Squid.

Return the phone proxy to **None** when the demonstration is finished.

## 7. Keep the issuer/account/credential combinations together

The laptop issuer session and the authorization page opened by the Wallet on the phone are separate. After scanning an issuer QR, Keycloak can therefore ask for the same credentials again on the phone.

| Role | Issuer page | Account | Credential to select |
| --- | --- | --- | --- |
| Seller | `https://keycloak-provider.127.0.0.1.nip.io/realms/test-realm/account/verifiable-credentials` | `employee@provider.org` / `test` | `user-sd` |
| Buyer | `https://keycloak-consumer.127.0.0.1.nip.io/realms/test-realm/account/verifiable-credentials` | `employee@consumer.org` / `test` | `marketplace-user-sd` |

These combinations are not interchangeable. No DID or credential needs to be created manually in the Keycloak administration console; the deployment creates the issuers, users, roles, Wallet clients, credential scopes, and holder-proof settings.

The buyer's `marketplace-user-sd` is deliberately reused for the Energy Insights portal. It is a holder-bound `LegalPersonCredential` containing the `customer`, `REPRESENTATIVE`, and `READER` roles for `did:web:mp-operations.org`. The Marketplace uses it to identify the buyer, and the portal asks the Wallet to present that same credential. No separate portal DID, OperatorCredential, Keycloak administrator change, or CLI wallet is required.

## 8. Issue the seller credential

1. In the proxied laptop browser, open the provider issuer page from the table above.
2. Sign in as `employee@provider.org` with password `test`.
3. On the **Verifiable Credentials** page, find `user-sd`. Its **Issue to Wallet** link shows the QR.
4. In the Wallet, open Documents and tap **+** or **Scan QR**.
5. Choose **Issue to Wallet** and scan the QR immediately. Issuer QRs are valid for about 30 seconds; reload the page if one expires.
6. When the Wallet opens provider Keycloak authorization on the phone, sign in again as `employee@provider.org` / `test` and approve the request.
7. Confirm that the new `LegalPersonCredential` appears in the Wallet.

If Keycloak silently uses the wrong cached account, sign out of that issuer and create a fresh QR. Keep provider and consumer pages in clearly labelled tabs.

## 9. Log in as seller and inspect the portal product

1. Open the portless Marketplace URL in the proxied laptop browser.
2. Choose **Login**.
3. In the Wallet choose the online/authentication QR function and scan the Marketplace QR.
4. Share only the provider-issued seller credential. If both demo credentials are visible, deselect the consumer/buyer credential.
5. Find `M&P Energy Insights Portal Access` and open its product details.
6. Confirm that it is **Launched** and references `M&P Energy Insights Portal`.
7. Point out its visible endpoint, `https://energy-insights.127.0.0.1.nip.io/`, plus its `credentialsConfig` and `policyConfig` characteristics. They require a `LegalPersonCredential` with the `READER` role and permit read access to `EnergyReport` only after fulfilment. Contract Management consumes those characteristics when the order completes.
8. Log out of the Marketplace.

Creating a catalog and basic offering manually remains useful as a separate UI tour, but a basic specification does not grant downstream service access. Use the seeded Energy offering for this purchase demonstration because it contains the nested entitlement characteristics.

## 10. Issue the buyer credential

1. In the proxied laptop browser, open the consumer issuer page from the table.
2. Sign in as `employee@consumer.org` with password `test`.
3. On the **Verifiable Credentials** page, find `marketplace-user-sd`—not the similarly named consumer `user-sd`.
4. In the Wallet, tap **+** or **Scan QR**. Then choose **Issue to Wallet** in Keycloak and scan the QR.
5. When consumer Keycloak authorization opens on the phone, sign in again as `employee@consumer.org` / `test` and approve it.
6. Confirm that a second `LegalPersonCredential` appears in the Wallet.

## 11. Prove denial, then buy the offering

Immediately before checkout, repeat the non-destructive pre-purchase checks in the terminal:

```shell
./demo/marketplace-demo.sh portal-before
```

It should end with `Pre-purchase result: PURCHASE POLICY ABSENT (expected)`.

Now show the denial in the actual service UI:

1. In the same proxied laptop browser, open `https://energy-insights.127.0.0.1.nip.io/`.
2. Choose **Sign in**.
3. Scan the fresh portal QR using the Wallet's online/authentication QR function.
4. Share the consumer-issued `marketplace-user-sd` credential.
5. Wait for the laptop browser to continue to the dashboard route. Identity verification succeeds, but the page says that portal access has not been purchased. Leave this tab and session open.

Then purchase the entitlement:

1. Open the portless Marketplace and choose **Login**.
2. Scan its fresh login QR with the Wallet.
3. Share only the consumer-issued buyer credential; explicitly deselect the seller credential.
4. Confirm that the Marketplace session represents the buyer, not `did:web:mp-operations.org`. If the previous seller session is still active, log out and repeat the buyer login.
5. Find exactly `M&P Energy Insights Portal Access`, open it, and choose **Add to cart**. A side panel lists the endpoint characteristics and says that the offer is free; confirm with **Add to cart** there.
6. Open the cart and choose **Proceed to purchase**.
7. Enter the demo billing address and complete checkout.
8. Confirm that the portal order is created in the **Unchecked** state.
9. Log out.

## 12. Process the order as seller

1. Log in again using the provider-issued seller credential only.
2. Open **Product Orders → As Provider**.
3. Open the new order with the eye icon in the **Actions** column.
4. In the order details, use the green action of the order item and confirm each step with **Yes, Confirm**: **acknowledged**, then **inProgress**, then **completed**. Reopen the order details if the next action does not appear.

Order completion is the activation event: Contract Management installs the portal's LegalPersonCredential/READER ODRL read policy in the provider PAP. The consumer issuer is already trusted for `LegalPersonCredential`, which is why Wallet authentication could succeed before purchase; authorization changes only when this order completes.

## 13. Reveal the purchased dashboard

Back in the terminal, wait for the completed order's policy to propagate:

```shell
./demo/marketplace-demo.sh portal-after
```

The command waits up to 60 seconds for the exact portal policy to appear in PAP and rechecks the portal plus EnergyReport fixture. It does not handle a credential or token; the logged-in portal owns that browser session.

When it reports `Post-purchase result: PURCHASE POLICY INSTALLED`, return to the denied portal tab and refresh `https://energy-insights.127.0.0.1.nip.io/dashboard`. The same session now calls the protected data gateway with its Wallet-derived bearer token. The dashboard should show:

- facility: Orchestra Cities Headquarters
- reporting date: 2026-07-15
- consumption: 94 kWh
- renewable share: 62%

No second QR is needed while the portal session remains valid. If the portal pod restarted or you logged out, return to `/`, choose **Sign in**, and share the same `marketplace-user-sd` credential again. At this point the demonstration has shown human credential issuance, Wallet-based commerce, provider fulfilment, policy provisioning, denial before purchase, and visible service access afterward.

## 14. Troubleshooting

Always start with:

```shell
./demo/local-demo.sh status
./demo/marketplace-demo.sh check
```

| Symptom | Meaning and recovery |
| --- | --- |
| Login or Register redirects to the wrong/unreachable URL | Use the portless Marketplace URL in the browser-only `127.0.0.1:8888` proxy. Do not use the direct `:8443` page for authentication. |
| `CertPathValidatorException: Trust anchor for certification path not found` | The Wallet is stock or contains an old cluster CA. Rebuild it against the currently running cluster and install `demo/.state/wallet/EUDI-wallet-FIWARE-local.apk`. Adding a Galaxy user CA does not fix the stock app. |
| `The requested document is not available in your EUDI Wallet` | The Marketplace requested a current `LegalPersonCredential` that the Wallet does not have. Issue the matching seller or buyer credential from the table, then scan a new Marketplace login QR. |
| `Oops, something went wrong` after successful Keycloak login | Check the full issuer/account/credential combination, sign out any cached wrong identity, and generate a fresh QR. Run `marketplace-demo.sh check`; it validates both Wallet scopes and JWK/ES256 proof metadata. A cluster created from older configuration must be recreated. |
| QR scan fails or times out | Issuer, Marketplace, and portal QRs are short-lived. Reload the issuer page or restart Login/Sign in and scan only the newly generated QR. |
| Browser wallet says the sign-in is no longer open | Its pod restarted, 30 minutes passed, or Back was used after a finished login. Start again with Login/Sign in in the app. |
| Browser wallet says no company uses that address | The part after the `@` is mistyped, the visitor company was removed (`./demo/demo-companies.sh list`), or the company is missing from `config.issuers` in `demo/browser-wallet/values.yaml`. |
| Browser wallet says the account has no credential | The account was created without it. Add `marketplace-user-sd` for a buyer or `user-sd` for a seller, as described under [Add demo accounts](./README.md#add-demo-accounts). |
| Browser wallet signs in as the wrong role | It still holds the previous account. Choose **Use another account** on its share page. If the app is already open as the wrong role, log out there first. |
| Phone cannot reach Keycloak or the verifier | The phone proxy host must be the Mac LAN IP, never `127.0.0.1`. Check same-Wi-Fi connectivity, client isolation, VPN, mobile-data fallback, and the Mac firewall on TCP `8888`. |
| Portal callback does not finish | Use the portless `https://energy-insights.127.0.0.1.nip.io/` URL through Squid. A tab opened directly on `:8443` cannot complete the configured portless callback. Start `/login` again rather than reusing the previous QR. |
| Portal asks you to log in again | Its session expired, you logged out, or the single demo pod restarted and cleared its in-memory sessions. Return to `/` and present the same `marketplace-user-sd` credential again. |
| Portal shows purchase required (HTTP 403) | Identity verification worked, but the purchase policy does not authorize that credential yet. Before checkout this is expected. After checkout, confirm the exact portal order is **completed** and run `portal-after` without resetting. |
| Portal returns to login (HTTP 401) | There is no usable bearer token for the session. Start a fresh Wallet login; if it repeats, check verifier logs and confirm that `marketplace-user-sd` was shared. |
| Portal shows temporarily unavailable (network error or HTTP 5xx) | This is a service/data-plane failure, not a purchase denial. Run the two status commands above; `marketplace-demo.sh check` also verifies that the portal reaches the correct internal APISIX virtual host. Check portal/APISIX/Scorpio logs if it fails. If the portal was redeployed, sign in again because its in-memory session was cleared. |
| **Add to cart** becomes disabled but the cart looks empty | The Marketplace saved the item but could not group it under a seller. With the current demo, run `portal-prepare --reset` once before checkout, refresh the Marketplace, and log in with `marketplace-user-sd`; the seed now adds the required `relatedParty` using the runtime role `seller` to every specification. Role matching is case-sensitive. An item from an older seed is removed when its deleted offering is refreshed. |
| Checkout says `The server has failed processing your order` | The Charging Backend is older than 11.10.0 and rejects free offerings, because TMForum API 2.x returns them without `productOfferingPrice`. Check that the cluster was created from the current `k3s/provider.yaml`, which pins a fixed version; recreate it if not. Then run `portal-prepare --reset`, hard-refresh, discard the old cart, and add the newly seeded offering again. |
| `portal-before` says the policy is already installed | Prior product access is still installed. Run `portal-prepare --reset` again, then repeat the purchase from the beginning. |
| The Energy offering or fixture is missing | Run `portal-prepare --reset` before any manual checkout work and confirm its storefront and fixture checks pass. |
| `portal-after` times out | Confirm the selected order is for `M&P Energy Insights Portal Access` and its state is exactly **completed**. Correct the missing fulfilment step and run `portal-after` again without resetting. |

For server diagnostics:

```shell
./demo/local-demo.sh logs provider deployment/energy-insights-portal
./demo/local-demo.sh logs provider statefulset/provider-keycloak
./demo/local-demo.sh logs consumer statefulset/consumer-keycloak
./demo/local-demo.sh logs --all
```

In the Wallet, use **Settings → Retrieve logs**. With Android debugging enabled, discover the actual package and follow only its process:

```shell
adb shell pm list packages | grep euid
adb logcat --pid="$(adb shell pidof eu.europa.ec.euidi.dev)"
```

Replace the package in the second command with the one reported by the first command.

## 15. Shut everything down

1. Log out of the Marketplace.
2. Set the Galaxy Wi-Fi proxy back to **None**.
3. Disable FoxyProxy or close the dedicated demo browser profile.
4. Remove the local debug Wallet when it is no longer needed.
5. Stop the cluster:

```shell
./demo/local-demo.sh down
```

The default cleanup preserves the Maven image cache for a faster next run. To remove the owned cluster and cache together, use `./demo/local-demo.sh down --purge-cache` instead of the normal `down` while the cluster still exists.

For the next completely fresh demonstration, return to step 1. Rebuild the APK and reissue both credentials every time the cluster is recreated.
