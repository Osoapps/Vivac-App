// Precálculo de Vivac Alpps para toda la región (Alpes bávaros, Tirol, Salzburgo y Alta Austria).
// Se ejecuta en GitHub Actions, no en el móvil.
//
//   node tools/precalcular.mjs teselas [parte] [partes]   descarga y calcula las teselas de esa parte
//   node tools/precalcular.mjs unir                       junta las teselas en los ficheros que usa la app
//
// Variables: SALIDA (carpeta, por defecto build), LIMITE_MIN (minutos antes de dejar de empezar teselas),
// RENOVAR_DIAS (rehace teselas más antiguas), FORZAR=1 (rehace todas), SOLO (lista de ids de tesela).
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import * as C from '../core.js';
import * as S from '../sitios.js';

const require = createRequire(import.meta.url);
let sharpMod = null;
const sharp = (...a) => (sharpMod ||= (() => { try { return require('sharp'); } catch { return require(process.env.SHARP || '/opt/npm-tools/node_modules/sharp'); } })())(...a);

const RAIZ = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SALIDA = path.resolve(process.env.SALIDA || path.join(RAIZ, 'build'));
const CRUDO = path.join(SALIDA, 'crudo'), PUBLICO = path.join(SALIDA, 'publico');
const rules = JSON.parse(await fs.readFile(path.join(RAIZ, 'rules.json'), 'utf8'));

export const TAM = 0.25;                          // lado de tesela en grados
export const AREA = [9.5, 46.6, 15.0, 48.0];      // oeste, sur, este, norte
// Límite norte por región, para quedarnos con la parte de montaña.
const TOPE_NORTE = { bayern: 47.8, oberoesterreich: 47.98, tirol: 90, salzburg: 90 };
const DISTANCIAS = [50, 100, 150, 200, 300];
const MODALIDADES = ['vivac', 'tienda'];
const CELDA_M = 250, PEND_MAX = 15;
const ALT_MIN = 800;                              // no se buscan sitios por debajo de esta altitud
const REG = ['otra', 'frontera', ...Object.keys(rules.regiones)];
const CATS = Object.keys(C.CATEGORIAS);
const DEM = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const OVERPASS = (process.env.OVERPASS || [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
].join(',')).split(',');
const UA = 'VivacAlpps/1.0 (app personal; https://github.com/Osoapps/Vivac-App)';
const inicio = Date.now();
const log = (...a) => console.log(`[${((Date.now() - inicio) / 60000).toFixed(1)} min]`, ...a);
const espera = (ms) => new Promise((r) => setTimeout(r, ms));
const r5 = (v) => Math.round(v * 1e5) / 1e5;

// ---------- Red ----------
let ultimaConsulta = 0;
export async function overpass(q, etiqueta) {
  let ultimo = '';
  for (const pausa of [0, 20000, 60000, 120000]) {
    if (pausa) { log(`  ${etiqueta}: ${ultimo}; reintento en ${pausa / 1000} s`); await espera(pausa); }
    for (const url of OVERPASS) {
      const hueco = 1500 - (Date.now() - ultimaConsulta);
      if (hueco > 0) await espera(hueco);
      ultimaConsulta = Date.now();
      try {
        const r = await fetch(url, {
          method: 'POST', body: 'data=' + encodeURIComponent(q), signal: AbortSignal.timeout(240000),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
        });
        if (r.ok) {
          const j = await r.json();
          if (j.remark && /runtime error|timed out|out of memory/i.test(j.remark)) ultimo = `${new URL(url).hostname}: ${j.remark}`;
          else return j.elements || [];
        } else ultimo = `${new URL(url).hostname} respondió ${r.status}`;
      } catch (e) { ultimo = `${new URL(url).hostname}: ${e.name === 'TimeoutError' ? 'tardó demasiado' : e.message}`; }
    }
  }
  throw new Error(`No se pudo descargar ${etiqueta}: ${ultimo}`);
}

