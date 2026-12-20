import { describe, expect, test } from "vitest";
import {
  chatGptPlanName,
  copilotPlanName,
  mergeObservedUsage,
  parseChatGptUsage,
  parseChatGptUsageHeaders,
  parseCopilotUsage,
  parseCopilotUsageHeaders,
  parseGrokUsage,
} from "./usage.js";

describe("normalized provider usage", () => {
  test("normalizes ChatGPT rate-limit windows and reset credits", () => {
    expect(
      parseChatGptUsage(
        {
          plan_type: "plus",
          rate_limit: {
            primary_window: {
              used_percent: 25,
              limit_window_seconds: 18_000,
              reset_after_seconds: 60,
            },
          },
          rate_limit_reset_credits: { available_count: 2 },
        },
        {
          available_count: 2,
          credits: [
            {
              id: "reset-1",
              status: "available",
              granted_at: "2026-08-01T00:00:00Z",
              expires_at: "2026-09-01T00:00:00Z",
            },
          ],
        },
      ),
    ).toMatchObject({
      plan: "Plus",
      meters: [
        { id: "primary", unit: "percent", percentUsed: 25 },
        { id: "reset-credits", unit: "credits", remaining: 2 },
      ],
      resetCredits: {
        availableCount: 2,
        credits: [
          {
            id: "reset-1",
            status: "available",
            grantedAt: Date.parse("2026-08-01T00:00:00Z"),
            expiresAt: Date.parse("2026-09-01T00:00:00Z"),
          },
        ],
      },
    });
  });

  test("normalizes Copilot entitlement and remaining quota", () => {
    expect(
      parseCopilotUsage({
        login: "octocat",
        copilot_plan: "business",
        quota_reset_date: "2026-09-01T00:00:00Z",
        quota_snapshots: {
          premium_interactions: { entitlement: 300, remaining: 240 },
          completions: { unlimited: true },
        },
      }),
    ).toMatchObject({
      plan: "Business",
      account: { id: "octocat", label: "octocat", plan: "Business" },
      meters: [
        { id: "premium_interactions", used: 60, limit: 300, remaining: 240, percentUsed: 20 },
        { id: "completions", unlimited: true },
      ],
    });
  });

  test("distinguishes unavailable Copilot quotas and uses provider credit usage", () => {
    expect(
      parseCopilotUsage({
        login: "octocat",
        copilot_plan: "individual",
        access_type_sku: "free_limited_copilot",
        token_based_billing: true,
        quota_reset_date_utc: "2026-09-01T00:00:00Z",
        quota_snapshots: {
          chat: {
            entitlement: 200,
            quota_remaining: 198.7,
            credits_used: 1,
            percent_remaining: 99.3,
            has_quota: true,
          },
          premium_interactions: {
            entitlement: 0,
            remaining: 0,
            percent_remaining: 0,
            has_quota: false,
          },
        },
      }),
    ).toMatchObject({
      plan: "Free",
      meters: [
        { id: "chat", used: 1, limit: 200, remaining: 198.7, percentUsed: 0.7 },
        { id: "premium_interactions", included: false },
      ],
      facts: [{ label: "Usage accounting", value: "AI credits" }],
    });
  });

  test("names ChatGPT plans as Codex does, leaving already-named plans unchanged", () => {
    expect(
      ["prolite", "pro", "promax", "team", "business", "Business", "Pro 200", "new_plan"].map(
        chatGptPlanName,
      ),
    ).toEqual([
      "Pro 100",
      "Pro 200",
      "Pro 500",
      "Business",
      "Enterprise",
      "Business",
      "Pro 200",
      "New Plan",
    ]);
  });

  test("names Copilot plans by copilot_plan, not by guessing from the SKU", () => {
    expect(
      [
        { access_type_sku: "plus_monthly_subscriber_quota", copilot_plan: "individual_pro" },
        { access_type_sku: "max_monthly_subscriber_quota", copilot_plan: "individual_max" },
        { access_type_sku: "free_educational_quota", copilot_plan: "individual" },
        { access_type_sku: "copilot_enterprise_seat_quota", copilot_plan: "business" },
        { access_type_sku: "monthly_subscriber_quota" },
      ].map(copilotPlanName),
    ).toEqual(["Pro+", "Max", "Student", "Business", undefined]);
  });

  test("normalizes the legacy Copilot free quota shape", () => {
    expect(
      parseCopilotUsage({
        access_type_sku: "free_limited_copilot",
        limited_user_reset_date: "2026-09-01",
        limited_user_quotas: { chat: 450, completions: 3800 },
        monthly_quotas: { chat: 500, completions: 4000 },
      }),
    ).toMatchObject({
      plan: "Free",
      meters: [
        { id: "chat", used: 50, limit: 500, remaining: 450, percentUsed: 10 },
        { id: "completions", used: 200, limit: 4000, remaining: 3800, percentUsed: 5 },
      ],
    });
  });

  test("normalizes Grok percentage, product, and currency meters", () => {
    expect(
      parseGrokUsage(
        {
          onDemandEnabled: false,
          config: {
            currentPeriod: { type: "WEEKLY", end: "2026-09-01T00:00:00Z" },
            creditUsagePercent: 40,
            productUsage: [{ product: "GROK_CODE", usagePercent: 30 }],
            onDemandCap: { val: 20 },
            onDemandUsed: { val: 5 },
          },
        },
        {
          userId: "user-1",
          firstName: "Ada",
          lastName: "Lovelace",
          subscriptionTier: "SUPER_GROK",
          hasGrokCodeAccess: true,
          teamName: "Research",
          codingDataRetentionOptOut: true,
        },
      ),
    ).toMatchObject({
      plan: "SuperGrok",
      meters: [
        { id: "period", percentUsed: 40 },
        { id: "grok_code", percentUsed: 30 },
        { id: "extra-usage", unit: "currency", used: 0.05, limit: 0.2, remaining: 0.15 },
      ],
      facts: [
        { label: "Grok Build access", value: "Included" },
        { label: "Team", value: "Research" },
        { label: "Coding data training", value: "Opted out" },
        { label: "Extra usage", value: "Not enabled" },
      ],
      account: { id: "user-1", label: "Ada Lovelace", plan: "SuperGrok" },
    });
  });

  test("uses Grok's live display tier and treats an omitted tier as Free", () => {
    expect(
      parseGrokUsage(
        { config: {} },
        { userId: "free-user", hasGrokCodeAccess: true },
        { subscription_tier_display: "Free", allow_access: true },
      ),
    ).toMatchObject({
      plan: "Free",
      account: { id: "free-user", plan: "Free" },
      facts: [{ label: "Grok Build access", value: "Included" }],
      note: "xAI provides only the reset time for this account, not current usage or remaining allowance. Access may stop before the reset if the included allowance is exhausted.",
    });

    expect(
      parseGrokUsage(
        { subscriptionTier: "XPremium", config: {} },
        { subscriptionTier: "XPremiumPlus" },
        { subscription_tier_display: "Free" },
      ),
    ).toMatchObject({
      plan: "X Premium+",
      note: "xAI provides only the reset time for this account, not current usage or remaining allowance. Access may stop before the reset if the included allowance is exhausted.",
    });

    expect(
      parseGrokUsage(
        { subscriptionTier: "SuperGrokPro", config: {} },
        { userId: "free-user" },
        { subscription_tier_display: "SuperGrok Heavy" },
      ),
    ).toMatchObject({ plan: "Free" });
  });
});

