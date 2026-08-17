"use strict";

const fs = require("node:fs");
const path = require("node:path");

const PROJECT_ROOT = path.resolve(__dirname, "..");

function parseArgs(argv) {
  const args = {
    dryRun: false,
    doctor: false,
    taskId: "",
    createOnly: false,
    skipSourceList: false,
    envFile: path.join(PROJECT_ROOT, ".env")
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--doctor") args.doctor = true;
    else if (arg === "--create-only") args.createOnly = true;
    else if (arg === "--skip-source-list") args.skipSourceList = true;
    else if (arg === "--task-id") args.taskId = argv[index + 1] || "";
    else if (arg.startsWith("--task-id=")) args.taskId = arg.slice("--task-id=".length);
    else if (arg === "--env") args.envFile = path.resolve(argv[index + 1] || args.envFile);
    else if (arg.startsWith("--env=")) args.envFile = path.resolve(arg.slice("--env=".length));
  }

  return args;
}

function loadDotEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const text = fs.readFileSync(filePath, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    const key = match[1];
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function env(name, fallback = "") {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : value;
}

function firstEnv(...names) {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && value !== "") return value;
  }
  return "";
}

function envBool(name, fallback = false) {
  const value = env(name);
  if (value === "") return fallback;
  return ["1", "true", "yes", "y", "on"].includes(value.toLowerCase());
}

function envNumber(name, fallback) {
  const raw = env(name);
  if (raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new Error(`${name} must be a number`);
  return parsed;
}

function parseJsonEnv(name, fallback) {
  const raw = env(name);
  if (raw === "") return fallback;
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`${name} must be valid JSON`);
  }
}

