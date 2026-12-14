import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import activeKeyJson from "../../src/services/updates/update-public-key.json";
import standbyKeyJson from "../../src/services/updates/update-public-key-standby.json";
import { bakedUpdatePublicKeyRing, updatePublicKeyRing } from "../../src/services/updates/keyring";
import { checkUpdatePublicJwk, signUpdateManifest, verifyUpdateManifest } from "../../src/services/updates/verify";
import { UPDATE_MANIFEST_VERSION, type UpdateManifestV1 } from "../../src/services/updates/manifest";

/**
 * El anillo existe para que perder la clave firmante no vuelva a dejar sin OTA a
 * los equipos instalados: la reserva se fija en el bundle un release ANTES de
 * necesitarla. Estas pruebas fijan ese contrato, no la implementación.
 */

const LEGACY_LOST_KEY = {
  kty: "EC",
  crv: "P-256",
  x: "FGn_uP649oYTljOnoGWDKxXtdb_vuDKjNd55FlIjlQE",
  y: "bilDRYR0a3aYLymu4X5EaO61ETiBQxGTVFRIgSqFw8g"
};

function manifest(overrides: Partial<UpdateManifestV1> = {}): UpdateManifestV1 {
  return {
    v: UPDATE_MANIFEST_VERSION,
    version: "1.3.34",
    channel: "stable",
    releasedAt: "2026-12-13T00:00:00.000Z",
    rollout: 100,
    keyId: "palmyra-stable-2026-12",
    artifacts: [
      {
        platform: "windows",
        name: "PALMYRA-POS-Setup.exe",
        url: "https://github.com/Cristian0311/palmyra/releases/download/v1.3.34/PALMYRA-POS-Setup.exe",
        sha256: "0".repeat(64),
        bytes: 1024
      }
    ],
    ...overrides
  };
}

async function es256Pair() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify"
  ]);
  return { private: pair.privateKey, public: await crypto.subtle.exportKey("jwk", pair.publicKey) };
}

test("el build fija dos claves válidas y distintas: activa primero, reserva después", () => {
  const ring = bakedUpdatePublicKeyRing();

  assert.equal(ring.length, 2, "activa + reserva, ni una ni tres");
  assert.equal(ring[0].kid, activeKeyJson.kid);
  assert.equal(ring[1].kid, standbyKeyJson.kid);
  assert.notEqual(ring[0].x, ring[1].x, "la reserva no puede ser la misma clave");
  for (const jwk of ring) assert.deepEqual(checkUpdatePublicJwk(jwk), { ok: true });
});

test("la clave perdida en 2026-11 quedó fuera del anillo", () => {
  const ring = bakedUpdatePublicKeyRing();
  const coords = new Set(ring.map((jwk) => `${jwk.x}|${jwk.y}`));

  assert.equal(coords.has(`${LEGACY_LOST_KEY.x}|${LEGACY_LOST_KEY.y}`), false,
    "la pública legada no debe aceptar manifiestos nuevos");
  assert.equal(ring.some((jwk) => jwk.kid === "palmyra-stable-2026-11"), false);
});

test("updatePublicKeyRing pone la clave del llamador al frente y no duplica", () => {
  const withForeign = updatePublicKeyRing(LEGACY_LOST_KEY);
  assert.equal(withForeign.length, 3, "la clave inyectada se suma, no reemplaza");
  assert.equal(withForeign[0].x, LEGACY_LOST_KEY.x);
  assert.equal(withForeign[1].x, activeKeyJson.x, "después siguen las incrustadas en orden");

  const withBaked = updatePublicKeyRing(activeKeyJson as JsonWebKey);
  assert.equal(withBaked.length, 2, "una incrustada repetida no entra dos veces");

  assert.deepEqual(updatePublicKeyRing(null).length, 2, "sin clave extra el anillo es el incrustado");
  // Coordenadas ajenas y bien formadas: lo único que la hace rechazable es `d`.
  const leaky = { ...LEGACY_LOST_KEY, d: "aGVsbG8td29ybGQtSG9sYS1NdW5kby0wMTIzNDU2Nzg5" } as JsonWebKey;
  assert.equal(updatePublicKeyRing(leaky).length, 2,
    "una JWK con componente privada no entra al anillo");
  assert.equal(updatePublicKeyRing(leaky).some((jwk) => jwk.x === LEGACY_LOST_KEY.x), false);
});

