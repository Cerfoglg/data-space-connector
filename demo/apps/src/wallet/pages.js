// The wallet's pages.
import { layout, problemContent } from "../shared/look.js";
import { html } from "../shared/web.js";

const extraStyles = html`
  .narrow { max-width: 38rem; margin-inline: auto; }
  .pass { border-radius: 10px; overflow: hidden; background: var(--sheet); box-shadow: 0 0 0 1px var(--rule); }
  .pass > div:first-child { padding: 1.35rem 1.5rem 1.1rem; background: var(--ink); color: #fff; }
  .pass > div:first-child strong { display: block; font-size: 1.5rem; font-weight: 800; line-height: 1.2; overflow-wrap: anywhere; }
  .pass dl { display: grid; grid-template-columns: minmax(7rem, auto) 1fr; gap: 0 1.5rem; margin: 0; padding: .5rem 1.5rem 1rem; }
  .pass dt, .pass dd { margin: 0; padding: .6rem 0 .5rem; border-bottom: 1px solid var(--rule); overflow-wrap: anywhere; }
  .pass dt { color: var(--soft); }
  .pass dt:last-of-type, .pass dd:last-of-type { border: 0; }
  .pass .kept { color: var(--soft); }
  form.ask { display: grid; gap: .5rem; }
  form.ask .actions { margin-top: 1rem; }
`;

const LABELS = { firstName: "First name", familyName: "Family name", companyName: "Company", email: "Email", roles: "Role" };
const labelOf = (name) => LABELS[name] ?? name;

function textOf(name, value) {
  // roles come as [{ target, names }], one entry for each organisation they count at
  if (name === "roles" && Array.isArray(value)) return value.flatMap(({ names }) => names).join(", ") || "none";
  return typeof value === "object" ? JSON.stringify(value) : value;
}

export function createPages({ apps }) {
  const page = (title, content) =>
    layout({
      title,
      site: "Demo wallet",
      top: html`<a class="home" href="/">Demo wallet</a>`,
      content: html`<div class="narrow">${content}</div>`,
      foot: "Part of the data space demo. It holds a credential for half an hour and forgets it when you sign out.",
      extraStyles: html`${extraStyles} .narrow > * + * { margin-top: 1.75rem; }`,
    });
  const requestField = (id) => html`<input type="hidden" name="request" value="${id}">`;

  const pass = (account, rows) => html`<section class="pass">
    <div><strong>${account.claims.firstName} ${account.claims.familyName}</strong>${account.companyName}</div>
    <dl>${rows}</dl>
  </section>`;

  return {
    home: ({ account }) =>
      account
        ? page("Your credential", html`
          <section class="intro"><h1>Your credential</h1><p>${account.companyName} issued it when you signed in. The apps below ask for it.</p></section>
          ${pass(account, Object.entries(LABELS).map(([name, label]) => html`<dt>${label}</dt><dd>${textOf(name, account.claims[name])}</dd>`))}
          <div class="actions">${apps.map(({ name, homeUrl }) => html`<a class="button plain" href="${homeUrl}">Open ${name}</a>`)}
            <form method="post" action="/forget"><button class="button plain">Sign out</button></form></div>`)
        : page(undefined, html`
          <section class="intro"><h1>This wallet is empty</h1><p>It fills itself when you sign in to one of these:</p></section>
          <div class="actions">${apps.map(({ name, homeUrl }) => html`<a class="button" href="${homeUrl}">Open ${name}</a>`)}</div>`),

    askEmail: ({ app, requestId, rejected }) =>
      page("Sign in", html`
        <section class="intro"><h1>Sign in to ${app.name}</h1><p>Use the email address you were given. Your company then asks for your password.</p></section>
        <form class="ask" method="post" action="/sign-in">${requestField(requestId)}
          <label for="email">Email address</label>
          <input id="email" name="email" type="email" autocomplete="username" maxlength="254" required autofocus value="${rejected}"${rejected !== undefined && html` aria-invalid="true" aria-describedby="problem"`}>
          ${rejected !== undefined && html`<p class="problem" id="problem" role="alert">No company in this demo uses this address. Check it for typing mistakes.</p>`}
          <div class="actions"><button class="button">Continue</button></div>
        </form>`),

    confirm: ({ app, account, selection, requestId }) =>
      page("Show your credential", html`
        <section class="intro"><h1>Show this to ${app.name}?</h1><p>${app.reason}</p></section>
        ${pass(account, [
          ...Object.entries(selection.shared).map(([name, value]) => html`<dt>${labelOf(name)}</dt><dd>${textOf(name, value)}</dd>`),
          selection.kept.length > 0 && html`<dt class="kept">Not shown</dt><dd class="kept">${selection.kept.map(labelOf).join(", ")}</dd>`,
        ])}
        <div class="actions">
          <form method="post" action="/share">${requestField(requestId)}<button class="button">Show it and sign in</button></form>
          <form method="post" action="/forget">${requestField(requestId)}<button class="button plain">Use another account</button></form>
        </div>
        <details><summary>What happens technically</summary>
          <p>${account.companyName} issued this ${selection.type} as <code>${account.claims.iss}</code>. The verifier <code>${new URL(app.verifier.publicUrl).host}</code> asks for it with OpenID for Verifiable Presentations, checks the signature against the company's DID, and looks the company up at the trust anchor.</p></details>`),

    problem: ({ title, message, retry }) =>
      page(title, problemContent({
        title,
        message,
        action: html`${retry && html`<a class="button" href="${retry}">Try again</a>`}${apps.map(({ name, homeUrl }) => html`<a class="button plain" href="${homeUrl}">Open ${name}</a>`)}`,
      })),
  };
}
