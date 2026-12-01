import { config as dotenv } from "dotenv";
dotenv();

import express from "express";
import {
  resolveWithBrowserAPI,
  getBrowserWss,
  getRegionZoneMap,
} from "./src/resolver.js";
import path from "path";
import { fileURLToPath } from "url";
import cors from "cors";
import helmet, { referrerPolicy } from "helmet";
import rateLimit from "express-rate-limit";
import os from "os";
import https from "https";
import session from "express-session";
import MySQLStoreFactory from "express-mysql-session";
import bcrypt from "bcrypt";
import { getDbPool, ensureSchema, handlePoolError } from "./src/db.js";
import {
  createUser,
  findUserByUsernameOrEmail,
  getUserById,
  listUsers,
  updateUser,
  deleteUserById,
  countUsers,
  approveUser,
  userListScope,
} from "./src/models/userModel.js";
import {
  logActivity,
  listActivitiesForUserOrAll,
} from "./src/models/activityModel.js";
import {
  createScheduledJob,
  listScheduledJobs,
  getScheduledResults,
  updateScheduledResult,
  deleteScheduledResult,
  deleteAllScheduledResults,
  deleteScheduledJob,
  getPendingJobs,
  updateJobStatus,
  updateJobTotalUrls,
  createScheduledResult,
  claimScheduledJob,
  getJobControl,
  getJobProgress,
  touchJobHeartbeat,
  pauseJobIfRequested,
  cancelJobIfRequested,
  finishJobIfUncontrolled,
  requestJobControl,
  updateScheduledTime,
  getScheduledJobExportData,
  getScheduledJobFilesForLegacyResults,
} from "./src/scheduler/scheduleModel.js";
import { parseScheduledJobFile } from "./src/scheduler/scheduledFileParser.js";
import {
  updateResolutionStats,
  resetResolutionStats,
  recordResolutionAttempt,
  getResolutionAnalytics,
  getResolutionTimingRows,
  isUsableFinalUrl,
  isMeaningfulFinalUrl,
} from "./src/models/resolutionStatsModel.js";
import {
  createCampaignImport,
  listCampaignImports,
  getCampaignImport,
  claimCampaignImport,
  getPendingCampaignImportItems,
  getCampaignImportStatus,
  setCampaignImportItemStatus,
  updateCampaignImportItem,
  completeCampaignImport,
  requeueCampaignImport,
  controlCampaignImport,
  deleteCampaignImport,
} from "./src/models/campaignImportModel.js";
import multer from "multer";
import puppeteer from "puppeteer-core";

dotenv();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

const PORT = process.env.PORT || 8080;

// Serve static frontend (MUST BE FIRST!)
app.use(express.static(path.join(__dirname, "public")));

// Trust first proxy (required before session when using secure cookies behind a proxy)
app.set("trust proxy", 1);

//Reset Resolution Stat data in every 24hours
async function resetStats() {
  try {
    await resetResolutionStats();
    console.log("📊 Resolution stats have been reset");
  } catch (error) {
    console.error("Error resetting resolution stats:", error);
  }
}
// Time of day to reset (24-hour format)
const RESET_HOUR = 0; // 5:30 AM - IST
const RESET_MINUTE = 0;
const RESET_SECOND = 0;

// Calculate the delay until the next reset time
function getDelayUntilNextReset() {
  const now = new Date();
  const nextReset = new Date();
  nextReset.setHours(RESET_HOUR, RESET_MINUTE, RESET_SECOND, 0);
  if (nextReset <= now) {
    // If the time today has already passed, schedule for tomorrow
    nextReset.setDate(nextReset.getDate() + 1);
  }
  return nextReset - now;
}

setTimeout(() => {
  // Run once at the specified time
  resetStats();

  // Then schedule it to run every 24 hours
  setInterval(resetStats, 24 * 60 * 60 * 1000);
}, getDelayUntilNextReset());

// Initialize DB schema and session store
await ensureSchema();

// Keep the database connection alive
setInterval(
  async () => {
    try {
      const pool = getDbPool();
      await pool.query("SELECT 1");
      // console.log('[DB] Keep-alive ping sent.');
    } catch (e) {
      console.error("[DB] Keep-alive ping failed:", e);
    }
  },
  10 * 60 * 1000,
); // every 10 minutes

const pool = getDbPool(); // Get the pool
const MySQLStore = MySQLStoreFactory(session);
const sessionStore = new MySQLStore(
  {
    clearExpired: true,
    checkExpirationInterval: 15 * 60 * 1000,
    expiration: 24 * 60 * 60 * 1000,
  },
  pool,
); // Pass the pool

// Session middleware
const isProduction = process.env.NODE_ENV === "production";

// Calculate maxAge for 8 hours in IST
const now = new Date();
const istOffset = 5.5 * 60 * 60 * 1000; // IST is UTC+5:30
const nowIST = new Date(now.getTime() + istOffset);
const expirationIST = new Date(nowIST.getTime() + 8 * 60 * 60 * 1000);
const maxAgeIST = expirationIST.getTime() - now.getTime();

// Session middleware
app.use(
  session({
    secret: process.env.SECRET_SESSION_KEY,
    resave: false,
    saveUninitialized: false,
    store: sessionStore,
    cookie: {
      maxAge: maxAgeIST,
      httpOnly: true,
      sameSite: "lax",
      secure: "auto",
    },
  }),
);

// Helpers: auth guards
function requireAuth(req, res, next) {
  if (req.session && req.session.user) return next();
  if (req.accepts("html")) return res.redirect("/login");
  return res.status(401).json({ error: "Unauthorized" });
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.session?.user) {
      return req.accepts("html")
        ? res.redirect("/login")
        : res.status(401).json({ error: "Unauthorized" });
    }
    if (!roles.includes(req.session.user.role)) {
      return res.status(403).json({ error: "Forbidden" });
    }
    next();
  };
}

// Public paths (no auth needed)
const publicPaths = new Set([
  "/login",
  "/signup",
  "/auth/error.html",
  "/auth/login.html",
  "/auth/register.html",
  "/api/auth/me",
  "/api/auth/register",
  "/favicon.ico",
  "/system-info",
  "/ping",
  "/puppeteer-status",
]);

// Allow bodies
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));

// Route protection before static: allow static assets via extension
const pageAccess = {
  Coordinator: [
    "/scheduler/schedule.html",
    "/scheduler/scheduled-results.html",
    "/dashboard.html",
    "/my-account/my-account.html",
  ],
  Subscriber: ["/index.html", "/my-account/my-account.html"],
  Analytics: [
    "/analytics/stats.html",
    "/resolution-stats/resolutions.html",
    "/time-stats/time-stats.html",
    "/my-account/my-account.html",
  ],
};

app.use((req, res, next) => {
  if (publicPaths.has(req.path)) return next();
  if (req.path.startsWith("/components/")) return next();
  if (/".*.(css|js|png|jpg|jpeg|gif|svg|ico|json|map)$/.test(req.path))
    return next();
  if (!req.session?.user) {
    return req.accepts("html")
      ? res.redirect("/login")
      : res.status(401).json({ error: "Unauthorized" });
  }

  if (req.method === "GET" && req.path.endsWith(".html")) {
    const userRole = req.session.user.role;

    if (userRole === "Admin") {
      return next();
    }

    const allowedPages = pageAccess[userRole];

    if (allowedPages && allowedPages.includes(req.path)) {
      return next();
    } else {
      const defaultPage = allowedPages ? allowedPages[0] : "/login";
      return res.redirect(defaultPage);
    }
  }
  next();
});

// Serve static frontend
app.use(express.static(path.join(__dirname, "public")));

// Auth pages
app.get("/login", (req, res) => {
  if (req.session?.user) return res.redirect("/index.html");
  res.sendFile(path.join(__dirname, "public", "auth", "login.html"));
});

app.get("/signup", (req, res) => {
  if (req.session?.user) return res.redirect("/index.html");
  res.sendFile(path.join(__dirname, "public", "auth", "register.html"));
});

// Enhanced middleware stack
app.use(
  helmet({
    contentSecurityPolicy: true, // Enable and customize as needed
    referrerPolicy: {
      policy: "no-referrer",
    },
  }),
); // Security headers

// Enable CORS
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(",").map((origin) => origin.trim())
  : null;

if (!allowedOrigins) {
  console.error(
    "[CORS] ERROR: ALLOWED_ORIGINS environment variable is not set.",
  );
  process.exit(1); // Or handle it another way, like disabling CORS
}
console.log("[CORS] Allowed origins:", allowedOrigins);

app.use(
  cors({
    origin: function (origin, callback) {
      // Allow requests with no origin (like mobile apps or curl)
      if (!origin) return callback(null, true);

      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      } else {
        console.warn("[CORS] Blocked origin:", origin);
        return callback(new Error("Not allowed by CORS"));
      }
    },
    credentials: true,
  }),
);

