/**
 * Contrato de carga diferida (test de contrato sobre fuentes + comportamiento).
 *
 * Una PWA/APK con caché vieja puede pedir un chunk que ya no existe. `lazy()`
 * sin reintento lanza dentro del render: React desmonta la pantalla y, peor
 * todavía, main.tsx detecta el mensaje como "módulo dinámico no cargado" y
 * recarga la app entera. Si eso ocurre a mitad de una venta en el POS, el
 * carrito se pierde. Por eso TODA ruta diferida debe pasar por lazyWithRetry y
 * NINGÚN import suelto (precalentamiento, escáner) puede quedar sin capturar.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const srcRoot = path.join(process.cwd(), 'src');

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSourceFiles(full));
    else if (/\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

const sources = listSourceFiles(srcRoot);
const rel = (file: string) => path.relative(process.cwd(), file).replace(/\\/g, '/');

test('toda carga diferida usa lazyWithRetry, nunca lazy() directo', () => {
  assert.ok(sources.length > 200, 'no se recorrió src completo');
  const offenders: string[] = [];
  for (const file of sources) {
    const text = fs.readFileSync(file, 'utf8');
    if (/\blazy\s*\(\s*\(\s*\)\s*=>\s*import\(/.test(text)) offenders.push(rel(file));
  }
  assert.deepEqual(offenders, [], 'lazy() sin reintiento en: ' + offenders.join(', '));
});

test('el único lazy() del proyecto vive en src/lib/lazyChunk.ts', () => {
  const users = sources
    .filter((file) => /\blazy\s*\(/.test(fs.readFileSync(file, 'utf8')))
    .map(rel);
  assert.deepEqual(users, ['src/lib/lazyChunk.ts']);
});

test('quien usa lazyWithRetry lo importa desde lib/lazyChunk', () => {
  for (const file of sources) {
    const text = fs.readFileSync(file, 'utf8');
    if (!/\blazyWithRetry\s*\(/.test(text)) continue;
    if (rel(file) === 'src/lib/lazyChunk.ts') continue;
    assert.match(text, /import\s*\{[^}]*lazyWithRetry[^}]*\}\s*from\s*["'][^"']*lib\/lazyChunk["']/,
      `${rel(file)} usa lazyWithRetry sin importarlo de lib/lazyChunk`);
  }
});

test('el import del escáner de cámara captura su rechazo', () => {
  const text = fs.readFileSync(path.join(srcRoot, 'modules/pos/hooks/usePOSScanner.ts'), 'utf8');
  const start = text.indexOf('void import("html5-qrcode")');
  assert.notEqual(start, -1, 'desapareció el import del escáner');
  const cleanupAt = text.indexOf('scanner.clear()', start);
  assert.notEqual(cleanupAt, -1, 'el escáner debe limpiarse al desmontar');
  const block = text.slice(start, cleanupAt);
  assert.match(block, /\.catch\s*\(/, 'el import del escáner puede escapar hasta main.tsx y recargar el POS');
  assert.match(block, /setPosError\(/, 'el fallo del escáner debe decirle al cajero qué hacer');
});

test('el precalentamiento de rutas nunca deja un rechazo sin capturar', () => {
  const text = fs.readFileSync(path.join(srcRoot, 'App.tsx'), 'utf8');
  const bare = text.match(/void\s+import\([^)]*\)\s*;/g) || [];
  assert.deepEqual(bare, [], 'import de precarga sin .catch: ' + bare.join(' | '));
});

// --- comportamiento de importWithRetry / guardedChunkReload ---

type ReloadSpy = { calls: number };

function installDom(spy: ReloadSpy, online: boolean) {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: online }, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', {
    value: {
      setTimeout,
      sessionStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
      },
      location: { reload: () => { spy.calls += 1; } },
    },
    configurable: true, writable: true,
  });
  return () => {
    for (const key of ['navigator', 'window']) {
      Object.defineProperty(globalThis, key, { value: undefined, configurable: true, writable: true });
    }
  };
}

test('un chunk que vuelve a tiempo no genera reintento ni recarga', async () => {
  const spy: ReloadSpy = { calls: 0 };
  const restore = installDom(spy, true);
  try {
    const { importWithRetry } = await import('../../src/lib/lazyChunk.ts');
    let attempts = 0;
    const mod = { default: () => null };
    const result = await importWithRetry(async () => { attempts += 1; return mod; });
    assert.equal(result, mod);
    assert.equal(attempts, 1);
    assert.equal(spy.calls, 0);
  } finally {
    restore();
  }
});

test('un chunk roto se reintenta una vez y si sigue roto recarga una sola vez', async () => {
  const spy: ReloadSpy = { calls: 0 };
  const restore = installDom(spy, true);
  try {
    const { importWithRetry } = await import('../../src/lib/lazyChunk.ts');
    let attempts = 0;
    await assert.rejects(
      importWithRetry(async () => { attempts += 1; throw new Error('Failed to fetch dynamically imported module'); }),
      /dynamically imported module/,
    );
    assert.equal(attempts, 2, 'debe reintentar el import exactamente una vez');
    assert.equal(spy.calls, 1, 'debe recargar para reconciliar shell y chunks');
  } finally {
    restore();
  }
});

test('sin conexión no se recarga: el chunk no se puede descargar', async () => {
  const spy: ReloadSpy = { calls: 0 };
  const restore = installDom(spy, false);
  try {
    const { importWithRetry } = await import('../../src/lib/lazyChunk.ts');
    let attempts = 0;
    await assert.rejects(
      importWithRetry(async () => { attempts += 1; throw new Error('chunk load failed'); }),
      /chunk load failed/,
    );
    assert.equal(attempts, 2);
    assert.equal(spy.calls, 0, 'recargar offline deja al usuario peor que el error visible');
  } finally {
    restore();
  }
});
