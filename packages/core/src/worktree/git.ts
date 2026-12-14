export * as WorktreeGit from "./git.js"

import path from "node:path"
import { Effect } from "effect"
import { Worktree } from "@opencode/schema/worktree"
import { FSUtil } from "@opencode/util/fs-util"
import { Git } from "../git.js"
import { canonical, DirectoryUnavailableError } from "./directory.js"
import type { Strategy } from "./strategies.js"

export const make = Effect.gen(function* () {
  const fs = yield* FSUtil.Service
  const git = yield* Git.Service

  return {
    id: Worktree.StrategyID.make("git"),
    create: Effect.fn("Worktree.Git.create")(function* (input) {
      const repository = yield* git.repo.discover(input.sourceDirectory)
      if (!repository) return yield* new DirectoryUnavailableError({ directory: input.sourceDirectory })
      yield* git.worktree.create({ repository, directory: input.directory, ref: input.branch })
      return { directory: yield* canonical(fs, input.directory) }
    }),
    remove: Effect.fn("Worktree.Git.remove")(function* (input) {
      const repository = yield* git.repo.discover(input.directory)
      if (!repository) return yield* new DirectoryUnavailableError({ directory: input.directory })
      yield* git.worktree.remove({ repository, directory: input.directory, force: input.force })
    }),
    list: Effect.fn("Worktree.Git.list")(function* (directory) {
      if (!(yield* fs.isDir(directory))) return yield* new DirectoryUnavailableError({ directory })
      const repository = yield* git.repo.discover(directory)
      if (!repository) {
        // Every strategy probes each root. Keep reporting checkout metadata that Git could not resolve.
        const markers = yield* fs.up({ targets: [".git"], start: directory, mode: "first" })
        if (markers.length) return yield* new DirectoryUnavailableError({ directory })
        return []
      }
      // Discovery follows ancestor .git entries past a nested bare repository.
      if (
        repository.worktree !== directory &&
        (yield* fs.isFile(path.join(directory, "HEAD"))) &&
        (yield* fs.isDir(path.join(directory, "objects"))) &&
        (yield* fs.isDir(path.join(directory, "refs")))
      ) {
        return []
      }
      const entries = yield* git.worktree.list(repository)
      return yield* Effect.forEach(entries, (entry) =>
        canonical(fs, entry.directory).pipe(
          Effect.map((directory) => ({ directory, type: entry.kind === "main" ? "root" : "worktree" }) as const),
          Effect.catchTag("Worktree.DirectoryUnavailableError", () => Effect.undefined),
        ),
      ).pipe(Effect.map((items) => items.filter((item): item is Worktree.ListEntry => item !== undefined)))
    }),
  } satisfies Strategy
})