// Serve static frontend
app.use(express.static(path.join(__dirname, "public")));

// Rate limiting
const limiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  max: process.env.RATE_LIMIT || 100, // limit each IP to 100 requests per windowMs
  message: { error: "Too many requests, please try again later" },
  standardHeaders: true,
  legacyHeaders: false,
});
if (process.env.ENABLE_RATE_LIMIT !== "false") {
  console.log("[Rate Limiting] ENABLED");
  app.use("/resolve", limiter);
  app.use("/resolve-multiple", limiter);
} else {
  console.log("[Rate Limiting] DISABLED");
}

// BRIGHTDATA_API_USAGE_CONFIG
const API_KEY = process.env.BRIGHTDATA_API_KEY;
const ZONE = process.env.BRIGHTDATA_ZONE;

app.get("/time-stats", async (req, res) => {
  try {
    const { start, end } = req.query;
    res.json(await getResolutionTimingRows({ start, end }));
  } catch (err) {
    res
      .status(500)
      .json({ error: "Failed to load timing stats", details: err.message });
  }
});

// API route: /resolve?url=https://domain.com&region=ua - /resolve?url=https://domain.com&region=ua&uaType=desktop|mobile
app.get("/resolve", requireAuth, async (req, res) => {
  const { url: inputUrl, region = "US", uaType } = req.query;
  const normalizedRegion = String(region).toUpperCase();
  const normalizedUaType = uaType ? String(uaType).toLowerCase() : "random";

  if (typeof inputUrl !== "string" || !inputUrl.trim()) {
    return res.status(400).json({ error: "Missing URL parameter" });
  }

  try {
    const parsed = new URL(inputUrl);
    if (!["http:", "https:"].includes(parsed.protocol))
      throw new Error("Unsupported protocol");
  } catch {
    recordResolutionAttempt({
      requestId: globalThis.crypto?.randomUUID?.() || `${Date.now()}`,
      userId: req.session.user.id,
      originalUrl: String(inputUrl),
      region: normalizedRegion,
      status: "failed",
      failureReason: "Invalid URL format.",
    }).catch(() => {});
    return res.status(400).json({ error: "Invalid URL format" });
  }
  if (!getRegionZoneMap()[normalizedRegion]) {
    recordResolutionAttempt({
      requestId: globalThis.crypto?.randomUUID?.() || `${Date.now()}`,
      userId: req.session.user.id,
      originalUrl: inputUrl,
      region: normalizedRegion,
      status: "failed",
      failureReason: `No proxy is configured for region ${normalizedRegion}.`,
    }).catch(() => {});
    return res
      .status(400)
      .json({
        error: `No proxy is configured for region ${normalizedRegion}.`,
      });
  }
  if (!["desktop", "mobile", "random"].includes(normalizedUaType))
    return res
      .status(400)
      .json({ error: "uaType must be desktop, mobile, or random." });

  //console.log(`⌛ Requested new URL: ${inputUrl}`);
  // console.log(`🌐 Resolving URL for region [${region}]:`, inputUrl);
  //console.log(`🌐 Resolving URL for region [${region}] with uaType [${uaType}]:`, inputUrl);

  try {
    const startTime = Date.now();
    const result = await resolveWithBrowserAPI(
      inputUrl,
      normalizedRegion,
      normalizedUaType,
    );
    const endTime = Date.now();
    const timeTaken = endTime - startTime;

    let attempt;
    try {
      attempt = await recordResolutionAttempt({
        requestId: result.requestId || `${Date.now()}`,
        userId: req.session.user.id,
        originalUrl: inputUrl,
        finalUrl: result.finalUrl,
        redirectChain: result.redirectChain,
        region: normalizedRegion,
        status: result.error ? "failed" : "resolved",
        failureReason: result.error,
        durationMs: result.durationMs ?? timeTaken,
      });
    } catch (logError) {
      console.error(
        JSON.stringify({
          event: "resolution_attempt_persist_failed",
          requestId: result.requestId,
          timestamp: new Date().toISOString(),
          region: normalizedRegion,
          error: logError.message,
        }),
      );
    }

    if (
      result.error ||
      !isUsableFinalUrl(result.finalUrl) ||
      attempt?.status === "failed"
    ) {
      await updateResolutionStats({
        region: normalizedRegion,
        isSuccess: false,
      }).catch(() => {});

      return res.status(500).json({
        error: "❌ Resolution failed",
        details:
          result.error ||
          attempt?.failureReason ||
          "Final URL could not be resolved",
        originalUrl: inputUrl,
        finalUrl: isUsableFinalUrl(result.finalUrl) ? result.finalUrl : null,
        region: normalizedRegion,
        uaType: normalizedUaType,
        requestedRegion: normalizedRegion,
        actualRegion:
          String(result.ipData?.country_code || "").toUpperCase() || null,
        regionMatch: result.countryMatch ?? null,
        countryVerificationStatus:
          result.countryMatch === true
            ? "match"
            : result.countryMatch === false
              ? "mismatch"
              : "unavailable",
        countryVerificationError: result.verificationError || null,
        ipData: result.ipData || null,
        requestId: result.requestId,
        redirectChain: result.redirectChain || [],
      });
    }

    const { finalUrl, ipData } = result;

    if (isUsableFinalUrl(finalUrl)) {
      await updateResolutionStats({
        region: normalizedRegion,
        isSuccess: true,
      }).catch((error) =>
        console.warn(
          "[Resolution Stats] Could not update summary:",
          error.message,
        ),
      );
    } else {
      await updateResolutionStats({
        region: normalizedRegion,
        isSuccess: false,
      }).catch(() => {});

      // Return error response when finalUrl is not available
      return res.status(500).json({
        error: "❌ Resolution failed",
        details: "Final URL could not be resolved",
        originalUrl: inputUrl,
        region: normalizedRegion,
        uaType: normalizedUaType,
      });
    }

    if (finalUrl) {
      console.log(`→ Final URL   : ${finalUrl}`);
    } else {
      console.log(`⚠️ Final URL could not be resolved.`);
    }

    if (ipData?.ip) {
      console.log(
        `🌍 IP Info : ${ipData.ip} (${ipData.country || "Unknown Country"} - ${ipData.region || "Unknown Region"} - ${ipData.country_code || "Unknown country_code"})`,
      );
      console.log(
        `🔍 Region Match: ${ipData.country_code?.toUpperCase() === normalizedRegion ? "✅ REGION MATCHED" : "❌ REGION MISMATCH"} (requested=${normalizedRegion}, actual=${ipData.country_code?.toUpperCase() || "UNKNOWN"}, ip=${ipData.ip || "n/a"})`,
      );
    }

    const hasClickId = finalUrl
      ? finalUrl.includes("clickid=") || finalUrl.includes("clickId=")
      : false;

    const responsePayload = {
      originalUrl: inputUrl,
      finalUrl,
      redirectChain: result.redirectChain || [],
      requestId: result.requestId,
      durationMs: result.durationMs ?? timeTaken,
      region: normalizedRegion,
      requestedRegion: normalizedRegion,
      actualRegion: String(ipData?.country_code || "").toUpperCase() || null,
      regionMatch: result.countryMatch ?? null,
      countryVerificationStatus:
        result.countryMatch === true
          ? "match"
          : result.countryMatch === false
            ? "mismatch"
            : "unavailable",
      countryVerificationError:
        result.verificationError || ipData?.error || null,
      method: "browser-api",
      hasClickId,
      hasClickRef: finalUrl?.includes("clickref="),
      hasUtmSource: finalUrl?.includes("utm_source="),
      hasImRef: finalUrl?.includes("im_ref="),
      hasMtkSource: finalUrl?.includes("mkt_source="),
      hasTduId: finalUrl?.includes("tduid="),
      hasPublisherId: finalUrl?.includes("publisherId="),
      ipData, // Region detection info
      uaType: normalizedUaType,
    };

    const single_url_loaded = `URL Loaded ${inputUrl}`;
    try {
      await logActivity(
        req.session.user.id,
        "RESOLVE_URL",
        `${single_url_loaded}`,
      );
    } catch {}

    return res.json(responsePayload);
  } catch (err) {
    try {
      await logActivity(
        req.session.user.id,
        "FAILED",
        `URL Resolution Failed ${inputUrl}`,
      );
    } catch {}
    await updateResolutionStats({
      region: normalizedRegion,
      isSuccess: false,
    }).catch(() => {});

    console.error(`❌ Resolution failed:`, err.stack || err.message);
    return res
      .status(500)
      .json({
        error: "❌ Resolution failed",
        details: err.stack || err.message,
      });
  }
});

