# Marketplace integration

In order to offer data and data services or buy them, the FIWARE Data Space Connector supports the integration with the [FIWARE BAE Marketplace](https://github.com/FIWARE-TMForum). It can be enabled through the ```marketplace.enabled: true``` configuration. 

> To set up a marketplace in your own provider deployment - MongoDB, the values, the login with Verifiable Credentials - see [Running a local marketplace](./deployment-integration/roles/provider/LOCAL_MARKETPLACE.md). This document describes the demo in the local deployment.

## Marketplace demo quickstart

The Marketplace is part of the [Local Deployment](./deployment-integration/local-deployment/LOCAL.md). For a clean, repeatable MacBook and Galaxy demonstration, use the [start-to-finish Marketplace runbook](../demo/MARKETPLACE_RUNBOOK.md). It is the canonical operational procedure and records every step needed to reproduce the working setup: deployment, checks, browser-only proxy, phone proxy, CA-aware Wallet, issuer/account/credential pairings, seller and buyer actions, error recovery, and cleanup.

In condensed form, deploy and validate the environment with:

```shell
./demo/local-demo.sh down
./demo/local-demo.sh doctor
./demo/local-demo.sh run
./demo/marketplace-demo.sh check
./demo/marketplace-demo.sh portal-prepare --reset
./demo/prepare-wallet-apk.sh build
```

Do not mix that runner with a direct `mvn ... -Plocal` deployment in the same demonstration. After every fresh cluster, rebuild/install the APK and issue new seller and buyer credentials; neither credential from the previous issuer state should be reused.

The shorter overview below assumes those runbook steps have completed.

First verify the interactive path, not just the homepage:

```shell
./demo/marketplace-demo.sh check
```

The check follows the portless routes through Squid and verifies that the login request actually asks the wallet for a `LegalPersonCredential`. To seed the concrete purchase-gated Energy Insights portal, run:

```shell
./demo/marketplace-demo.sh portal-prepare --reset
```

`portal-prepare` deliberately replaces connector-side Marketplace fixtures, including selected TMForum, PAP, agreement, and example entity state. It leaves three launched offerings in the UI: two K8S policy examples and `M&P Energy Insights Portal Access`. The `seed --reset`, `test --reset`, and `prepare --reset` commands remain available as regression/reference variants. These commands do not wipe Mongo-backed Marketplace accounts, carts, or browser sessions; after an interactive walkthrough, use `./demo/local-demo.sh down` followed by `./demo/local-demo.sh` when you need a completely pristine UI run.

The portal offering contains the `credentialsConfig` and ODRL `policyConfig` characteristics that Contract Management needs to activate real data access. A basic offering created only through the UI is useful for a catalog tour but does not carry this entitlement configuration.

The seed loads `policyConfig` from [energy-insights-portal.json](../it/src/test/resources/policies/energy-insights-portal.json). This is the actual catalog template used by the demo: read access to `EnergyReport` entities for a `LegalPersonCredential` with `READER`. The runbook's [policy walkthrough](../demo/MARKETPLACE_RUNBOOK.md#show-the-access-policy) explains each field and how a completed order turns the template into a buyer-specific entitlement.

1. Configure the demo browser to use an **HTTP proxy** at `127.0.0.1:8888` for all requests and open the portless URL `https://marketplace.127.0.0.1.nip.io/`.
2. Without an Android phone, skip this step and the issuing in steps 3 and 4: on each login page choose **Continue in this browser** and [sign in with an email address and password](../demo/README.md#sign-in-without-a-wallet-app). Otherwise, with the cluster running, run `./demo/prepare-wallet-apk.sh`, transfer `demo/.state/wallet/EUDI-wallet-FIWARE-local.apk` to the Android phone, and install it. Put the phone on the same network as the laptop and configure its Wi-Fi proxy to the laptop's LAN IP on port `8888`. If the unmodified EUDI Wallet is already installed, uninstall it before this first patched install because the APK signatures differ.
3. In the proxied browser, sign in to the [provider Keycloak account](https://keycloak-provider.127.0.0.1.nip.io/realms/test-realm/account/verifiable-credentials) as `employee@provider.org` / `test`, issue `user-sd` to the wallet, then use **Login** in the Marketplace and inspect the launched Energy offering.
4. Sign in to the [consumer Keycloak account](https://keycloak-consumer.127.0.0.1.nip.io/realms/test-realm/account/verifiable-credentials) as `employee@consumer.org` / `test` and issue `marketplace-user-sd`. Use that credential to log in to `https://energy-insights.127.0.0.1.nip.io/` and observe the purchase-required page, then log in to the Marketplace and purchase `M&P Energy Insights Portal Access`.
5. Log in again with the seller credential and advance the product order to `completed`.
6. Run `./demo/marketplace-demo.sh portal-after`, then refresh the existing portal session to reveal the protected EnergyReport dashboard.

Important details for this local flow:

- `https://marketplace.127.0.0.1.nip.io:8443/` is useful only as a direct, view-only ingress diagnostic. Do not use it for login: the verifier and callback URLs are deliberately portless and are reachable through Squid.
- In this local profile, the Marketplace **Register** button is repointed to the consumer Keycloak credential page, so it is a buyer-onboarding shortcut. Seller credential issuance still uses the provider Keycloak link above. The local Marketplace creates its party and organization records when the user first logs in successfully with a credential; this is not the external DOME registration process used by a production deployment.
- A human wallet holder does **not** need a DID created or registered manually in Keycloak. The local realm, issuer DIDs, seeded users, credentials, and Marketplace roles are already configured. The portal deliberately reuses the buyer's `marketplace-user-sd`; it does not require a second service credential.
- The published Android development APK supports this environment's OID4VCI/OID4VP protocol changes, but its Android network configuration trusts only system CAs. The local helper verifies that pinned APK, adds the current cluster CA only to its debug trust configuration, and signs the result. Installing the CA through Galaxy settings alone does not change what the stock app trusts.
- The prepared Wallet is deliberately for this local demo. Its verifier trust behavior and locally added CA are inappropriate for personal credentials or production. Remove it after the demonstration.
- A clean cluster recreation generates a new CA. Rerun `./demo/prepare-wallet-apk.sh` and install its output as an update before using the Wallet again.
- Port `8888` is reachable from the phone for proxying, so run this demo only on a trusted LAN, use only the supplied demo identities, and stop the cluster with `./demo/local-demo.sh down` afterward.
- Accept the local certificate warnings in the proxied browser. The detailed steps below include the phone, wallet, and Marketplace setup.

## Demo Usage

The instructions below are detailed reference for the environment created by `./demo/local-demo.sh run`; use the [runbook](../demo/MARKETPLACE_RUNBOOK.md) for its lifecycle. Since the Marketplace contains a frontend and integrates with a wallet, the deployment contains [Squid](https://www.squid-cache.org/) as an HTTPS forward proxy so DNS resolution is delegated directly to the Traefik Ingress Controller.

### The Wallet

In order to receive Verifiable Credentials and present them to the Marketplace via OID4VP, use the FIWARE-prepared variant of the [EUDI Android development wallet for Keycloak 26.6.3](https://github.com/Mortega5/eudi-app-android-wallet-ui/releases/download/keycloak-26.6.3/EUDI-wallet-debug-26.6.3.apk). The upstream APK is the pinned input, but it cannot validate the local HTTPS endpoints by itself. Android apps targeting API 24 and newer trust system CAs rather than user-added CAs by default, and this APK has no override for the demo CA. The repository helper adds the currently running cluster's CA as a debug-only trust anchor without disabling TLS validation:

```shell
./demo/prepare-wallet-apk.sh
```

The output is `demo/.state/wallet/EUDI-wallet-FIWARE-local.apk`. The helper checks SHA-256 hashes for the upstream APK, Apktool, and APK signer, then verifies the rebuilt APK's Android signature. The first run downloads about 505 MB and needs approximately 2 GiB of temporary free disk space. No Android SDK or Android Studio is required.

This is a local-development workaround, not a production Wallet. It trusts the current demo CA and uses the fork's local verifier trust behavior. Use only the supplied test identities and uninstall it afterward. See [Android's Network Security Configuration documentation](https://developer.android.com/privacy-and-security/security-config) and the [wallet project's custom-CA guidance](https://github.com/eu-digital-identity-wallet/eudi-app-android-wallet-ui/blob/main/wiki/CONFIGURATION.md#how-to-work-with-self-signed-certificates) for the underlying mechanism.

For using the wallet, two options exist - with a connected Mobile Phone or with an locally installed Android Emulator.

#### Mobile Phone

To setup your (Android) Mobile Phone, the following is required:

* run `./demo/prepare-wallet-apk.sh` while the demo cluster is running
* transfer `demo/.state/wallet/EUDI-wallet-FIWARE-local.apk` to the phone, for example with Quick Share, cloud storage, USB file transfer, or `adb install`
* if the upstream EUDI Wallet is installed, uninstall it first; Android cannot replace it with an APK signed by this helper. This removes any credentials already stored in that app, so issue the demo credentials again after installing the prepared APK
* install the prepared APK. Android will warn because it does not come from a trusted store; allow this source only long enough to install this known local artifact
* developer mode is needed only when installing or debugging with `adb`; see the [Android documentation](https://developer.android.com/studio/debug/dev-options)
* connect the Mobile Phone with the local network, two options:
    * if the machine running the local environment is connected to a WLAN without client isolation, get its LAN IP address. On Linux use ```ip a```. On macOS use ```ipconfig getifaddr en0``` for the usual Wi-Fi interface, or find the address under **System Settings -> Wi-Fi -> Details -> TCP/IP**
    * if not, connect the Mobile Phone via USB cable and enable USB tethering: get the IP address in the tethering(```ip a```, most likely the last in the list)
* ensure the laptop firewall or endpoint-security software permits inbound TCP connections to port `8888` from the phone
* on a Galaxy S25, open **Settings -> Connections -> Wi-Fi -> gear beside the connected network -> View more -> Proxy -> Manual**
  * Proxy host name: the Mac's LAN IP address, never `127.0.0.1`
  * Proxy port: `8888`
  * save the network, and return Proxy to **None** after the demonstration

Do not install `fiware-demo-ca.crt` as a Galaxy user CA for this flow. The stock Wallet does not opt into Android's user CA store, so that would not fix the exception. The prepared APK contains the current CA in its debug-only configuration instead.

After `./demo/local-demo.sh down` and a fresh deployment, the cluster normally has a new CA and new issuer state. Run the helper again and install the new APK over the prior **prepared** APK. Both outputs normally use the same development signing key, so Android can treat the second one as an update and retain Wallet settings. Delete or ignore credentials from the old cluster and issue both demo credentials again. If Android reports a signature conflict, uninstall the Wallet and reinstall.

If issuance reaches the Keycloak login but the Wallet then reports only **Oops, something went wrong**, first confirm that the issuer and account match: use provider Keycloak with `employee@provider.org` for `user-sd`, or consumer Keycloak with `employee@consumer.org` for `marketplace-user-sd`. Run `./demo/marketplace-demo.sh check` as well; it verifies both Wallet authorization scopes and the JWK/ES256 holder-proof metadata required by this Wallet. A stale deployment created before that configuration was added must be recreated with `./demo/local-demo.sh down` followed by `./demo/local-demo.sh`.

#### Android Emulator

!!! warning

    This is only tested on Ubuntu. In other systems, different solutions might be required.

If running on the Mobile Phone is not possible or desirable, the Android Emulator can be used:

* install the [Android Studio](https://developer.android.com/studio/install)
* create a Virtual Device(through the device-manager), rename it to an easy typable name(in the example, its 'p-xl-4')
    * the image should support Android Version >= 13, min target SDK >= 23, for example an Google Pixel 4 image
* close Android Studio and interact directly with the emulator, its located in the Android-SDK folder(most likely something like ~/Android/Sdk/emulator)

Since retrieving and presenting Credentials requires scanning an QR-Code from the screen, the screen-output needs to be presented to the emulator camera:
* install and enable the [v4l2loopback](https://github.com/v4l2loopback/v4l2loopback) kernel module:
```shell
  sudo apt install v4l2loopback-dkms
  sudo modprobe v4l2loopback
```
* find you virtual camera:
```shell
  v4l2-ctl --list-devices
```
* stream the screen to the virtual camera, using [FFmpeg](https://ffmpeg.org/):
```shell
    sudo apt install ffmpeg
    # streams the top left 200x200px rectangle from the screen to the virtual device
    ffmpeg -f x11grab -video_size 1024x768 -i :0.0+200,200 -f v4l2 -pix_fmt yuv420p <NAME-OF-THE-CAMERA-DEVICE>
```

Once this is done, the camera can be connected to the emulator:
* check the name of the camera connected to the virtual device in the emulator:
```shell
    ~/Android/Sdk/emulator/emulator -avd p-xl-4 -webcam-list
```
* start the emulator, with the camera configured as the back-camera
```shell
  # webcam2 is the virtual camera in our example, webcam0 is any other cam in the system, p-xl-4 is the device, hardware accelaration is on
  # Vulkan is required for proper browser rendering an api >29
  ~/Android/Sdk/emulator/emulator -avd p-xl-4 -camera-back webcam2 -accel on -no-snapshot-load -feature -Vulkan -grpc 8554
```

* prepare the CA-aware APK from the repository root while the cluster is running
* uninstall the upstream APK once, then install the prepared APK:
```shell
    ./demo/prepare-wallet-apk.sh
    adb uninstall eu.europa.ec.euidi  # first prepared install only; ignore "Unknown package"
    adb install demo/.state/wallet/EUDI-wallet-FIWARE-local.apk
```
!!! tip

    When first starting the app on the device, an error will be displayed. This is due to not having a Personal ID available in the demo environment and wallet and can just be ignored.

##### Debug the wallet

The Wallet can export its own diagnostic bundle under **Settings -> Retrieve logs**. With Android debugging enabled, `adb logcat` can also follow only the Wallet process:

```shell
adb shell pm list packages | grep euid
adb logcat --pid="$(adb shell pidof eu.europa.ec.euidi.dev)"
```

Replace the package in the second command with the concrete package reported by the first.

### The Marketplace

In order to access the marketplace, only the demo browser needs to proxy its requests through Squid; do not change the macOS system proxy. The easiest solution is a dedicated [Chrome](https://www.google.com/chrome)/[Chromium](https://www.chromium.org/chromium-projects/) profile with the [FoxyProxy Plugin](https://chromewebstore.google.com/detail/foxyproxy/gcknhkkoolaabfmlnjonogaaifnjlfnp).

* install FoxyProxy into the browser
* go to "options" -> "proxies" -> Add a proxy with:
    * Type HTTP 
    * Hostname 127.0.0.1
    * Port 8888

When enabled, every request will be routed through the squid-proxy inside the local environment.

Open the Marketplace at `https://marketplace.127.0.0.1.nip.io/` without an explicit port. The direct `:8443` ingress can render the application for diagnostics, but its Login flow redirects to portless verifier and callback URLs and therefore does not work without the proxy. In the local profile, **Register** opens the consumer Keycloak credential page as a buyer-onboarding shortcut; use the separately documented provider Keycloak link for the seller credential.

### Usage

In order to test the marketplace integration, a Provider and a Consumer will be required. For both, Verifiable Credentials will be required. In the example, Credentials for both Participants will be in the same wallet. In real environments, every user will have its own wallet. 

!!! warning

    All interactions need to happen in the proxied browser.

!!! warning

    When the pages are first opened in the browser, a certificate warning will be shown. The local environment uses self-signed certificates, add an exception for those sites.

The following flow enables a customer to buy and use a visible service with the same `LegalPersonCredential` used for Marketplace checkout. The Android Wallet represents the human seller and buyer, while APISIX and OPA continue to protect the underlying EnergyReport.

The portal follows VCVerifier's [frontend-v2 by-reference flow](https://github.com/FIWARE/VCVerifier/blob/main/integration_test/frontend_v2_test.go): it sends the browser to `/api/v2/loginQR`, validates the returned state, exchanges the one-use code inside the provider namespace, and keeps the resulting bearer token in its server-side session. The portal ships no browser JavaScript and never embeds a code, token, or credential in one of its pages or logs. Dashboard reads then travel server-side through the provider APISIX/OPA data plane.

Prepare the product and protected report, then verify that its policy is absent before purchase:

```shell
./demo/marketplace-demo.sh portal-prepare --reset
./demo/marketplace-demo.sh portal-before
```

Both commands keep credentials and bearer tokens out of the terminal. Open `https://energy-insights.127.0.0.1.nip.io/`, choose **Sign in**, and present `marketplace-user-sd`; the portal should confirm the identity but deny access. Do not run another reset command until after `portal-after`, because it would remove the order and entitlement.

#### Get a credential as "seller" and login to the marketplace

In order to offer something at the marketplace, the provider needs to issue a credential, containing the "seller"-role to one of its employees.

* Access the provider keycloak at ```https://keycloak-provider.127.0.0.1.nip.io/realms/test-realm/account/verifiable-credentials```
* Login with ```employee@provider.org``` - Password: ```test```
* Open the wallet in the emulator and click on "Scan QR":
  
![Wallet - Initial Scan](./img/local/scan_1.png)
* In Keycloak, goto the "Verifiable Credentials" section and click "Issue to Wallet" next to "user-sd"
* Move the QR in the camera field and follow the flow (BE AWARE: every QR is only valid for 30s, if it times out, reload the page)
* When the Wallet opens provider Keycloak authorization on the phone, login again with `employee@provider.org` / `test`; the laptop and phone have separate sessions
* The credential should now be shown in the "Documents" section of the app:
  
![Wallet - Documents Section](./img/local/documents_1.png)
* Open the marketplace at ```https://marketplace.127.0.0.1.nip.io/```
  
![Marketplace](./img/local/marketplace.png)
* Click on login, a QR will be shown:
  
![Login](./img/local/login.png)
* In the Wallet, select "Home" -> "Authenticate" -> "Online" and scan the QR
* Share the requested credential
* 
![Share VC](./img/local/share_vc.png)

#### Inspect the seeded portal offering

`portal-prepare` has already created and launched the entitlement-bearing product. This keeps the nested credential and policy JSON deterministic while still allowing every commerce step to be demonstrated in the UI.

* In the marketplace, find `M&P Energy Insights Portal Access`
  
![My Offerings](./img/local/my-offerings.png)

* Open its `M&P Energy Insights Portal` specification and point out the portal endpoint, `LegalPersonCredential`/`READER` configuration, and EnergyReport read policy
* Confirm that the offering is `Launched`
* Logout

#### Create the offering

This is optional: the portal demonstration uses the seeded offering above. Create one by hand, before logging out, if you also want to tour the seller forms.

* In the marketplace, move to the "My Offerings"-Section
* Create a Catalog and a ProductSpecification, set both to state "Launched"
* Create an Offering, referencing the Catalog and Specification.
    * leave the PricePlan empty, the local environment does not have any payment integration
    * set Procurement Mode to "manual"
* Set it also to "Launched"
* Logout

Do not purchase that basic offering for the portal demonstration: without the two entitlement characteristics, completing its order does not provision service access.

#### Get a credential as "customer" and login to the marketplace

In order to buy, an organization has to issue a credential containing the "customer"-role to one of its employees.

* Access the consumer keycloak at ```https://keycloak-consumer.127.0.0.1.nip.io/realms/test-realm/account/verifiable-credentials```
* Login with ```employee@consumer.org``` - Password: ```test```
* In the wallet, go to the documents section and click on "+"
* In Keycloak, goto the "Verifiable Credentials" section and click "Issue to Wallet" next to "marketplace-user-sd"
* Move the QR in the camera field and follow the flow (BE AWARE: every QR is only valid for 30s, if it times out, reload the page)
* When the Wallet opens consumer Keycloak authorization on the phone, login again with `employee@consumer.org` / `test`
* Both credentials should now be shown in the "Documents" section of the app
* Open the marketplace at ```https://marketplace.127.0.0.1.nip.io/```
* Click on login, a QR will be shown
* In the Wallet, select "Home" -> "Authenticate" -> "Online" and scan the QR
* In the sharing request, both credentials will be shown:
  
![Share Both](./img/local/share_both.png)
* Open the credential and disable sharing of the "seller"-credential:
  
![Only Customer](./img/local/only_customer.png)

#### Buy access

In order to get access to the service, the offering has to be bought.

* In the marketplace, select exactly `M&P Energy Insights Portal Access` and add it to your cart
  
![Add to cart](./img/local/add_to_cart.png)
* Click on the cart button and "Proceed to purchase"
* Fill out the billing address and click on the checkout button. The order will now be created in state "Unchecked"
  
![Order unchecked](./img/local/unchecked.png)
* Logout

#### Process the order

The created order now needs to be processed from within the backoffice of the provider. 

* Login with only the provider-issued "seller" credential, deselecting the buyer credential if both are offered (see [seller login](#get-a-credential-as-seller-and-login-to-the-marketplace))
* Move to the "Product Order"-Section and open "As Provider"
* Review the order, using the "Review"-Button
  
![Product Orders](./img/local/product_orders.png)
* Move the Order forward, until its in state "completed"

Once the order is completed, Contract Management installs the buyer-specific EnergyReport read policy. Wait for propagation with:

```shell
./demo/marketplace-demo.sh portal-after
```

The command waits for policy propagation without printing credentials or bearer tokens. Return to the portal and choose **Retry access** (or refresh); the same still-valid Wallet session now displays the Energy Insights dashboard.
