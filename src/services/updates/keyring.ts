import activeJson from "./update-public-key.json";
import standbyJson from "./update-public-key-standby.json";
import { checkUpdatePublicJwk } from "./verify";

/**
 * Anillo de claves públicas aceptadas para verificar `update-manifest.json`.
 *
 * La activa firma cada release; la de reserva se fija en el cliente ANTES de
 * hacer falta, así que perder la primera (o que se comprometa) no deja sin canal
 * de actualización a los equipos ya instalados: se firma con la reserva y las
 * versiones viejas la aceptan. Aquí solo entra una pública cuya privada vive fuera
 * del repositorio y bajo custodia documentada en docs/ARCHITECTURE.md.
 */

function sanitize(jwk: unknown): JsonWebKey | null {
  if (!jwk || typeof jwk !== "object" || Array.isArray(jwk)) return null;
  if (checkUpdatePublicJwk(jwk).ok !== true) return null;
  const record = jwk as Record<string, unknown>;
  const clean: JsonWebKey & { kid?: string } = {
    kty: "EC",
    crv: "P-256",
    x: String(record.x),
    y: String(record.y)
  };
  if (typeof record.kid === "string" && record.kid.trim() !== "") {
    clean.kid = record.kid.trim();
  }
  return clean;
}

/** Claves incrustadas en el build, ordenadas: activa primero, reserva después. */
export function bakedUpdatePublicKeyRing(): JsonWebKey[] {
  const ring: JsonWebKey[] = [];
  const seen = new Set<string>();
  for (const candidate of [activeJson, standbyJson]) {
    const clean = sanitize(candidate);
    if (!clean) continue;
    const fingerprint = `${clean.x}|${clean.y}`;
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    ring.push(clean);
  }
  return ring;
}

/**
 * Anillo efectivo: la clave que pase el llamador (entorno de rotación o
 * inyección de pruebas) al frente, seguida de las incrustadas. Una clave
 * inválida no entra; si `primary` es la misma que una incrustada no se duplica.
 */
export function updatePublicKeyRing(primary?: JsonWebKey | null): JsonWebKey[] {
  const ring: JsonWebKey[] = [];
  const seen = new Set<string>();
  const push = (clean: JsonWebKey | null) => {
    if (!clean) return;
    const fingerprint = `${clean.x}|${clean.y}`;
    if (seen.has(fingerprint)) return;
    seen.add(fingerprint);
    ring.push(clean);
  };
  push(sanitize(primary));
  for (const candidate of bakedUpdatePublicKeyRing()) push(candidate);
  return ring;
}
