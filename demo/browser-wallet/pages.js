// The wallet's pages. Plain HTML without scripts: every step is a link or a form.

export function htmlEscape(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

// the colours and type of the Energy Insights portal, so the demo reads as one product
const styles = `
  :root { color-scheme: dark; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; color: #f4f7fb; background: radial-gradient(circle at 15% 0%, #173c39 0, #0b1e25 38%, #071218 75%); }
  a { color: inherit; }
  .shell { width: min(620px, calc(100% - 32px)); margin: 0 auto; padding: 28px 0 56px; }
  .brand { display: flex; align-items: center; gap: 12px; margin-bottom: 36px; font-weight: 750; letter-spacing: -.02em; }
  .mark { display: grid; place-items: center; width: 38px; height: 38px; border-radius: 12px; color: #051616; background: #57ddb4; font-size: 20px; }
  .panel { padding: clamp(22px, 5vw, 40px); border: 1px solid #23414a; border-radius: 24px; background: rgba(11, 29, 36, .82); box-shadow: 0 28px 90px rgba(0, 0, 0, .28); }
  .eyebrow { color: #72e4bf; font-size: 14px; font-weight: 700; }
  h1 { margin: 8px 0 12px; font-size: clamp(26px, 5vw, 36px); line-height: 1.12; letter-spacing: -.03em; overflow-wrap: anywhere; }
  p { margin: 0 0 14px; color: #b8c9d0; font-size: 17px; line-height: 1.6; }
  label { display: block; margin: 24px 0 8px; font-weight: 700; }
  input[type="email"] { width: 100%; min-height: 52px; padding: 0 16px; border: 1px solid #5d7d88; border-radius: 12px; color: #f4f7fb; background: #0d252d; font: inherit; font-size: 17px; }
  input[aria-invalid="true"] { border-color: #ffb4a8; }
  .problem { margin: 10px 0 0; color: #ffb4a8; font-size: 15px; }
  dl { margin: 22px 0 0; border-top: 1px solid #203b45; }
  .claim { display: grid; grid-template-columns: 9em 1fr; gap: 12px; padding: 13px 0; border-bottom: 1px solid #203b45; }
  dt { color: #8fa7af; }
  dd { margin: 0; overflow-wrap: anywhere; }
  .actions { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 28px; }
  .button { display: inline-flex; align-items: center; justify-content: center; min-height: 48px; padding: 0 20px; border: 1px solid transparent; border-radius: 12px; color: #061615; background: #57ddb4; font: inherit; font-weight: 800; text-decoration: none; cursor: pointer; }
  .button:hover { background: #7be9c6; }
  .button.secondary { color: #eef7f8; background: #142a32; border-color: #29454f; }
  .button.secondary:hover { background: #1b3741; }
  a:focus-visible, button:focus-visible, input:focus-visible { outline: 3px solid #f4f7fb; outline-offset: 2px; }
  form { margin: 0; }
  footer { margin-top: 32px; color: #8199a1; font-size: 13px; }
  @media (max-width: 480px) { .claim { grid-template-columns: 1fr; gap: 2px; } .actions, .actions form, .button { width: 100%; } }
`;

function layout(title, content) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${htmlEscape(title)} · Browser wallet</title>
  <style>${styles}</style>
</head>
<body>
  <main class="shell">
    <div class="brand"><span class="mark" aria-hidden="true">⌁</span><span>Browser wallet</span></div>
    <section class="panel">${content}</section>
    <footer>FIWARE Data Space Connector · Demonstration wallet. It holds your credential on the server and forgets it when you sign out.</footer>
  </main>
</body>
</html>`;
}

const CLAIM_LABELS = { firstName: "First name", lastName: "Last name", email: "Email", roles: "Roles" };

function claimText(name, value) {
  // roles come as [{ target, names }], one entry per organisation they are valid at
  if (name === "roles" && Array.isArray(value)) {
    return value.map(({ target, names }) => `${[names].flat().join(", ")} at ${target}`).join("; ");
  }
  return typeof value === "object" ? JSON.stringify(value) : value;
}

export function emailPage({ app, requestId, rejected }) {
  const problem = rejected === undefined ? "" : "No company in this demo uses that address. Check it for typing mistakes.";
  return layout(
    "Sign in",
    `<div class="eyebrow">Sign in to ${htmlEscape(app)}</div>
    <h1>What is your email address?</h1>
    <p>Your company's own login page then asks for your password, and this wallet collects your credential for you.</p>
    <form method="post" action="/sign-in">
      <input type="hidden" name="request" value="${htmlEscape(requestId)}">
      <label for="email">Email address</label>
      <input id="email" name="email" type="email" autocomplete="username" maxlength="254" required autofocus value="${htmlEscape(rejected)}"${
        problem ? ` aria-invalid="true" aria-describedby="email-problem"` : ""
      }>
      ${problem ? `<p id="email-problem" class="problem" role="alert">${htmlEscape(problem)}</p>` : ""}
      <div class="actions"><button class="button" type="submit">Continue</button></div>
    </form>`,
  );
}

export function sharePage({ app, issuer, selection, requestId }) {
  return layout(
    "Share your credential",
    `<div class="eyebrow">Signed in with ${htmlEscape(issuer.title)}</div>
    <h1>Share your credential with ${htmlEscape(app)}?</h1>
    <p>It checks this ${htmlEscape(selection.type)} to sign you in.</p>
    <dl>${Object.entries(selection.claims)
      .map(
        ([name, value]) =>
          `<div class="claim"><dt>${htmlEscape(CLAIM_LABELS[name] ?? name)}</dt><dd>${htmlEscape(claimText(name, value))}</dd></div>`,
      )
      .join("")}</dl>
    <div class="actions">
      <form method="post" action="/share"><input type="hidden" name="request" value="${htmlEscape(requestId)}"><button class="button" type="submit">Share and sign in</button></form>
      <form method="post" action="/switch"><input type="hidden" name="request" value="${htmlEscape(requestId)}"><button class="button secondary" type="submit">Use another account</button></form>
    </div>`,
  );
}

export function homePage({ account, apps }) {
  return layout(
    "Home",
    `${account ? `<div class="eyebrow">Signed in as ${htmlEscape(account.email ?? account.issuer.title)}</div>` : ""}
    <h1>${account ? "Your credential is ready to use." : "Start from the app you want to use."}</h1>
    <p>Open an app, choose to sign in, and select <strong>Continue in this browser</strong> below the QR code.</p>
    <div class="actions">${apps
      .map((app) => `<a class="button secondary" href="${htmlEscape(app.homeUrl)}">${htmlEscape(app.name)}</a>`)
      .join("")}${account ? `<form method="post" action="/switch"><button class="button secondary" type="submit">Sign out</button></form>` : ""}</div>`,
  );
}

export function problemPage({ title, message, requestId, apps }) {
  return layout(
    title,
    `<h1>${htmlEscape(title)}</h1>
    <p>${htmlEscape(message)}</p>
    <div class="actions">${
      requestId ? `<a class="button" href="/share?${htmlEscape(new URLSearchParams({ request: requestId }))}">Try again</a>` : ""
    }${apps.map((app) => `<a class="button secondary" href="${htmlEscape(app.homeUrl)}">Go to ${htmlEscape(app.name)}</a>`).join("")}</div>`,
  );
}