//Allow users to request resolution across multiple regions at once, getting all the resolved URLs at the same time.
// Endpoint to access this - /resolve-multiple?url=https://domain.com&regions=us,ca,ae - https://domain.com&regions=us,ca,ae&uaType=desktop|mobile
app.get("/resolve-multiple", requireAuth, async (req, res) => {
  const { url: inputUrl, regions, uaType } = req.query;
  const normalizedUaType = uaType ? String(uaType).toLowerCase() : "random";

  if (
    typeof inputUrl !== "string" ||
    !inputUrl.trim() ||
    typeof regions !== "string" ||
    !regions.trim()
  ) {
    return res.status(400).json({ error: "Missing parameters" });
  }

  const regionList = [
    ...new Set(
      String(regions)
        .split(",")
        .map((region) => region.trim().toUpperCase())
        .filter(Boolean),
    ),
  ];
  if (!regionList.length || regionList.length > 10)
    return res
      .status(400)
      .json({ error: "Provide between 1 and 10 unique regions." });
  if (!["desktop", "mobile", "random"].includes(normalizedUaType))
    return res
      .status(400)
      .json({ error: "uaType must be desktop, mobile, or random." });
  let parsed;
  try {
    parsed = new URL(inputUrl);
  } catch {
    return res.status(400).json({ error: "Invalid URL format" });
  }
  if (!["http:", "https:"].includes(parsed.protocol))
    return res
      .status(400)
      .json({ error: "Only HTTP and HTTPS URLs are supported." });
  const results = await Promise.all(
    regionList.map((region) =>
      resolveWithBrowserAPI(inputUrl, region, normalizedUaType),
    ),
  );

  await Promise.all(
    results.map(async (result, i) => {
      const region = regionList[i];
      try {
        const attempt = await recordResolutionAttempt({
          requestId: result.requestId || `${Date.now()}-${i}`,
          userId: req.session.user.id,
          originalUrl: inputUrl,
          finalUrl: result.finalUrl,
          redirectChain: result.redirectChain,
          region,
          status: result.error ? "failed" : "resolved",
          failureReason: result.error,
          durationMs: result.durationMs,
        });
        await updateResolutionStats({
          region,
          isSuccess: attempt.status === "resolved",
        }).catch((error) =>
          console.warn(
            "[resolve-multiple] Summary update failed:",
            error.message,
          ),
        );
      } catch (error) {
        console.error(
          `[resolve-multiple] Could not persist region ${region} result:`,
          error.message,
        );
      }
    }),
  );

  try {
    await logActivity(req.session.user.id, "RESOLVE_MULTIPLE", {
      inputUrl,
      regions: regionList,
    });
  } catch {}
  res.json({
    originalUrl: inputUrl,
    results: results.map((result, index) => ({
      region: regionList[index],
      finalUrl: isUsableFinalUrl(result.finalUrl) ? result.finalUrl : null,
      redirectChain: result.redirectChain || [],
      status:
        !result.error && isUsableFinalUrl(result.finalUrl)
          ? "resolved"
          : "failed",
      error:
        result.error ||
        (!isUsableFinalUrl(result.finalUrl)
          ? "Invalid final destination"
          : null),
      requestId: result.requestId,
      durationMs: result.durationMs,
      ipData: result.ipData,
    })),
  });
});

