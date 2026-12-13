// oxlint-disable effecttsgo/node-builtin-import -- Electron must finish these checks before app.ready.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { isForeignProfile } from "./pavraIdentity.ts";

const inspect = (path: string) => NodeFS.lstatSync(path, { throwIfNoEntry: false });

/** Check before opening a database, reading settings or acquiring a lock. */
export function checkPavraDirectory(directory: string): void {
  const path = NodePath.resolve(directory);
  if (isForeignProfile(path)) throw new Error("Pavra requires its own data directory.");
  let ancestor = path;
  while (!inspect(ancestor) && NodePath.dirname(ancestor) !== ancestor) {
    ancestor = NodePath.dirname(ancestor);
  }
  if (inspect(path)?.isSymbolicLink() || isForeignProfile(NodeFS.realpathSync(ancestor))) {
    throw new Error("Pavra cannot use a linked or foreign data directory.");
  }
}

/** Refuse an unmarked existing database, including a custom upstream home with an arbitrary name. */
export function checkPavraProfile(home: string, initialize = false): void {
  checkPavraDirectory(home);
  const marker = NodePath.join(home, ".pavra-profile-v1");
  const owned = inspect(marker)?.isDirectory();
  for (const subdirectory of ["userdata", "dev"]) {
    const state = NodePath.join(home, subdirectory);
    checkPavraDirectory(state);
    if (!inspect(state)) continue;
    for (const name of [
      "statev2.sqlite",
      "state.sqlite",
      "settings.json",
      "server-runtime.json",
      "secrets",
      "server-owner.sqlite",
    ]) {
      const entry = inspect(NodePath.join(state, name));
      if (entry && (!owned || entry.isSymbolicLink() || (entry.isFile() && entry.nlink > 1))) {
        throw new Error(
          "Pavra requires a fresh profile or a profile it created. Choose another PAVRA_HOME.",
        );
      }
    }
  }
  if (initialize && !owned) NodeFS.mkdirSync(marker, { recursive: true, mode: 0o700 });
}
