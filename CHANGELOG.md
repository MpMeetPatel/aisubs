# Changelog

## 0.5.1 - 2026-12-20

- ChatGPT plans read as Codex names them in `/status` instead of the raw token value: `plus` is
  "Plus", `prolite` "Pro 100", `pro` "Pro 200", `promax` "Pro 500", `team` "Business" and
  `business` "Enterprise". This applies to `account.plan` at sign-in and refresh (a plan saved
  raw is renamed then too) and to `plan` in usage. Unknown values are title-cased as before.

- GitHub Copilot plans follow VS Code's rules exactly: the free and student SKUs, then
  `copilot_plan` (`individual` Pro, `individual_pro` Pro+, `individual_max` Max, `business`,
  `enterprise`, `individual_edu` Student). The SKU is no longer searched for words like "max" or
  "plus", which could name the wrong plan; an account with no `copilot_plan` reports none.

## 0.5.0 - 2026-11-30

- ChatGPT usage resets can be used, not only counted: `account.useResetCredit({ creditId,
requestId })` (and `SubscriptionAuth.useResetCredit`) sends the request Codex sends and
  answers `{ outcome, windowsReset }`, where only `reset` spends the credit. Reuse a
  `requestId` for retries of one action so a lost reply never spends a second reset. Listed
  credits now carry `title`, `description` and `resetType`, and `ProviderSummary` reports
  `supportsResetCredits`. The next `getUsage()` after a use reads the provider again.

- A refresh claim left by a process that stopped mid-refresh no longer blocks the account for
  good ("Refresh outcome is uncertain… sign in again" on every request): a claim older than the
  refresh timeout plus a margin is taken over. `claimRefresh` takes an optional `staleAfterMs`.

- ChatGPT lists one `chatgpt-images` model on accounts whose plan includes image generation,
  checked with an empty images request (403 without access, 400 with it; nothing is generated).
  ChatGPT picks the image model itself. Image models scraped from OpenAI's API docs are gone:
  the subscription backend never served them by those names.

- ChatGPT image responses report the daily image quota as `images:` meters ("Images / 1-day
  limit") instead of overwriting the chat limits that share their headers.
  `ProviderAdapter.usageFromResponse` now also receives the request. Rate-limit windows of zero
  minutes are skipped.

- Sign-out no longer leaves token copies in the SQLite operation journal. Upgrades scrub
  existing journal copies; repeated operations read current credentials without restoring a
  signed-out account.

- The SQLite stores keep a version for their `aisubs_*` tables in `aisubs_meta` (never
  `PRAGMA user_version`, which a host sharing the connection owns) and upgrade them through
  append-only steps in one `BEGIN IMMEDIATE` transaction. Existing tables count as version 1
  and keep their rows. Tables saved by a newer aisubs are refused with `NewerTablesError`
  (exported from `aisubs/node`) and left untouched.

## 0.4.1 - 2026-10-06

- Add `SubscriptionAuth.onUsage(listener)`: usage that provider responses report about
  themselves, with no extra request. ChatGPT reads its `x-codex-*` rate-limit headers and
  GitHub Copilot its `x-quota-snapshot-*` headers; the cached usage snapshot follows along.
- Add the `usageFromResponse` adapter hook, plus `parseChatGptUsageHeaders`,
  `parseCopilotUsageHeaders` and `mergeObservedUsage`.
- `getUsage` (and `SubscriptionAccount.getUsage`) take `force` to bypass the usage cache.

## 0.4.0 - 2026-10-06

- Breaking: removed the Claude subscription provider, the `aisubs/providers/claude`
  entrypoint, and `"claude"` from `ProviderId`. Anthropic Messages translation
  stays available for providers that serve Claude models over `/messages`
  (for example GitHub Copilot).
- Stored credentials left over from the removed provider are ignored and do not
  affect other providers.

## 0.3.10 - 2026-09-22

- Cache the resolved OpenCode compatibility version for one hour and deduplicate
  concurrent lookups.
- Keep using the last successful version when an hourly GitHub refresh fails,
  while rate-limiting initial lookup failures too.

## 0.3.9 - 2026-09-22

- Resolve the current OpenCode release for every authorized request instead of
  caching or falling back to a stale compatibility version.
- Rebuild AISubs before Core Loop release bundling so packaged consumers receive
  the current provider authorization logic.

## 0.3.8 - 2026-09-19

- Breaking: `createSubscriptionAuth` now requires an explicit credential store.
- Breaking: provider factories use the `aisubs/providers/*` entrypoints so the core `aisubs` import stays runtime-portable.
- Add `aisubs/node` SQLite credential and API-key stores with shared-connection support and cross-process refresh ownership.
- Persist standalone AISubs records in `~/.aisubs/aisubs.db` without retaining the legacy file-store implementation.

## 0.3.7 - 2026-09-16

- Improve provider compatibility, proxy handling, and request normalization.
- Harden dashboard account flows, modal interactions, and stale-load handling.
- Add regression coverage for compatibility, proxy headers, authentication, and
  dashboard behavior.

## 0.3.6 - 2026-09-15

- Preserve provider cache controls and cache usage across OpenAI-compatible,
  Anthropic, Responses, and subscription transports.
- Keep ChatGPT cache routing state scoped to account, session, and turn.
- Normalize cache reads/writes and reasoning usage without losing native fields.

## 0.3.5 - 2026-09-14

- Move ChatGPT Responses instructions into the developer input prefix so
  stable subscription prompts participate in prompt caching.

## 0.3.4 - 2026-09-13

- Refresh account model catalogs on demand and update ChatGPT compatibility so
  newly available subscription models appear without stale cached listings.
- Preserve prompt-cache routing and cache read/write usage when translating
  between OpenAI, Anthropic, and Responses-compatible protocols.

## 0.3.3 - 2026-09-02

- Show remaining usage percentages in account meter values and progress bars,
  clamping exhausted meters to 0% remaining.

## 0.3.2 - 2026-08-31

- Normalize ChatGPT Responses requests by removing unsupported explicit
  prompt-cache controls while preserving prompt-cache routing.
- Apply provider request normalization before authorization for direct and
  proxied requests.

## 0.3.1 - 2026-08-20

- Add dashboard-managed Codex Desktop integration with callable model discovery,
  `provider/model` routing, and an option to restore the official Codex provider.
- Harden concurrent token refresh, reauthentication account selection, credential
  file validation, Realtime startup, and development-server shutdown behavior.
- Fix stale dashboard data, failed-action feedback, provider-specific examples,
  Codex configuration errors, model deduplication, and protocol compatibility
  edge cases.
- Remove redundant tests and unsafe internal type erasure while retaining focused
  regression coverage for the corrected behavior.

## 0.3.0 - 2026-08-16

- Add a universal OpenAI-compatible Chat Completions surface with translation
  to supported native Responses, Anthropic Messages, and Google
  `generateContent` endpoints.
- Add native OpenAI Realtime WebSocket tunnelling and account-scoped model
  discovery with capability metadata.
- Add Claude, OpenCode Go, and OpenCode Zen to the dashboard and examples;
  improve provider model metadata and usage reporting.
- Document desktop-client and SDK setup, local-key handling, compatibility
  behavior, and cross-protocol streaming limits.

## 0.2.0 - 2026-08-15

- Previous release.
