import os from "node:os"
import { Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Credential } from "@opencode/core/credential"
import { WellKnown } from "@opencode/core/wellknown"

export const tempConfigFileSystem = FSUtil.node.replace(
  FSUtil.node.mapLayer((layer) =>
    Layer.effect(
      FSUtil.Service,
      Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        // Test projects live under the temporary directory, which can itself live inside the real home directory.
        const root = yield* fs.resolve(os.tmpdir())
        return FSUtil.Service.of({
          ...fs,
          up: (options) => fs.up({ ...options, stop: options.stop ?? root }),
        })
      }),
    ).pipe(Layer.provide(layer)),
  ),
)

export const emptyCredentialNode = makeGlobalNode({
  service: Credential.Service,
  layer: Layer.succeed(
    Credential.Service,
    Credential.Service.of({
      refresh: () => Effect.die("unused Credential.refresh"),
      all: () => Effect.succeed([]),
      list: () => Effect.succeed([]),
      get: () => Effect.undefined,
      create: () => Effect.die("unused Credential.create"),
      activate: () => Effect.die("unused Credential.activate"),
      update: () => Effect.die("unused Credential.update"),
      remove: () => Effect.die("unused Credential.remove"),
    }),
  ),
  deps: [],
})

export const emptyWellknownNode = makeGlobalNode({
  service: WellKnown.Service,
  layer: Layer.succeed(
    WellKnown.Service,
    WellKnown.Service.of({
      entries: () => Effect.succeed([]),
      snapshot: () => [],
      refresh: () => Effect.succeed(false),
      add: () => Effect.die("unused Wellknown.add"),
      remove: () => Effect.die("unused Wellknown.remove"),
      resolve: () => Effect.die("unused Wellknown.resolve"),
      cached: () => Effect.succeed([]),
      clearCached: () => Effect.void,
    }),
  ),
  deps: [],
})
