// Lógica sin DOM: geometría OSM, relieve, rejilla, reglas y sol.
// Se usa en la app (navegador) y en las pruebas (Node).

export const ESTADOS = {
  permitido: { nombre: 'Permitido', color: '#2e9e4f' },
  condiciones: { nombre: 'Con condiciones', color: '#e8a317' },
  permiso: { nombre: 'Solo con permiso', color: '#d9622b' },
  prohibido: { nombre: 'Prohibido', color: '#c8312b' },
  sin_datos: { nombre: 'Sin datos', color: '#8a8f98' },
};

// ---------- Clasificación de etiquetas OSM ----------

export function classifyProtected(tags = {}) {
  const t = `${tags.protection_title || ''} ${tags['protection_title:de'] || ''} ${tags.name || ''}`.toLowerCase();
  const pc = String(tags.protect_class || '').toLowerCase();
  const isPA = tags.boundary === 'protected_area' || tags.boundary === 'national_park' || tags.leisure === 'nature_reserve';
  if (!isPA) return null;
  if (/sonderschutz/.test(t)) return 'sonderschutz';
  if (/ruhegebiet|wildruhe/.test(t)) return 'ruhegebiet';
  if (/nationalpark|national park/.test(t) || tags.boundary === 'national_park' || pc === '2') return 'nationalpark';
  if (/naturschutzgebiet/.test(t) || ['1', '1a', '1b', '4'].includes(pc)) return 'naturschutz';
  if (/landschaftsschutz/.test(t) || pc === '5') return 'landschaftsschutz';
  if (/naturpark/.test(t)) return 'naturpark';
  if (/natura ?2000|ffh|vogelschutz|europaschutz/.test(t) || pc === '97') return 'natura2000';
  if (tags.leisure === 'nature_reserve') return 'naturschutz';
  return 'otro';
}

export const CATEGORIAS = {
  nationalpark: 'Parque nacional',
  naturschutz: 'Reserva natural',
  sonderschutz: 'Zona de protección especial',
  ruhegebiet: 'Zona de tranquilidad',
  landschaftsschutz: 'Protección del paisaje',
  naturpark: 'Parque natural',
  natura2000: 'Natura 2000',
  otro: 'Otro espacio protegido',
};

const isForest = (t) => t.landuse === 'forest' || t.natural === 'wood';
const isGlacier = (t) => t.natural === 'glacier';
const isWater = (t) => t.natural === 'water' || t.water != null;
const HUT_TYPES = { alpine_hut: 'Refugio guardado', wilderness_hut: 'Refugio libre', camp_site: 'Camping' };
function hutType(t) {
  if (HUT_TYPES[t.tourism]) return HUT_TYPES[t.tourism];
  if (t.amenity === 'shelter' && /basic_hut|lean_to/.test(t.shelter_type || '')) return 'Refugio libre / vivac';
  return null;
}

// ---------- Geometría ----------

const key = (p) => `${p[0].toFixed(7)},${p[1].toFixed(7)}`;

// Une tramos de vía (listas de [lon,lat]) en anillos cerrados.
export function joinRings(segments) {
  const segs = segments.filter((s) => s.length > 1).map((s) => s.slice());
  const rings = [];
  while (segs.length) {
    let ring = segs.shift();
    let guard = 0;
    while (key(ring[0]) !== key(ring[ring.length - 1]) && guard++ < 10000) {
      const end = key(ring[ring.length - 1]);
      const i = segs.findIndex((s) => key(s[0]) === end || key(s[s.length - 1]) === end);
      if (i < 0) break; // anillo abierto (recortado o incompleto): se descarta
      const s = segs.splice(i, 1)[0];
      ring = ring.concat(key(s[0]) === end ? s.slice(1) : s.reverse().slice(1));
    }
    if (ring.length >= 4 && key(ring[0]) === key(ring[ring.length - 1])) rings.push(ring);
  }
  return rings;
}

function bboxOf(rings) {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const r of rings) for (const [x, y] of r) { if (x < w) w = x; if (x > e) e = x; if (y < s) s = y; if (y > n) n = y; }
  return [w, s, e, n];
}

// Convierte un elemento Overpass ("out geom") en {outer, inner, bbox}.
export function elementToShape(el) {
  let outer = [], inner = [];
  if (el.type === 'way' && el.geometry) {
    outer = joinRings([el.geometry.map((p) => [p.lon, p.lat])]);
  } else if (el.type === 'relation' && el.members) {
    const seg = (role) => el.members
      .filter((m) => m.type === 'way' && m.geometry && (role === 'inner' ? m.role === 'inner' : m.role !== 'inner'))
      .map((m) => m.geometry.filter(Boolean).map((p) => [p.lon, p.lat]));
    outer = joinRings(seg('outer'));
    inner = joinRings(seg('inner'));
  }
  if (!outer.length) return null;
  return { outer, inner, bbox: bboxOf(outer) };
}

