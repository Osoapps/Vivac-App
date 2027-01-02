// Puntos de vivac junto a senderos y rutas sobre la red de senderos. Sin DOM.
import { haversine, pointInShape, slopeDeg, evaluate } from './core.js';

const M_LAT = 111320;
const mLon = (lat) => 111320 * Math.cos((lat * Math.PI) / 180);
const r5 = (v) => Math.round(v * 1e5) / 1e5;
const ESTADOS_OK = ['permitido', 'condiciones', 'permiso'];

// ---------- Formas compactas e índices ----------

export const compactar = (sh) => ({ o: sh.outer.map((r) => r.map(([x, y]) => [r5(x), r5(y)])), i: sh.inner.map((r) => r.map(([x, y]) => [r5(x), r5(y)])), b: sh.bbox });
export const aForma = (c) => ({ outer: c.o, inner: c.i, bbox: c.b });

export class IndiceFormas {
  constructor(formas, celda = 0.005) {
    this.c = celda; this.f = formas; this.m = new Map();
    formas.forEach((f, k) => {
      const [w, s, e, n] = f.bbox;
      for (let x = Math.floor(w / celda); x <= Math.floor(e / celda); x++)
        for (let y = Math.floor(s / celda); y <= Math.floor(n / celda); y++) {
          const key = `${x},${y}`;
          if (!this.m.has(key)) this.m.set(key, []);
          this.m.get(key).push(k);
        }
    });
  }
  contiene(lon, lat) {
    const l = this.m.get(`${Math.floor(lon / this.c)},${Math.floor(lat / this.c)}`);
    return !!l && l.some((k) => pointInShape(lon, lat, this.f[k]));
  }
}

export class IndicePuntos {
  constructor(pts, celda = 0.003) {
    this.c = celda; this.m = new Map();
    for (const p of pts) {
      const key = `${Math.floor(p[0] / celda)},${Math.floor(p[1] / celda)}`;
      if (!this.m.has(key)) this.m.set(key, []);
      this.m.get(key).push(p);
    }
  }
  // Distancia en metros al punto más cercano, o null si no hay ninguno a menos de maxM.
  cercano(lon, lat, maxM) {
    const R = Math.ceil(maxM / (this.c * mLon(lat))) + 1;
    const cx = Math.floor(lon / this.c), cy = Math.floor(lat / this.c);
    let best = Infinity;
    for (let x = cx - R; x <= cx + R; x++) for (let y = cy - R; y <= cy + R; y++) {
      for (const p of this.m.get(`${x},${y}`) || []) {
        const d = Math.hypot((p[0] - lon) * mLon(lat), (p[1] - lat) * M_LAT);
        if (d < best) best = d;
      }
    }
    return best <= maxM ? best : null;
  }
}

// ---------- Nota del sitio (0-10, igual en todas las búsquedas) ----------

// Norma: si el sitio es válido (permitido o con condiciones) parte de un 5 (aprobado).
// El terreno suma hasta 5 más: llano 0-2, superficie 0-1, agua 0-2.
// Con "solo con permiso" no es válido por sí solo: nota = terreno, como mucho 4 (suspenso).
export function notaSitio({ s, area, agua, estado }) {
  const llano = s <= 3 ? 2 : s <= 8 ? 1 : 0;
  const superficie = area >= 8 ? 1 : 0;
  const aguaP = agua != null && agua <= 150 ? 2 : agua != null && agua <= 400 ? 1 : 0;
  const valido = estado === 'permitido' || estado === 'condiciones';
  const terreno = llano + superficie + aguaP;
  return { nota: valido ? 5 + terreno : Math.min(4, terreno), partes: { norma: valido ? 5 : 0, llano, superficie, agua: aguaP } };
}

// ---------- Candidatos a lo largo de los senderos ----------

export const DESPLAZAMIENTOS = [15, 40, 70, 100, 130, 160, 200, 250, 300];

