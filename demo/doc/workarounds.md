# Workarounds

The demo runs the connector as published. In some places it has to work around the behaviour of the
versions in [versions.env](../versions.env). When you move to newer ones, check here what can go: remove it,
run `./demo.sh setup` and `./demo.sh check` on a test machine, and look at what the last column says.

## In the settings

| Where | Why it is there | It can go when |
|---|---|---|
| [marketplace.yaml](../values/marketplace.yaml), `bizEcosystemChargingBackend`, image tag | The chart's own 11.9.1 cannot check out free products. | the chart itself installs 11.10.0 or newer |
| marketplace.yaml, `web-pages-log` | The web pages write every request to the log, with the session cookie of the visitor. | a sign-in leaves no `Cookie` in the log without it |
| marketplace.yaml, `web-pages` | The web pages contain a tracking pixel of LinkedIn. | the browser asks for nothing from `linkedin.com` without it |
| marketplace.yaml and [provider.yaml](../values/provider.yaml), `configRepo` instead of `registration` | The chart's registration leaves out `allowedRedirectUris`, the pages to which a sign-in may return. | `registration-cm.yaml` in the chart of the verifier mentions `allowedRedirectUris` |
| both, `private-key-rotation-policy` | The verifier notices a new certificate, but reads its key only when it starts. A new key would end all sign-ins at the first renewal, after two months. | the verifier's release notes say so |
| provider.yaml, `NOTIFICATION_ENABLED` | `notification.enabled: false` alone does not keep contract-management from looking for a TM Forum API, which this connector does not have. | contract-management starts without errors when the variable is removed |
| [companies.yaml](../values/companies.yaml), `outputFormat` | The DID service builds a document at its start even if it only publishes those of Keycloak, and needs a key file for the default format. | `companies-did` starts without it |
| companies.yaml and marketplace.yaml, `status-list-enabled` | If it is not mentioned, Keycloak looks for a public server for revoked credentials. | `companies-keycloak` issues credentials without it |

## In the scripts and programs

| Where | Why it is there | It can go when |
|---|---|---|
| [marketplace.js](../apps/src/manager/marketplace.js), `removeDoubles`, and [housekeeping.js](../apps/src/manager/housekeeping.js) | Contract-management registers for orders whenever it starts. The TM Forum API 2.2.1 does not find the earlier registration in Scorpio 4.1.10, keeps both, and reports every order twice. The second report fails and is repeated for a while. | the log of `company-manager` shows no new `doubles_removed` after a restart of the marketplace's `contract-management` |
| housekeeping.js, `repeatReports` | Contract-management reports the beginning of an order (`/order/stop`) and its completion (`/order/start`) at almost the same time. The connector sometimes finishes the first one last, which removes the rule again. This happens mostly to the first order after a restart. | the log of `company-manager` shows no `order_reported_again` when somebody orders right after a restart of both `contract-management` |
| [company.js](../apps/src/manager/company.js), `removeRules` in `addOne` | A repeated report can bring back the rule of a company that has just been removed. | the two rows above can go |
| [releases.sh](../lib/releases.sh), `wait_for_pods` | Contract-management cannot start before the marketplace has its credential, which the vc-operator fetches. Both try ever less often, after a slow download only every 16 minutes. | the first `setup` takes no longer without it |
| releases.sh, `release` | The charts do not restart a program when only its settings have changed. | a change in `values` restarts the program without it |
| releases.sh, `prepare_data_space` | The marketplace's first page counts the offers when it starts, and then once a day. | the first page shows an offer that has just been published |
| [cluster.sh](../lib/cluster.sh), `configTimeouts` | The Postgres operator waits ten minutes for a database to start. If its download takes longer, the operator gives up and tries again only after half an hour. | a failed database is repaired after the operator's `repair_period` of five minutes |
| releases.sh, `remove_releases`, databases first | The Postgres operator sometimes misses that a database has stopped, and then waits for ten minutes. | the operator's `processPodEvent` no longer drops events |

## Not a workaround, but easy to break

- `max_connections` of the marketplace's and the provider's databases: the context broker alone opens about
  50 connections, and twice that while it is being replaced. The default of 100 is not enough.
- The key of each company is certified by an authority inside the cluster, because Keycloak refuses to
  sign SD-JWT credentials with a self-signed one.
- The service `contract-management` of the provider's verifier has no `allowedRedirectUris` on purpose. The
  marketplace signs in there without a browser and names no page to return to. With a list, the verifier
  would refuse it.
