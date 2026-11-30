import test from "node:test";
import assert from "node:assert/strict";
import {
  getLastValidRedirectUrl,
  getNavigationTimeout,
  getSlowUrlRetryTimeout,
  isRetryableNavigationError,
} from "../src/resolver.js";
import { userListScope } from "../src/models/userModel.js";
import {
  getMonthlyWipeTables,
  isScheduledJobRetained,
} from "../src/scheduler/monthlyWipePolicy.js";

test("redirect fallback picks the last valid HTTP(S) URL, not an internal URL", () => {
  assert.equal(
    getLastValidRedirectUrl([
      "https://start.example/path",
      "https://redirect.example/final",
      "chrome-error://chromewebdata/",
    ]),
    "https://redirect.example/final",
  );
  assert.equal(
    getLastValidRedirectUrl(["about:blank", "chrome-error://chromewebdata/"]),
    null,
  );
  assert.equal(
    getLastValidRedirectUrl([
      "https://one.example/",
      "mailto:user@example.com",
    ]),
    "https://one.example/",
  );
});

test("navigation retry is limited to timeouts and selected transient connection failures", () => {
  assert.equal(
    isRetryableNavigationError(
      new Error("Navigation timeout of 45000 ms exceeded"),
    ),
    true,
  );
  assert.equal(
    isRetryableNavigationError(new Error("net::ERR_CONNECTION_RESET")),
    true,
  );
  assert.equal(
    isRetryableNavigationError(new Error("net::ERR_NAME_NOT_RESOLVED")),
    false,
  );
});

test("navigation defaults to a 45-second first attempt and 90-second retry", () => {
  const oldNavigation = process.env.NAVIGATION_TIMEOUT;
  const oldRetry = process.env.SLOW_URL_RETRY_TIMEOUT;
  delete process.env.NAVIGATION_TIMEOUT;
  delete process.env.SLOW_URL_RETRY_TIMEOUT;
  try {
    assert.equal(getNavigationTimeout(), 45000);
    assert.equal(getSlowUrlRetryTimeout(45000), 90000);
  } finally {
    if (oldNavigation === undefined) delete process.env.NAVIGATION_TIMEOUT;
    else process.env.NAVIGATION_TIMEOUT = oldNavigation;
    if (oldRetry === undefined) delete process.env.SLOW_URL_RETRY_TIMEOUT;
    else process.env.SLOW_URL_RETRY_TIMEOUT = oldRetry;
  }
});

test("Admin user-list scope is global and regular-user scope is self-only", () => {
  assert.equal(userListScope("Admin", 3), null);
  assert.equal(userListScope("Subscriber", 3), 3);
  assert.equal(userListScope("Coordinator", 7), 7);
});

test("monthly wipe excludes users while including every other database table", () => {
  assert.deepEqual(
    getMonthlyWipeTables([
      "users",
      "scheduled_jobs",
      "sessions",
      "new_feature_table",
    ]),
    ["scheduled_jobs", "sessions", "new_feature_table"],
  );
});

test("monthly wipe retains next-month boundary and active scheduled jobs", () => {
  const cutoff = "2026-12-01T00:00:00.000Z";
  assert.equal(
    isScheduledJobRetained("2026-12-01T00:00:00.000Z", "completed", cutoff),
    true,
  );
  assert.equal(
    isScheduledJobRetained("2026-12-01T00:00:01.000Z", "failed", cutoff),
    true,
  );
  assert.equal(
    isScheduledJobRetained("2026-11-30T23:59:59.000Z", "pending", cutoff),
    true,
  );
  assert.equal(
    isScheduledJobRetained("2026-11-30T23:59:59.000Z", "processing", cutoff),
    true,
  );
  assert.equal(
    isScheduledJobRetained("2026-11-30T23:59:59.000Z", "paused", cutoff),
    true,
  );
  assert.equal(
    isScheduledJobRetained("2026-11-30T23:59:59.000Z", "completed", cutoff),
    false,
  );
});