// Puntos a ambos lados de cada sendero, cada `paso` metros, a varias distancias.
// Devuelve [{lon, lat, d}] con d = distancia al sendero más cercano (aprox.).
export function candidatos(caminos, { maxD = 300, paso = 50 } = {}) {
  const offs = DESPLAZAMIENTOS.filter((d) => d <= maxD);
  const best = new Map();
  for (const c of caminos) {
    if (c.g === 'VF') continue;
    let resto = 0;
    for (let i = 1; i < c.c.length; i++) {
      const [x0, y0] = c.c[i - 1], [x1, y1] = c.c[i];
      const lat = (y0 + y1) / 2, ml = mLon(lat);
      const dx = (x1 - x0) * ml, dy = (y1 - y0) * M_LAT, L = Math.hypot(dx, dy);
      if (!L) continue;
      const nx = -dy / L, ny = dx / L;
      let t = resto;
      for (; t < L; t += paso) {
        const px = x0 + ((x1 - x0) * t) / L, py = y0 + ((y1 - y0) * t) / L;
        for (const d of offs) for (const sg of [1, -1]) {
          const lon = px + (sg * nx * d) / ml, la = py + (sg * ny * d) / M_LAT;
          const k = `${Math.round((lon * ml) / 30)},${Math.round((la * M_LAT) / 30)}`;
          const prev = best.get(k);
          if (!prev || prev.d > d) best.set(k, { lon, lat: la, d });
        }
      }
      resto = t - L;
    }
  }
  // Distancia real al sendero más cercano (no solo al que generó el punto).
  const segs = new IndicePuntos([]), C = 0.002;
  segs.c = C;
  for (const c of caminos) for (let i = 1; i < c.c.length; i++) {
    const a = c.c[i - 1], b = c.c[i];
    for (let x = Math.floor(Math.min(a[0], b[0]) / C); x <= Math.floor(Math.max(a[0], b[0]) / C); x++)
      for (let y = Math.floor(Math.min(a[1], b[1]) / C); y <= Math.floor(Math.max(a[1], b[1]) / C); y++) {
        const k = `${x},${y}`;
        if (!segs.m.has(k)) segs.m.set(k, []);
        segs.m.get(k).push([a, b]);
      }
  }
  const out = [];
  for (const p of best.values()) {
    const ml = mLon(p.lat), R = Math.ceil(maxD / (C * ml)) + 1;
    const cx = Math.floor(p.lon / C), cy = Math.floor(p.lat / C);
    let dmin = p.d;
    for (let x = cx - R; x <= cx + R; x++) for (let y = cy - R; y <= cy + R; y++)
      for (const [a, b] of segs.m.get(`${x},${y}`) || []) dmin = Math.min(dmin, distSegmento(p, a, b, ml));
    if (dmin >= 8) out.push({ ...p, d: Math.round(dmin) });
  }
  return out;
}

function distSegmento(p, a, b, ml) {
  const ax = (a[0] - p.lon) * ml, ay = (a[1] - p.lat) * M_LAT, bx = (b[0] - p.lon) * ml, by = (b[1] - p.lat) * M_LAT;
  const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
  const t = L2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}

// Filtra candidatos por terreno y norma.
// ctx: { altura(lon,lat), celda(lon,lat) -> {region,cats,forest,glacier,water}|null,
//        bosque, glaciar, lagos: IndiceFormas|null, rules, modalidad, pendMax }
export function evaluarCandidatos(cands, ctx) {
  const ok = [];
  for (const c of cands) {
    const e = ctx.altura(c.lon, c.lat);
    if (!Number.isFinite(e)) continue;
    const s = slopeDeg(ctx.altura, c.lon, c.lat, 40);
    if (!Number.isFinite(s) || s > ctx.pendMax) continue;
    const cell = ctx.celda(c.lon, c.lat);
    if (!cell) continue;
    const forest = ctx.bosque ? ctx.bosque.contiene(c.lon, c.lat) : cell.forest;
    if (forest) continue;
    if (ctx.glaciar ? ctx.glaciar.contiene(c.lon, c.lat) : cell.glacier) continue;
    if (ctx.lagos ? ctx.lagos.contiene(c.lon, c.lat) : cell.water) continue;
    const v = evaluate({ ...cell, forest: false, elev: e }, ctx.modalidad, ctx.rules);
    if (!ESTADOS_OK.includes(v.estado)) continue;
    ok.push({ ...c, e: Math.round(e), s, estado: v.estado, regla: v.id });
  }
  return ok;
}