// Enhanced BrightData API Usage Endpoint with Bandwidth Features /zone-usage - /zone-usage?from=YYYY-MM-DD&to=YYYY-MM-DD
app.get("/zone-usage", (req, res) => {
  const { from, to } = req.query;

  if (!from || !to) {
    return res.status(400).json({
      error:
        'Please provide both "from" and "to" query parameters in YYYY-MM-DD format.',
    });
  }

  const options = {
    hostname: "api.brightdata.com",
    path: `/zone/bw?zone=${ZONE}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    method: "GET",
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      Accept: "application/json",
    },
    rejectUnauthorized: false, // ignore SSL certificate issues
  };

  const apiReq = https.request(options, (apiRes) => {
    let data = "";

    apiRes.on("data", (chunk) => {
      data += chunk;
    });

    apiRes.on("end", () => {
      try {
        const json = JSON.parse(data);
        console.log("Raw API response:", json);

        const result = {};

        // Access the zone data (keeping original structure)
        const zoneData = json.c_a4a3b5b0.data?.[ZONE];
        const { reqs_browser_api, bw_browser_api, bw_sum } = zoneData || {};

        console.log("Zone data:", zoneData);

        if (reqs_browser_api && bw_browser_api) {
          // Create a list of dates between 'from' and 'to'
          const dates = getDatesBetween(from, to);

          // Match dates to request and bandwidth data
          dates.forEach((date, index) => {
            result[date] = {
              requests: reqs_browser_api[index] || 0,
              bandwidth: bw_browser_api[index] || 0, // in bytes
              bandwidthPerRequest: reqs_browser_api[index]
                ? bw_browser_api[index] / reqs_browser_api[index]
                : 0,
            };
          });
        }

        // Add summary statistics
        const summary = {
          totalBandwidth: bw_sum ? bw_sum[0] || 0 : 0, // Total bandwidth in bytes
          totalRequests: reqs_browser_api
            ? reqs_browser_api.reduce((sum, val) => sum + val, 0)
            : 0,
          dateRange: {
            from: from,
            to: to,
          },
        };
        const fetched_text = "Successfully Fetched";
        try {
          logActivity(
            req.session.user.id,
            "BRIGHTDATA_SUMMARY_FETCHED",
            `${fetched_text}`,
          );
        } catch {}
        res.json({
          data: result,
          summary: summary,
        });
      } catch (e) {
        console.error("Error parsing response:", e);
        res.status(500).json({
          error: "Failed to parse Bright Data API response.",
          details: e.message,
        });
      }
    });
  });

  apiReq.on("error", (e) => {
    console.error("Request error:", e.message);
    res.status(500).json({
      error: "Request to Bright Data API failed.",
      details: e.message,
    });
  });

  apiReq.end();
});

// Helper function to get all dates between 'from' and 'to' (unchanged)
function getDatesBetween(startDate, endDate) {
  const dates = [];
  const currentDate = new Date(startDate);
  const end = new Date(endDate);

  while (currentDate <= end) {
    dates.push(currentDate.toISOString().split("T")[0]);
    currentDate.setDate(currentDate.getDate() + 1);
  }

  return dates;
}

// Regions check
app.get("/regions", (req, res) => {
  const map = getRegionZoneMap();
  res.json(Object.keys(map));
});

app.get("/system-info", (req, res) => {
  const memoryUsage = process.memoryUsage();
  const uptime = process.uptime();
  const loadAverage = os.loadavg();
  const totalMemory = os.totalmem();
  const freeMemory = os.freemem();

  const healthCheck = {
    status: "ok",
    timestamp: new Date().toISOString(),
    uptime: `${Math.floor(uptime)} seconds`,
    memory: {
      rss: `${(memoryUsage.rss / 1024 / 1024).toFixed(2)} MB`,
      heapTotal: `${(memoryUsage.heapTotal / 1024 / 1024).toFixed(2)} MB`,
      heapUsed: `${(memoryUsage.heapUsed / 1024 / 1024).toFixed(2)} MB`,
      external: `${(memoryUsage.external / 1024 / 1024).toFixed(2)} MB`,
    },
    loadAverage: {
      "1m": loadAverage[0].toFixed(2),
      "5m": loadAverage[1].toFixed(2),
      "15m": loadAverage[2].toFixed(2),
    },
    memoryStats: {
      total: `${(totalMemory / 1024 / 1024).toFixed(2)} MB`,
      free: `${(freeMemory / 1024 / 1024).toFixed(2)} MB`,
    },
    cpu: {
      cores: os.cpus().length,
      model: os.cpus()[0].model,
    },
    healthy:
      freeMemory / totalMemory > 0.1 && loadAverage[0] < os.cpus().length,
  };

  res.status(200).json(healthCheck);
});

// Fallback for homepage
app.get("/", requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/campaign-imports", requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "campaign-imports.html"));
});

// Dashboard route
app.get("/dashboard", requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "dashboard.html"));
});

// Get the usage.html file from analytics folder and making an endpoint
app.get("/analytics", requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "analytics", "stats.html"));
});

//serve it via a clean route
app.get("/resolution-stats", requireAuth, (req, res) => {
  res.sendFile(
    path.join(__dirname, "public", "resolution-stats", "resolutions.html"),
  );
});

// Get time stats page from time-stats folder
app.get("/time-stats.html", requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "time-stats", "time-stats.html"));
});

// Get User Managerment page page from public folder
app.get("/manage-users", requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "user-management.html"));
});

// My Account page
app.get("/my-account", requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "my-account", "my-account.html"));
});

// Schedule page
app.get("/scheduler/schedule", requireAuth, (req, res) => {
  res.sendFile(path.join(__dirname, "public", "scheduler", "schedule.html"));
});

// Scheduled results page
app.get("/scheduler/scheduled-results", requireAuth, (req, res) => {
  res.sendFile(
    path.join(__dirname, "public", "scheduler", "scheduled-results.html"),
  );
});

// Admin-only Signup Requests page
app.get("/signup-requests", requireRole("Admin"), (req, res) => {
  res.sendFile(path.join(__dirname, "public", "signup-requests.html"));
});

//serve it via a clean route endpoint like /api/resolution-stats
app.get("/api/resolution-stats", requireAuth, async (req, res) => {
  try {
    const { from, to, region } = req.query;
    const validDate = (value) =>
      !value ||
      (/^\d{4}-\d{2}-\d{2}$/.test(String(value)) &&
        new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) ===
          String(value));
    if (!validDate(from) || !validDate(to))
      return res.status(400).json({ error: "Dates must use YYYY-MM-DD." });
    res.json(await getResolutionAnalytics({ from, to, region }));
  } catch (e) {
    console.error("Error fetching resolution stats:", e);
    res.status(500).json({ error: "Failed to fetch resolution stats" });
  }
});

app.get("/api/resolution-attempts", requireAuth, async (req, res) => {
  try {
    const data = await getResolutionAnalytics({
      from: req.query.from,
      to: req.query.to,
      region: req.query.region,
    });
    res.json(data.failedUrls);
  } catch (error) {
    console.error("[Resolution Attempts] Failed to load:", error.message);
    res.status(500).json({ error: "Failed to load resolution attempts." });
  }
});

app.get("/api/regions", requireAuth, (req, res) => {
  const configuredRegions = Object.entries(getRegionZoneMap())
    .filter(([, proxy]) => Boolean(proxy))
    .map(([code]) => code);
  res.json({ regions: configuredRegions });
});

// Campaign imports are persisted and resolved by a server worker so browser
// navigation does not interrupt the import loop or lose completed results.
app.post("/api/campaign-imports", requireAuth, async (req, res) => {
  try {
    const { fileName, items } = req.body || {};
    if (!Array.isArray(items) || items.length === 0)
      return res
        .status(400)
        .json({ error: "No valid campaign URLs were provided." });
    if (items.length > 5000)
      return res
        .status(413)
        .json({ error: "A campaign import can contain at most 5,000 URLs." });
    const availableRegions = getRegionZoneMap();
    const normalizedItems = [];
    for (const [index, item] of items.entries()) {
      const url = String(item?.url || "").trim();
      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        return res
          .status(400)
          .json({ error: `Row ${index + 1} contains an invalid URL.` });
      }
      if (!["http:", "https:"].includes(parsed.protocol))
        return res
          .status(400)
          .json({ error: `Row ${index + 1} must use HTTP or HTTPS.` });
      const country = String(item?.country || "US")
        .trim()
        .toUpperCase();
      if (!availableRegions[country])
        return res
          .status(400)
          .json({
            error: `No proxy is configured for region ${country} (row ${index + 1}).`,
          });
      const uaType = String(item?.uaType || "random").toLowerCase();
      if (!["desktop", "mobile", "random"].includes(uaType))
        return res
          .status(400)
          .json({ error: `Invalid user-agent type on row ${index + 1}.` });
      normalizedItems.push({
        url,
        tags: String(item?.tags || "").slice(0, 5000),
        country,
        uaType,
      });
    }
    const batchId = await createCampaignImport({
      userId: req.session.user.id,
      fileName,
      items: normalizedItems,
    });
    res
      .status(202)
      .json({
        batchId,
        totalUrls: normalizedItems.length,
        status: "queued",
        message:
          "Import accepted and will continue on the server if you navigate away.",
      });
  } catch (error) {
    console.error("[Campaign Import] Failed to create batch:", error.message);
    res.status(500).json({ error: "Could not start campaign import." });
  }
});

app.get("/api/campaign-imports", requireAuth, async (req, res) => {
  try {
    res.json(
      await listCampaignImports({
        userId: req.session.user.id,
        limit: req.query.limit,
        offset: req.query.offset,
      }),
    );
  } catch (error) {
    console.error("[Campaign Import] Failed to list batches:", error.message);
    res.status(500).json({ error: "Could not load campaign imports." });
  }
});

app.get("/api/campaign-imports/:id", requireAuth, async (req, res) => {
  try {
    const batchId = Number(req.params.id);
    if (!Number.isSafeInteger(batchId) || batchId <= 0)
      return res.status(400).json({ error: "Invalid import ID." });
    const batch = await getCampaignImport({
      batchId,
      userId: req.session.user.id,
    });
    if (!batch)
      return res.status(404).json({ error: "Campaign import not found." });
    res.json(batch);
  } catch (error) {
    console.error("[Campaign Import] Failed to load batch:", error.message);
    res.status(500).json({ error: "Could not load campaign import status." });
  }
});

app.patch("/api/campaign-imports/:id", requireAuth, async (req, res) => {
  try {
    const batchId = Number(req.params.id);
    const action = String(req.body?.action || "").toLowerCase();
    if (
      !Number.isSafeInteger(batchId) ||
      batchId <= 0 ||
      !["pause", "resume", "cancel"].includes(action)
    )
      return res.status(400).json({ error: "Invalid import control request." });
    const cancelledBy =
      req.session.user.username || req.session.user.name || "unknown user";
    const result = await controlCampaignImport({
      batchId,
      userId: req.session.user.id,
      action,
      cancelledBy,
    });
    if (result.notFound)
      return res.status(404).json({ error: "Campaign import not found." });
    if (result.invalidState)
      return res
        .status(409)
        .json({
          error: `Cannot ${action} an import in ${result.status} state.`,
          status: result.status,
        });
    res.json(result);
  } catch (error) {
    console.error("[Campaign Import] Control failed:", error.message);
    res.status(500).json({ error: "Could not update campaign import." });
  }
});

app.delete("/api/campaign-imports/:id", requireAuth, async (req, res) => {
  try {
    const batchId = Number(req.params.id);
    if (!Number.isSafeInteger(batchId) || batchId <= 0)
      return res.status(400).json({ error: "Invalid import ID." });
    if (!(await deleteCampaignImport({ batchId, userId: req.session.user.id })))
      return res
        .status(409)
        .json({ error: "Only finished or cancelled imports can be deleted." });
    res.json({ deleted: true });
  } catch (error) {
    console.error("[Campaign Import] Delete failed:", error.message);
    res.status(500).json({ error: "Could not delete campaign import." });
  }
});

// Auth APIs
app.post("/login", async (req, res) => {
  const { username, password } = req.body || {};
  try {
    const user = await findUserByUsernameOrEmail(username);
    if (!user) return res.redirect("/auth/error.html");
    if (!user.approved) {
      // Not approved yet
      return res.redirect("/auth/error.html");
    }
    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) return res.redirect("/auth/error.html");
    req.session.user = {
      id: user.id,
      name: user.name,
      username: user.username,
      email: user.email,
      role: user.role,
    };

    // Capture user agent and IP
    const userAgent = req.headers["user-agent"] || "Unknown";
    const ip =
      req.headers["x-forwarded-for"]?.split(",")[0] ||
      req.socket?.remoteAddress ||
      req.ip ||
      "Unknown";

    try {
      await logActivity(
        user.id,
        "LOGIN",
        `${user.username}, LoggedIn Successfully, ${userAgent} and ${ip}`,
      );
    } catch {}
    return req.session.save((err) => {
      if (err) return res.redirect("/auth/error.html");
      return res.redirect("/index.html");
    });
  } catch (e) {
    return res.redirect("/auth/error.html");
  }
});

app.post("/api/auth/register", async (req, res) => {
  const { name, username, email, password } = req.body || {};
  try {
    const existing = await findUserByUsernameOrEmail(username);
    if (existing) return res.status(400).json({ error: "User already exists" });
    const hash = await bcrypt.hash(password, 10);
    const id = await createUser({
      name,
      username,
      email,
      passwordHash: hash,
      role: "Subscriber",
    });
    try {
      await logActivity(id, "REGISTER", { username });
    } catch {}
    res
      .status(201)
      .json({
        id,
        approved: false,
        message: "Registration submitted. Pending admin approval.",
      });
  } catch (e) {
    res.status(500).json({ error: "Registration failed" });
  }
});

app.get("/api/auth/me", (req, res) => {
  res.json({ user: req.session?.user || null });
});

// Logout route
app.get("/logout", requireAuth, async (req, res) => {
  try {
    await logActivity(
      req.session.user.id,
      "LOGOUT",
      `${req.session.user.name} logged out`,
    );
  } catch {}
  req.session.destroy(() => {
    res.redirect("/login");
  });
});

// Admin: users CRUD
app.get("/api/users", requireAuth, async (req, res) => {
  try {
    const { q, page = 1, pageSize = 50 } = req.query;
    const isAdmin = req.session.user.role === "Admin";
    const ownUserId = userListScope(req.session.user.role, req.session.user.id);
    const users = await listUsers({
      q: isAdmin ? q : undefined,
      page: Number(page),
      pageSize: Number(pageSize),
      userId: ownUserId,
    });
    const total = await countUsers({
      q: isAdmin ? q : undefined,
      userId: ownUserId,
    });
    res.json({ users, total });
  } catch (e) {
    res.status(500).json({ error: "Failed to list users" });
  }
});

// Approve a pending user
app.post("/api/users/:id/approve", requireRole("Admin"), async (req, res) => {
  try {
    const id = Number(req.params.id);
    await updateUser(id, { approved: 1 });
    try {
      await logActivity(req.session.user.id, "USER_APPROVE", { id });
    } catch {}
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: "Failed to approve user" });
  }
});

// Reject (delete) a pending user
app.post("/api/users/:id/reject", requireRole("Admin"), async (req, res) => {
  try {
    const id = Number(req.params.id);
    await deleteUserById(id);
    try {
      await logActivity(req.session.user.id, "USER_REJECT", { id });
    } catch {}
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: "Failed to reject user" });
  }
});

app.post("/api/users", requireRole("Admin"), async (req, res) => {
  try {
    const {
      name,
      username,
      email,
      password,
      role = "Subscriber",
      approved = true,
    } = req.body || {};
    const hash = await bcrypt.hash(password, 10);
    const id = await createUser({
      name,
      username,
      email,
      passwordHash: hash,
      role,
    });
    // If admin wants to auto-approve, update flag
    if (approved) {
      await approveUser(id);
    }
    try {
      await logActivity(req.session.user.id, "USER_CREATE", {
        id,
        username,
        role,
      });
    } catch {}
    res.status(201).json({ id });
  } catch (e) {
    res.status(500).json({ error: "Failed to create user" });
  }
});

app.put("/api/users/:id", requireRole("Admin"), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { name, username, email, role, password, approved } = req.body || {};
    const passwordHash = password ? await bcrypt.hash(password, 10) : undefined;
    await updateUser(id, {
      name,
      username,
      email,
      role,
      passwordHash,
      approved,
    });
    try {
      await logActivity(req.session.user.id, "USER_UPDATE", { id, role });
    } catch {}
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: "Failed to update user" });
  }
});

//Update user details
app.put("/api/auth/me", requireAuth, async (req, res) => {
  try {
    const { name, username, email, password } = req.body || {};
    const userId = req.session.user.id;

    // Prepare update data
    const updateData = {};
    if (name !== undefined) updateData.name = name;
    if (username !== undefined) updateData.username = username;
    if (email !== undefined) updateData.email = email;
    if (password) {
      // Hash the password
      updateData.passwordHash = await bcrypt.hash(password, 10);
    }

    // Update user profile
    await updateUser(userId, updateData);

    // Update session data
    if (name !== undefined) req.session.user.name = name;
    if (username !== undefined) req.session.user.username = username;
    if (email !== undefined) req.session.user.email = email;

    // Save session after updates
    await new Promise((resolve, reject) => {
      req.session.save((err) => {
        if (err) reject(err);
        else resolve();
      });
    });

    try {
      await logActivity(userId, "PROFILE_UPDATE", {
        fields: Object.keys(updateData),
      });
    } catch {}

    res.json({ message: "Profile updated successfully" });
  } catch (e) {
    console.error("Profile update error:", e);
    res.status(500).json({ error: "Failed to update profile" });
  }
});

app.delete("/api/users/:id", requireRole("Admin"), async (req, res) => {
  try {
    const id = Number(req.params.id);
    await deleteUserById(id);
    try {
      await logActivity(req.session.user.id, "USER_DELETE", { id });
    } catch {}
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: "Failed to delete user" });
  }
});

// Activities
app.get("/api/activities", requireAuth, async (req, res) => {
  try {
    const {
      page = 1,
      pageSize = 100,
      action,
      username,
      role,
      from,
      to,
    } = req.query;
    const isAdmin = req.session.user.role === "Admin";
    const { rows, total } = await listActivitiesForUserOrAll({
      userId: req.session.user.id,
      all: isAdmin,
      page: Number(page),
      pageSize: Number(pageSize),
      actionQuery: action,
      usernameQuery: username,
      roleQuery: role,
      fromDate: from,
      toDate: to,
    });
    res.json({ activities: rows, total });
  } catch (e) {
    res.status(500).json({ error: "Failed to fetch activities" });
  }
});

app.post("/api/activities", requireAuth, async (req, res) => {
  try {
    const { action, details } = req.body || {};
    const id = await logActivity(req.session.user.id, action, details || {});
    res.status(201).json({ id });
  } catch (e) {
    res.status(500).json({ error: "Failed to log activity" });
  }
});

// Scheduling
const upload = multer({ storage: multer.memoryStorage() });

async function hydrateLegacyScheduledRowIndexes(results, userId, isAdmin, suppliedJob = null) {
  const missingByJob = new Set(results.filter((row) => row.row_index == null).map((row) => Number(row.job_id)));
  if (!missingByJob.size) return results;
  const sources = suppliedJob
    ? [suppliedJob]
    : await getScheduledJobFilesForLegacyResults({ jobIds: [...missingByJob], userId, isAdmin });
  const sourceById = new Map(sources.map((source) => [Number(source.job_id ?? source.id), source]));
  for (const jobId of missingByJob) {
    const source = sourceById.get(jobId);
    if (!source) continue;
    try {
      const inputRows = await parseScheduledJobFile({
        mime_type: source.mime_type,
        file_content: source.file_content,
      });
      const usedIndexes = new Set(results
        .filter((row) => Number(row.job_id) === jobId && row.row_index != null)
        .map((row) => Number(row.row_index)));
      const indexesByUrl = new Map();
      for (const inputRow of inputRows) {
        const key = String(inputRow.url || '').trim();
        const positions = indexesByUrl.get(key) || [];
        positions.push(inputRow.rowIndex);
        indexesByUrl.set(key, positions);
      }
      for (const result of results) {
        if (Number(result.job_id) !== jobId || result.row_index != null) continue;
        const positions = indexesByUrl.get(String(result.original_url || '').trim()) || [];
        const matchedIndex = positions.find((index) => !usedIndexes.has(index));
        if (matchedIndex !== undefined) {
          result.row_index = matchedIndex;
          usedIndexes.add(matchedIndex);
        }
      }
    } catch (error) {
      console.warn(`[Schedule Export] Could not reconstruct source order for job ${jobId}:`, error.message);
    }
  }
  return results;
}

function csvCell(value) {
  let text = String(value ?? '');
  if (/^[\s]*[=+@\-]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function serializeScheduledResultsCsv(job, results) {
  const headers = [
    'Job ID', 'File Name', 'Source URL Position', 'Original URL', 'Final URL',
    'Redirect Chain', 'Status', 'Failure Reason', 'Requested Country',
    'Actual Country', 'Proxy IP', 'Country Match', 'Verification Status',
    'Verification Error', 'Notes', 'UA Type', 'Resolved At (UTC)',
  ];
  const ordered = [...results].sort((a, b) => {
    const left = a.row_index == null ? Number.MAX_SAFE_INTEGER : Number(a.row_index);
    const right = b.row_index == null ? Number.MAX_SAFE_INTEGER : Number(b.row_index);
    return left - right || Number(a.id) - Number(b.id);
  });
  const lines = [headers.map(csvCell).join(',')];
  for (const result of ordered) {
    let chain = result.redirect_chain;
    if (typeof chain === 'string') {
      try { chain = JSON.parse(chain); } catch { chain = []; }
    }
    if (!Array.isArray(chain)) chain = [];
    const match = result.region_match == null ? 'unavailable' : Number(result.region_match) === 1 ? 'matched' : 'mismatch';
    const values = [
      job.id, job.file_name, result.row_index == null ? '' : Number(result.row_index) + 1,
      result.original_url, isMeaningfulFinalUrl(result.original_url, result.final_url) ? result.final_url : '',
      chain.join(' -> '), result.status, result.error_message || '', result.country || '',
      result.actual_country || '', result.proxy_ip || '', match,
      result.verification_status || 'unavailable', result.verification_error || '',
      result.notes || '', result.uaType || '', result.resolved_at || '',
    ];
    lines.push(values.map(csvCell).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

app.post(
  "/api/schedule",
  requireRole("Admin", "Coordinator"),
  upload.single("scheduleFile"),
  async (req, res) => {
    try {
      const { scheduledAt, totalUrls } = req.body;
      if (!req.file)
        return res
          .status(400)
          .json({ error: "A CSV or XLSX file is required." });
      const { originalname, mimetype, buffer } = req.file;
      const userId = req.session.user.id;

      if (
        !scheduledAt ||
        !Number.isInteger(Number(totalUrls)) ||
        Number(totalUrls) <= 0
      ) {
        return res
          .status(400)
          .json({ error: "Missing scheduledAt or file or totalUrls is 0." });
      }

      // Convert ISO 8601 to MySQL DATETIME format
      const formattedScheduledAt = new Date(scheduledAt)
        .toISOString()
        .slice(0, 19)
        .replace("T", " ");

      const jobId = await createScheduledJob({
        userId,
        fileName: originalname,
        mimeType: mimetype,
        fileContent: buffer,
        scheduledAt: formattedScheduledAt,
        totalUrls: Number(totalUrls), //Ensure it's a number
      });

      try {
        await logActivity(userId, "SCHEDULE_JOB_CREATE", {
          jobId,
          fileName: originalname,
          scheduledAt: formattedScheduledAt,
        });
      } catch (e) {
        console.error("Failed to log activity for SCHEDULE_JOB_CREATE:", e);
      }

      res.status(201).json({ message: "Job scheduled successfully.", jobId });
    } catch (e) {
      console.error("Error scheduling job:", e);
      res.status(500).json({ error: "Failed to schedule job." });
    }
  },
);

app.get(
  "/api/schedules",
  requireRole("Admin", "Coordinator"),
  async (req, res) => {
    try {
      const jobs =
        req.session.user.role === "Admin"
          ? await listScheduledJobs()
          : await listScheduledJobs({ userId: req.session.user.id });
      res.json(jobs);
    } catch (e) {
      console.error("Error fetching schedules:", e);
      res.status(500).json({ error: "Failed to fetch schedules." });
    }
  },
);

app.get(
  "/api/schedules/:id/export.csv",
  requireRole("Admin", "Coordinator"),
  async (req, res) => {
    try {
      const jobId = Number(req.params.id);
      if (!Number.isInteger(jobId) || jobId <= 0) return res.status(400).json({ error: 'Invalid scheduled job ID.' });
      const isAdmin = req.session.user.role === 'Admin';
      const data = await getScheduledJobExportData({ jobId, userId: req.session.user.id, isAdmin });
      if (!data) return res.status(404).json({ error: 'Scheduled job not found.' });
      await hydrateLegacyScheduledRowIndexes(data.results, req.session.user.id, isAdmin, { ...data.job, job_id: data.job.id });
      const baseName = String(data.job.file_name || `scheduled-job-${jobId}`).replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 80) || `scheduled-job-${jobId}`;
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${baseName}-results.csv"`);
      return res.send(serializeScheduledResultsCsv(data.job, data.results));
    } catch (error) {
      console.error('[Schedule Export] Failed:', error);
      return res.status(500).json({ error: 'Could not export scheduled job results.' });
    }
  },
);

