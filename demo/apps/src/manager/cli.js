// The company manager's command line. "demo.sh company ..." runs it inside the cluster.
import { parseArgs } from "node:util";

import { checkDemo } from "../check/check.js";
import { createCaller } from "../shared/http.js";
import { connect } from "./connect.js";

export function handOut(company, addresses) {
  const width = Math.max(...company.people.map(({ email }) => email.length));
  return [
    company.name,
    `  Start here   ${addresses.portal}`,
    `  Marketplace  ${addresses.marketplace}`,
    ...company.people.map(({ email, password }) => `  Account      ${email.padEnd(width)}   ${password}`),
  ].join("\n");
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { person: { type: "string", multiple: true, default: [] } } });
  const [command, ...names] = positionals;
  // the check has a report of its own
  const report = command === "check" ? undefined : (line) => console.error(`  ${line}`);
  const { addresses, manager } = connect({ call: createCaller(), report });
  const print = (companies) => console.log(companies.map((company) => handOut(company, addresses)).join("\n\n"));
  const needsName = () => {
    if (names.length === 0) throw new Error(`"${command}" needs the name of a company.`);
  };

  switch (command) {
    case "prepare":
      await manager.prepare();
      break;
    case "ready-made":
      print(await manager.addReadyMade());
      break;
    case "add":
      needsName();
      print(await manager.add(names, values.person));
      break;
    case "show":
      needsName();
      print(await Promise.all(names.map((name) => manager.show(name))));
      break;
    case "list":
      for (const { name, people } of await manager.list()) console.log(`${name.padEnd(32)} ${people.map(({ email }) => email).join(", ")}`);
      break;
    case "remove":
      needsName();
      for (const name of names) console.log(`Removed ${(await manager.remove(name)).name}.`);
      break;
    case "check":
      await checkDemo({ manager, addresses, report: (line) => console.log(`  ${line}`) });
      break;
    default:
      throw new Error(`Unknown command "${command}".`);
  }
}

if (process.argv[1]?.endsWith("cli.js")) {
  main().catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  });
}
