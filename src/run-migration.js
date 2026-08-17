#!/usr/bin/env node
"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { prepareBosCredential } = require("./credential-crypto");
const { loadConfig, parseArgs, validateConfig } = require("./config");
const { ApaasDestinationClient, BosSourceClient, CloudFlowClient, redact } = require("./http-clients");

const FINAL_SUCCESS = new Set(["FINISHED"]);
const FINAL_WITH_FAILURES = new Set(["PARTIALLY_FAILED_FINISHED", "FAILED"]);
const NON_TERMINAL = new Set([
  "WAITING",
  "READY_FOR_MIGRATION",
  "MIGRATING",
  "PAUSED",
  "INCREMENTAL_MIGRATING",
  "RETRYING"
]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function buildMigrationPayload(config) {
  const sourceAk = prepareBosCredential({
    plain: config.bosAk,
    encrypted: config.bosAkEncrypted,
    config
  });
  const sourceSk = prepareBosCredential({
    plain: config.bosSk,
    encrypted: config.bosSkEncrypted,
    config
  });

  const payload = {
    name: config.taskName,
    scheduleStartTime: nowSeconds(),
    sourceConfig: {
      provider: "BOS",
      endpoint: config.bosEndpoint,
      bucket: config.bosBucket,
      ak: sourceAk,
      sk: sourceSk,
      prefixes: config.bosSourcePrefixes,
      objectBeginTime: -1,
      objectEndTime: -1
    },
    destinationConfig: {
      provider: "APAAS",
      endpoint: config.apaasEndpoint,
      appID: config.apaasAppId,
      spaceToken: config.apaasSpaceToken,
      prefix: config.apaasDestPrefix,
      region: config.apaasRegion
    },
    strategy: config.strategy,
    migrationType: {
      type: config.migrationType
    },
    migrationMode: config.migrationMode
  };

  if (config.qps > 0) payload.qps = config.qps;
  if (config.performanceSetting.length) payload.performanceSetting = config.performanceSetting;
  if (config.notIncludeContent.length) payload.notIncludeContent = config.notIncludeContent;
  payload.validationMethodConfig = config.validationMethodConfig;

  return payload;
}

function pickTaskIds(createResponse) {
  if (typeof createResponse?.data === "string" && /百度智能云-登录|common-login|passport.baidu.com/.test(createResponse.data)) {
    throw new Error([
      "CloudFlow create returned the Baidu Cloud login page.",
      "Check CLOUDFLOW_ENDPOINT, CLOUDFLOW_AUTH_MODE, and whether CLOUDFLOW_AK/CLOUDFLOW_SK match the OpenAPI host from the PDF."
    ].join(" "));
  }
  const result = createResponse?.data?.result || {};
  const taskIds = result.taskID || result.taskId || result.taskIds || result.taskIDs;
  if (Array.isArray(taskIds) && taskIds.length) return taskIds;
  if (typeof taskIds === "string" && taskIds) return [taskIds];
  throw new Error(`CloudFlow create response did not include result.taskID: ${JSON.stringify(redact(createResponse?.data))}`);
}

function getTaskInfo(detailResponse, taskId) {
  const result = detailResponse?.data?.result;
  if (Array.isArray(result)) return result.find((item) => item.taskID === taskId) || result[0] || null;
  if (result && typeof result === "object") return result;
  return null;
}

async function pollTask(cloudflow, taskId, config) {
  const started = Date.now();
  const snapshots = [];

  for (;;) {
    const detail = await cloudflow.getMigration(taskId);
    const info = getTaskInfo(detail, taskId);
    if (!info) throw new Error(`CloudFlow task detail not found for ${taskId}`);

    const status = info.runningStatus || "UNKNOWN";
    const snapshot = {
      taskID: info.taskID || taskId,
      runningStatus: status,
      totalCount: Number(info.totalCount || 0),
      finishedCount: Number(info.finishedCount || 0),
      failedCount: Number(info.failedCount || 0),
      totalBytes: Number(info.totalBytes || 0),
      finishedBytes: Number(info.finishedBytes || 0),
      updateTime: info.updateTime || 0
    };
    snapshots.push(snapshot);
    console.log(`[CloudFlow] ${taskId} ${status} files ${snapshot.finishedCount}/${snapshot.totalCount} failed=${snapshot.failedCount}`);

    if (FINAL_SUCCESS.has(status) || FINAL_WITH_FAILURES.has(status)) {
      return { final: snapshot, snapshots };
    }
    if (!NON_TERMINAL.has(status)) {
      return { final: snapshot, snapshots };
    }
    if (Date.now() - started > config.pollTimeoutMs) {
      throw new Error(`Timed out waiting for task ${taskId}; last status=${status}`);
    }
    await sleep(config.pollIntervalMs);
  }
}

function removeLeadingSlash(value) {
  return String(value || "").replace(/^\/+/, "");
}

function expectedDestinationKey(sourcePath, destPrefix) {
  return `${destPrefix}${removeLeadingSlash(sourcePath)}`;
}

function normalizeApaasPath(pathname) {
  let out = String(pathname || "/").trim();
  if (!out.startsWith("/")) out = `/${out}`;
  return out.replace(/\/{2,}/g, "/");
}

async function verifyApaasObjects(config, sourceFiles) {
  const apaas = new ApaasDestinationClient(config);
  const destinationFiles = await apaas.listFilesRecursive([config.apaasDestPrefix]);
  const destinationKeys = new Set(destinationFiles.map((file) => file.path));
  const expected = sourceFiles.map((file) => ({
    sourcePath: file.path || file.key,
    expectedPath: normalizeApaasPath(expectedDestinationKey(file.path || file.key, config.apaasDestPrefix)),
    size: file.size
  }));
  const missing = expected.filter((item) => !destinationKeys.has(item.expectedPath));
  const present = expected.filter((item) => destinationKeys.has(item.expectedPath));

  return {
    prefix: config.apaasDestPrefix,
    expectedCount: expected.length,
    presentCount: present.length,
    missingCount: missing.length,
    missing,
    sample: expected.slice(0, 20)
  };
}

async function runDoctor(config, payload) {
  let sourceFiles = [];

  console.log("[Doctor] Checking BOS source listing");
  try {
    const bos = new BosSourceClient(config);
    sourceFiles = await bos.listObjects(config.bosSourcePrefixes[0] || "back-apaas/");
    console.log(`[Doctor] BOS source files: ${sourceFiles.length}`);
    console.log("[Doctor] Source sample:", JSON.stringify(sourceFiles.slice(0, 5), null, 2));
  } catch (error) {
    console.error("[Doctor] BOS check failed:", error.message);
    if (error.details) console.error(JSON.stringify(error.details, null, 2));
  }

  console.log("[Doctor] Checking CloudFlow auth with migrationList");
  try {
    const cloudflow = new CloudFlowClient(config);
    const list = await cloudflow.listMigrations();
    const taskCount = Array.isArray(list?.data?.result) ? list.data.result.length : 0;
    console.log(`[Doctor] CloudFlow migrationList ok; visible tasks: ${taskCount}`);
  } catch (error) {
    console.error("[Doctor] CloudFlow check failed:", error.message);
    if (error.details) console.error(JSON.stringify(error.details, null, 2));
  }

  console.log("[Doctor] Checking APaaS destination presence");
  try {
    const verification = await verifyApaasObjects(config, sourceFiles);
    console.log("[Doctor] APaaS verification snapshot:", JSON.stringify(redact({
      prefix: verification.prefix,
      expectedCount: verification.expectedCount,
      presentCount: verification.presentCount,
      missingCount: verification.missingCount,
      missing: verification.missing.slice(0, 10),
      sample: verification.sample
    }), null, 2));
  } catch (error) {
    console.error("[Doctor] APaaS check failed:", error.message);
    if (error.details) console.error(JSON.stringify(error.details, null, 2));
  }

  console.log("[Doctor] CloudFlow create payload preview:");
  console.log(JSON.stringify(redact(payload), null, 2));
}

async function writeReport(config, report) {
  await fs.mkdir(config.reportDir, { recursive: true });
  const fileName = `migration-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  const target = path.join(config.reportDir, fileName);
  await fs.writeFile(target, JSON.stringify(redact(report), null, 2));
  return target;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig(args);
  validateConfig(config, { dryRun: args.dryRun });

  const payload = buildMigrationPayload(config);
  console.log("[Config]", JSON.stringify(redact({
    cloudflowEndpoint: config.cloudflowEndpoint,
    cloudflowApiStyle: config.cloudflowApiStyle,
    cloudflowAuthMode: config.cloudflowAuthMode,
    taskName: config.taskName,
    source: {
      provider: "BOS",
      endpoint: config.bosEndpoint,
      bucket: config.bosBucket,
      prefixes: config.bosSourcePrefixes
    },
    destination: {
      provider: "APAAS",
      endpoint: config.apaasEndpoint,
      appID: config.apaasAppId,
      prefix: config.apaasDestPrefix,
      region: config.apaasRegion
    },
    strategy: config.strategy,
    qps: config.qps
  }), null, 2));

  if (args.dryRun) {
    console.log("[DryRun] CloudFlow create payload:");
    console.log(JSON.stringify(redact(payload), null, 2));
    return;
  }

  if (args.doctor) {
    await runDoctor(config, payload);
    return;
  }

  let sourceFiles = [];
  let sourceListError = null;
  if (!args.skipSourceList) {
    console.log(`[BOS] Listing source files under ${config.bosSourcePrefixes.join(", ")}`);
    try {
      const bos = new BosSourceClient(config);
      for (const prefix of config.bosSourcePrefixes) {
        sourceFiles.push(...await bos.listObjects(prefix));
      }
      sourceFiles.sort((a, b) => a.key.localeCompare(b.key));
      console.log(`[BOS] Found ${sourceFiles.length} source files`);
    } catch (error) {
      sourceListError = {
        ok: false,
        error: error.message,
        details: error.details || null
      };
      console.error("[BOS] Source listing failed; continuing with CloudFlow migration creation.");
      if (error.details) console.error(JSON.stringify(error.details, null, 2));
    }
  }

  const cloudflow = new CloudFlowClient(config);
  const taskIds = args.taskId ? [args.taskId] : pickTaskIds(await cloudflow.createMigration(payload));
  console.log(`[CloudFlow] Task IDs: ${taskIds.join(", ")}`);

  if (args.createOnly) {
    const reportPath = await writeReport(config, { taskIds, payload });
    console.log(`[Report] ${reportPath}`);
    return;
  }

  const tasks = [];
  for (const taskId of taskIds) {
    tasks.push(await pollTask(cloudflow, taskId, config));
  }

  const migrationResults = [];
  for (const taskId of taskIds) {
    migrationResults.push({
      taskId,
      result: (await cloudflow.getMigrationResult(taskId)).data
    });
  }

  let verification = null;
  if (sourceFiles.length) {
    console.log(`[APaaS] Verifying expected objects under ${config.apaasDestPrefix}`);
    try {
      verification = await verifyApaasObjects(config, sourceFiles);
      console.log(`[APaaS] Present ${verification.presentCount}/${verification.expectedCount}; missing=${verification.missingCount}`);
    } catch (error) {
      verification = {
        ok: false,
        error: error.message,
        details: error.details || null
      };
      console.error("[APaaS] Verification failed; migration task result will still be reported.");
      if (error.details) console.error(JSON.stringify(error.details, null, 2));
    }
  } else {
    console.log("[APaaS] Source file list is empty or skipped; destination verification was skipped.");
  }

  const report = {
    createdAt: new Date().toISOString(),
    taskIds,
    payload,
    sourceFiles,
    sourceListError,
    tasks,
    migrationResults,
    verification
  };
  const reportPath = await writeReport(config, report);
  console.log(`[Report] ${reportPath}`);

  const taskFailures = tasks.filter((task) => !FINAL_SUCCESS.has(task.final.runningStatus));
  const verificationFailed = verification && verification.ok === false;
  const missingCount = verification?.missingCount || 0;
  if (taskFailures.length || verificationFailed || missingCount > 0) {
    process.exitCode = 2;
    console.error("[Result] Migration flow finished, but at least one validation check failed. Check the report for details.");
  } else {
    console.log("[Result] Migration flow succeeded and expected APaaS objects are present.");
  }
}

main().catch((error) => {
  process.exitCode = 1;
  console.error(error?.stack || error?.message || String(error));
  if (error?.details) {
    console.error(JSON.stringify(error.details, null, 2));
  }
});