export function pointInRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function pointInShape(x, y, sh) {
  const [w, s, e, n] = sh.bbox;
  if (x < w || x > e || y < s || y > n) return false;
  if (!sh.outer.some((r) => pointInRing(x, y, r))) return false;
  return !sh.inner.some((r) => pointInRing(x, y, r));
}

// Ordena la respuesta de Overpass en capas útiles.
export function buildFeatures(elements) {
  const out = { protected: [], forest: [], glacier: [], water: [], huts: [], agua: [] };
  const pts = (g, cada) => g.filter((p, i) => p && i % cada === 0).forEach((p) => out.agua.push([p.lon, p.lat]));
  for (const el of elements) {
    const t = el.tags || {};
    const ht = hutType(t);
    if (ht) {
      let lat = el.lat, lon = el.lon;
      if (lat == null && el.center) ({ lat, lon } = el.center);
      if (lat == null && el.geometry?.length) {
        lat = el.geometry.reduce((a, p) => a + p.lat, 0) / el.geometry.length;
        lon = el.geometry.reduce((a, p) => a + p.lon, 0) / el.geometry.length;
      }
      if (lat != null) out.huts.push({ name: t.name || ht, type: ht, lat, lon, ele: t.ele || null });
      continue;
    }
    if (t.natural === 'spring' && el.type === 'node') { out.agua.push([el.lon, el.lat]); continue; }
    if (/^(stream|river|brook)$/.test(t.waterway || '') && el.geometry) { pts(el.geometry, 3); continue; }
    if (el.type === 'node') continue;
    const cat = classifyProtected(t);
    const layer = cat ? 'protected' : isForest(t) ? 'forest' : isGlacier(t) ? 'glacier' : isWater(t) ? 'water' : null;
    if (!layer) continue;
    const sh = elementToShape(el);
    if (!sh) continue;
    if (cat) { sh.cat = cat; sh.name = t.name || CATEGORIAS[cat]; }
    if (layer === 'water') sh.outer.forEach((r) => pts(r.map(([lon, lat]) => ({ lon, lat })), 4));
    out[layer].push(sh);
  }
  return out;
}

// ---------- Relieve (teselas Terrarium) ----------

export const terrarium = (r, g, b) => r * 256 + g + b / 256 - 32768;

export function lonLatToPixel(lon, lat, z) {
  const n = 2 ** z * 256;
  const x = ((lon + 180) / 360) * n;
  const s = Math.sin((lat * Math.PI) / 180);
  const y = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n;
  return [x, y];
}

export function tilesForBbox([w, s, e, n], z) {
  const [x0, y0] = lonLatToPixel(w, n, z).map((v) => Math.floor(v / 256));
  const [x1, y1] = lonLatToPixel(e, s, z).map((v) => Math.floor(v / 256));
  const t = [];
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) t.push([z, x, y]);
  return t;
}

// sampler(lon, lat) -> metros. Pendiente en grados a partir de 4 vecinos.
export function slopeDeg(sampler, lon, lat, d = 60) {
  const dLat = d / 111320, dLon = d / (111320 * Math.cos((lat * Math.PI) / 180));
  const dzdx = (sampler(lon + dLon, lat) - sampler(lon - dLon, lat)) / (2 * d);
  const dzdy = (sampler(lon, lat + dLat) - sampler(lon, lat - dLat)) / (2 * d);
  return (Math.atan(Math.hypot(dzdx, dzdy)) * 180) / Math.PI;
}

// ---------- Rejilla ----------

export function makeGrid([w, s, e, n], cellM) {
  const lat0 = (s + n) / 2;
  const dLat = cellM / 111320, dLon = cellM / (111320 * Math.cos((lat0 * Math.PI) / 180));
  const cols = Math.max(1, Math.ceil((e - w) / dLon)), rows = Math.max(1, Math.ceil((n - s) / dLat));
  return { w, s, dLat, dLon, cols, rows };
}

export const cellCenter = (g, i, j) => [g.w + (i + 0.5) * g.dLon, g.s + (j + 0.5) * g.dLat];

export function cellPolygon(g, i, j) {
  const x0 = g.w + i * g.dLon, y0 = g.s + j * g.dLat, x1 = x0 + g.dLon, y1 = y0 + g.dLat;
  return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]];
}

