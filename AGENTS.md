# bb-plugin-xcode

Xcode build tracker and iOS simulator streaming/Stills plugin for [bb](https://getbb.app).

## Architecture invariants

- **Migration index immutability (`src/store.ts`, `src/sim/store.ts`, `test/sim/merge.test.ts`):** `bb.storage.migrate` keys migrations by array index. Never reorder, edit, or insert before existing entries; append new single-statement SQL migrations at the very end of `MIGRATIONS` and update `test/sim/merge.test.ts`.
- **Raw capture host boundary (`sim-host.mjs`, `sim-host-stream.mjs`):** `bb plugin build` bundles `server.ts` into `dist/server.js`. Never add a runtime import of `serve-sim/middleware` from bundled server code (`import type` only). `sim-host.mjs` and `sim-host-stream.mjs` ship raw and unbundled.
- **Private transport invariant (`SECURITY.md`):** Never call `declareSharedPorts` or `ensureSharedPortTunnel`, and never open a non-loopback simulator listener.
- **Linux-testable suite:** Unit tests must keep passing on Ubuntu CI with no Mac, Xcode, or simulator present; inject `ps`, `lsof`, `xcrun`, and `xcresulttool` output as fixtures.
- **SDK pin hygiene:** Keep `@get-bb/plugin-sdk` and shimmed frontend `devDependencies` aligned with `bb plugin types --check`. Runtime-only packages imported by bundled `app.tsx` that bb does not shim must stay in `dependencies` so git installs can build after `npm install --omit=dev`.

## Commands

```sh
npm run lint        # oxlint
npm run typecheck   # tsc --noEmit (strict, includes test/)
npm test            # vitest run
npm run check       # lint + typecheck + test
npm run build       # bb plugin build (produces dist/)
npm run types:check # bb plugin types --check
```

## vstack

- Landing: PR to `main` (green CI + fresh-context `second-look` review before merge).
- Release authority: ask (or release when explicitly authorized in the thread; bump `package.json`, `package-lock.json`, tag `vX.Y.Z`, publish GitHub release, verify installed artifact on MacBook).
- Platforms: bb plugin (macOS host + web/desktop frontend, Linux CI unit suite).
- Verify recipe: `npm run check && npm run build && npm run types:check`, plus live verification in an isolated dev bb instance (`vstack:prove-it` bb-plugin recipe) for UI or runtime changes.
- Release command: bump version -> `npm run check && npm run build` -> commit & merge -> `git tag v<version> && git push origin v<version>` -> `gh release create v<version>`.