// Elige sitios entre los candidatos a menos de D m del sendero: puntúa cada punto
// (llano, superficie llana alrededor, agua, refugio, norma, cercanía al sendero),
// toma el mejor, descarta los que quedan a menos de `separacion` m y repite.
// extra: { agua: IndicePuntos|null, refugios: [{name,lat,lon}], pendMax, separacion? }
export function agruparSitios(ok, D, extra) {
  const pts = ok.filter((p) => p.d <= D);
  if (!pts.length) return [];
  const SEP = extra.separacion ?? 250, R = 60, ml = mLon(pts[0].lat);
  const indexar = (lista) => {
    const m = new Map();
    lista.forEach((p, i) => { const k = `${Math.floor((p.lon * ml) / R)},${Math.floor((p.lat * M_LAT) / R)}`; if (!m.has(k)) m.set(k, []); m.get(k).push(i); });
    return m;
  };
  const vecinos = (lista, m, p, r, fn) => {
    const cx = Math.floor((p.lon * ml) / R), cy = Math.floor((p.lat * M_LAT) / R), k = Math.ceil(r / R);
    for (let x = cx - k; x <= cx + k; x++) for (let y = cy - k; y <= cy + k; y++)
      for (const j of m.get(`${x},${y}`) || []) {
        const o = lista[j];
        if (Math.hypot((o.lon - p.lon) * ml, (o.lat - p.lat) * M_LAT) <= r) fn(j);
      }
  };
  // La superficie llana se cuenta con todos los puntos aptos, para que la nota no dependa de D.
  const mTodos = indexar(ok), mPts = indexar(pts);
  const cerca = (p, r, fn) => vecinos(pts, mPts, p, r, fn);
  const puntuados = pts.map((p) => {
    let area = 0; vecinos(ok, mTodos, p, R, () => { area++; });
    const agua = extra.agua ? extra.agua.cercano(p.lon, p.lat, 1000) : null;
    let refugio = null;
    for (const h of extra.refugios || []) {
      const d = haversine(p.lat, p.lon, h.lat, h.lon);
      if (d <= 3000 && (!refugio || d < refugio.d)) refugio = { name: h.name, d: Math.round(d) };
    }
    const { nota, partes } = notaSitio({ s: p.s, area, agua, estado: p.estado });
    // La nota manda; en caso de empate, menos pendiente, refugio cerca y cercanía al sendero.
    const puntos = nota * 100 - p.s - p.d / 100 + (refugio && refugio.d <= 1500 ? 1 : 0);
    return { p, area, agua, refugio, puntos, nota, partes };
  });
  const orden = puntuados.map((_, i) => i).sort((a, b) => puntuados[b].puntos - puntuados[a].puntos);
  const fuera = new Uint8Array(pts.length), sitios = [];
  for (const i of orden) {
    if (fuera[i]) continue;
    const { p, area, agua, refugio, puntos, nota, partes } = puntuados[i];
    sitios.push({ lon: p.lon, lat: p.lat, e: p.e, s: Math.round(p.s), d: Math.round(p.d), estado: p.estado, regla: p.regla, area, agua: agua != null ? Math.round(agua) : null, refugio, puntos, nota, partes });
    cerca(p, SEP, (j) => { fuera[j] = 1; });
    if (sitios.length >= (extra.max ?? 400)) break;
  }
  sitios.forEach((s, i) => { s.n = i + 1; });
  return sitios;
}

// ---------- Rutas ----------

// Tiempo de marcha (DIN 33466): 4 km/h en llano, 300 m/h de subida, 500 m/h de bajada.
export function horasDIN(dM, up, down) {
  const h = dM / 4000, v = up / 300 + down / 500;
  return Math.max(h, v) + Math.min(h, v) / 2;
}

const PENALIZA = { VF: 6, T6: 6, T5: 4, T4: 1.6 };

export function grafo(caminos, altura) {
  const idx = new Map(), nodes = [], adj = [];
  const id = ([x, y]) => {
    const k = `${x},${y}`;
    let i = idx.get(k);
    if (i === undefined) {
      i = nodes.length; idx.set(k, i);
      const e = altura(x, y);
      nodes.push([x, y, Number.isFinite(e) ? e : null]); adj.push([]);
    }
    return i;
  };
  for (const c of caminos) {
    const pen = PENALIZA[c.g] || 1;
    for (let i = 1; i < c.c.length; i++) {
      const a = id(c.c[i - 1]), b = id(c.c[i]);
      if (a === b) continue;
      const d = haversine(nodes[a][1], nodes[a][0], nodes[b][1], nodes[b][0]);
      const dz = nodes[a][2] != null && nodes[b][2] != null ? nodes[b][2] - nodes[a][2] : 0;
      adj[a].push([b, horasDIN(d, Math.max(dz, 0), Math.max(-dz, 0)) * pen, d, horasDIN(d, Math.max(dz, 0), Math.max(-dz, 0))]);
      adj[b].push([a, horasDIN(d, Math.max(-dz, 0), Math.max(dz, 0)) * pen, d, horasDIN(d, Math.max(-dz, 0), Math.max(dz, 0))]);
    }
  }
  return { nodes, adj };
}