// Marca las celdas cuyo centro cae dentro de cada forma: fn(index, shape).
export function rasterize(g, shapes, fn) {
  for (const sh of shapes) {
    const [w, s, e, n] = sh.bbox;
    const i0 = Math.max(0, Math.floor((w - g.w) / g.dLon)), i1 = Math.min(g.cols - 1, Math.floor((e - g.w) / g.dLon));
    const j0 = Math.max(0, Math.floor((s - g.s) / g.dLat)), j1 = Math.min(g.rows - 1, Math.floor((n - g.s) / g.dLat));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const [x, y] = cellCenter(g, i, j);
      if (pointInShape(x, y, sh)) fn(j * g.cols + i, sh);
    }
  }
}

// Asigna región a cada celda a partir de puntos de muestra [{lon,lat,region}].
// Si hay muestras de otra región cerca, la celda queda como 'frontera'.
export function regionFor(lon, lat, samples, spacingM) {
  let best = null, bd = Infinity;
  const near = new Set();
  for (const p of samples) {
    const d = haversine(lat, lon, p.lat, p.lon);
    if (d < bd) { bd = d; best = p; }
    if (d < spacingM * 0.75) near.add(p.region);
  }
  if (!best) return null;
  near.add(best.region);
  return near.size > 1 ? 'frontera' : best.region;
}

// ---------- Reglas ----------

export function evaluate(cell, modalidad, rules) {
  if (cell.region === 'frontera') {
    return { estado: 'sin_datos', titulo: 'Zona fronteriza: comprueba en qué país estás', condiciones: [], fuentes: [], id: null };
  }
  const reg = rules.regiones[cell.region];
  if (!reg) {
    return { estado: 'sin_datos', titulo: 'Sin normas cargadas para esta región', condiciones: ['Añade la región en rules.json.'], fuentes: [], id: null };
  }
  const sobreBosque = !cell.forest && cell.elev != null && cell.elev >= reg.cota_bosque_m;
  for (const r of rules.reglas) {
    if (r.region !== cell.region || !r.modalidades.includes(modalidad)) continue;
    const si = r.si || {};
    if ('sobre_bosque' in si && si.sobre_bosque !== sobreBosque) continue;
    if (si.proteccion_alguna && !si.proteccion_alguna.some((c) => cell.cats.includes(c))) continue;
    return { ...r, sobreBosque };
  }
  return { estado: 'sin_datos', titulo: 'Ninguna regla aplica', condiciones: [], fuentes: [], id: null, sobreBosque };
}

// Terreno: no apto si glaciar, agua o mucha pendiente. No cambia el veredicto legal.
export function terreno(cell) {
  if (cell.glacier) return { apto: false, motivo: 'Glaciar' };
  if (cell.water) return { apto: false, motivo: 'Agua' };
  if (cell.slope != null && cell.slope > 30) return { apto: false, motivo: `Pendiente fuerte (${Math.round(cell.slope)}°)` };
  if (cell.slope != null && cell.slope > 15) return { apto: true, motivo: `Pendiente moderada (${Math.round(cell.slope)}°)` };
  return { apto: true, motivo: cell.slope != null ? `Poca pendiente (${Math.round(cell.slope)}°)` : 'Pendiente desconocida' };
}

// ---------- Utilidades ----------

export function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000, r = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * r) / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Orto y ocaso (algoritmo NOAA simplificado). Devuelve Date o null (sol de medianoche / noche polar).
export function sunTimes(date, lat, lon) {
  const rad = Math.PI / 180;
  const day = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const J = Math.ceil(day / 86400000 + 2440587.5 - 2451545.0 + 0.0008); // día juliano (mediodía) desde J2000
  const Jstar = J - lon / 360;
  const M = (357.5291 + 0.98560028 * Jstar) % 360;
  const C = 1.9148 * Math.sin(M * rad) + 0.02 * Math.sin(2 * M * rad) + 0.0003 * Math.sin(3 * M * rad);
  const L = (M + C + 180 + 102.9372) % 360;
  const Jtransit = 2451545.0 + Jstar + 0.0053 * Math.sin(M * rad) - 0.0069 * Math.sin(2 * L * rad);
  const decl = Math.asin(Math.sin(L * rad) * Math.sin(23.4397 * rad));
  const cosH = (Math.sin(-0.833 * rad) - Math.sin(lat * rad) * Math.sin(decl)) / (Math.cos(lat * rad) * Math.cos(decl));
  if (cosH < -1 || cosH > 1) return { sunrise: null, sunset: null };
  const H = Math.acos(cosH) / rad;
  const toDate = (jd) => new Date((jd - 2440587.5) * 86400000);
  return { sunrise: toDate(Jtransit - H / 360), sunset: toDate(Jtransit + H / 360) };
}