describe("usage reported by responses", () => {
  test("reads ChatGPT's rate-limit headers with the usage endpoint's meter ids", () => {
    expect(
      parseChatGptUsageHeaders(
        new Headers({
          "x-codex-primary-used-percent": "12.5",
          "x-codex-primary-window-minutes": "300",
          "x-codex-primary-reset-at": "1790000000",
          "x-codex-secondary-used-percent": "40",
          "x-codex-secondary-window-minutes": "10080",
          "x-codex-other-primary-used-percent": "3",
          "x-codex-other-limit-name": "GPT-5 Spark",
        }),
      ),
    ).toEqual({
      meters: [
        {
          id: "codex_other:primary",
          label: "GPT-5 Spark / Limit",
          unit: "percent",
          percentUsed: 3,
          resetAt: undefined,
        },
        {
          id: "primary",
          label: "5-hour limit",
          unit: "percent",
          percentUsed: 12.5,
          resetAt: 1_790_000_000_000,
        },
        { id: "secondary", label: "Weekly", unit: "percent", percentUsed: 40, resetAt: undefined },
      ],
    });
    expect(
      parseChatGptUsageHeaders(new Headers({ "content-type": "text/event-stream" })),
    ).toBeNull();
  });

  test("reads Copilot's quota snapshot headers like VS Code does", () => {
    const usage = parseCopilotUsageHeaders(
      new Headers({
        "x-quota-snapshot-premium_interactions":
          "ent=300&ov=0.0&ovPerm=false&rem=75&rst=2026-11-01T00%3A00%3A00Z",
        "x-quota-snapshot-chat": "ent=-1&rem=100",
      }),
    );
    // Headers come back sorted by name.
    expect(usage?.meters).toEqual([
      {
        id: "chat",
        label: "Chat credits",
        unit: "requests",
        included: true,
        unlimited: true,
        resetAt: undefined,
      },
      {
        id: "premium_interactions",
        label: "Premium requests",
        unit: "requests",
        used: 75,
        limit: 300,
        remaining: 225,
        percentUsed: 25,
        included: true,
        resetAt: Date.parse("2026-11-01T00:00:00Z"),
      },
    ]);
  });

  test("a reading updates only the meters a usage read listed, keeping their labels", () => {
    const base = {
      plan: "Plus",
      meters: [
        { id: "primary", label: "5-hour limit", unit: "percent", percentUsed: 10 },
        { id: "reset-credits", label: "Reset credits", unit: "credits", remaining: 1 },
      ],
    };
    expect(
      mergeObservedUsage(base, {
        meters: [
          { id: "primary", label: "Limit", unit: "percent", percentUsed: 30, resetAt: 5 },
          { id: "unknown", label: "Other", unit: "percent", percentUsed: 1 },
        ],
      }),
    ).toEqual({
      plan: "Plus",
      meters: [
        {
          id: "primary",
          label: "5-hour limit",
          unit: "percent",
          percentUsed: 30,
          resetAt: 5,
          window: undefined,
        },
        { id: "reset-credits", label: "Reset credits", unit: "credits", remaining: 1 },
      ],
    });
  });
});
