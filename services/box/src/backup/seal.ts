// A backup's encryption: the box seals each snapshot to a public key (BACKUP_PUBLIC_KEY) whose private half stays on
// the owner's Mac, so the bucket holds only ciphertext (the site-token secret, API-key hashes and IPs the database
// keeps) and a copy is opened only where that key is (infra/box/backup-open.ts). New code.
//
// Format "SGBK1": the magic line, the AES-256-GCM key wrapped with RSA-OAEP (SHA-256) under the public key (2-byte
// length, then the bytes), a 12-byte random base IV, then the plaintext in chunks of CHUNK bytes, each as a 4-byte
// length and its AES-GCM ciphertext (tag included). A chunk's IV is the base IV with its index in the last 8 bytes, and
// its additional data is its index and a final flag, so chunks can be neither reordered nor cut off: a copy that does
// not end on a final chunk, or that was changed anywhere, does not open. Only the public key is on the box: the box can
// seal but never open, and a sealed copy changed in the bucket fails its tags.

import { createReadStream, createWriteStream } from "node:fs";
import { once } from "node:events";

export const MAGIC = "SGBK1\n";
/** Plaintext bytes per chunk: memory stays at a few MiB however large the snapshot. */
export const CHUNK = 1 << 20;
const RSA = { name: "RSA-OAEP", hash: "SHA-256" } as const;

function chunkIv(base: Uint8Array, index: number): Uint8Array<ArrayBuffer> {
  const iv = new Uint8Array(base);
  const view = new DataView(iv.buffer);
  view.setUint32(4, Math.floor(index / 2 ** 32) ^ view.getUint32(4));
  view.setUint32(8, (index >>> 0) ^ view.getUint32(8));
  return iv;
}

function chunkAad(index: number, final: boolean): Uint8Array<ArrayBuffer> {
  const aad = new Uint8Array(9);
  const view = new DataView(aad.buffer);
  view.setUint32(0, Math.floor(index / 2 ** 32));
  view.setUint32(4, index >>> 0);
  aad[8] = final ? 1 : 0;
  return aad;
}

/** BACKUP_PUBLIC_KEY: base64 of an RSA public key in SPKI DER (backup-key.ts prints one). Throws when it is not one. */
export async function importPublicKey(b64: string): Promise<CryptoKey> {
  const der = Buffer.from(b64.trim(), "base64");
  const key = await crypto.subtle.importKey("spki", der, RSA, false, ["wrapKey"]);
  const bits = (key.algorithm as unknown as { modulusLength: number }).modulusLength;
  if (bits < 3072) throw new Error(`BACKUP_PUBLIC_KEY is a ${bits}-bit RSA key: at least 3072 bits`);
  return key;
}

/** Seals the file at `src` to `publicKeyB64`, writing `dst`. */
export async function sealFile(src: string, dst: string, publicKeyB64: string): Promise<void> {
  const pub = await importPublicKey(publicKeyB64);
  const aes = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt"]);
  const wrapped = new Uint8Array(await crypto.subtle.wrapKey("raw", aes, pub, RSA));
  const base = crypto.getRandomValues(new Uint8Array(12));
  const out = createWriteStream(dst);
  const write = async (b: Uint8Array) => {
    if (!out.write(b)) await once(out, "drain");
  };
  const len = (n: number, bytes: number) => {
    const b = new Uint8Array(bytes);
    const v = new DataView(b.buffer);
    if (bytes === 2) v.setUint16(0, n);
    else v.setUint32(0, n);
    return b;
  };
  try {
    await write(new TextEncoder().encode(MAGIC));
    await write(len(wrapped.length, 2));
    await write(wrapped);
    await write(base);
    let index = 0;
    let pending: Uint8Array | null = null;
    const seal = async (plain: Uint8Array, final: boolean) => {
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: chunkIv(base, index), additionalData: chunkAad(index, final) }, aes, new Uint8Array(plain)));
      await write(len(ct.length, 4));
      await write(ct);
      index++;
    };
    // one chunk held back, so the last one (possibly empty) carries the final flag
    for await (const piece of createReadStream(src, { highWaterMark: CHUNK })) {
      const buf = new Uint8Array(piece as Buffer);
      if (pending) await seal(pending, false);
      pending = buf;
    }
    await seal(pending ?? new Uint8Array(0), true);
  } finally {
    out.end();
    await once(out, "close");
  }
}

/** Opens a sealed file with the RSA private key (PKCS#8 DER), writing the plaintext to `dst`. Throws on any change. */
export async function openFile(src: string, dst: string, privateKeyPkcs8: Uint8Array): Promise<void> {
  const priv = await crypto.subtle.importKey("pkcs8", new Uint8Array(privateKeyPkcs8), RSA, false, ["unwrapKey"]);
  const data = new Uint8Array(await Bun.file(src).arrayBuffer());
  const magic = new TextEncoder().encode(MAGIC);
  if (data.length < magic.length + 2 || !magic.every((b, i) => data[i] === b)) throw new Error("not a sealed Sagitta backup (no SGBK1 header)");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let at = magic.length;
  const wlen = view.getUint16(at);
  at += 2;
  const aes = await crypto.subtle.unwrapKey("raw", data.subarray(at, at + wlen), priv, RSA, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  at += wlen;
  const base = data.subarray(at, at + 12);
  at += 12;
  const out = createWriteStream(dst, { mode: 0o600 });
  let index = 0;
  let ended = false;
  try {
    while (at < data.length) {
      if (ended) throw new Error("bytes after the final chunk");
      if (at + 4 > data.length) throw new Error("a chunk is cut off");
      const n = view.getUint32(at);
      at += 4;
      if (at + n > data.length) throw new Error("a chunk is cut off");
      const ct = data.subarray(at, at + n);
      at += n;
      const final = at === data.length;
      let plain: ArrayBuffer;
      try {
        plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: chunkIv(base, index), additionalData: chunkAad(index, final) }, aes, new Uint8Array(ct));
      } catch {
        throw new Error(`chunk ${index} does not open: the copy was changed or cut off`);
      }
      if (!out.write(new Uint8Array(plain))) await once(out, "drain");
      index++;
      ended = final;
    }
    if (!ended) throw new Error("no final chunk: the copy was cut off");
  } finally {
    out.end();
    await once(out, "close");
  }
}
