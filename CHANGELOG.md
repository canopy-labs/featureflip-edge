# Changelog

## 2.22.0 — 2026-12-30

### Changed

- A background refresh now checks the shared cache first, and calls the Evaluation API only when no other isolate in the data center has stored a fresh copy. Isolates also spread their refreshes over the last 10% of `ttlSeconds` instead of all expiring together. A low `ttlSeconds` now costs fewer requests. With a custom `store`, `get` is now also called on each background refresh.
- When the config hasn't changed, a refresh gets a short "not modified" answer instead of downloading it again. `StoredConfig` has a new optional `etag`. A custom `store` should save and return it with the rest, and one that doesn't keeps working with full downloads.

## 2.21.0 — 2026-12-29

### Changed

- Republished in lockstep with `@featureflip/browser` 2.21.0. This package has no source changes of its own. Recorded here because the npm release tag publishes all five JavaScript packages at a single version.

## 2.20.2 — 2026-12-22

### Changed

- Republished in lockstep with `@featureflip/js` 2.20.2. This package has no source changes of its own. Recorded here because the npm release tag publishes all five JavaScript packages at a single version.

## 2.20.1 — 2026-12-02

### Changed

- Republished in lockstep with `@featureflip/node` 2.20.1. This package has no source changes of its own. Recorded here because the npm release tag publishes all five JavaScript packages at a single version.

## 2.20.0 — 2026-11-18

### Changed

- Republished in lockstep with `@featureflip/node` 2.20.0. This package has no source changes of its own. Recorded here because the npm release tag publishes all five JavaScript packages at a single version.

## 2.19.2 — 2026-11-16

### Security

- The SDK key is now redacted from every log line the SDK emits, including error messages from the `fetch` implementation you supply. A `fetch` whose error quoted the `Authorization` header could previously put the key in your logs. (#5167)

## 2.19.1 — 2026-11-09

### Changed

- Republished in lockstep with `@featureflip/browser` 2.19.1. This package has no source changes of its own. Recorded here because the npm release tag publishes all five JavaScript packages at a single version.

## 2.19.0 — 2026-11-07

### Changed

- Republished in lockstep with `@featureflip/node` 2.19.0. This package has no source changes of its own. Recorded here because the npm release tag publishes all five JavaScript packages at a single version.

## 2.18.0 — 2026-10-30

### Fixed

- A rollout whose Bucket by value is an array, a plain object, a `Map` or a `Set` (empty or not) can't be bucketed, so the rule is skipped like one with no value, as in the evaluation engine and every other SDK. (#4572)
- The local evaluator now resolves the built-in user identifier like the evaluation engine: `user_id` when present and non-null, otherwise `userId`. A context carrying both spellings no longer reads `userId` ahead of `user_id`, and a `null` `user_id` falls through to `userId`. An empty string is a value. The default Bucket by is now `user_id`. (#4518)

## 2.17.2 — 2026-10-27

### Changed

- Republished in lockstep with `@featureflip/browser` 2.17.2. This package has no source changes of its own. Recorded here because the npm release tag publishes all five JavaScript packages at a single version. (#4358)

## 2.17.1 — 2026-10-27

### Changed

- The type declarations now ship as one rolled-up `.d.ts` per entry point instead of a file per source module. The exported types are unchanged. The package no longer ships declarations for the parts of the shared core that nothing in its API reaches. (#4346)

## 2.17.0 — 2026-10-27

### Added

- Reading a flag key that the loaded configuration doesn't contain now logs a warning naming the key, once per key per isolate, so a typo in a key shows up in the Worker's logs. A snapshot with no configuration loaded stays silent. (#4210)

### Fixed

- A `flush()` that joined an events POST already in flight could wait until some later flush gave up on that POST, which for a handler with no `ctx` meant until other traffic arrived. It now waits until the POST is 30 seconds old at most, then abandons it and requeues its events. (#4210)
- A cached config entry whose `x-featureflip-fetched-at` header is empty, zero, negative, fractional or in the future is now ignored. An empty header used to read as 0, and a future time made the entry look fresh until the cache evicted it. (#4210)

## 2.16.0 — 2026-10-26

### Added

- Evaluation events now carry the reason for the read (`rule-match`, `fallthrough`, `flag-disabled`, `prerequisite-failed`, `error` or `flag-not-found`) and, on a rule match, the matched rule's id as `ruleId`. The flag Analytics tab uses them to show which part of the targeting served the traffic; events from older SDK versions count as an unknown source. `EvaluationDetail` is unchanged. (#4268)

## 2.15.0 — 2026-10-22

### Changed

- A percentage rollout that can't bucket the context (no `user_id`, or no value for its bucket-by attribute) now skips the rule and evaluation continues with the next rule or the fallthrough. Previously the SDK served the rollout's first variation, which is the variation being rolled out. A warning is logged once per flag and rule. (#4236)
- Malformed variation references now evaluate to reason `Error` the way the Evaluation API does. A rule or fallthrough that serves a key the flag doesn't define (the detail already reported `Error` and the default) no longer reports the rule id, and a served empty-string key with no empty-string variation is now an `Error` too. A flag whose prerequisite serves an undefined variation, or whose own off variation is undefined, now reports `Error` (still serving its off variation) instead of `PrerequisiteFailed` or `FlagDisabled`. (#4236)
- Decimal numbers used as a rollout bucket value now hash in one canonical spelling shared with the Evaluation API (for example `1.0` hashes as `1`), so the same context gets the same variant in every SDK. Integer values are unchanged. A context whose user id is a non-integer number may get a different variant. (#4236)

## 2.14.1 — 2026-10-21

### Changed

- Republished in lockstep with `@featureflip/js` 2.14.1, and the first `@featureflip/edge` release published from CI through npm trusted publishing. 2.14.0 was published by hand, because a package's first publish cannot use trusted publishing. This package has no source changes of its own. Recorded here because the npm release tag publishes all five JavaScript packages at a single version. (#1372)

## 2.14.0 — 2026-10-21

### Added

- Initial release of `@featureflip/edge`, a Cloudflare Workers SDK that evaluates flags locally at the edge. `createEdgeClient` keeps a cached copy of the `GET /v1/sdk/flags` config, serves it while a background refresh runs, and exposes the same typed accessors as the JavaScript SDK (`boolVariation`, `stringVariation`, `numberVariation`, `jsonVariation`, `variationDetail`) plus `bootstrapValues` for seeding `@featureflip/browser`. Evaluation events are queued and sent with `waitUntil`. (#1372)
