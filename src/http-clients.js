"use strict";

const crypto = require("node:crypto");
const { signBceRequest, bceTimestamp } = require("./bce-sign");

function maskValue(value) {
  const text = String(value || "");
  if (!text) return "";
  if (text.length <= 8) return "****";
  return `${text.slice(0, 4)}...${text.slice(-4)}`;
}

function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (/authorization|token|secret|password|(^|[^a-z])sk$|(^|[^a-z])ak$/i.test(key)) {
      out[key] = maskValue(val);
    } else {
      out[key] = redact(val);
    }
  }
  return out;
}

function addQuery(url, query) {
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null) continue;
    if (value === true) url.searchParams.append(key, "");
    else url.searchParams.append(key, String(value));
  }
}

async function readResponse(response) {
  const text = await response.text();
  let data = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (_) {
    data = text;
  }
  return {
    ok: response.ok,
    status: response.status,
    statusText: response.statusText,
    headers: Object.fromEntries(response.headers.entries()),
    data
  };
}

class ApiError extends Error {
  constructor(message, details) {
    super(message);
    this.name = "ApiError";
    this.details = details;
  }
}

function extractXmlTag(block, tagName) {
  const pattern = new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`, "i");
  const match = String(block || "").match(pattern);
  return match ? match[1] : "";
}

function parseBosListResponse(body) {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const contents = body.contents || body.Contents || [];
    return {
      contents: contents.map((item) => ({
        key: item.key || item.Key || "",
        size: Number(item.size || item.Size || 0),
        raw: item
      })),
      truncated: body.isTruncated === true || body.IsTruncated === true || body.isTruncated === "true" || body.IsTruncated === "true",
      nextMarker: body.nextMarker || body.NextMarker || ""
    };
  }

  const text = String(body || "");
  if (!text.trim()) return { contents: [], truncated: false, nextMarker: "" };

  if (text.trim().startsWith("<")) {
    const contents = [];
    for (const match of text.matchAll(/<Contents>([\s\S]*?)<\/Contents>/gi)) {
      const block = match[1];
      contents.push({
        key: extractXmlTag(block, "Key"),
        size: Number(extractXmlTag(block, "Size") || 0),
        raw: block
      });
    }
    return {
      contents,
      truncated: /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(text) || /<IsTruncated>\s*1\s*<\/IsTruncated>/i.test(text),
      nextMarker: extractXmlTag(text, "NextMarker")
    };
  }

  try {
    return parseBosListResponse(JSON.parse(text));
  } catch (_) {
    return { contents: [], truncated: false, nextMarker: "" };
  }
}

function joinApaasPath(dir, name) {
  if (!name) return "";
  const base = dir.endsWith("/") ? dir : `${dir}/`;
  return `${base}${name}`.replace(/\/{2,}/g, "/");
}

class BceJsonClient {
  constructor({ endpoint, accessKeyId, secretAccessKey, expirationSeconds = 1800, authMode = "bce", cookie = "", preserveEndpointPath = false }) {
    this.endpoint = endpoint;
    this.accessKeyId = accessKeyId;
    this.secretAccessKey = secretAccessKey;
    this.expirationSeconds = expirationSeconds;
    this.authMode = authMode;
    this.cookie = cookie;
    this.preserveEndpointPath = preserveEndpointPath;
  }

  async request({ method, path, query, body, signedHeaderNames = ["host", "x-bce-date"] }) {
    const url = this.buildUrl(path);
    addQuery(url, query);
    const timestamp = bceTimestamp();
    const headers = {};
    if (this.authMode === "bce") {
      headers["x-bce-date"] = timestamp;
      headers["x-bce-request-id"] = crypto.randomUUID();
      if (this.preserveEndpointPath) {
        headers["x-requested-with"] = "XMLHttpRequest";
        headers.referer = "https://console.bce.baidu.com/cloudflow/";
      }
    } else {
      headers["x-requested-with"] = "XMLHttpRequest";
      headers.referer = "https://console.bce.baidu.com/cloudflow/";
      if (this.cookie) headers.cookie = this.cookie;
    }
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.authMode === "bce") {
      const signed = signBceRequest({
        method,
        url,
        headers,
        accessKeyId: this.accessKeyId,
        secretAccessKey: this.secretAccessKey,
        timestamp,
        expirationSeconds: this.expirationSeconds,
        signedHeaderNames
      });
      headers.authorization = signed.authorization;
    }

    const response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const result = await readResponse(response);
    result.url = url.toString();
    result.requestId = headers["x-bce-request-id"];
    if (!response.ok || result.data?.success === false) {
      throw new ApiError(`${method} ${url.pathname}${url.search} failed`, redact(result));
    }
    return result;
  }

  buildUrl(path) {
    if (/^https?:\/\//.test(path)) return new URL(path);
    if (this.preserveEndpointPath) {
      const base = this.endpoint.endsWith("/") ? this.endpoint : `${this.endpoint}/`;
      return new URL(path.replace(/^\/+/, ""), base);
    }
    return new URL(path, this.endpoint);
  }
}

class CloudFlowClient {
  constructor(config) {
    this.style = config.cloudflowApiStyle;
    this.locale = config.cloudflowLocale;
    this.client = new BceJsonClient({
      endpoint: config.cloudflowEndpoint,
      accessKeyId: config.cloudflowAk,
      secretAccessKey: config.cloudflowSk,
      expirationSeconds: config.cloudflowRequestExpireSeconds,
      authMode: config.cloudflowAuthMode,
      cookie: config.cloudflowCookie,
      preserveEndpointPath: config.cloudflowApiStyle === "console"
    });
  }

  consoleQuery(extra = {}) {
    return {
      locale: this.locale,
      _: Date.now(),
      ...extra
    };
  }

  async createMigration(payload) {
    if (this.style === "console") {
      return this.client.request({
        method: "POST",
        path: "v1/?migration",
        body: payload
      });
    }
    return this.client.request({
      method: "POST",
      path: "/v1/?migration",
      body: payload
    });
  }

  async listMigrations() {
    if (this.style === "console") {
      return this.client.request({
        method: "POST",
        path: "v1/listMigration",
        query: this.consoleQuery(),
        body: {
          pageNo: 1,
          pageSize: 10
        }
      });
    }
    return this.client.request({
      method: "GET",
      path: "/v1/?migrationList"
    });
  }

  async getMigration(taskId) {
    if (this.style === "console") {
      return this.client.request({
        method: "GET",
        path: `v1/?migration&taskId=${encodeURIComponent(taskId)}`
      });
    }
    return this.client.request({
      method: "GET",
      path: `/v1/?migration&taskId=${encodeURIComponent(taskId)}`
    });
  }

  async getMigrationResult(taskId) {
    if (this.style === "console") {
      return this.client.request({
        method: "GET",
        path: `v1/?migrationResult&taskId=${encodeURIComponent(taskId)}`
      });
    }
    return this.client.request({
      method: "GET",
      path: `/v1/?migrationResult&taskId=${encodeURIComponent(taskId)}`
    });
  }
}

class BosSourceClient {
  constructor(config) {
    this.endpoint = config.bosVerifyEndpoint || config.bosEndpoint;
    this.bucket = config.bosBucket;
    this.accessKeyId = config.bosAk;
    this.secretAccessKey = config.bosSk;
    this.listStyle = config.bosListStyle;
    this.maxKeys = config.bosListMaxKeys;
  }

  buildListUrl({ prefix, marker }) {
    const endpoint = new URL(this.endpoint);
    let url;
    if (this.listStyle === "virtual") {
      endpoint.hostname = `${this.bucket}.${endpoint.hostname}`;
      url = new URL("/", endpoint);
    } else if (this.listStyle === "v1") {
      url = new URL(`/v1/${encodeURIComponent(this.bucket)}`, endpoint);
    } else {
      url = new URL(`/${encodeURIComponent(this.bucket)}`, endpoint);
    }
    addQuery(url, {
      prefix,
      marker,
      maxKeys: String(this.maxKeys)
    });
    return url;
  }

  async listObjects(prefix) {
    const all = [];
    let marker = "";

    for (;;) {
      const url = this.buildListUrl({ prefix, marker });
      const timestamp = bceTimestamp();
      const headers = { "x-bce-date": timestamp };
      const signed = signBceRequest({
        method: "GET",
        url,
        headers,
        accessKeyId: this.accessKeyId,
        secretAccessKey: this.secretAccessKey,
        timestamp
      });
      headers.authorization = signed.authorization;
      const response = await fetch(url, { method: "GET", headers });
      const result = await readResponse(response);
      if (!response.ok) {
        throw new ApiError(`BOS ListObjects failed`, redact({ ...result, url: url.toString() }));
      }
      const parsed = parseBosListResponse(result.data);
      for (const item of parsed.contents) {
        if (!item.key) continue;
        if (item.key.endsWith("/")) continue;
        all.push(item);
      }
      if (!parsed.truncated) break;
      marker = parsed.nextMarker || all.at(-1)?.key || "";
      if (!marker) break;
    }

    return all;
  }
}

class ApaasDestinationClient {
  constructor(config) {
    this.endpoint = config.apaasEndpoint;
    this.appid = config.apaasAppId;
    this.spaceToken = config.apaasSpaceToken;
    this.pageSize = config.apaasListPageSize;
  }

  async request(path, query) {
    const url = new URL(path, this.endpoint);
    addQuery(url, {
      appid: this.appid,
      spacetoken: this.spaceToken,
      ...query
    });
    const response = await fetch(url);
    const result = await readResponse(response);
    result.url = url.toString().replace(this.spaceToken, maskValue(this.spaceToken));
    if (!response.ok || result.data?.errno) {
      throw new ApiError(`APAAS GET ${path} failed`, redact(result));
    }
    return result.data;
  }

  async listDir(dir, page = 1) {
    return this.request("/apaas/1.0/file/list", {
      dir,
      order: "name",
      desc: "0",
      page: String(page),
      num: String(this.pageSize)
    });
  }

  async listFilesRecursive(prefixes) {
    const files = [];
    const visitedDirs = new Set();
    const queue = [...prefixes];

    while (queue.length) {
      const dir = queue.shift();
      if (visitedDirs.has(dir)) continue;
      visitedDirs.add(dir);

      for (let page = 1; ; page += 1) {
        const data = await this.listDir(dir, page);
        const list = Array.isArray(data?.list) ? data.list : [];
        for (const item of list) {
          const itemPath = item.path || joinApaasPath(dir, item.server_filename || item.filename || item.name);
          if (!itemPath || itemPath === dir) continue;
          const isDir =
            item.category === 8 ||
            item.isdir === true ||
            item.isdir === 1 ||
            item.isdir === "1" ||
            item.isdirFlag === true ||
            item.isdirFlag === 1 ||
            item.isdirFlag === "1";
          if (isDir) {
            queue.push(itemPath.endsWith("/") ? itemPath : `${itemPath}/`);
          } else {
            files.push({
              path: itemPath,
              size: Number(item.size || 0),
              md5: item.md5 || item.content_md5 || "",
              serverFilename: item.server_filename || ""
            });
          }
        }

        const hasMore = data?.has_more === 1 || data?.has_more === true;
        if (!hasMore && list.length < this.pageSize) break;
        if (!list.length) break;
      }
    }

    files.sort((a, b) => a.path.localeCompare(b.path));
    return files;
  }
}

module.exports = {
  ApiError,
  ApaasDestinationClient,
  BosSourceClient,
  CloudFlowClient,
  maskValue,
  redact
};
