# 0019 - Let a browser wallet replace the wallet app in the laptop demo

**Status:** Accepted
**Date:** 2026-12-17
**Context doc:** [`../../demo/README.md`](../../demo/README.md#sign-in-without-a-wallet-app)

## Context

The Marketplace and the Energy Insights portal sign people in with a verifiable credential from a
wallet app on a phone. The app that works with the demo is an Android build patched to trust the
demo's certificates, so anyone with an iPhone, or who does not want to install an app, is locked out.

The credential is not only a login. Contract Management writes the bought entitlement as a policy on
the credential's type and roles, and OPA checks those on every request.

## Decision

A small service, the browser wallet (`demo/browser-wallet`), does what the app does. The person gives
an email address and then a password on their company's own Keycloak page. The service fetches the
credential over OID4VCI, bound to a key it created for that session, and presents it to the verifier
over OID4VP.

- The **email domain** decides which Keycloak opens, because every company runs its own and knows only
  its own people. The wallet shows no list of companies, which would grow with every one added.
- It asks Keycloak **who signed in before it asks for the credential**. Keycloak silently answers for
  somebody who is still signed in, whatever address was typed. The wallet ends such a session and
  asks for the password of the person who typed.
- It signs the person in **before** it opens a login at the verifier. A login lives for 30 seconds,
  which is less than many people need to type a password.
- It uses the verifier's **same-device** flow. The verifier answers the presentation with the app's
  callback address, and the wallet sends the browser there. The services behind it are therefore
  registered with `authorizationType: DEEPLINK`.
- It starts logins only for the apps in its configuration, and only towards their known callbacks.
- The button on the login page is inserted into the verifier's own page at start-up, not shipped as
  a copy of that page.

## Consequences

- The verifier, the trust lists, the policies and the apps do not change. The QR code still works.
- The holder key and the credential are on a server, not on the person's device. Whoever runs that
  server can act as any signed-in person. That is acceptable for demo identities and for nothing else.
- Sessions live in memory: one replica, and a restart signs everybody out.
- The image of the init container that inserts the button has to follow the verifier's version.
  `demo/marketplace-demo.sh check` compares the two.

## Alternatives

- **Letting the person pick their company.** This was the first version. It put a question about the
  demo's structure in front of the login, and the list would have grown with every company.
- **One Keycloak for everybody.** It needs no email step, but hides that each company manages its own
  people and issues its own credentials, which the demo is meant to show.
- **Plain OpenID Connect against Keycloak.** The Marketplace can do it, but its tokens carry no
  credential, so the portal's policies would have to change and the demo would no longer show
  credential-based access.
- **Completing the QR page's own login.** That login expires after 30 seconds, and its result reaches
  the page over a WebSocket that is gone once the browser leaves for the password page.
- **A wallet app for iOS.** It still has to be installed, and it would not trust the demo's certificates.
