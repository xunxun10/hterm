'use strict';

const crypto = require('crypto');
const { promisify } = require('util');
const scryptAsync = promisify(crypto.scrypt);

const DEK_AAD = 'hterm-dek-v1';
const PAYLOAD_AAD = 'hterm-payload-v1';
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };
const KEY_LEN = 32;

function newDataKey() {
  return crypto.randomBytes(KEY_LEN);
}

async function deriveKey(secret, salt, params) {
  var p = Object.assign({}, SCRYPT, params || {});
  return scryptAsync(Buffer.from(String(secret), 'utf8'), salt, KEY_LEN, {
    N: p.N, r: p.r, p: p.p, maxmem: p.maxmem
  });
}

function aesEncrypt(key, plain, aad) {
  var iv = crypto.randomBytes(12);
  var cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  var data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64')
  };
}

function aesDecrypt(key, box, aad) {
  var iv = Buffer.from(box.iv, 'base64');
  var tag = Buffer.from(box.tag, 'base64');
  var data = Buffer.from(box.data, 'base64');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('invalid ciphertext');
  }
  var decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

async function wrapDekWithSecret(dek, secret, kdfParams) {
  var salt = crypto.randomBytes(16);
  var params = Object.assign({}, SCRYPT, kdfParams || {});
  var kek = await deriveKey(secret, salt, params);
  try {
    var box = aesEncrypt(kek, dek, DEK_AAD);
    return {
      kdf: 'scrypt',
      N: params.N, r: params.r, p: params.p,
      salt: salt.toString('base64'),
      iv: box.iv, tag: box.tag, data: box.data
    };
  } finally {
    zero(kek);
  }
}

async function unwrapDekWithSecret(wrap, secret) {
  if (!wrap || wrap.kdf !== 'scrypt') throw new Error('unsupported wrap');
  var salt = Buffer.from(wrap.salt, 'base64');
  var kek = await deriveKey(secret, salt, { N: wrap.N, r: wrap.r, p: wrap.p });
  try {
    return aesDecrypt(kek, wrap, DEK_AAD);
  } finally {
    zero(kek);
  }
}

function wrapDekWithKey(dek, kek) {
  return aesEncrypt(kek, dek, DEK_AAD);
}

function unwrapDekWithKey(wrap, kek) {
  return aesDecrypt(kek, wrap, DEK_AAD);
}

function encryptPayload(dek, payload) {
  return aesEncrypt(dek, Buffer.from(JSON.stringify(payload), 'utf8'), PAYLOAD_AAD);
}

function decryptPayload(dek, box) {
  var buf = aesDecrypt(dek, box, PAYLOAD_AAD);
  try {
    return JSON.parse(buf.toString('utf8'));
  } finally {
    zero(buf);
  }
}

function zero(buf) {
  if (Buffer.isBuffer(buf)) {
    try { buf.fill(0); } catch (e) {}
  }
}

module.exports = {
  DEK_AAD, PAYLOAD_AAD, SCRYPT, KEY_LEN,
  newDataKey, deriveKey, aesEncrypt, aesDecrypt,
  wrapDekWithSecret, unwrapDekWithSecret,
  wrapDekWithKey, unwrapDekWithKey,
  encryptPayload, decryptPayload, zero
};