const cacheDem = new Map();
async function teselaDem(x, y) {
  const k = `${x}/${y}`;
  if (cacheDem.has(k)) return cacheDem.get(k);
  let datos = null;
  for (let intento = 0; intento < 3 && !datos; intento++) {
    try {
      const r = await fetch(DEM.replace('{z}', 12).replace('{x}', x).replace('{y}', y), { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(60000) });
      if (r.status === 404) break;
      if (r.ok) datos = await sharp(Buffer.from(await r.arrayBuffer())).ensureAlpha().raw().toBuffer();
    } catch { await espera(2000); }
  }
  if (cacheDem.size > 400) cacheDem.clear();
  cacheDem.set(k, datos);
  return datos;
}
async function relieve(bbox) {
  const datos = new Map();
  for (const [, x, y] of C.tilesForBbox(bbox, 12)) datos.set(`${x}/${y}`, await teselaDem(x, y));
  return (lon, lat) => {
    const [px, py] = C.lonLatToPixel(lon, lat, 12);
    const d = datos.get(`${Math.floor(px / 256)}/${Math.floor(py / 256)}`);
    if (!d) return NaN;
    const i = ((Math.floor(py) % 256) * 256 + (Math.floor(px) % 256)) * 4;
    return C.terrarium(d[i], d[i + 1], d[i + 2]);
  };
}

// ---------- Regiones (límites de los Länder) ----------
async function leerJson(f, def = null) { try { return JSON.parse(await fs.readFile(f, 'utf8')); } catch { return def; } }
async function escribirJson(f, v) { await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, JSON.stringify(v)); }

export async function limitesRegiones() {
  const cache = path.join(CRUDO, 'regiones.json');
  let lista = await leerJson(cache);
  if (!lista) {
    const nombres = Object.values(rules.regiones).flatMap((r) => r.osm_nombres);
    const q = `[out:json][timeout:240];relation["boundary"="administrative"]["admin_level"="4"]["name"~"^(${nombres.join('|')})$"];out geom;`;
    const els = await overpass(q, 'los límites de las regiones');
    lista = [];
    for (const el of els) {
      const id = C.regionIdFromName(el.tags?.name, rules);
      const sh = C.elementToShape(el);
      if (id !== 'otra' && sh) lista.push({ id, outer: sh.outer.map((r) => r.map(([x, y]) => [r5(x), r5(y)])), inner: sh.inner.map((r) => r.map(([x, y]) => [r5(x), r5(y)])), bbox: sh.bbox });
    }
    if (!lista.length) throw new Error('No se encontraron los límites de las regiones');
    await escribirJson(cache, lista);
  }
  return lista.map((r) => ({ ...r, idx: REG.indexOf(r.id), segs: segmentos(r) }));
}
function segmentos(sh) {
  const segs = [];
  for (const ring of [...sh.outer, ...sh.inner]) for (let i = 1; i < ring.length; i++) segs.push([ring[i - 1][0], ring[i - 1][1], ring[i][0], ring[i][1]]);
  return segs;
}
export function regionDe(regiones, lon, lat) {
  for (const r of regiones) if (lon >= r.bbox[0] && lon <= r.bbox[2] && lat >= r.bbox[1] && lat <= r.bbox[3] && C.pointInShape(lon, lat, r)) return r.id;
  return 'otra';
}

// Región de cada celda por barrido de filas (regla par-impar). Devuelve índices de REG.
export function rasterRegiones(g, regiones) {
  const out = new Uint8Array(g.cols * g.rows);
  const y0 = g.s, y1 = g.s + g.rows * g.dLat;
  for (const r of regiones) {
    const segs = r.segs.filter(([, ya, , yb]) => Math.max(ya, yb) >= y0 && Math.min(ya, yb) <= y1);
    if (!segs.length) continue;
    for (let j = 0; j < g.rows; j++) {
      const y = g.s + (j + 0.5) * g.dLat, xs = [];
      for (const [xa, ya, xb, yb] of segs) if ((ya > y) !== (yb > y)) xs.push(xa + ((y - ya) * (xb - xa)) / (yb - ya));
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const i0 = Math.max(0, Math.ceil((xs[k] - g.w) / g.dLon - 0.5)), i1 = Math.min(g.cols - 1, Math.floor((xs[k + 1] - g.w) / g.dLon - 0.5));
        for (let i = i0; i <= i1; i++) out[j * g.cols + i] = r.idx;
      }
    }
  }
  // Franja de frontera: celdas junto a otra región distinta (si alguna de las dos tiene normas).
  const fr = new Uint8Array(out.length);
  for (let j = 0; j < g.rows; j++) for (let i = 0; i < g.cols; i++) {
    const a = out[j * g.cols + i];
    for (const [di, dj] of [[1, 0], [0, 1], [1, 1], [1, -1]]) {
      const ii = i + di, jj = j + dj;
      if (ii < 0 || jj < 0 || ii >= g.cols || jj >= g.rows) continue;
      const b = out[jj * g.cols + ii];
      if (a !== b && (a > 1 || b > 1)) { fr[j * g.cols + i] = 1; fr[jj * g.cols + ii] = 1; }
    }
  }
  for (let k = 0; k < out.length; k++) if (fr[k]) out[k] = 1;
  return out;
}