test("la firma de la reserva se acepta mientras la activa esté en el anillo", async () => {
  const active = await es256Pair();
  const standby = await es256Pair();
  const signedByStandby = await signUpdateManifest(manifest(), standby.private, "palmyra-stable-2026-12-standby");

  const accepted = await verifyUpdateManifest(signedByStandby, {
    publicJwk: active.public,
    publicJwks: [active.public, standby.public],
    requireSignature: true
  });
  assert.deepEqual(accepted, { ok: true });

  // Sin la reserva en el anillo, el mismo manifiesto no vale: el anillo manda.
  const rejected = await verifyUpdateManifest(signedByStandby, {
    publicJwk: active.public,
    publicJwks: [active.public],
    requireSignature: true
  });
  assert.deepEqual(rejected, { ok: false, reason: "invalid-signature" });
});

test("un manifiesto alterado se rechaza aunque el anillo tenga la clave correcta", async () => {
  const active = await es256Pair();
  const standby = await es256Pair();
  const ring = [active.public, standby.public];
  const signed = await signUpdateManifest(manifest(), active.private);

  assert.deepEqual(
    await verifyUpdateManifest({ ...signed, version: "9.9.9" }, { publicJwk: ring[0], publicJwks: ring, requireSignature: true }),
    { ok: false, reason: "invalid-signature" }
  );
  assert.deepEqual(
    await verifyUpdateManifest({ ...signed, artifacts: [{ ...signed.artifacts[0], sha256: "1".repeat(64) }] },
      { publicJwk: ring[0], publicJwks: ring, requireSignature: true }),
    { ok: false, reason: "invalid-signature" }
  );
});

test("las entradas inválidas del anillo se ignoran y la clave buena sigue verificando", async () => {
  const good = await es256Pair();
  const signed = await signUpdateManifest(manifest(), good.private);
  const junk = { kty: "RSA", n: "x" } as unknown as JsonWebKey;

  const result = await verifyUpdateManifest(signed, {
    publicJwk: junk,
    publicJwks: [junk, good.public],
    requireSignature: true
  });
  assert.deepEqual(result, { ok: true });

  // Y si TODO el anillo es basura, el motivo sigue siendo invalid-key (no se
  // disfraza de invalid-signature), para que el UI diga «clave dudosa».
  const allJunk = await verifyUpdateManifest(signed, {
    publicJwk: junk,
    publicJwks: [junk],
    requireSignature: true
  });
  assert.deepEqual(allJunk, { ok: false, reason: "invalid-key" });
});

test("cada ruta de verificación pasa el anillo, no una sola clave", () => {
  const read = (rel: string) => readFileSync(resolve(process.cwd(), rel), "utf8").replace(/\r\n?/g, "\n");

  const desktop = read("src/desktop/mainRuntime.ts");
  const desktopAt = desktop.indexOf("verifyUpdateManifest(manifest, {");
  assert.ok(desktopAt > 0, "la guarda del escritorio sigue verificando el manifiesto");
  assert.match(desktop.slice(desktopAt, desktopAt + 400), /publicJwks:\s*updatePublicKeyRing\(/,
    "el guardión del escritorio tiene que verificar contra el anillo");

  const web = read("src/services/updates/runtime.ts");
  const webAt = web.indexOf("publicJwks: updatePublicKeyRing(");
  assert.ok(webAt > 0, "el runtime web construye el anillo al crear el cliente");
  assert.ok(web.lastIndexOf("publicJwk,") < webAt, "la clave única sigue entrando, como primaria");

  const client = read("src/services/updates/client.ts");
  assert.match(client, /verifyUpdateManifest\(manifest,\s*\{[^}]*publicJwks:\s*keyRing/s,
    "el cliente verifica con el anillo resuelto");
});