app.get(
  "/api/scheduled-results",
  requireRole("Admin", "Coordinator"),
  async (req, res) => {
    try {
      const results =
        req.session.user.role === "Admin"
          ? await getScheduledResults()
          : await getScheduledResults({ userId: req.session.user.id });
      await hydrateLegacyScheduledRowIndexes(
        results,
        req.session.user.id,
        req.session.user.role === 'Admin',
      );
      res.json(results);
    } catch (e) {
      console.error("Error fetching scheduled results:", e);
      res.status(500).json({ error: "Failed to fetch scheduled results." });
    }
  },
);

app.put(
  "/api/scheduled-results/:id",
  requireRole("Admin", "Coordinator"),
  async (req, res) => {
    try {
      const resultId = Number(req.params.id);
      const {
        finalUrl,
        redirectChain,
        status,
        errorMessage,
        country,
        uaType,
        notes,
        actualCountry,
        actualCountryName,
        proxyIp,
        regionMatch,
        verificationStatus,
        verificationError,
      } = req.body;
      if (
        !Number.isSafeInteger(resultId) ||
        !["resolved", "failed"].includes(status)
      )
        return res.status(400).json({ error: "Invalid result update." });
      if (country && !getRegionZoneMap()[String(country).toUpperCase()])
        return res
          .status(400)
          .json({ error: `No proxy is configured for region ${country}.` });
      const updated = await updateScheduledResult({
        resultId,
        finalUrl,
        redirectChain,
        status,
        errorMessage,
        country: country ? String(country).toUpperCase() : null,
        uaType,
        notes,
        actualCountry,
        actualCountryName,
        proxyIp,
        regionMatch,
        verificationStatus,
        verificationError,
        userId: req.session.user.id,
        isAdmin: req.session.user.role === "Admin",
      });
      if (!updated) return res.status(404).json({ error: "Result not found." });
      res.json({ message: "Result updated successfully." });
    } catch (e) {
      console.error("Error updating scheduled result:", e);
      res.status(500).json({ error: "Failed to update result." });
    }
  },
);