// ---------- Teselas ----------
export const idTesela = (ix, iy) => `${ix}_${iy}`;
export const bboxTesela = (ix, iy) => [ix * TAM, iy * TAM, (ix + 1) * TAM, (iy + 1) * TAM];

export function listaTeselas(regiones) {
  const res = [];
  for (let ix = Math.floor(AREA[0] / TAM); ix < Math.ceil(AREA[2] / TAM); ix++)
    for (let iy = Math.floor(AREA[1] / TAM); iy < Math.ceil(AREA[3] / TAM); iy++) {
      const [w, s, e, n] = bboxTesela(ix, iy);
      let dentro = false;
      for (let a = 0; a < 7 && !dentro; a++) for (let b = 0; b < 7 && !dentro; b++) {
        const lon = w + ((a + 0.5) * (e - w)) / 7, lat = s + ((b + 0.5) * (n - s)) / 7;
        const reg = regionDe(regiones, lon, lat);
        if (reg !== 'otra' && lat <= (TOPE_NORTE[reg] ?? 90)) dentro = true;
      }
      if (dentro) res.push(idTesela(ix, iy));
    }
  return res;
}

// Douglas-Peucker en metros.
function simplificar(c, tol = 4) {
  if (c.length < 3) return c;
  const ml = 111320 * Math.cos((c[0][1] * Math.PI) / 180), keep = new Uint8Array(c.length);
  keep[0] = keep[c.length - 1] = 1;
  const pila = [[0, c.length - 1]];
  while (pila.length) {
    const [a, b] = pila.pop();
    let dmax = 0, im = -1;
    const ax = c[a][0] * ml, ay = c[a][1] * 111320, bx = c[b][0] * ml, by = c[b][1] * 111320, L = Math.hypot(bx - ax, by - ay);
    for (let i = a + 1; i < b; i++) {
      const px = c[i][0] * ml, py = c[i][1] * 111320;
      const d = L ? Math.abs((bx - ax) * (ay - py) - (ax - px) * (by - ay)) / L : Math.hypot(px - ax, py - ay);
      if (d > dmax) { dmax = d; im = i; }
    }
    if (dmax > tol) { keep[im] = 1; pila.push([a, im], [im, b]); }
  }
  return c.filter((_, i) => keep[i]);
}
const tocaBbox = (c, [w, s, e, n]) => c.some(([x, y]) => x >= w && x <= e && y >= s && y <= n);