export function nodoCercano(g, lon, lat) {
  let best = -1, bd = Infinity;
  const ml = mLon(lat);
  for (let i = 0; i < g.nodes.length; i++) {
    const n = g.nodes[i];
    const d = (n[0] - lon) ** 2 * ml * ml + (n[1] - lat) ** 2 * M_LAT * M_LAT;
    if (d < bd) { bd = d; best = i; }
  }
  return { i: best, d: Math.sqrt(bd) };
}

class Monticulo {
  constructor() { this.a = []; }
  push(v, p) { const a = this.a; a.push([p, v]); let i = a.length - 1; while (i) { const j = (i - 1) >> 1; if (a[j][0] <= a[i][0]) break; [a[i], a[j]] = [a[j], a[i]]; i = j; } }
  pop() {
    const a = this.a, top = a[0], last = a.pop();
    if (a.length) {
      a[0] = last; let i = 0;
      for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < a.length && a[l][0] < a[m][0]) m = l; if (r < a.length && a[r][0] < a[m][0]) m = r; if (m === i) break; [a[i], a[m]] = [a[m], a[i]]; i = m; }
    }
    return top;
  }
  get size() { return this.a.length; }
}

// Ruta más rápida de origen a destino ([lon,lat]) por los senderos.
// Devuelve { coords, perfil:[{d,t,e}], dist, subida, bajada, horas } o { error }.
export function ruta(g, origen, destino, altura) {
  if (!g.nodes.length) return { error: 'Esta zona no tiene senderos guardados.' };
  const s = nodoCercano(g, ...origen), t = nodoCercano(g, ...destino);
  if (s.d > 1500) return { error: `La salida está a ${(s.d / 1000).toFixed(1).replace('.', ',')} km del sendero más cercano.` };
  const N = g.nodes.length, dist = new Float64Array(N).fill(Infinity), prev = new Int32Array(N).fill(-1);
  const h = new Monticulo();
  dist[s.i] = 0; h.push(s.i, 0);
  while (h.size) {
    const [p, u] = h.pop();
    if (p > dist[u]) continue;
    if (u === t.i) break;
    for (const [v, w] of g.adj[u]) {
      const nd = p + w;
      if (nd < dist[v]) { dist[v] = nd; prev[v] = u; h.push(v, nd); }
    }
  }
  if (!Number.isFinite(dist[t.i])) return { error: 'No hay un camino por senderos entre la salida y este sitio.' };
  const camino = [];
  for (let u = t.i; u !== -1; u = prev[u]) camino.push(u);
  camino.reverse();

  const pts = camino.map((i) => [g.nodes[i][0], g.nodes[i][1], g.nodes[i][2]]);
  const eleDe = (lon, lat) => { const e = altura(lon, lat); return Number.isFinite(e) ? e : null; };
  if (s.d > 20) pts.unshift([origen[0], origen[1], eleDe(...origen)]);
  if (t.d > 20) pts.push([destino[0], destino[1], eleDe(...destino)]);

  const perfil = [{ d: 0, t: 0, e: pts[0][2] }];
  let D = 0, T = 0, up = 0, down = 0;
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0, e0] = pts[i - 1], [x1, y1, e1] = pts[i];
    const d = haversine(y0, x0, y1, x1), dz = e0 != null && e1 != null ? e1 - e0 : 0;
    const fuera = (i === 1 && s.d > 20) || (i === pts.length - 1 && t.d > 20);
    D += d; T += horasDIN(d, Math.max(dz, 0), Math.max(-dz, 0)) * (fuera ? 1.3 : 1);
    if (dz > 0) up += dz; else down -= dz;
    perfil.push({ d: D, t: T, e: e1 });
  }
  return { coords: pts.map(([x, y]) => [x, y]), perfil, dist: D, subida: Math.round(up), bajada: Math.round(down), horas: T };
}

// Sitios a menos de D m (más margen) de la ruta, con su km y hora de llegada.
export function sitiosEnRuta(r, sitios, D) {
  const out = [];
  for (const s of sitios) {
    let bi = -1, bd = Infinity;
    const ml = mLon(s.lat);
    r.coords.forEach(([x, y], i) => { const d = Math.hypot((x - s.lon) * ml, (y - s.lat) * M_LAT); if (d < bd) { bd = d; bi = i; } });
    if (bd <= D + 60) out.push({ ...s, km: r.perfil[bi].d / 1000, horas: r.perfil[bi].t + bd / 3000 });
  }
  return out.sort((a, b) => a.km - b.km);
}