// Consultas Overpass para una zona [w,s,e,n], partidas en tres para que cada una sea ligera.
export const PARTES = {
  proteccion: 'espacios protegidos',
  terreno: 'bosque, glaciares y agua',
  refugios: 'refugios',
};
export function overpassFeaturesQuery([w, s, e, n], parte) {
  const b = `${s},${w},${n},${e}`;
  const q = {
    proteccion: `way["boundary"="protected_area"](${b}); relation["boundary"="protected_area"](${b});
  way["boundary"="national_park"](${b}); relation["boundary"="national_park"](${b});
  way["leisure"="nature_reserve"](${b}); relation["leisure"="nature_reserve"](${b});`,
    terreno: `way["landuse"="forest"](${b}); relation["landuse"="forest"](${b});
  way["natural"="wood"](${b}); relation["natural"="wood"](${b});
  way["natural"="glacier"](${b}); relation["natural"="glacier"](${b});
  way["natural"="water"](${b}); relation["natural"="water"](${b});
  way["waterway"~"^(stream|river)$"](${b}); node["natural"="spring"](${b});`,
    refugios: `node["tourism"~"^(alpine_hut|wilderness_hut|camp_site)$"](${b});
  way["tourism"~"^(alpine_hut|wilderness_hut|camp_site)$"](${b});
  node["amenity"="shelter"]["shelter_type"~"^(basic_hut|lean_to)$"](${b});`,
  }[parte];
  return `[out:json][timeout:90];\n(\n  ${q}\n);\nout geom;`;
}

// Senderos con dificultad (consulta opcional, aparte).
export function overpassCaminosQuery([w, s, e, n]) {
  const b = `${s},${w},${n},${e}`;
  return `[out:json][timeout:90];\nway["highway"~"^(path|footway|track|steps|via_ferrata|bridleway)$"](${b});\nout geom;`;
}

const SAC = { hiking: 'T1', mountain_hiking: 'T2', demanding_mountain_hiking: 'T3', alpine_hiking: 'T4', demanding_alpine_hiking: 'T5', difficult_alpine_hiking: 'T6' };
export const GRADOS = {
  T1: 'Senderismo (T1)', T2: 'Montaña (T2)', T3: 'Montaña exigente (T3)', T4: 'Alpino (T4)', T5: 'Alpino exigente (T5)', T6: 'Alpino difícil (T6)',
  VF: 'Vía ferrata', pista: 'Pista', sendero: 'Sendero sin dificultad indicada',
};
export function gradoCamino(t = {}) {
  if (t.highway === 'via_ferrata') return 'VF';
  if (SAC[t.sac_scale]) return SAC[t.sac_scale];
  if (t.highway === 'track') return 'pista';
  return 'sendero';
}

// Elementos Overpass -> líneas compactas [{c:[[lon,lat],...], g, n}]
export function caminosDe(elements) {
  const r5 = (v) => Math.round(v * 1e5) / 1e5;
  return elements.filter((el) => el.type === 'way' && el.geometry?.length > 1)
    .map((el) => ({ c: el.geometry.filter(Boolean).map((p) => [r5(p.lon), r5(p.lat)]), g: gradoCamino(el.tags), n: el.tags?.name || el.tags?.ref || '' }));
}

// Región a partir del nombre de estado/land devuelto por Nominatim u OSM.
export function regionIdFromName(name, rules) {
  if (!name) return 'otra';
  for (const [id, r] of Object.entries(rules.regiones)) if (r.osm_nombres.includes(name)) return id;
  return 'otra';
}

export function nominatimReverseUrl(lat, lon) {
  return `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=5&accept-language=de&lat=${lat.toFixed(5)}&lon=${lon.toFixed(5)}`;
}

// Consulta de región administrativa para varios puntos; los resultados de cada punto
// terminan en un elemento separador con la etiqueta i.
export function overpassRegionQuery(points) {
  const parts = points.map((p, i) => `is_in(${p.lat.toFixed(5)},${p.lon.toFixed(5)})->.a;
area.a["admin_level"="4"]; out tags;
make sep i="${i}"; out;`);
  return `[out:json][timeout:90];\n${parts.join('\n')}`;
}

export function parseRegionResponse(elements, points, rules) {
  const names = {};
  for (const [id, r] of Object.entries(rules.regiones)) for (const n of r.osm_nombres) names[n] = id;
  let acc = [];
  const res = points.map((p) => ({ ...p, region: 'otra' }));
  for (const el of elements) {
    if (el.type === 'sep') {
      const i = Number(el.tags?.i);
      const hit = acc.map((a) => names[a.tags?.name] || names[a.tags?.['name:de']]).find(Boolean);
      if (res[i]) res[i].region = hit || (acc.length ? 'otra' : 'otra');
      acc = [];
    } else acc.push(el);
  }
  return res;
}