export async function procesarTesela(id, regiones) {
  const [ix, iy] = id.split('_').map(Number);
  const b = bboxTesela(ix, iy), M = 0.01, bb = [b[0] - M, b[1] - M, b[2] + M, b[3] + M];
  // 1. OpenStreetMap
  const elementos = [];
  for (const [parte, nombre] of Object.entries(C.PARTES)) elementos.push(...await overpass(C.overpassFeaturesQuery(bb, parte).replace('[timeout:90]', '[timeout:200]'), `${nombre} (${id})`));
  const caminosEls = await overpass(C.overpassCaminosQuery(bb).replace('[timeout:90]', '[timeout:200]'), `senderos (${id})`);
  const vistos = new Set();
  const capas = C.buildFeatures(elementos.filter((el) => { const k = `${el.type}/${el.id}`; if (vistos.has(k)) return false; vistos.add(k); return true; }));
  const caminos = C.caminosDe(caminosEls);
  // 2. Relieve
  const altura = await relieve([bb[0] - 0.005, bb[1] - 0.005, bb[2] + 0.005, bb[3] + 0.005]);
  // 3. Rejilla legal de 250 m
  const g = C.makeGrid(b, CELDA_M), N = g.cols * g.rows;
  const reg = rasterRegiones(g, regiones);
  const cats = new Uint16Array(N), nm = new Int16Array(N).fill(-1), fl = new Uint8Array(N);
  const e = new Int16Array(N), sl = new Int8Array(N), nombres = [];
  const idxNombre = (n) => { let i = nombres.indexOf(n); if (i < 0) { i = nombres.length; nombres.push(n); } return i; };
  C.rasterize(g, capas.forest, (k) => { fl[k] |= 1; });
  C.rasterize(g, capas.glacier, (k) => { fl[k] |= 2; });
  C.rasterize(g, capas.water, (k) => { fl[k] |= 4; });
  // Los espacios más estrictos dan nombre a la celda.
  const orden = ['sonderschutz', 'nationalpark', 'naturschutz', 'ruhegebiet', 'landschaftsschutz', 'naturpark', 'natura2000', 'otro'];
  const prot = [...capas.protected].sort((a, c) => orden.indexOf(c.cat) - orden.indexOf(a.cat));
  C.rasterize(g, prot, (k, sh) => { cats[k] |= 1 << CATS.indexOf(sh.cat); nm[k] = idxNombre(sh.name); });
  for (let k = 0; k < N; k++) {
    const [lon, lat] = C.cellCenter(g, k % g.cols, Math.floor(k / g.cols));
    const h = altura(lon, lat), s = C.slopeDeg(altura, lon, lat);
    e[k] = Number.isFinite(h) ? Math.round(h) : -32768;
    sl[k] = Number.isFinite(s) ? Math.round(s) : -1;
  }
  const celdaEn = (lon, lat) => {
    const i = Math.floor((lon - g.w) / g.dLon), j = Math.floor((lat - g.s) / g.dLat);
    if (i < 0 || j < 0 || i >= g.cols || j >= g.rows) return null;
    const k = j * g.cols + i;
    return { k, region: REG[reg[k]], cats: CATS.filter((_, c) => cats[k] & (1 << c)), forest: !!(fl[k] & 1), glacier: !!(fl[k] & 2), water: !!(fl[k] & 4) };
  };
  // 4. Sitios de vivac
  const cands = S.candidatos(caminos, { maxD: 300 }).filter((p) => p.lon >= b[0] && p.lon < b[2] && p.lat >= b[1] && p.lat < b[3]);
  const idxF = (l) => new S.IndiceFormas(l);
  const ctx = { altura, celda: celdaEn, bosque: idxF(capas.forest), glaciar: idxF(capas.glacier), lagos: idxF(capas.water), rules, pendMax: PEND_MAX };
  const agua = new S.IndicePuntos(capas.agua);
  const sitios = {};
  for (const modalidad of MODALIDADES) {
    const ok = S.evaluarCandidatos(cands, { ...ctx, modalidad })
      .filter((p) => { const c = celdaEn(p.lon, p.lat); return c && p.e >= ALT_MIN && p.lat <= (TOPE_NORTE[c.region] ?? 90); });
    sitios[modalidad] = {};
    for (const D of DISTANCIAS) {
      sitios[modalidad][D] = S.agruparSitios(ok, D, { agua, refugios: capas.huts, pendMax: PEND_MAX, max: 1e6 }).map((x) => {
        const c = celdaEn(x.lon, x.lat);
        return {
          lon: r5(x.lon), lat: r5(x.lat), e: x.e, s: x.s, d: x.d, area: x.area, agua: x.agua, refugio: x.refugio, puntos: Math.round(x.puntos * 10) / 10,
          reg: reg[c.k], cats: cats[c.k], nombre: nm[c.k] >= 0 ? nombres[nm[c.k]] : null,
        };
      });
    }
  }
  // 5. Ficheros
  const publico = {
    v: 1, id, fecha: new Date().toISOString(), b, g, REG, CATS, nombres,
    reg: [...reg], cats: [...cats], nm: [...nm], fl: [...fl], e: [...e], s: [...sl],
    caminos: caminos.filter((c) => tocaBbox(c.c, bb)).map((c) => ({ c: simplificar(c.c), g: c.g, n: c.n })),
  };
  const refugios = capas.huts.filter((h) => h.lon >= b[0] && h.lon < b[2] && h.lat >= b[1] && h.lat < b[3])
    .map((h) => ({ name: h.name, type: h.type, lon: r5(h.lon), lat: r5(h.lat), ele: h.ele }));
  const crudo = { id, fecha: publico.fecha, sitios, refugios };
  await escribirJson(path.join(PUBLICO, 't', `${id}.json`), publico);
  await escribirJson(path.join(CRUDO, 't', `${id}.json`), crudo);
  // En GitHub Actions cada máquina entrega solo las teselas que ha calculado.
  if (process.env.NUEVAS) {
    await escribirJson(path.join(process.env.NUEVAS, 'publico', 't', `${id}.json`), publico);
    await escribirJson(path.join(process.env.NUEVAS, 'crudo', 't', `${id}.json`), crudo);
  }
  return { caminos: publico.caminos.length, sitios: sitios.vivac[150].length };
}

