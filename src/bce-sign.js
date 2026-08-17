"use strict";

const crypto = require("node:crypto");

function bceTimestamp(date = new Date()) {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function hmacSha256Hex(key, message) {
  return crypto.createHmac("sha256", key).update(message, "utf8").digest("hex");
}

function percentEncode(input) {
  return encodeURIComponent(String(input))
    .replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function canonicalUri(pathname) {
  if (!pathname) return "/";
  return pathname
    .split("/")
    .map((part) => {
      try {
        return percentEncode(decodeURIComponent(part));
      } catch (_) {
        return percentEncode(part);
      }
    })
    .join("/");
}

function canonicalQuery(searchParams) {
  const pairs = [];
  for (const [key, value] of searchParams.entries()) {
    if (key.toLowerCase() === "authorization") continue;
    pairs.push([percentEncode(key), percentEncode(value)]);
  }
  pairs.sort(([ak, av], [bk, bv]) => (ak === bk ? av.localeCompare(bv) : ak.localeCompare(bk)));
  return pairs.map(([key, value]) => `${key}=${value}`).join("&");
}

function normalizeHeaderValue(value) {
  return String(value).trim().replace(/\s+/g, " ");
}

function headerLookup(headers) {
  const out = new Map();
  for (const [key, value] of Object.entries(headers || {})) {
    out.set(key.toLowerCase(), normalizeHeaderValue(value));
  }
  return out;
}

function canonicalHeaders(headers, signedHeaderNames) {
  const lookup = headerLookup(headers);
  const names = signedHeaderNames.map((name) => name.toLowerCase()).sort();
  const lines = [];
  for (const name of names) {
    const value = lookup.get(name);
    if (value === undefined) continue;
    lines.push(`${percentEncode(name)}:${percentEncode(value)}`);
  }
  return {
    canonicalHeaders: lines.join("\n"),
    signedHeaders: names.join(";")
  };
}

function signBceRequest({
  method,
  url,
  headers,
  accessKeyId,
  secretAccessKey,
  timestamp = bceTimestamp(),
  expirationSeconds = 1800,
  signedHeaderNames = ["host", "x-bce-date"]
}) {
  const target = url instanceof URL ? url : new URL(url);
  const signingHeaders = {
    ...headers,
    host: target.host,
    "x-bce-date": timestamp
  };
  const authPrefix = `bce-auth-v1/${accessKeyId}/${timestamp}/${expirationSeconds}`;
  const signingKey = hmacSha256Hex(secretAccessKey, authPrefix);
  const canonical = canonicalHeaders(signingHeaders, signedHeaderNames);
  const canonicalRequest = [
    String(method).toUpperCase(),
    canonicalUri(target.pathname),
    canonicalQuery(target.searchParams),
    canonical.canonicalHeaders
  ].join("\n");
  const signature = hmacSha256Hex(signingKey, canonicalRequest);
  const authorization = `${authPrefix}/${canonical.signedHeaders}/${signature}`;

  return {
    authorization,
    canonicalRequest,
    signedHeaders: canonical.signedHeaders,
    timestamp
  };
}

module.exports = {
  bceTimestamp,
  canonicalQuery,
  canonicalUri,
  percentEncode,
  signBceRequest
};
