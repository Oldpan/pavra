import { isSameOrInsideProjectPath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import { PAVRA_CLIENT_PAIRING_POLICY_FILE, PAVRA_COORDINATOR_GRANTS_FILE } from "./network.ts";

interface ResolvedPavraRoot {
  readonly resolved: string;
  readonly real: string;
}

// A new checkout may not exist yet. Resolve its nearest existing ancestor before comparing paths.
export const resolveRealLocation = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.Effect<string> =>
  fileSystem.realPath(target).pipe(
    Effect.catch(() => {
      const parent = path.dirname(target);
      return parent === target
        ? Effect.succeed(target)
        : Effect.map(resolveRealLocation(fileSystem, path, parent), (real) =>
            path.join(real, path.basename(target)),
          );
    }),
  );

// Untraced: called within project, import and thread operations.
export const resolvePavraProtectedRoots = Effect.fnUntraced(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly stateDir: string;
  readonly baseDir?: string | undefined;
  readonly pavraWorkspaceRoots: ReadonlyArray<string>;
}): Effect.fn.Return<ReadonlyArray<ResolvedPavraRoot>> {
  const { fileSystem, path, stateDir, baseDir, pavraWorkspaceRoots } = input;
  const uniqueRoots = new Set<string>([
    path.resolve(stateDir, "pavra"),
    path.resolve(stateDir, "secrets"),
    path.resolve(stateDir, "secrets", PAVRA_CLIENT_PAIRING_POLICY_FILE),
    path.resolve(stateDir, "secrets", PAVRA_COORDINATOR_GRANTS_FILE),
    ...(baseDir === undefined ? [] : [path.resolve(baseDir, "pavra-workers")]),
    ...pavraWorkspaceRoots.map((root) => path.resolve(root)),
  ]);
  return yield* Effect.forEach([...uniqueRoots], (resolved) =>
    resolveRealLocation(fileSystem, path, resolved).pipe(
      Effect.map((real) => ({ resolved, real })),
    ),
  );
});

// Untraced: called within project, import and thread operations.
export const isPathInPavraProtectedRoots = Effect.fnUntraced(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly candidatePath: string;
  readonly protectedRoots: ReadonlyArray<ResolvedPavraRoot>;
}): Effect.fn.Return<boolean> {
  const { fileSystem, path, candidatePath, protectedRoots } = input;
  const resolved = path.resolve(candidatePath);
  const real = yield* resolveRealLocation(fileSystem, path, resolved);
  return protectedRoots.some(
    (root) =>
      isSameOrInsideProjectPath(root.resolved, resolved) ||
      isSameOrInsideProjectPath(root.real, real),
  );
});
