import test from "node:test";
import assert from "node:assert/strict";
import {
  getLastValidRedirectUrl,
  getNavigationTimeout,
  getSlowUrlRetryTimeout,
  isChangedResolutionUrl,
  isRetryableNavigationError,
} from "../src/resolver.js";
import { userListScope } from "../src/models/userModel.js";
import { isMeaningfulFinalUrl } from "../src/models/resolutionStatsModel.js";
import { parseScheduledJobFile } from "../src/scheduler/scheduledFileParser.js";
import xlsx from "xlsx";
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

test("a resolution destination must be valid HTTP(S) and differ from its source", () => {
  assert.equal(isChangedResolutionUrl("https://example.test", "https://EXAMPLE.test:443/"), false);
  assert.equal(isChangedResolutionUrl("https://example.test/a#one", "https://example.test/a#two"), false);
  assert.equal(isChangedResolutionUrl("https://example.test", "https://destination.test/"), true);
  assert.equal(isMeaningfulFinalUrl("https://example.test", "chrome-error://chromewebdata/"), false);
  assert.equal(isMeaningfulFinalUrl("https://example.test", "https://example.test/"), false);
  assert.equal(getLastValidRedirectUrl(["https://example.test/", "chrome-error://chromewebdata/"], "https://example.test"), null);
  assert.equal(getLastValidRedirectUrl(["https://example.test/", "https://destination.test/end"], "https://example.test"), "https://destination.test/end");
});

test("scheduled CSV parsing keeps URL order, skips blank URL rows, and indexes duplicate URLs separately", async () => {
  const rows = await parseScheduledJobFile({
    mime_type: "text/csv",
    file_content: Buffer.from("URL,Notes\nhttps://first.test/,one\n\nhttps://first.test/,two\n ,blank\nhttps://last.test/,three\n"),
  });
  assert.deepEqual(rows.map(({ url, notes, rowIndex }) => [url, notes, rowIndex]), [
    ["https://first.test/", "one", 0],
    ["https://first.test/", "two", 1],
    ["https://last.test/", "three", 2],
  ]);
});

test("scheduled XLSX parsing preserves the first worksheet URL sequence", async () => {
  const workbook = xlsx.utils.book_new();
  const worksheet = xlsx.utils.aoa_to_sheet([
    ["Campaign URL", "Tags"],
    ["https://first.test/", "a"],
    ["", "blank"],
    ["https://second.test/", "b"],
  ]);
  xlsx.utils.book_append_sheet(workbook, worksheet, "URLs");
  const rows = await parseScheduledJobFile({
    mime_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    file_content: xlsx.write(workbook, { type: "buffer", bookType: "xlsx" }),
  });
  assert.deepEqual(rows.map(({ url, rowIndex }) => [url, rowIndex]), [
    ["https://first.test/", 0],
    ["https://second.test/", 1],
  ]);
});