app.delete(
  "/api/scheduled-results/:id",
  requireRole("Admin", "Coordinator"),
  async (req, res, next) => {
    try {
      const resultId = Number(req.params.id);
      if (!Number.isSafeInteger(resultId) || resultId <= 0) return next();
      const deleted = await deleteScheduledResult({
        resultId,
        userId: req.session.user.id,
        isAdmin: req.session.user.role === "Admin",
      });
      if (!deleted) return res.status(404).json({ error: "Result not found." });
      res.json({ message: "Result deleted." });
    } catch (error) {
      res.status(500).json({ error: "Failed to delete result." });
    }
  },
);

// Delete all scheduled results for a user
app.delete(
  "/api/scheduled-results/all",
  requireRole("Admin", "Coordinator"),
  async (req, res) => {
    try {
      await deleteAllScheduledResults({
        userId: req.session.user.id,
        isAdmin: req.session.user.role === "Admin",
      });
      res.json({ message: "All scheduled results deleted successfully." });
    } catch (e) {
      console.error("Error deleting all scheduled results:", e);
      res
        .status(500)
        .json({ error: "Failed to delete all scheduled results." });
    }
  },
);

// Delete a specific scheduled job
app.delete(
  "/api/schedules/:id",
  requireRole("Admin", "Coordinator"),
  async (req, res) => {
    try {
      const jobId = Number(req.params.id);
      const deleted = await deleteScheduledJob({
        jobId,
        userId: req.session.user.id,
        isAdmin: req.session.user.role === "Admin",
      });
      if (!deleted)
        return res
          .status(409)
          .json({
            error: "Job not found, not owned by you, or currently processing.",
          });
      res.json({ message: "Scheduled job deleted successfully." });
    } catch (e) {
      console.error("Error deleting scheduled job:", e);
      res.status(500).json({ error: "Failed to delete scheduled job." });
    }
  },
);

