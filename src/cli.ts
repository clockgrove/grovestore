#!/usr/bin/env node
import { resolve } from "node:path";
import { isStoreError } from "./blob-store.ts";
import { runLfsAgent } from "./lfs-agent.ts";
import { removeLfs, repairLfs, setUpLfs, versionManagerOf } from "./lfs-setup.ts";

const USAGE = `usage:
  grovestore lfs setup <store-uri>   keep this clone's Git LFS objects in the store
  grovestore lfs repair              point this clone at the Node and grovestore running now
  grovestore lfs remove              undo setup in this clone
  grovestore lfs agent <store-uri>   the transfer agent Git LFS runs`;

const [group, command, uri, ...rest] = process.argv.slice(2);
const takesUri = command === "setup" || command === "agent";
try {
  if (group === "--help" || group === "-h") {
    console.log(USAGE);
  } else if (
    group !== "lfs" ||
    rest.length > 0 ||
    (takesUri ? !uri : (command !== "remove" && command !== "repair") || uri !== undefined)
  ) {
    console.error(USAGE);
    process.exitCode = 2;
  } else if (command === "agent" && uri) {
    await runLfsAgent(uri);
    process.stdin.destroy();
  } else if (command === "setup" || command === "repair") {
    // The path as it was called: a package manager's link outlives an upgrade, its target may not.
    const script = resolve(process.argv[1] ?? import.meta.filename);
    const lines = uri ? await setUpLfs(uri, script) : await repairLfs(script);
    console.log(["Wrote to this clone's Git config:", ...lines].join("\n"));
    const manager = versionManagerOf([process.execPath, script]);
    if (manager) {
      console.error(
        `Note: Node or grovestore is in ${manager}'s folder for one Node version. Removing that version stops Git LFS in this clone. Then install @clockgrove/grovestore with the Node you keep and run "grovestore lfs repair" in this clone.`,
      );
    }
  } else {
    const keys = await removeLfs();
    console.log(
      keys.length === 0
        ? "Nothing to remove: this clone has no GroveStore settings"
        : ["Removed from this clone's Git config:", ...keys].join("\n"),
    );
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`grovestore: ${isStoreError(error) ? `${error.kind}: ` : ""}${message}`);
  process.exitCode = 1;
}