function splitList(value) {
  return String(value || "")
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeBosPrefix(value) {
  let prefix = String(value || "").trim();
  prefix = prefix.replace(/^\/+/, "");
  if (prefix && !prefix.endsWith("/")) prefix = `${prefix}/`;
  return prefix;
}

function normalizeApaasPrefix(value) {
  let prefix = String(value || "/").trim();
  if (!prefix.startsWith("/")) prefix = `/${prefix}`;
  if (!prefix.endsWith("/")) prefix = `${prefix}/`;
  return prefix.replace(/\/{2,}/g, "/");
}

function httpsEndpointFrom(endpoint) {
  return String(endpoint || "").replace(/^http:\/\//, "https://");
}

function loadConfig(args) {
  loadDotEnv(args.envFile);

  const sourcePrefixRaw =
    firstEnv("BOS_SOURCE_PREFIXES", "BOS_SOURCE_PREFIX", "SOURCE_PREFIXES") || "back-apaas/";
  const bosSourcePrefixes = splitList(sourcePrefixRaw).map(normalizeBosPrefix);
  const defaultValidationMethodConfig = {
    enableCRC64ECMAValidation: envBool("ENABLE_CRC64_ECMA_VALIDATION", true),
    enableMD5Validation: envBool("ENABLE_MD5_VALIDATION", false)
  };
  const validationMethodConfigRaw = parseJsonEnv("VALIDATION_METHOD_CONFIG", null);
  const validationMethodConfig =
    validationMethodConfigRaw && typeof validationMethodConfigRaw === "object" && !Array.isArray(validationMethodConfigRaw)
      ? { ...defaultValidationMethodConfig, ...validationMethodConfigRaw }
      : defaultValidationMethodConfig;
  const performanceSettingRaw = parseJsonEnv("PERFORMANCE_SETTING", []);
  const performanceSetting = Array.isArray(performanceSettingRaw) ? performanceSettingRaw : [];

  const bosEndpoint = env("BOS_ENDPOINT", "http://bj.bcebos.com");
  const destPrefixRaw = firstEnv("APAAS_DEST_PREFIX", "DEST_PREFIX") || "/test/";

  return {
    projectRoot: PROJECT_ROOT,
    cloudflowEndpoint: env("CLOUDFLOW_ENDPOINT", "https://cloudflow.bj.baidubce.com"),
    cloudflowApiStyle: env("CLOUDFLOW_API_STYLE", "openapi"),
    cloudflowAuthMode: env("CLOUDFLOW_AUTH_MODE", "bce"),
    cloudflowLocale: env("CLOUDFLOW_LOCALE", "zh-cn"),
    cloudflowCookie: env("CLOUDFLOW_COOKIE"),
    cloudflowAk: env("CLOUDFLOW_AK"),
    cloudflowSk: env("CLOUDFLOW_SK"),
    cloudflowRequestExpireSeconds: envNumber("CLOUDFLOW_REQUEST_EXPIRE_SECONDS", 1800),
    cloudflowRsaPublicKeyPath: env("CLOUDFLOW_RSA_PUBLIC_KEY_PATH"),
    skipBosCredentialEncryption: envBool("CLOUDFLOW_SKIP_BOS_CREDENTIAL_ENCRYPTION", false),

    taskName: env("MIGRATION_TASK_NAME", "bos-to-apaas-test"),
    bosSourcePrefixes,
    bosListMaxKeys: Math.min(envNumber("BOS_LIST_MAX_KEYS", 1000), 1000),
    apaasAppId: env("APAAS_APP_ID", env("APASS_APP_ID", "122759554")),
    apaasSpaceToken: env("APAAS_SPACE_TOKEN", env("APASS_SPACE_TOKEN")),
    apaasEndpoint: env("APAAS_ENDPOINT", "https://pan.baidu.com"),
    apaasRegion: env("APAAS_REGION", "bj"),
    apaasDestPrefix: normalizeApaasPrefix(destPrefixRaw),
    apaasListPageSize: envNumber("APAAS_LIST_PAGE_SIZE", envNumber("SOURCE_LIST_PAGE_SIZE", 1000)),

    bosEndpoint,
    bosVerifyEndpoint: env("BOS_VERIFY_ENDPOINT", httpsEndpointFrom(bosEndpoint)),
    bosBucket: env("BOS_BUCKET", "saikasport-clips"),
    bosAk: env("BOS_AK"),
    bosSk: env("BOS_SK"),
    bosAkEncrypted: env("BOS_AK_ENCRYPTED"),
    bosSkEncrypted: env("BOS_SK_ENCRYPTED"),
    bosListStyle: env("BOS_LIST_STYLE", "virtual"),

    strategy: env("STRATEGY", env("DUPLICATE_STRATEGY", "FORCE_OVERWRITE")),
    qps: envNumber("QPS", 2000),
    notIncludeContent: splitList(env("NOT_INCLUDE_CONTENT")),
    validationMethodConfig,
    performanceSetting,
    migrationType: env("MIGRATION_TYPE", "STOCK"),
    migrationMode: env("MIGRATION_MODE", "FULLY_MANAGED"),

    pollIntervalMs: envNumber("POLL_INTERVAL_SECONDS", 20) * 1000,
    pollTimeoutMs: envNumber("POLL_TIMEOUT_SECONDS", 7200) * 1000,
    reportDir: path.resolve(PROJECT_ROOT, env("REPORT_DIR", "reports"))
  };
}

function validateConfig(config, options = {}) {
  const required = [
    ["CLOUDFLOW_AK", config.cloudflowAk],
    ["CLOUDFLOW_SK", config.cloudflowSk],
    ["BOS_ENDPOINT", config.bosEndpoint],
    ["BOS_VERIFY_ENDPOINT", config.bosVerifyEndpoint],
    ["BOS_BUCKET", config.bosBucket],
    ["APAAS_APP_ID", config.apaasAppId],
    ["APAAS_SPACE_TOKEN", config.apaasSpaceToken]
  ];

  if (!config.bosAk && !config.bosAkEncrypted) required.push(["BOS_AK", config.bosAk]);
  if (!config.bosSk && !config.bosSkEncrypted) required.push(["BOS_SK", config.bosSk]);

  const missing = required.filter(([, value]) => !value).map(([name]) => name);
  if (missing.length) {
    const mode = options.dryRun ? "Dry-run still needs enough values to build the request" : "Missing config";
    throw new Error(`${mode}: ${missing.join(", ")}`);
  }
}

module.exports = {
  PROJECT_ROOT,
  loadConfig,
  normalizeApaasPrefix,
  normalizeBosPrefix,
  parseArgs,
  splitList,
  validateConfig
};