// ---------- Unir ----------
function suprimir(filas, sep = 240) {
  filas.sort((a, b) => b.puntos - a.puntos);
  const R = 0.004, m = new Map(), out = [];
  for (const f of filas) {
    const cx = Math.floor(f.lon / R), cy = Math.floor(f.lat / R);
    let choca = false;
    for (let x = cx - 1; x <= cx + 1 && !choca; x++) for (let y = cy - 1; y <= cy + 1 && !choca; y++)
      for (const o of m.get(`${x},${y}`) || []) if (C.haversine(f.lat, f.lon, o.lat, o.lon) < sep) { choca = true; break; }
    if (choca) continue;
    out.push(f);
    const k = `${cx},${cy}`; if (!m.has(k)) m.set(k, []); m.get(k).push(f);
  }
  return out;
}

// Zonas de montaña de OSM (natural=mountain_range) y buscador de lugares.
async function lugares() {
  const cache = path.join(CRUDO, 'lugares.json');
  const previo = await leerJson(cache);
  if (previo?.v === 2 && Date.now() - (previo.t || 0) < 20 * 864e5) return previo;
  const b = `${AREA[1]},${AREA[0]},${AREA[3]},${AREA[2]}`;
  const sierras = [
    ...await overpass(`[out:json][timeout:240];node["natural"="mountain_range"]["name"](${b});out;`, 'las zonas de montaña (puntos)'),
    ...await overpass(`[out:json][timeout:240];(way["natural"="mountain_range"]["name"](${b});relation["natural"="mountain_range"]["name"](${b}););out tags bb;`, 'las zonas de montaña (áreas)'),
  ];
  const picos = await overpass(`[out:json][timeout:240];node["natural"="peak"]["name"]["ele"](${b});out;`, 'los picos');
  const pueblos = await overpass(`[out:json][timeout:240];node["place"~"^(town|village|hamlet)$"]["name"](${b});out;`, 'los pueblos');
  const nombre = (t) => t['name:de'] || t.name;
  const l = {
    v: 2, t: Date.now(),
    sierras: sierras.map((el) => {
      const bb = el.bounds ? [r5(el.bounds.minlon), r5(el.bounds.minlat), r5(el.bounds.maxlon), r5(el.bounds.maxlat)] : null;
      return { n: nombre(el.tags), lon: r5(el.lon ?? (bb ? (bb[0] + bb[2]) / 2 : NaN)), lat: r5(el.lat ?? (bb ? (bb[1] + bb[3]) / 2 : NaN)), bb };
    }).filter((x) => x.n && Number.isFinite(x.lon)),
    picos: picos.map((el) => ({ n: nombre(el.tags), lon: r5(el.lon), lat: r5(el.lat), ele: Math.round(parseFloat(el.tags.ele)) || null })).filter((x) => (x.ele ?? 0) >= 1000),
    pueblos: pueblos.map((el) => ({ n: nombre(el.tags), lon: r5(el.lon), lat: r5(el.lat), t: el.tags.place })),
  };
  await escribirJson(cache, l);
  return l;
}