app.post(
  "/api/schedules/:id/control",
  requireRole("Admin", "Coordinator"),
  async (req, res) => {
    try {
      const action = String(req.body?.action || "");
      if (!["pause", "resume", "cancel"].includes(action))
        return res.status(400).json({ error: "Invalid job action." });
      const outcome = await requestJobControl({
        jobId: Number(req.params.id),
        userId: req.session.user.id,
        isAdmin: req.session.user.role === "Admin",
        action,
      });
      if (outcome.notFound)
        return res.status(404).json({ error: "Scheduled job not found." });
      if (outcome.invalidState)
        return res
          .status(409)
          .json({
            error: `Cannot ${action} a job in ${outcome.invalidState} state.`,
          });
      try {
        await logActivity(
          req.session.user.id,
          `SCHEDULE_JOB_${action.toUpperCase()}`,
          { jobId: Number(req.params.id), resultingStatus: outcome.status },
        );
      } catch {}
      res.json(outcome);
    } catch (error) {
      console.error("Job control failed:", error);
      res.status(500).json({ error: "Failed to update scheduled job." });
    }
  },
);

app.patch(
  "/api/schedules/:id",
  requireRole("Admin", "Coordinator"),
  async (req, res) => {
    try {
      const scheduledDate = new Date(req.body?.scheduledAt);
      if (
        !req.body?.scheduledAt ||
        Number.isNaN(scheduledDate.getTime()) ||
        scheduledDate <= new Date()
      )
        return res
          .status(400)
          .json({ error: "Choose a valid future schedule time." });
      const scheduledAt = scheduledDate
        .toISOString()
        .slice(0, 19)
        .replace("T", " ");
      const updated = await updateScheduledTime({
        jobId: Number(req.params.id),
        userId: req.session.user.id,
        isAdmin: req.session.user.role === "Admin",
        scheduledAt,
      });
      if (!updated)
        return res
          .status(409)
          .json({
            error:
              "Only pending or paused jobs that you own can be rescheduled.",
          });
      res.json({ message: "Schedule updated." });
    } catch (error) {
      res.status(500).json({ error: "Failed to update schedule." });
    }
  },
);

// IP endpoint
app.get("/ip", requireAuth, (req, res) => {
  const rawIp =
    req.headers["x-forwarded-for"]?.split(",")[0] ||
    req.socket?.remoteAddress ||
    req.ip;

  // Remove IPv6 prefix if present
  const clientIp = rawIp?.replace(/^::ffff:/, "");

  console.log(`Client IP: ${clientIp}`);
  res.send({ ip: clientIp });
});

app.get("/puppeteer-status", async (req, res) => {
  try {
    const browser = await puppeteer.connect({
      browserWSEndpoint: getBrowserWss("US"),
    });
    const page = await browser.newPage();
    await page.close();
    await browser.disconnect();
    res.json({ status: "ok", message: "Puppeteer connection is working." });
  } catch (err) {
    res.status(500).json({ status: "error", message: err.message });
  }
});

// Keep-alive endpoint for external cron
app.get("/ping", (req, res) => {
  res.json({
    status: "ok",
    timestamp: new Date().toISOString(),
    message: "Service is alive",
  });
});

const POLLING_INTERVAL = 10000; // 10 seconds

async function processJob(job) {
  console.log(`Processing job ${job.id}...`);
  if (!(await claimScheduledJob(job.id))) return;

  let resolvedCount = 0;
  let totalCount = 0;
  let failedCount = 0;

  try {
    let data = await parseScheduledJobFile(job);

    if (!data.length)
      throw new Error("No URL rows were found in the uploaded file.");
    totalCount = data.length;
    await updateJobTotalUrls(job.id, totalCount);
    console.log(`DIAGNOSTIC: Parsed ${totalCount} rows from the file.`);
    const priorProgress = await getJobProgress(job.id);
    resolvedCount = priorProgress.resolved;
    failedCount = priorProgress.failed;
    const completedRows = new Set(priorProgress.completedRowIndexes);
    for (let i = 0; i < priorProgress.legacyProcessed; i++)
      completedRows.add(i);
    data = data.filter((row) => !completedRows.has(row.rowIndex));

    // Process in smaller batches to prevent connection timeout
    const configuredConcurrency = Number(
      process.env.RESOLUTION_CONCURRENCY || 3,
    );
    const BATCH_SIZE = Number.isInteger(configuredConcurrency)
      ? Math.min(8, Math.max(1, configuredConcurrency))
      : 3;

    for (let i = 0; i < data.length; i += BATCH_SIZE) {
      const batch = data.slice(i, i + BATCH_SIZE);
      console.log(
        `Processing batch ${Math.floor(i / BATCH_SIZE) + 1}/${Math.ceil(data.length / BATCH_SIZE)}`,
      );
      await Promise.all(
        batch.map(async (row) => {
          const { url, notes, country, uaType, rowIndex } = row;
          if (!url) return;
          const startedAt = Date.now();
          const requestId =
            globalThis.crypto?.randomUUID?.() ||
            `${Date.now()}-${Math.random().toString(16).slice(2)}`;
          let result;
          try {
            result = await resolveWithBrowserAPI(url, country, uaType);
          } catch (error) {
            result = {
              error: error.message,
              requestId,
              durationMs: Date.now() - startedAt,
            };
          }
          // Keep a valid chain destination even when country verification failed;
          // resolution status and proxy-country verification are separate facts.
          const safeFinalUrl = isUsableFinalUrl(result.finalUrl)
            ? result.finalUrl
            : null;
          const status = safeFinalUrl && !result.error ? "resolved" : "failed";
          const failureReason =
            result.error ||
            (safeFinalUrl
              ? null
              : `Invalid final destination: ${result.finalUrl || "empty URL"}`);
          const attempt = await recordResolutionAttempt({
            requestId: result.requestId || requestId,
            jobId: job.id,
            userId: job.user_id,
            originalUrl: url,
            finalUrl: safeFinalUrl,
            redirectChain: result.redirectChain,
            region: country || "US",
            status,
            failureReason,
            durationMs: result.durationMs ?? Date.now() - startedAt,
          });
          console.info(
            JSON.stringify({
              event: "scheduled_url",
              timestamp: new Date().toISOString(),
              requestId: result.requestId || requestId,
              jobId: job.id,
              urlHost: (() => {
                try {
                  return new URL(url).host;
                } catch {
                  return null;
                }
              })(),
              requestedCountry: (country || "US").toUpperCase(),
              actualCountry: result.ipData?.country_code || null,
              status: attempt.status,
              failureReason: attempt.failureReason,
            }),
          );
          if (attempt.status === "resolved") resolvedCount++;
          else failedCount++;
          await updateResolutionStats({
            region: country || "US",
            isSuccess: attempt.status === "resolved",
          }).catch((error) =>
            console.warn("[Worker] Summary update failed:", error.message),
          );
          await createScheduledResult({
            jobId: job.id,
            originalUrl: url,
            rowIndex,
            finalUrl: attempt.finalUrl,
            redirectChain: result.redirectChain,
            country,
            uaType,
            notes,
            status: attempt.status,
            errorMessage: attempt.failureReason,
            actualCountry: result.ipData?.country_code?.toUpperCase() || null,
            actualCountryName: result.ipData?.country || null,
            proxyIp: result.ipData?.ip || null,
            regionMatch: result.countryMatch,
            verificationStatus:
              result.countryMatch === true
                ? "match"
                : result.countryMatch === false
                  ? "mismatch"
                  : "unavailable",
            verificationError:
              result.verificationError || result.ipData?.error || null,
          });
        }),
      );
      await touchJobHeartbeat(job.id);
      const control = await getJobControl(job.id);
      if (control?.control_requested === "pause") {
        if (await pauseJobIfRequested(job.id)) return;
      }
      if (control?.control_requested === "cancel") {
        for (const row of data.slice(i + BATCH_SIZE)) {
          if (!row.url) continue;
          await createScheduledResult({
            jobId: job.id,
            originalUrl: row.url,
            rowIndex: row.rowIndex,
            country: row.country,
            uaType: row.uaType,
            notes: row.notes,
            status: "cancelled",
            errorMessage: "Cancelled by user before processing.",
          });
        }
        if (await cancelJobIfRequested(job.id)) return;
      }
    }

    // Update job status based on results
    let finalStatus;
    const finalControl = await getJobControl(job.id);
    if (finalControl?.control_requested === "pause") {
      if (await pauseJobIfRequested(job.id)) return;
    }
    if (finalControl?.control_requested === "cancel") {
      if (await cancelJobIfRequested(job.id)) return;
    }
    if (resolvedCount === totalCount) {
      finalStatus = "completed";
    } else if (resolvedCount > 0) {
      finalStatus = "partially_completed"; // New status for partial success
    } else {
      finalStatus = "failed";
    }

    if (!(await finishJobIfUncontrolled(job.id, finalStatus))) {
      const lateControl = await getJobControl(job.id);
      if (lateControl?.control_requested === "pause")
        await pauseJobIfRequested(job.id);
      else if (lateControl?.control_requested === "cancel")
        await cancelJobIfRequested(job.id);
    }
    console.log(
      `Job ${job.id} completed. Success: ${resolvedCount}, Failed: ${failedCount}, Total: ${totalCount}`,
    );

    //log schedule job if completed
    try {
      await logActivity(job.user_id, "SCHEDULE_JOB_COMPLETE", {
        jobId: job.id,
        fileName: job.file_name,
        resolvedUrlCount: resolvedCount,
        totalUrlCount: totalCount,
      });
    } catch (e) {
      console.error(job.user_id, "SCHEDULE_JOB_FAILED:", e);
      console.error(`[Worker] Could not log completion for job ${job.id}.`);
    }
  } catch (e) {
    console.error(`Error processing job ${job.id}:`, e);
    await updateJobStatus({ jobId: job.id, status: "failed" });
  }
}

