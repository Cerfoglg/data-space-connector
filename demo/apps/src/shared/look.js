// How the demo's own pages look: like the map and the signs of a transit network. Buying data is one
// line, selling data another, and every request for data is a route that either goes through or stops.
import { html, readAsset } from "./web.js";

export const files = {
  "/overpass.woff2": readAsset("overpass.woff2", "font/woff2"),
  "/copy.js": readAsset("copy.js", "text/javascript; charset=utf-8"),
};

const styles = html`
  @font-face { font-family: Overpass; src: url("/overpass.woff2") format("woff2"); font-weight: 100 900; font-display: swap; }
  :root {
    --paper: #e9eff2; --sheet: #ffffff; --ink: #10263b; --soft: #47596a; --rule: #c2cfd7;
    --buy: #1f5fbf; --sell: #a12b6b; --go: #1b7f52; --stop: #bf3327;
    color-scheme: light;
  }
  *, ::before, ::after { box-sizing: border-box; }
  body { margin: 0; background: var(--paper); color: var(--ink); font: 400 1.0625rem/1.6 Overpass, "Segoe UI", system-ui, sans-serif; font-variant-numeric: lining-nums; }
  a { color: inherit; text-underline-offset: .18em; }
  h1, h2, h3 { margin: 0; line-height: 1.15; letter-spacing: -.012em; text-wrap: balance; }
  h1 { font-size: clamp(2rem, 1.2rem + 3.2vw, 3.25rem); font-weight: 800; }
  h2 { font-size: 1.625rem; font-weight: 750; }
  h3 { font-size: 1.1875rem; font-weight: 700; line-height: 1.3; }
  p { margin: 0; max-width: 66ch; }
  small { font-size: .9375rem; color: var(--soft); }
  :focus-visible { outline: 3px solid var(--ink); outline-offset: 3px; border-radius: 3px; }

  .top { background: var(--ink); color: #fff; }
  .top > div { display: flex; flex-wrap: wrap; align-items: center; gap: .25rem 1.75rem; min-height: 3.5rem; }
  .top a { text-decoration: none; }
  .top a:hover { text-decoration: underline; }
  .top :focus-visible { outline-color: #fff; }
  .top .home { font-weight: 800; }
  .top .who { margin-left: auto; display: flex; align-items: center; gap: 1rem; }
  .top button { padding: 0; border: 0; background: none; color: inherit; font: inherit; text-decoration: underline; text-underline-offset: .18em; cursor: pointer; }
  .wide { width: min(66rem, 100% - 2.5rem); margin-inline: auto; }
  main { padding: 3.25rem 0 5rem; }
  main > * + * { margin-top: 2.5rem; }
  .intro { display: grid; gap: 1rem; }
  .intro p { font-size: 1.1875rem; }

  .button { display: inline-block; padding: .7rem 1.25rem .6rem; border: 2px solid var(--line, var(--ink)); border-radius: 4px; background: var(--line, var(--ink)); color: #fff; font: inherit; font-weight: 700; line-height: 1.3; text-decoration: none; cursor: pointer; }
  .button:hover { filter: brightness(1.15); }
  .button.plain { background: transparent; color: var(--line, var(--ink)); }
  .button.plain:hover { background: var(--sheet); filter: none; }
  .actions { display: flex; flex-wrap: wrap; gap: .75rem; align-items: center; }
  .actions form { margin: 0; }
  .buy { --line: var(--buy); }
  .sell { --line: var(--sell); }

  /* a route: who asks, what is checked, what comes back */
  .route { list-style: none; display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; margin-block: 0; padding: 0; }
  .route li { position: relative; padding: 2.75rem 1.25rem 0 0; }
  .route li::before { content: ""; position: absolute; top: .25rem; left: 0; width: 2rem; height: 2rem; border: 5px solid var(--state); border-radius: 50%; background: var(--sheet); z-index: 1; }
  .route li:not(:last-child)::after { content: ""; position: absolute; top: 1rem; left: 1rem; width: 100%; height: .5rem; background: var(--state); }
  .route .passed { --state: var(--go); }
  .route .stopped { --state: var(--stop); }
  .route .stopped::before { border-radius: 4px; background: var(--stop); }
  .route .stopped::after, .route .ahead::after { background: repeating-linear-gradient(90deg, var(--rule) 0 .5rem, transparent .5rem 1rem) !important; }
  .route .ahead { --state: var(--rule); color: var(--soft); }
  .route strong { display: block; line-height: 1.3; }
  .route span { display: block; font-size: .9375rem; line-height: 1.45; color: var(--soft); }

  /* a line with stops: the steps of a walkthrough */
  .line { list-style: none; margin-block: 0; padding: 0; }
  .line > li { position: relative; display: grid; gap: .75rem; padding: 0 0 2.25rem 3rem; }
  .line > li::before { content: ""; position: absolute; left: 0; top: -.25rem; width: 2rem; height: 2rem; border: 5px solid var(--line); border-radius: 50%; background: var(--sheet); z-index: 1; }
  .line > li:not(:last-child)::after { content: ""; position: absolute; left: .75rem; top: 1rem; bottom: -.5rem; width: .5rem; background: var(--line); }
  .line > li:last-child { padding-bottom: 0; }
  .line ul { margin: 0; padding-left: 1.15rem; max-width: 66ch; }
  .line li li { margin-block: .3rem; }

  .sheet { padding: clamp(1.25rem, 4vw, 2.25rem); background: var(--sheet); border-radius: 6px; display: grid; gap: 1.5rem; }
  .pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 22rem), 1fr)); gap: 2.5rem 3rem; }
  .pair > * { display: grid; gap: 1.5rem; align-content: start; }
  .notice { padding: .9rem 1.1rem .8rem; border-left: .5rem solid var(--stop); background: var(--sheet); }

  table { width: 100%; border-collapse: collapse; }
  th, td { padding: .7rem 1.25rem .6rem 0; border-bottom: 1px solid var(--rule); text-align: left; vertical-align: top; }
  thead th { font-weight: 700; border-bottom: 2px solid var(--ink); }
  tbody th { font-weight: 700; }
  .scroll { overflow-x: auto; }
  .together { white-space: nowrap; }

  .text { border: 1px solid var(--rule); border-radius: 4px; background: var(--sheet); min-width: 0; }
  .text header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: .5rem 1rem; padding: .6rem .9rem .5rem; border-bottom: 1px solid var(--rule); }
  .text pre { margin: 0; padding: .9rem; max-height: 15rem; overflow: auto; font: .8125rem/1.5 ui-monospace, Menlo, Consolas, monospace; }
  .text button { padding: .3rem .8rem .2rem; border: 2px solid var(--line, var(--ink)); border-radius: 4px; background: none; color: var(--line, var(--ink)); font: inherit; font-weight: 700; cursor: pointer; }
  code { font: .9em ui-monospace, Menlo, Consolas, monospace; overflow-wrap: anywhere; }
  details summary { cursor: pointer; font-weight: 700; }
  details[open] summary { margin-bottom: .75rem; }
  details > * + * { margin-top: .75rem; }

  label { font-weight: 700; }
  input[type="email"] { width: 100%; padding: .7rem .9rem .6rem; border: 2px solid var(--ink); border-radius: 4px; background: var(--sheet); color: inherit; font: inherit; }
  input[aria-invalid="true"] { border-color: var(--stop); }
  .problem { color: var(--stop); font-weight: 600; }

  footer.foot { padding: 1.5rem 0 2.5rem; border-top: 1px solid var(--rule); color: var(--soft); font-size: .9375rem; }

  @media (max-width: 44rem) {
    main { padding-top: 2.25rem; }
    .top > div { padding-block: .7rem .6rem; }
    .top .who { margin-left: 0; }
    .route { grid-auto-flow: row; }
    .route li { padding: 0 0 1.75rem 3rem; }
    .route li:last-child { padding-bottom: 0; }
    .route li::before { top: -.3rem; }
    .route li:not(:last-child)::after { left: .75rem; top: .75rem; width: .5rem; height: 100%; }
    .route .stopped::after, .route .ahead::after { background: repeating-linear-gradient(180deg, var(--rule) 0 .5rem, transparent .5rem 1rem) !important; }
  }
`;

export function layout({ title, site, top, content, foot, extraStyles }) {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title ? html`${title} | ${site}` : site}</title>
<style>${styles}${extraStyles}</style>
<script src="/copy.js" defer></script>
</head>
<body>
<header class="top"><div class="wide">${top}</div></header>
<main class="wide">${content}</main>
<footer class="foot wide">${foot}</footer>
</body>
</html>`;
}

/** The stops of a request. Each is { state: "passed" | "stopped" | "ahead", title, detail }. */
export function route(stops) {
  return html`<ol class="route">${stops.map(({ state, title, detail }) => html`<li class="${state}"><strong>${title}</strong><span>${detail}</span></li>`)}</ol>`;
}

export function problemContent({ title, message, action }) {
  return html`<section class="intro"><h1>${title}</h1><p>${message}</p></section>${action && html`<div class="actions">${action}</div>`}`;
}
