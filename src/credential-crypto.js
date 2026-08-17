"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");

const DEFAULT_CLOUDFLOW_RSA_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQChKcFfV3FEDaOv2gTOOlRYm+Yk
fcKUtI81/B/klSidVRBtaL/d8s0nerJFv39gi42U5DFewKEMTJlWboAdvQfLshsH
D++x62x4XCFeFz7Uc4H30AXNVHLhB6S1oFlYWldjK+EQ/jpOFh+ct86cLf4pnMrp
tqG35j6d4hDDOtqY9wIDAQAB
-----END PUBLIC KEY-----`;

function readPublicKey(config) {
  if (config.cloudflowRsaPublicKeyPath) {
    return fs.readFileSync(config.cloudflowRsaPublicKeyPath, "utf8");
  }
  return DEFAULT_CLOUDFLOW_RSA_PUBLIC_KEY;
}

function rsaEncryptAndBase64(value, publicKey) {
  const encrypted = crypto.publicEncrypt(
    {
      key: publicKey,
      padding: crypto.constants.RSA_PKCS1_PADDING
    },
    Buffer.from(String(value), "utf8")
  );
  return encrypted.toString("base64");
}

function prepareBosCredential({ plain, encrypted, config }) {
  if (encrypted) return encrypted;
  if (!plain) return "";
  if (config.skipBosCredentialEncryption) return plain;
  return rsaEncryptAndBase64(plain, readPublicKey(config));
}

module.exports = {
  DEFAULT_CLOUDFLOW_RSA_PUBLIC_KEY,
  prepareBosCredential,
  rsaEncryptAndBase64
};