export async function unir(regiones) {
  const dir = path.join(CRUDO, 't');
  const ficheros = (await fs.readdir(dir).catch(() => [])).filter((f) => f.endsWith('.json'));
  const teselas = [], refugios = [], capas = {};
  for (const m of MODALIDADES) { capas[m] = {}; for (const D of DISTANCIAS) capas[m][D] = []; }
  for (const f of ficheros) {
    const t = await leerJson(path.join(dir, f));
    if (!t) continue;
    teselas.push(t.id);
    refugios.push(...t.refugios);
    for (const m of MODALIDADES) for (const D of DISTANCIAS) capas[m][D].push(...(t.sitios[m]?.[D] || []).filter((x) => x.e >= ALT_MIN));
  }
  // Refugios únicos; cada sitio apunta al suyo por índice.
  const listaRef = [], vistosRef = new Set(), porNombre = new Map();
  for (const h of refugios) {
    const k = `${h.name}|${h.lon.toFixed(3)}|${h.lat.toFixed(3)}`;
    if (vistosRef.has(k)) continue;
    vistosRef.add(k);
    if (!porNombre.has(h.name)) porNombre.set(h.name, []);
    porNombre.get(h.name).push(listaRef.length);
    listaRef.push([h.lon, h.lat, h.name, h.type, h.ele ? Math.round(parseFloat(h.ele)) || null : null]);
  }
  const refugioIdx = (x) => {
    if (!x.refugio) return -1;
    let best = -1, bd = Infinity;
    for (const i of porNombre.get(x.refugio.name) || []) { const d = C.haversine(x.lat, x.lon, listaRef[i][1], listaRef[i][0]); if (d < bd) { bd = d; best = i; } }
    return best;
  };
  // Tabla única de sitios. La última columna es una máscara: bit i = vivac a DISTANCIAS[i], bit 5+i = tienda.
  const tabla = [], clave = new Map(), nombres = [];
  const nombreIdx = (n) => { if (n == null) return -1; let i = nombres.indexOf(n); if (i < 0) { i = nombres.length; nombres.push(n); } return i; };
  const recuento = {};
  MODALIDADES.forEach((m, im) => {
    recuento[m] = {};
    DISTANCIAS.forEach((D, id) => {
      const elegidos = suprimir(capas[m][D]);
      recuento[m][D] = elegidos.length;
      for (const x of elegidos) {
        const k = `${x.lon},${x.lat}`;
        if (!clave.has(k)) {
          clave.set(k, tabla.length);
          tabla.push([Math.round(x.lon * 1e5), Math.round(x.lat * 1e5), x.e, x.s, x.d, x.area, x.agua ?? -1,
            x.refugio ? x.refugio.d : -1, refugioIdx(x), x.reg, x.cats, nombreIdx(x.nombre), -1, 0]);
        }
        tabla[clave.get(k)][13] |= 1 << (im * DISTANCIAS.length + id);
      }
    });
  });
  // Zonas: cada sitio va a la zona de montaña pequeña que lo contiene o cuyo centro está a menos de 10 km;
  // si no hay ninguna, a los alrededores del pueblo más cercano.
  const L = await lugares().catch(async (err) => { log('Sin lugares nuevos:', err.message); return (await leerJson(path.join(CRUDO, 'lugares.json'))) || { sierras: [], picos: [], pueblos: [] }; });
  const area = (bb) => (bb[2] - bb[0]) * (bb[3] - bb[1]);
  const pequeñas = L.sierras.filter((z) => !z.bb || area(z.bb) < 0.12);
  const conBb = pequeñas.filter((z) => z.bb).sort((a, b) => area(a.bb) - area(b.bb));
  const pueblos = L.pueblos.filter((p) => p.t === 'town'), aldeas = L.pueblos.filter((p) => p.t === 'village');
  const cercano = (lista, lat, lon, max) => { let best = null, bd = max; for (const z of lista) { const d = C.haversine(lat, lon, z.lat, z.lon); if (d < bd) { bd = d; best = z; } } return best; };
  const zonaDe = tabla.map(([x5, y5]) => {
    const lon = x5 / 1e5, lat = y5 / 1e5;
    const dentro = conBb.find((z) => lon >= z.bb[0] && lon <= z.bb[2] && lat >= z.bb[1] && lat <= z.bb[3]);
    if (dentro) return dentro.n;
    const sierra = cercano(pequeñas, lat, lon, 10000);
    if (sierra) return sierra.n;
    const p = cercano(pueblos, lat, lon, 20000) || cercano(aldeas, lat, lon, 12000);
    return p ? `Alrededores de ${p.n}` : null;
  });
  const zonas = new Map();
  zonaDe.forEach((n, i) => {
    if (!n) return;
    const [x5, y5] = tabla[i], lon = x5 / 1e5, lat = y5 / 1e5;
    const z = zonas.get(n) || { n, bb: [lon, lat, lon, lat], k: 0 };
    z.bb = [Math.min(z.bb[0], lon), Math.min(z.bb[1], lat), Math.max(z.bb[2], lon), Math.max(z.bb[3], lat)]; z.k++;
    zonas.set(n, z);
  });
  const listaZonas = [...zonas.values()].filter((z) => z.k >= 3).sort((a, b) => a.n.localeCompare(b.n, 'de'));
  const zIdx = new Map(listaZonas.map((z, i) => [z.n, i]));
  tabla.forEach((f, i) => { f[12] = zIdx.has(zonaDe[i]) ? zIdx.get(zonaDe[i]) : -1; });

  const fecha = new Date().toISOString();
  await escribirJson(path.join(PUBLICO, 'sitios.json'), {
    v: 2, fecha, REG, CATS, nombres, teselas: teselas.sort(), tam: TAM, distancias: DISTANCIAS, modalidades: MODALIDADES,
    campos: ['lon5', 'lat5', 'e', 's', 'd', 'area', 'agua', 'refugioD', 'refugio', 'reg', 'cats', 'nombre', 'zona', 'capas'],
    sitios: tabla,
    zonas: listaZonas.map((z) => ({ n: z.n, bb: z.bb.map(r5) })),
    refugios: listaRef,
  });
  await escribirJson(path.join(PUBLICO, 'lugares.json'), {
    picos: L.picos.map((p) => [p.n, p.lon, p.lat, p.ele]),
    pueblos: L.pueblos.map((p) => [p.n, p.lon, p.lat]),
  });
  log(`Unidas ${teselas.length} teselas: ${tabla.length} sitios distintos, ${listaZonas.length} zonas (${L.sierras.length} sierras en OSM), ${listaRef.length} refugios`);
  log('Zonas:', listaZonas.map((z) => `${z.n} (${z.k})`).join(', '));
  for (const m of MODALIDADES) log(`  ${m}: ${DISTANCIAS.map((D) => `${D} m → ${recuento[m][D]}`).join(' · ')}`);
}

