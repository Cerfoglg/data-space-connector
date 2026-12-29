# Working on the data space demo

Read [README.md](README.md) first: it says what the demo is for and how it is operated. Why it is built this way is
in [doc/adr/0001](doc/adr/0001-published-charts-and-a-central-marketplace.md).

## Rules

- **Change nothing outside `demo`.** The rest of the repository belongs to FIWARE. That is what keeps merging their
  releases free of conflicts.
- **Prefer a setting over a program, and a program over a patch.** If a published chart cannot do
  something, work around it here and add a line to [doc/workarounds.md](doc/workarounds.md).
- **No secrets in the output.** Do not log or print credentials, access tokens, login codes, session cookies or
  private keys, not even in tests or error messages. Passwords appear only in the output of
  `demo.sh setup` and `demo.sh company`. Mask `eyJ...` whenever you show a log of the marketplace.
- **What has no login stays inside the cluster:** the TM Forum API, Scorpio, the policy service, the
  writing side of the trust registries, and Keycloak's admin pages.
- **Never switch off the checking of certificates.** A rehearsal has an authority of its own instead.
- **Visitors read the pages, operators read the README.** Both are written in plain words, without internal names.

## Where things are

- `demo.sh` reads the settings and calls the functions in `lib`: `machine.sh` (k3s, Helm), `cluster.sh`
  (web server, certificates, operators), `releases.sh` (the data space). Every step can be repeated.
- `values/*.yaml` belong to one release each. The release, its namespace and the file have the same name.
  `<domain>` is the only placeholder.
- `apps` is the chart of the demo's own programs. `templates/sources.yaml` puts `src` into a ConfigMap, so a new
  file needs no registration, only one of the extensions listed there.
  - `src/portal`: the visitors' guide. `src/wallet`: the wallet in the browser.
  - `src/manager`: `cli.js` runs the commands of `demo.sh company`, `housekeeping.js` runs all the time
    and repeats lost reports of orders.
  - `src/check`: what `demo.sh check` does, as a visitor and without a browser.
  - `src/shared`: addresses, access rules, page design.

## Testing

- `npm run check && npm test` in `apps`, with Node.js 24. There is nothing to install.
- `bash -n demo.sh lib/*.sh`, and ShellCheck if you have it.
- The real test is `demo.sh setup` and `demo.sh check` on a machine, see "Rehearse on a Mac" in the README. After a
  change to the marketplace's pages or versions, also click through the guide's "Sell data" once. The check does not.

## Good to know

- `helm --wait` does not work for the releases: the marketplace's contract-management starts only when its
  credential is there, which other parts of the same release issue.
- A company must be registered at the marketplace before anybody signs in. The marketplace otherwise makes an entry
  of its own, without the seller's connector, and keeps it for two hours.
- Contract-management adds a rule for each order. Its name is the `odrl:uid` of the product's rule and the
  order's number. `rulePrefixOf` relies on that.
- A verifier's login is valid for 30 seconds. The wallet therefore starts it only after the visitor has agreed.
- `kubectl rollout status` does not work for the databases, because their operators replace the pods.
