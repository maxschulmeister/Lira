---
name: verify-lazy-recovery
description: Formally verify changes to better-jira's lazy chunk offline recovery (lazyLoadable React 19 Suspense retry handoff, ErrorBoundary/online reset, and MediaView useSyncExternalStore loader) using TLA+ and TLC. Use whenever editing lazy-loadable.ts, media-loader.tsx, error-boundary.tsx, or RouteError in tree.tsx.
---

# Verify lazy chunk recovery

This skill checks `specs/lazy_recovery.tla` with TLC (`tla2tools.jar` v1.7.4) so offline chunk failures never loop in React 19 Suspense, never stay permanently poisoned after reconnect, and never strand `MediaView` on its loading placeholder.

## Covered files and functions

Last confirmed in sync with code at commit `6d248beb`. Before moving this commit forward, confirm every guarded transition in `specs/lazy_recovery.tla` still matches the real implementation below.

- `specs/lazy_recovery.tla` + `specs/lazy_recovery.cfg` + `specs/lazy_recovery.view.mjs`
  - `apps/web/src/lib/lazy-loadable.ts`: `lazyLoadable`, `resetFailedLazyLoadables`, `listenForOnlineRecovery` (keeps rejected `React.lazy` wrapper intact until `ErrorBoundary` catches/resets or `window` `"online"` fires; commit `687b54f7`)
  - `apps/web/src/components/error-boundary.tsx`: `ErrorBoundary.componentDidCatch`, `ErrorBoundary.reset` (calls `resetFailedLazyLoadables()`)
  - `apps/web/src/routes/tree.tsx`: `RouteError` retry button (calls `resetFailedLazyLoadables()`)
  - `apps/web/src/features/media/media-loader.tsx`: `MediaView` (assigns `loaded` before notifying `useSyncExternalStore` listeners and retries on `"online"`; commit `a309814d`)

## Properties verified

- `NoRetryLoopWhileOffline`: An offline chunk fetch failure never triggers a second Suspense retry fetch before `ErrorBoundary` catches it (harm: tab loops hundreds of failed requests and never shows an error fallback).
- `RecoversAfterReconnect`: After the browser comes back online and the user retries or reopens the lazy surface, the wrapper fetches fresh instead of staying rejected (harm: popovers or media stay broken until full page reload).
- `MediaViewRendersOnceLoaded`: Once `media-renderer` resolves online, `MediaView` renders the loaded component (harm: attachments stay stuck on "Loading attachment…").

## Scope and bounds

- Single lazy component wrapper, single `MediaView` attachment instance, one offline-to-online reconnect, offline fetch attempts bounded to `0..2`.
- Models React 19's uncommitted Suspense retry render, `ErrorBoundary` commit/reset, `"online"` event reset, and `useSyncExternalStore` notification order. Does not model CSS layout, chunk hash deploys (`chunk-reload.ts`), or multiple independent error boundaries.

## How to run

1. Check whether your change touches any file in **Covered files and functions**:
   `git diff --name-only 6d248beb..HEAD`
2. Run all TLA+ models and verify all historical bug replays still fail TLC:
   `bun run verify:models --prove-bugs`
3. Read the result (and inspect any counterexample path or state graph) with the `/statechart` skill, passing `specs/lazy_recovery.tla`, `specs/lazy_recovery.cfg`, and `specs/lazy_recovery.view.mjs`.
4. Confirm it in the browser on `:4800` (`verify-better-jira`): go offline with `browse.emulate({ offline: true })`, open a screen whose code has not loaded yet, reconnect, and check that it loads without a page reload.

## Telling a real bug from model drift

- If an invariant fails, replay the `/statechart` shortest counterexample step by step against `apps/web/src/lib/lazy-loadable.ts` or `apps/web/src/features/media/media-loader.tsx`.
- If the real code exhibits the failure, fix the code and never weaken the invariant.
- If you intentionally changed the recovery protocol, update `specs/lazy_recovery.tla` and `specs/lazy_recovery.view.mjs`, confirm all invariants pass and all three `BUG_*` variants still fail `--prove-bugs`, and only then update the sync commit above.