// ---------- Principal ----------
async function principal() {
  const [orden = 'teselas', parte = '0', partes = '1'] = process.argv.slice(2);
  await fs.mkdir(CRUDO, { recursive: true });
  const regiones = await limitesRegiones();
  if (orden === 'unir') return unir(regiones);
  if (orden === 'lista') { console.log(JSON.stringify(listaTeselas(regiones))); return; }
  let lista = listaTeselas(regiones);
  if (process.env.SOLO) lista = lista.filter((id) => process.env.SOLO.split(',').includes(id));
  lista = lista.filter((_, i) => i % Number(partes) === Number(parte));
  const limite = Number(process.env.LIMITE_MIN || 300) * 60000, renovar = Number(process.env.RENOVAR_DIAS || 25) * 864e5;
  log(`Parte ${parte}/${partes}: ${lista.length} teselas`);
  let hechas = 0, fallos = 0, saltadas = 0;
  for (const id of lista) {
    const previa = await leerJson(path.join(CRUDO, 't', `${id}.json`));
    const existe = await fs.access(path.join(PUBLICO, 't', `${id}.json`)).then(() => true, () => false);
    if (!process.env.FORZAR && previa && existe && Date.now() - Date.parse(previa.fecha) < renovar) { saltadas++; continue; }
    if (Date.now() - inicio > limite) { log('Tiempo agotado: el resto queda para la próxima ejecución'); break; }
    try {
      const r = await procesarTesela(id, regiones);
      hechas++;
      log(`${id}: ${r.sitios} sitios (vivac, 150 m), ${r.caminos} senderos · ${hechas}/${lista.length}`);
    } catch (err) { fallos++; log(`${id}: FALLO ${err.message}`); }
  }
  log(`Fin: ${hechas} hechas, ${saltadas} al día, ${fallos} fallos`);
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  principal().catch((e) => { console.error(e); process.exit(1); });
}
