/**
 * Genera el par ES256 (EC P-256) que firma `update-manifest.json`.
 *
 * Uso:
 *   node scripts/gen-update-signing-key.mjs --key-id <kid> [--out <dir>] [--force]
 *   node scripts/gen-update-signing-key.mjs --pub-only <ruta.pem> [--key-id <kid>]
 *
 * Escribe en `<dir>` (por defecto `../.secrets`, hermano del repo y nunca dentro
 * del árbol versionado):
 *   - `<kid>.pem`          privada PKCS8: lo que lee --key / UPDATE_SIGNING_KEY
 *   - `<kid>.pub.jwk.json` pública JWK lista para el bundle
 *   - `<kid>.copy.json`    rutas + huella, para el registro de custodia
 *
 * Nunca imprime material privado: solo rutas y la huella SHA-256 del SPKI.
 * Sin `--force` no sobrescribe: perder un .pem es irreversible.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const DEFAULT_SECRETS_DIR = path.resolve(ROOT, "..", ".secrets");
const PUBLIC_JWK_FIELDS = ["kty", "crv", "x", "y"];
const CURVE = "P-256";

function fail(message) {
  console.error(`ABORT: ${message}`);
  process.exit(2);
}

function usage() {
  console.log(`Uso: node scripts/gen-update-signing-key.mjs --key-id <kid> [--out <dir>] [--force]
       node scripts/gen-update-signing-key.mjs --pub-only <ruta.pem> [--key-id <kid>]

  --key-id <kid>    Identificador de clave que queda en el manifiesto.
  --out <dir>       Carpeta de secretos (por defecto ${DEFAULT_SECRETS_DIR}).
  --pub-only <pem>  Solo deriva la JWK pública de un PEM existente (no escribe).
  --force           Permite sobrescribir archivos ya existentes.`);
}

function toPublicJwk(jwk, keyId) {
  const clean = {};
  for (const field of PUBLIC_JWK_FIELDS) clean[field] = jwk[field];
  return { ...clean, kid: keyId, alg: "ES256", use: "sig" };
}

function spkiFingerprint(publicKey) {
  const der = publicKey.export({ format: "der", type: "spki" });
  return createHash("sha256").update(der).digest("hex");
}

/** Clave pública + huella a partir de un PEM PKCS8, sin tocar el disco. */
function describePem(pem, keyId) {
  let privateKey;
  try {
    privateKey = createPrivateKey({ key: pem, format: "pem" });
  } catch {
    fail("el archivo indicado no es una clave privada PEM legible");
  }
  const publicKey = createPublicKey(privateKey);
  const jwk = publicKey.export({ format: "jwk" });
  if (jwk.kty !== "EC" || jwk.crv !== CURVE) fail("la clave no es EC P-256 (ES256)");
  return { publicJwk: toPublicJwk(jwk, keyId || "sin-kid"), spki: spkiFingerprint(publicKey) };
}

const argv = process.argv.slice(2);
const options = { keyId: "", out: DEFAULT_SECRETS_DIR, force: false, pubOnly: "" };
for (let i = 0; i < argv.length; i += 1) {
  const flag = argv[i];
  if (flag === "--help" || flag === "-h") { usage(); process.exit(0); }
  else if (flag === "--force") options.force = true;
  else if (flag === "--key-id") options.keyId = String(argv[++i] || "").trim();
  else if (flag === "--out") options.out = path.resolve(argv[++i] || "");
  else if (flag === "--pub-only") options.pubOnly = path.resolve(argv[++i] || "");
  else fail(`flag desconocido ${flag}`);
}

if (options.pubOnly) {
  if (!existsSync(options.pubOnly)) fail(`no existe ${options.pubOnly}`);
  const derived = describePem(readFileSync(options.pubOnly, "utf8"), options.keyId);
  console.log(JSON.stringify(derived.publicJwk, null, 2));
  console.log(`huella SPKI: ${derived.spki}`);
  process.exit(0);
}

if (!options.keyId) fail("falta --key-id");
if (!/^[A-Za-z0-9._-]{4,64}$/.test(options.keyId)) {
  fail("--key-id debe ser corto y sin espacios (letras, dígitos, . _ -)");
}

const pemPath = path.join(options.out, `${options.keyId}.pem`);
const pubPath = path.join(options.out, `${options.keyId}.pub.jwk.json`);
const copyPath = path.join(options.out, `${options.keyId}.copy.json`);
for (const target of [pemPath, pubPath]) {
  if (existsSync(target) && !options.force) {
    fail(`ya existe ${target}. Usa --force solo si quieres perder la clave vigente.`);
  }
}

mkdirSync(options.out, { recursive: true });

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const privateJwk = privateKey.export({ format: "jwk" });
if (privateJwk.kty !== "EC" || privateJwk.crv !== CURVE || typeof privateJwk.d !== "string") {
  fail("el par generado no es EC P-256 utilizable");
}
const publicJwk = toPublicJwk(publicKey.export({ format: "jwk" }), options.keyId);
const pem = privateKey.export({ format: "pem", type: "pkcs8" });

writeFileSync(pemPath, pem, { mode: 0o600 });
writeFileSync(pubPath, `${JSON.stringify(publicJwk, null, 2)}\n`, { mode: 0o644 });
writeFileSync(
  copyPath,
  `${JSON.stringify({
    keyId: options.keyId,
    algorithm: "ES256",
    privatePem: pemPath,
    publicJwk: pubPath,
    spkiSha256: spkiFingerprint(publicKey),
    createdAt: new Date().toISOString()
  }, null, 2)}\n`,
  { mode: 0o600 }
);

console.log(`key-id:        ${options.keyId}`);
console.log(`privada (PEM): ${pemPath}`);
console.log(`pública (JWK): ${pubPath}`);
console.log(`registro:      ${copyPath}`);
console.log(`huella SPKI:   ${spkiFingerprint(publicKey)}`);
console.log("\nJWK pública para el bundle:");
console.log(JSON.stringify(publicJwk, null, 2));
process.exit(0);