async function startWorker(handlePoolError) {
  console.log("Starting background worker...");
  while (true) {
    try {
      const pendingJobs = await getPendingJobs();
      if (pendingJobs.length > 0) {
        console.log(`Found ${pendingJobs.length} pending jobs.`);
        // Process one job at a time to avoid overwhelming the system
        // await processJob(pendingJobs[0]);
        try {
          await processJob(pendingJobs[0]); // also wrap inside!
        } catch (e) {
          console.error(
            `[Worker] Failed to process job ${pendingJobs[0]?.id}:`,
            e,
          );
          handlePoolError(e);
        }
      } else {
        // console.log('No pending jobs found. Waiting...');
      }
    } catch (e) {
      console.error("Error in worker loop:", e);
      handlePoolError(e);
    }
    await new Promise((resolve) => setTimeout(resolve, POLLING_INTERVAL));
  }
}

async function processCampaignImport(batchId) {
  const items = await getPendingCampaignImportItems(batchId);
  const configuredConcurrency = Number(process.env.RESOLUTION_CONCURRENCY || 3);
  const concurrency = Number.isInteger(configuredConcurrency)
    ? Math.min(8, Math.max(1, configuredConcurrency))
    : 3;
  for (let offset = 0; offset < items.length; offset += concurrency) {
    if ((await getCampaignImportStatus(batchId)) !== "processing") break;
    const chunk = items.slice(offset, offset + concurrency);
    await Promise.all(
      chunk.map((item) => processCampaignImportItem(batchId, item)),
    );
  }
  if ((await getCampaignImportStatus(batchId)) !== "processing") return;
  const status = await completeCampaignImport(batchId);
  console.info(
    JSON.stringify({
      event: "campaign_import_completed",
      timestamp: new Date().toISOString(),
      batchId,
      status,
    }),
  );
}

async function processCampaignImportItem(batchId, item) {
  if (!(await setCampaignImportItemStatus(item.id, "processing"))) return;
  const startedAt = Date.now();
  let result;
  try {
    result = await resolveWithBrowserAPI(
      item.original_url,
      item.country,
      item.ua_type,
    );
    if ((await getCampaignImportStatus(batchId)) === "cancelled") {
      console.info(
        JSON.stringify({
          event: "campaign_import_url",
          timestamp: new Date().toISOString(),
          batchId,
          itemId: item.id,
          status: "cancelled",
          reason: "Import cancelled while URL was processing",
        }),
      );
      return;
    }
    const usable = !result.error && isUsableFinalUrl(result.finalUrl);
    const failureReason = usable
      ? null
      : result.error ||
        `Invalid final destination: ${result.finalUrl || "empty URL"}`;
    const attempt = await recordResolutionAttempt({
      requestId: result.requestId || `${Date.now()}-${item.id}`,
      userId: item.user_id,
      originalUrl: item.original_url,
      finalUrl: result.finalUrl,
      redirectChain: result.redirectChain,
      region: item.country,
      status: usable ? "resolved" : "failed",
      failureReason,
      durationMs: result.durationMs ?? Date.now() - startedAt,
    });
    await updateResolutionStats({
      region: item.country,
      isSuccess: attempt.status === "resolved",
    }).catch((error) =>
      console.warn("[Campaign Import] Summary update failed:", error.message),
    );
    await updateCampaignImportItem({
      itemId: item.id,
      result,
      failureReason: attempt.failureReason,
    });
    console.info(
      JSON.stringify({
        event: "campaign_import_url",
        timestamp: new Date().toISOString(),
        batchId,
        itemId: item.id,
        requestId: result.requestId,
        requestedCountry: item.country,
        actualCountry: result.ipData?.country_code?.toUpperCase() || null,
        countryMatch: result.countryMatch ?? null,
        status: attempt.status,
        durationMs: result.durationMs ?? Date.now() - startedAt,
      }),
    );
  } catch (error) {
    if (
      (await getCampaignImportStatus(batchId).catch(() => "unknown")) ===
      "cancelled"
    ) {
      console.info(
        JSON.stringify({
          event: "campaign_import_url",
          timestamp: new Date().toISOString(),
          batchId,
          itemId: item.id,
          status: "cancelled",
          reason: "Import cancelled while URL was processing",
        }),
      );
      return;
    }
    result = result || {
      error: error.message,
      durationMs: Date.now() - startedAt,
    };
    await updateCampaignImportItem({
      itemId: item.id,
      result,
      failureReason: error.message,
    }).catch((persistError) =>
      console.error(
        "[Campaign Import] Could not persist failed item:",
        persistError.message,
      ),
    );
    console.error(
      JSON.stringify({
        event: "campaign_import_url",
        timestamp: new Date().toISOString(),
        batchId,
        itemId: item.id,
        requestedCountry: item.country,
        status: "failed",
        error: error.message,
      }),
    );
  }
}

async function startCampaignImportWorker() {
  console.log("[Campaign Import] Background worker started.");
  while (true) {
    let batchId = null;
    try {
      batchId = await claimCampaignImport();
      if (batchId) await processCampaignImport(batchId);
    } catch (error) {
      console.error("[Campaign Import] Worker error:", error.message);
      if (batchId)
        await requeueCampaignImport(batchId).catch((requeueError) =>
          console.error(
            "[Campaign Import] Could not requeue batch:",
            requeueError.message,
          ),
        );
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

app.listen(PORT, () => {
  console.log(`🚀 Region-aware resolver running at http://localhost:${PORT}`);
  // startWorker();
  startWorker(handlePoolError);
  startCampaignImportWorker();
});
