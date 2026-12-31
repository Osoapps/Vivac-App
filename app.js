import * as C from './core.js';
import * as S from './sitios.js';

const CELDA_M = 250;            // tamaño de celda
const MAX_KM2 = 600;            // zona máxima por preparación
const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
const VERSION = 'v11 · 31/12/2026';
const PEND_MAX = 15;            // pendiente máxima para dormir (°)
const CONTOUR = 'https://cdn.jsdelivr.net/npm/maplibre-contour@0.2.0/+esm';
const DEM = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const ESTILO = 'https://tiles.openfreemap.org/styles/liberty';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let rules, map, zonas = [], modalidad = localGet('modalidad') || 'vivac', sel = null;
let distancia = 150, filtros = new Set(), sitios = [], sitioSel = null, posicion = null, eligiendoSalida = null, rutaActual = null;
const cacheZona = new Map();

function localGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function localSet(k, v) { try { localStorage.setItem(k, v); } catch { /* sin almacenamiento */ } }

// ---------- IndexedDB ----------
function db() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('vivac', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('zonas', { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function dbTx(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction('zonas', mode);
    const out = fn(tx.objectStore('zonas'));
    tx.oncomplete = () => res(out?.result);
    tx.onerror = () => rej(tx.error);
  });
}
const dbAll = () => dbTx('readonly', (s) => s.getAll());
const dbPut = (z) => dbTx('readwrite', (s) => s.put(z));
const dbDel = (id) => dbTx('readwrite', (s) => s.delete(id));

// ---------- Estado de progreso ----------
function progreso(texto, frac) {
  const p = $('progreso');
  p.hidden = !texto;
  $('progreso-texto').textContent = texto || '';
  $('progreso-barra').style.width = `${Math.round((frac ?? 0) * 100)}%`;
}
function aviso(texto, ms = 6000) {
  const a = $('aviso');
  a.textContent = texto; a.hidden = false;
  a.onclick = () => { a.hidden = true; };
  clearTimeout(aviso.t); aviso.t = setTimeout(() => { a.hidden = true; }, ms);
}
const pausa = () => new Promise((r) => setTimeout(r, 0));

// ---------- Red ----------
// Prueba varios servidores de Overpass, con esperas crecientes si están saturados.
async function overpass(q, etiqueta, onIntento) {
  let ultimo = '';
  const esperas = [0, 5000, 15000];
  for (let ronda = 0; ronda < esperas.length; ronda++) {
    if (esperas[ronda]) {
      onIntento?.(`${ultimo}. Reintento en ${esperas[ronda] / 1000} s`);
      await new Promise((r) => setTimeout(r, esperas[ronda]));
    }
    for (const url of OVERPASS) {
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 120000);
      try {
        const r = await fetch(url, {
          method: 'POST', body: 'data=' + encodeURIComponent(q), signal: ctl.signal,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        });
        if (r.ok) {
          const j = await r.json();
          if (j.remark && /runtime error|timed out|out of memory/i.test(j.remark)) ultimo = `${new URL(url).hostname}: ${j.remark}`;
          else return j.elements || [];
        } else ultimo = `${new URL(url).hostname} respondió ${r.status}`;
      } catch (e) {
        ultimo = `${new URL(url).hostname}: ${e.name === 'AbortError' ? 'tardó demasiado' : 'sin respuesta'}`;
      } finally { clearTimeout(to); }
      onIntento?.(ultimo);
    }
  }
  throw new Error(`No se pudieron descargar ${etiqueta} (${ultimo}). Overpass está saturado: prueba en unos minutos o con una zona más pequeña. [${VERSION}]`);
}

// País/región con Nominatim (máx. 1 consulta por segundo, según su política de uso).
async function regionesNominatim(puntos, onP) {
  const res = [];
  for (const [i, p] of puntos.entries()) {
    if (i) await new Promise((r) => setTimeout(r, 1100));
    const r = await fetch(C.nominatimReverseUrl(p.lat, p.lon));
    if (!r.ok) throw new Error(`Nominatim respondió ${r.status}`);
    const j = await r.json();
    res.push({ ...p, region: C.regionIdFromName(j.address?.state, rules) });
    onP?.(i + 1, puntos.length);
  }
  return res;
}

async function buscarRegiones(puntos, onP, reintento) {
  try { return await regionesNominatim(puntos, onP); }
  catch { return C.parseRegionResponse(await overpass(C.overpassRegionQuery(puntos), 'la región', reintento), puntos, rules); }
}

async function cargarRelieve(bbox, onTile) {
  const z = 12, tiles = C.tilesForBbox(bbox, z), datos = new Map();
  let hechas = 0;
  for (const [tz, x, y] of tiles) {
    try {
      const r = await fetch(DEM.replace('{z}', tz).replace('{x}', x).replace('{y}', y));
      if (r.ok) {
        const bmp = await createImageBitmap(await r.blob());
        const cv = document.createElement('canvas'); cv.width = cv.height = 256;
        const cx = cv.getContext('2d', { willReadFrequently: true });
        cx.drawImage(bmp, 0, 0);
        datos.set(`${x}/${y}`, cx.getImageData(0, 0, 256, 256).data);
      }
    } catch { /* tesela sin datos */ }
    onTile(++hechas, tiles.length);
  }
  return (lon, lat) => {
    const [px, py] = C.lonLatToPixel(lon, lat, z);
    const d = datos.get(`${Math.floor(px / 256)}/${Math.floor(py / 256)}`);
    if (!d) return NaN;
    const i = ((Math.floor(py) % 256) * 256 + (Math.floor(px) % 256)) * 4;
    return C.terrarium(d[i], d[i + 1], d[i + 2]);
  };
}

// Descarga teselas del mapa base de la zona para usarlas sin conexión (las guarda el service worker).
async function precargarMapaBase(bbox) {
  const src = map.getSource('openmaptiles');
  const plantilla = src?.tiles?.[0];
  const urls = [];
  if (plantilla) for (let z = 8; z <= 14; z++) for (const [, x, y] of C.tilesForBbox(bbox, z)) urls.push(plantilla.replace('{z}', z).replace('{x}', x).replace('{y}', y));
  for (let z = 8; z <= 11; z++) for (const [, x, y] of C.tilesForBbox(bbox, z)) urls.push(DEM.replace('{z}', z).replace('{x}', x).replace('{y}', y));
  let n = 0;
  for (let i = 0; i < urls.length; i += 6) {
    await Promise.all(urls.slice(i, i + 6).map((u) => fetch(u).catch(() => null)));
    n = Math.min(urls.length, i + 6);
    progreso(`Guardando mapa base para usarlo sin cobertura… ${n}/${urls.length}`, 0.9 + 0.1 * (n / urls.length));
  }
}

// ---------- Preparar zona ----------
async function prepararZona() {
  const b = map.getBounds();
  const bbox = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  const anchoKm = C.haversine(bbox[1], bbox[0], bbox[1], bbox[2]) / 1000;
  const altoKm = C.haversine(bbox[1], bbox[0], bbox[3], bbox[0]) / 1000;
  if (anchoKm * altoKm > MAX_KM2) { aviso(`La vista abarca ${Math.round(anchoKm * altoKm)} km². Acerca el mapa por debajo de ${MAX_KM2} km² y vuelve a intentarlo.`); return; }
  if (!navigator.onLine) { aviso('Hace falta conexión para preparar una zona.'); return; }
  $('btn-preparar').disabled = true;
  try {
    // 1. Región administrativa por puntos de muestra
    progreso('Identificando país y región…', 0.02);
    const reintento = (m) => progreso(`Servidor ocupado (${m})…`, 0.05);
    // Primero 5 puntos (esquinas y centro); solo si no coinciden, una malla de hasta 6×6.
    const [w, s, e, n] = bbox, mx = (e - w) * 0.1, my = (n - s) * 0.1;
    let puntos = [[w + mx, s + my], [e - mx, s + my], [w + mx, n - my], [e - mx, n - my], [(w + e) / 2, (s + n) / 2]].map(([lon, lat]) => ({ lon, lat }));
    let muestras = await buscarRegiones(puntos, (k, t) => progreso(`Identificando país y región ${k}/${t}…`, 0.02 + 0.03 * k / t), reintento);
    let pasoM = Math.hypot(anchoKm, altoKm) * 1000;
    if (new Set(muestras.map((m) => m.region)).size > 1) {
      progreso('La zona cruza una frontera: afinando…', 0.05);
      const g0 = C.makeGrid(bbox, Math.max(1500, Math.max(anchoKm, altoKm) * 1000 / 4));
      pasoM = Math.max(g0.dLat * 111320, g0.dLon * 111320 * Math.cos(((s + n) / 2) * Math.PI / 180));
      puntos = [];
      for (let j = 0; j < g0.rows; j++) for (let i = 0; i < g0.cols; i++) { const [lon, lat] = C.cellCenter(g0, i, j); puntos.push({ lon, lat }); }
      muestras = await buscarRegiones(puntos, (k, t) => progreso(`La zona cruza una frontera: afinando ${k}/${t}…`, 0.05 + 0.05 * k / t), reintento);
    }

    // 2. Espacios protegidos, bosque, glaciares, agua y refugios
    const elementos = [];
    for (const [i, [parte, nombre]] of Object.entries(C.PARTES).entries()) {
      const f = 0.1 + 0.1 * i;
      progreso(`Descargando ${nombre} de OpenStreetMap (${i + 1}/3)…`, f);
      elementos.push(...await overpass(C.overpassFeaturesQuery(bbox, parte), nombre, (m) => progreso(`${nombre}: servidor ocupado (${m})…`, f)));
    }
    let caminos = [], notaCaminos = '';
    try {
      progreso('Descargando senderos y su dificultad (4/4)…', 0.38);
      caminos = C.caminosDe(await overpass(C.overpassCaminosQuery(bbox), 'los senderos', (m) => progreso(`senderos: servidor ocupado (${m})…`, 0.38)));
    } catch { notaCaminos = ' No se pudo descargar la dificultad de los senderos; se ven los del mapa base.'; }
    const vistos = new Set();
    const capas = C.buildFeatures(elementos.filter((el) => { const k = `${el.type}/${el.id}`; if (vistos.has(k)) return false; vistos.add(k); return true; }));

    // 3. Relieve
    const altura = await cargarRelieve(bbox, (k, n) => progreso(`Relieve ${k}/${n}`, 0.4 + 0.2 * (k / n)));

    // 4. Rejilla
    const g = C.makeGrid(bbox, CELDA_M), N = g.cols * g.rows;
    const bosque = new Uint8Array(N), glaciar = new Uint8Array(N), agua = new Uint8Array(N), prot = new Array(N);
    C.rasterize(g, capas.forest, (k) => { bosque[k] = 1; });
    C.rasterize(g, capas.glacier, (k) => { glaciar[k] = 1; });
    C.rasterize(g, capas.water, (k) => { agua[k] = 1; });
    C.rasterize(g, capas.protected, (k, sh) => { (prot[k] ||= []).push(sh); });
    const celdas = new Array(N);
    for (let k = 0; k < N; k++) {
      const i = k % g.cols, j = Math.floor(k / g.cols), [lon, lat] = C.cellCenter(g, i, j);
      const e = altura(lon, lat), s = C.slopeDeg(altura, lon, lat);
      const ps = prot[k] || [];
      celdas[k] = {
        r: C.regionFor(lon, lat, muestras, pasoM),
        c: [...new Set(ps.map((p) => p.cat))],
        n: [...new Set(ps.map((p) => p.name))].slice(0, 4),
        e: Number.isFinite(e) ? Math.round(e) : null,
        s: Number.isFinite(s) ? Math.round(s) : null,
        f: bosque[k], g: glaciar[k], w: agua[k],
      };
      if (k % 2000 === 0) { progreso(`Calculando celdas ${k.toLocaleString('es')}/${N.toLocaleString('es')}`, 0.6 + 0.3 * (k / N)); await pausa(); }
    }

    // 5. Guardar
    const regiones = [...new Set(muestras.map((m) => rules.regiones[m.region]?.nombre || 'otra región'))];
    const fecha = new Date();
    const zona = {
      id: `z${fecha.getTime()}`,
      nombre: `${regiones.join(' / ')} · ${fecha.toLocaleDateString('es')}`,
      v: 2, creada: fecha.toISOString(), bbox, grid: g, celdas, refugios: capas.huts, caminos,
      formas: { bosque: capas.forest.map(S.compactar), glaciar: capas.glacier.map(S.compactar), lagos: capas.water.map(S.compactar) },
      agua: capas.agua.map(([x, y]) => [Math.round(x * 1e5) / 1e5, Math.round(y * 1e5) / 1e5]),
      resumen: { protegidos: capas.protected.length, bosques: capas.forest.length, refugios: capas.huts.length },
    };
    await dbPut(zona);
    zonas.push(zona);
    pintar();
    await calcularSitios();
    await precargarMapaBase(bbox);
    progreso('');
    aviso(`Zona guardada: ${nSitios(sitios.filter((x) => x.zid === zona.id).length)} de vivac, ${capas.huts.length} refugios, ${caminos.length.toLocaleString('es')} tramos de sendero. Ya funciona sin conexión.${notaCaminos}`);
  } catch (err) {
    progreso('');
    aviso(err.name === 'AbortError' ? 'La descarga tardó demasiado. Prueba con una zona más pequeña.' : (err.message || 'No se pudo preparar la zona.'));
    console.error(err);
  } finally { $('btn-preparar').disabled = false; }
}

// ---------- Pintar ----------
function celdaDe(zid, k) {
  const z = zonas.find((x) => x.id === zid);
  return z && { zona: z, celda: z.celdas[k], k };
}
function adaptar(c) { return { region: c.r, cats: c.c, forest: !!c.f, elev: c.e, slope: c.s, glacier: !!c.g, water: !!c.w }; }

function pintar() {
  const feats = [];
  for (const z of zonas) {
    const g = z.grid;
    z.celdas.forEach((c, k) => {
      const cell = adaptar(c);
      const v = C.evaluate(cell, modalidad, rules);
      feats.push({
        type: 'Feature',
        geometry: { type: 'Polygon', coordinates: C.cellPolygon(g, k % g.cols, Math.floor(k / g.cols)) },
        properties: { zid: z.id, k, e: v.estado, a: C.terreno(cell).apto ? 1 : 0 },
      });
    });
  }
  map.getSource('celdas')?.setData({ type: 'FeatureCollection', features: feats });
  map.getSource('refugios')?.setData({
    type: 'FeatureCollection',
    features: zonas.flatMap((z) => z.refugios.map((h) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [h.lon, h.lat] }, properties: { name: h.name, type: h.type } }))),
  });
  map.getSource('caminos')?.setData({
    type: 'FeatureCollection',
    features: zonas.flatMap((z) => (z.caminos || []).map((c) => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: c.c }, properties: { g: c.g, n: c.n } }))),
  });
  $('vacio').hidden = zonas.length > 0;
}

// ---------- Ficha ----------
const hora = (d) => d ? d.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' }) : '—';

function abrirFicha(zid, k, lngLat) {
  const x = celdaDe(zid, k);
  if (!x) return;
  sel = { zid, k, lngLat };
  map.setFilter('celda-sel', ['all', ['==', ['get', 'zid'], zid], ['==', ['get', 'k'], k]]);
  const cell = adaptar(x.celda), v = C.evaluate(cell, modalidad, rules), ter = C.terreno(cell);
  const reg = rules.regiones[cell.region];
  const fecha = $('fecha').value ? new Date(`${$('fecha').value}T12:00`) : new Date();
  const sol = C.sunTimes(fecha, lngLat.lat, lngLat.lng);
  const cerca = x.zona.refugios
    .map((h) => ({ ...h, d: C.haversine(lngLat.lat, lngLat.lng, h.lat, h.lon) }))
    .sort((a, b) => a.d - b.d).slice(0, 3);
  const est = C.ESTADOS[v.estado];
  $('ficha-cuerpo').innerHTML = `
    <div class="veredicto" style="--c:${est.color}"><span>${esc(est.nombre)}</span> · ${esc(modalidad === 'vivac' ? 'Vivac' : 'Tienda')}</div>
    <h2>${esc(v.titulo)}</h2>
    ${v.condiciones?.length ? `<ul>${v.condiciones.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>` : ''}
    <dl>
      <dt>Región</dt><dd>${esc(reg?.nombre || (cell.region === 'frontera' ? 'Zona fronteriza' : 'Sin normas cargadas'))}</dd>
      <dt>Altitud</dt><dd>${cell.elev != null ? `${cell.elev.toLocaleString('es')} m` : '—'}${reg ? ` · límite del bosque estimado ${reg.cota_bosque_m.toLocaleString('es')} m` : ''}</dd>
      <dt>Terreno</dt><dd>${esc(ter.motivo)}${cell.forest ? ' · bosque' : ''}${ter.apto ? '' : ' · no apto para dormir'}</dd>
      <dt>Protección</dt><dd>${cell.cats.length ? esc(x.celda.n.join(', ') || cell.cats.map((c) => C.CATEGORIAS[c]).join(', ')) + ` (${esc(cell.cats.map((c) => C.CATEGORIAS[c]).join(', '))})` : 'Ningún espacio protegido en OSM'}</dd>
      <dt>Sol</dt><dd>Ocaso ${hora(sol.sunset)} · orto ${hora(sol.sunrise)}</dd>
      <dt>Cerca</dt><dd>${cerca.length ? cerca.map((h) => `${esc(h.name)} (${esc(h.type.toLowerCase())}, ${(h.d / 1000).toLocaleString('es', { maximumFractionDigits: 1 })} km)`).join('<br>') : 'Sin refugios en la zona guardada'}</dd>
    </dl>
    ${v.fuentes?.length ? `<p class="fuentes">Fuente: ${v.fuentes.map((f) => `<a href="${esc(f.url)}" target="_blank" rel="noopener">${esc(f.t)}</a>`).join(' · ')}</p>` : ''}
    <p class="nota">${esc(rules.aviso_general)} Normas revisadas: ${esc(rules.version)}. Datos de zona: ${esc(new Date(x.zona.creada).toLocaleDateString('es'))}.</p>`;
  $('ficha').hidden = false; if ($('motivo')) $('motivo').hidden = true;
}
function cerrarFicha() { $('ficha').hidden = true; sel = null; map.setFilter('celda-sel', ['==', ['get', 'k'], -1]); avisoVista(); }

// ---------- Zonas ----------
function listarZonas() {
  $('zonas-lista').innerHTML = zonas.length ? zonas.map((z) => `
    <li><button class="zona-ir" data-id="${esc(z.id)}">${esc(z.nombre)}<small>${z.caminos?.length ? nSitios(sitios.filter((x) => x.zid === z.id).length) + ' de vivac' : 'Sin senderos: vuelve a prepararla'}${z.v === 2 ? '' : ' · versión antigua'} · ${z.refugios.length} refugios</small></button>
    <button class="zona-borrar" data-id="${esc(z.id)}" aria-label="Borrar zona">Borrar</button></li>`).join('')
    : '<li class="nada">Aún no has guardado ninguna zona.</li>';
  $('zonas-lista').insertAdjacentHTML('beforeend', `<li class="nada">Versión de la app: ${esc(VERSION)} · normas ${esc(rules.version)}</li>`);
  $('sitio').hidden = true; $('ficha').hidden = true; $('zonas').hidden = false;
}

// ---------- Senderos y curvas de nivel ----------
const ANCHO = (f) => ['interpolate', ['linear'], ['zoom'], 11, 0.8 * f, 14, 2 * f, 17, 4 * f];
const ESTILO_CAMINO = [
  { id: 'pista', nombre: 'Pista', grados: ['pista'], color: '#8d5a2b', dash: null, f: 1 },
  { id: 'sendero', nombre: 'Sendero sin grado', grados: ['sendero'], color: '#3d3d3d', dash: [1.5, 1.5], f: 0.9 },
  { id: 't1', nombre: 'Senderismo (T1)', grados: ['T1'], color: '#c62828', dash: null, f: 1 },
  { id: 't23', nombre: 'Montaña (T2–T3)', grados: ['T2', 'T3'], color: '#c62828', dash: [2.5, 1.2], f: 1.1 },
  { id: 't456', nombre: 'Alpino (T4–T6)', grados: ['T4', 'T5', 'T6'], color: '#1e5bb8', dash: [2.5, 1.2], f: 1.1 },
  { id: 'vf', nombre: 'Vía ferrata', grados: ['VF'], color: '#6a1b9a', dash: [0.6, 1.2], f: 1.3 },
];

function capasSenderos(antes) {
  // Senderos del mapa base (en cualquier sitio, también sin preparar la zona)
  const base = { type: 'line', source: 'openmaptiles', 'source-layer': 'transportation', minzoom: 12 };
  map.addLayer({ ...base, id: 'sendas-base', filter: ['==', ['get', 'class'], 'path'], paint: { 'line-color': '#b3261e', 'line-width': ANCHO(0.8), 'line-dasharray': [2, 1.5], 'line-opacity': 0.85 } }, antes);
  map.addLayer({ ...base, id: 'pistas-base', filter: ['==', ['get', 'class'], 'track'], paint: { 'line-color': '#8d5a2b', 'line-width': ANCHO(0.8), 'line-opacity': 0.85 } }, antes);
  // Senderos de la zona preparada, con su dificultad SAC
  map.addSource('caminos', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: 'caminos-halo', type: 'line', source: 'caminos', minzoom: 11, paint: { 'line-color': '#ffffff', 'line-opacity': 0.8, 'line-width': ANCHO(2.2) } }, antes);
  for (const e of ESTILO_CAMINO) {
    map.addLayer({
      id: `caminos-${e.id}`, type: 'line', source: 'caminos', minzoom: 11,
      filter: ['in', ['get', 'g'], ['literal', e.grados]],
      layout: { 'line-cap': e.dash ? 'butt' : 'round', 'line-join': 'round' },
      paint: { 'line-color': e.color, 'line-width': ANCHO(e.f), ...(e.dash ? { 'line-dasharray': e.dash } : {}) },
    }, antes);
  }
  map.addLayer({
    id: 'caminos-nombre', type: 'symbol', source: 'caminos', minzoom: 14, filter: ['!=', ['get', 'n'], ''],
    layout: { 'symbol-placement': 'line', 'text-field': ['get', 'n'], 'text-size': 11, 'text-font': ['Noto Sans Regular'] },
    paint: { 'text-color': '#5a1410', 'text-halo-color': '#fff', 'text-halo-width': 1.5 },
  });
}

async function curvasDeNivel(antes) {
  try {
    const mod = await import(CONTOUR);
    const mlc = mod.default || mod;
    const dem = new mlc.DemSource({ url: DEM, encoding: 'terrarium', maxzoom: 12, worker: true });
    dem.setupMaplibre(maplibregl);
    map.addSource('curvas', {
      type: 'vector', maxzoom: 15,
      tiles: [dem.contourProtocolUrl({ thresholds: { 11: [200, 1000], 12: [100, 500], 13: [50, 250], 14: [20, 100], 15: [10, 50] }, elevationKey: 'ele', levelKey: 'level', contourLayer: 'contours' })],
    });
    map.addLayer({ id: 'curvas', type: 'line', source: 'curvas', 'source-layer': 'contours', paint: { 'line-color': '#9c6b3c', 'line-opacity': ['match', ['get', 'level'], 1, 0.6, 0.35], 'line-width': ['match', ['get', 'level'], 1, 1.1, 0.6] } }, antes);
    map.addLayer({
      id: 'curvas-cota', type: 'symbol', source: 'curvas', 'source-layer': 'contours', minzoom: 13, filter: ['>', ['get', 'level'], 0],
      layout: { 'symbol-placement': 'line', 'text-field': ['concat', ['number-format', ['get', 'ele'], {}], ' m'], 'text-size': 10, 'text-font': ['Noto Sans Regular'] },
      paint: { 'text-color': '#7a5230', 'text-halo-color': '#fff', 'text-halo-width': 1 },
    }, antes);
  } catch (e) { console.warn('Curvas de nivel no disponibles', e); }
}

// ---------- Sitios de vivac ----------
async function contextoZona(z) {
  let c = cacheZona.get(z.id);
  if (c) return c;
  const altura = await cargarRelieve(z.bbox, () => {});
  const g = z.grid;
  const celda = (lon, lat) => {
    const i = Math.floor((lon - g.w) / g.dLon), j = Math.floor((lat - g.s) / g.dLat);
    if (i < 0 || j < 0 || i >= g.cols || j >= g.rows) return null;
    return adaptar(z.celdas[j * g.cols + i]);
  };
  const idx = (lista) => (lista ? new S.IndiceFormas(lista.map(S.aForma)) : null);
  c = { altura, celda, bosque: idx(z.formas?.bosque), glaciar: idx(z.formas?.glaciar), lagos: idx(z.formas?.lagos),
    agua: z.agua ? new S.IndicePuntos(z.agua) : null, cands: null, ok: {}, grafo: null };
  cacheZona.set(z.id, c);
  return c;
}

let turnoSitios = 0;
async function calcularSitios() {
  const turno = ++turnoSitios, todos = [];
  for (const z of zonas) {
    if (!z.caminos?.length) continue;
    const c = await contextoZona(z);
    if (!c.cands) { progreso('Buscando sitios de vivac junto a los senderos…', 0.6); await pausa(); c.cands = S.candidatos(z.caminos, { maxD: 300 }); }
    if (!c.ok[modalidad]) c.ok[modalidad] = S.evaluarCandidatos(c.cands, { ...c, rules, modalidad, pendMax: PEND_MAX });
    if (turno !== turnoSitios) return;
    for (const x of S.agruparSitios(c.ok[modalidad], distancia, { agua: c.agua, refugios: z.refugios, pendMax: PEND_MAX })) todos.push({ ...x, zid: z.id });
  }
  if (turno !== turnoSitios) return;
  if (!$('progreso-texto').textContent.startsWith('Guardando')) progreso('');
  sitios = todos.filter((x) => (!filtros.has('agua') || (x.agua != null && x.agua <= 300))
    && (!filtros.has('llano') || x.s <= 8) && (!filtros.has('refugio') || (x.refugio && x.refugio.d <= 1500)))
    .sort((a, b) => b.puntos - a.puntos);
  sitios.forEach((x, i) => { x.n = i + 1; });
  const clave = zonas.map((z) => z.id).join(','), src = map.getSource('pasillo');
  if (src && src._vivacClave !== clave) {
    const feats = [];
    for (const z of zonas) { const c = cacheZona.get(z.id); if (c?.cands) for (const p of c.cands) feats.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [p.lon, p.lat] }, properties: { d: p.d } }); }
    src.setData({ type: 'FeatureCollection', features: feats }); src._vivacClave = clave;
  }
  map.getSource('sitios')?.setData({ type: 'FeatureCollection', features: sitios.map((x) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [x.lon, x.lat] }, properties: { n: x.n, e: x.estado, nota: x.nota } })) });
  $('buscar-resumen').textContent = `${nSitios(sitios.length)} · hasta ${distancia} m del sendero${filtros.size ? ` · ${filtros.size} filtro${filtros.size > 1 ? 's' : ''}` : ''}`;
  const sinSenderos = zonas.length && zonas.every((z) => !z.caminos?.length);
  if (sinSenderos) aviso('Tus zonas se prepararon con una versión anterior. Bórralas y vuelve a prepararlas para ver los sitios de vivac.', 10000);
  if (sitioSel) { cerrarSitio(); }
  if (rutaActual && !$('panel-ruta').hidden) mostrarRuta();
  avisoVista();
}

function anchoPasillo() {
  if (!map.getLayer('pasillo')) return;
  map.setFilter('pasillo', ['<=', ['get', 'd'], distancia]);
}

// Si en pantalla no hay ningún sitio, explica por qué (norma, región sin normas o terreno).
function diagnosticoVista(b) {
  const W = b.getWest(), E = b.getEast(), S = b.getSouth(), N = b.getNorth();
  const grupos = { prohibido: 0, region: 0, frontera: 0, terreno: 0 }, nombres = new Map(), ejemplo = {};
  let total = 0, permiso = 0;
  for (const z of zonas) {
    const g = z.grid;
    const i0 = Math.max(0, Math.floor((W - g.w) / g.dLon)), i1 = Math.min(g.cols - 1, Math.floor((E - g.w) / g.dLon));
    const j0 = Math.max(0, Math.floor((S - g.s) / g.dLat)), j1 = Math.min(g.rows - 1, Math.floor((N - g.s) / g.dLat));
    if (i0 > i1 || j0 > j1) continue;
    const paso = Math.max(1, Math.ceil(Math.sqrt(((i1 - i0 + 1) * (j1 - j0 + 1)) / 3000)));
    for (let j = j0; j <= j1; j += paso) for (let i = i0; i <= i1; i += paso) {
      const k = j * g.cols + i, c = z.celdas[k], cell = adaptar(c), v = C.evaluate(cell, modalidad, rules);
      const grupo = v.estado === 'prohibido' ? 'prohibido' : v.estado !== 'sin_datos' ? 'terreno' : cell.region === 'frontera' ? 'frontera' : 'region';
      grupos[grupo]++; total++;
      if (v.estado === 'permiso') permiso++;
      if (grupo === 'prohibido') {
        const clave = v.si?.proteccion_alguna ? (c.n?.[0] || C.CATEGORIAS[cell.cats[0]] || '') : '';
        const n = nombres.get(clave) || { n: 0, v, zid: z.id, k, i, j, g };
        n.n++; nombres.set(clave, n);
      }
      ejemplo[grupo] ||= { zid: z.id, k, i, j, g, v };
    }
  }
  if (!total) return null;
  const [grupo, n] = Object.entries(grupos).sort((a, b) => b[1] - a[1])[0];
  const parte = n / total >= 0.85 ? '' : 'En la mayor parte de esta vista: ';
  let ej = ejemplo[grupo], titulo, texto;
  if (grupo === 'prohibido') {
    const [clave, top] = [...nombres.entries()].sort((a, b) => b[1].n - a[1].n)[0];
    ej = top;
    titulo = 'Aquí no se puede dormir';
    texto = `${parte}${clave ? `<b>${esc(clave)}</b>. ` : ''}${esc(top.v.titulo)}. Solo se tolera el vivac de emergencia (mal tiempo, lesión u oscuridad).`;
  } else if (grupo === 'region') {
    titulo = 'Sin normas para esta zona';
    texto = `${parte}la app solo conoce las normas de ${Object.values(rules.regiones).map((r) => esc(r.nombre)).join(' y ')}. Aquí no puede saber si se puede dormir, así que no marca sitios.`;
  } else if (grupo === 'frontera') {
    titulo = 'Zona fronteriza';
    texto = 'Cerca de la frontera la app no sabe qué normas aplicar. Comprueba en qué país estás.';
  } else {
    titulo = 'Ningún sitio apto en esta vista';
    texto = `${parte}${permiso / n > 0.5 ? 'Solo se puede dormir con permiso del propietario, y además n' : 'La norma lo permite, pero n'}o hay terreno llano y despejado (fuera del bosque) a menos de ${distancia} m del sendero.${distancia < 300 ? ' Prueba a ampliar la distancia.' : ''}`;
  }
  const [lng, lat] = C.cellCenter(ej.g, ej.i, ej.j);
  return { titulo, texto, ej: { zid: ej.zid, k: ej.k, lngLat: { lng, lat } }, norma: grupo !== 'terreno' };
}

function avisoVista() {
  const caja = $('motivo');
  if (!caja) return;
  if (!map || !zonas.length || !$('buscar-cuerpo').hidden || !$('sitio').hidden || !$('panel-ruta').hidden || !$('ficha').hidden) { caja.hidden = true; return; }
  const b = map.getBounds();
  const enVista = sitios.some((x) => x.lon >= b.getWest() && x.lon <= b.getEast() && x.lat >= b.getSouth() && x.lat <= b.getNorth());
  if (enVista) { caja.hidden = true; return; }
  const d = diagnosticoVista(b) || { titulo: 'Fuera de tus zonas', texto: 'Esta parte del mapa no está preparada. Pulsa <b>Preparar zona</b> para buscar sitios aquí.', ej: null, norma: false };
  $('motivo-titulo').textContent = d.titulo;
  $('motivo-texto').innerHTML = d.texto;
  caja._ej = d.ej;
  caja.dataset.tipo = d.norma && d.titulo.startsWith('Aquí no') ? 'prohibido' : d.norma ? 'sin-normas' : 'otro';
  $('motivo-norma').hidden = !d.ej;
  $('motivo-ir').hidden = !sitios.length;
  caja.hidden = false;
}
function irAlMasCercano() {
  const c = map.getCenter();
  let best = null, bd = Infinity;
  for (const x of sitios) { const d = C.haversine(c.lat, c.lng, x.lat, x.lon); if (d < bd) { bd = d; best = x; } }
  if (!best) return;
  map.flyTo({ center: [best.lon, best.lat], zoom: Math.max(map.getZoom(), 14) });
  abrirSitio(best.n);
}

function cambiarDistancia(v) {
  distancia = Number(v);
  for (const id of ['dist', 'dist2']) $(id).value = distancia;
  $('dist-txt').textContent = `${distancia} m del sendero`;
  $('dist2-txt').textContent = `${distancia} m`;
  anchoPasillo();
  clearTimeout(cambiarDistancia.t);
  cambiarDistancia.t = setTimeout(calcularSitios, 150);
}

const fmtM = (m) => `${Math.round(m).toLocaleString('es')} m`;
const fmtKm = (m) => `${(m / 1000).toLocaleString('es', { maximumFractionDigits: 1 })} km`;
const fmtDist = (m) => (m < 1000 ? fmtM(m) : fmtKm(m));
const fmtHoras = (h) => { const m = Math.round(h * 60); return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`; };
const nSitios = (n) => `${n} sitio${n === 1 ? '' : 's'}`;
// Color del punto según la nota: verde 8–10, amarillo 5–7, rojo menos de 5.
const NOTA_VERDE = '#2e9e4f', NOTA_AMARILLO = '#e8a317', NOTA_ROJO = '#c8312b';
const colorNota = (n) => (n >= 8 ? NOTA_VERDE : n >= 5 ? NOTA_AMARILLO : NOTA_ROJO);
const textoNota = (n) => (n >= 8 || n < 5 ? '#fff' : '#1d1500');

function tituloSitio(x) {
  if (x.agua != null && x.agua <= 300) return x.s <= 6 ? 'Llano junto al agua' : 'Rellano junto al agua';
  if (x.refugio && x.refugio.d <= 800) return `Cerca de ${x.refugio.name}`;
  return x.s <= 6 ? 'Prado llano' : 'Rellano';
}

function plegarBusqueda() { $('buscar-cuerpo').hidden = true; $('buscar-pill').setAttribute('aria-expanded', 'false'); }

function abrirSitio(n) {
  plegarBusqueda();
  const x = sitios.find((y) => y.n === n);
  if (!x) return;
  sitioSel = x;
  map.setFilter('sitio-sel', ['==', ['get', 'n'], n]);
  const est = C.ESTADOS[x.estado];
  const num = $('sitio-num');
  num.textContent = x.nota; num.style.background = colorNota(x.nota); num.style.color = textoNota(x.nota);
  num.setAttribute('aria-label', `Nota ${x.nota} sobre 10`);
  $('sitio-titulo').textContent = tituloSitio(x);
  $('sitio-sub').textContent = `Nota ${x.nota}/10 · ${est.nombre}`;
  const pt = x.partes;
  $('sitio-nota').innerHTML = [['Norma', pt.norma, 5], ['Llano', pt.llano, 2], ['Superficie', pt.superficie, 1], ['Agua', pt.agua, 2]]
    .map(([k, v, m]) => `<span><i style="width:${(v / m) * 100}%"></i></span><b>${esc(k)} ${v}/${m}</b>`).join('');
  const cuarto = x.agua != null ? [fmtDist(x.agua), 'al agua'] : x.refugio ? [fmtDist(x.refugio.d), 'al refugio'] : ['—', 'agua cerca'];
  $('sitio-datos').innerHTML = [[x.e.toLocaleString('es'), 'metros'], [`${x.s}°`, 'pendiente'], [fmtM(x.d), 'al sendero'], cuarto]
    .map(([v, l]) => `<div><b>${esc(v)}</b><span>${esc(l)}</span></div>`).join('');
  cerrarFicha(); $('zonas').hidden = true; $('panel-ruta').hidden = true; $('sitio').hidden = false;
}
function cerrarSitio() { $('sitio').hidden = true; sitioSel = null; map.setFilter('sitio-sel', ['==', ['get', 'n'], -1]); }

function normativaSitio(x) {
  const z = zonas.find((y) => y.id === x.zid), g = z.grid;
  const i = Math.floor((x.lon - g.w) / g.dLon), j = Math.floor((x.lat - g.s) / g.dLat);
  $('sitio').hidden = true;
  abrirFicha(z.id, j * g.cols + i, { lng: x.lon, lat: x.lat });
}

// ---------- Ruta ----------
async function rutaHasta(x) {
  const z = zonas.find((y) => y.id === x.zid), c = await contextoZona(z);
  const m = 0.03, dentro = (p) => p && p[0] > z.bbox[0] - m && p[0] < z.bbox[2] + m && p[1] > z.bbox[1] - m && p[1] < z.bbox[3] + m;
  const calcular = (origen) => {
    c.grafo ||= S.grafo(z.caminos, c.altura);
    const r = S.ruta(c.grafo, origen, [x.lon, x.lat], c.altura);
    if (r.error) { aviso(r.error); abrirSitio(x.n); return; }
    rutaActual = { r, x, origen };
    map.getSource('ruta').setData({ type: 'Feature', geometry: { type: 'LineString', coordinates: r.coords }, properties: {} });
    map.getSource('salida').setData({ type: 'Feature', geometry: { type: 'Point', coordinates: origen }, properties: {} });
    const lons = r.coords.map((p) => p[0]), lats = r.coords.map((p) => p[1]);
    map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: { top: 80, bottom: Math.round(innerHeight * 0.55), left: 30, right: 30 } });
    $('aviso').hidden = true;
    mostrarRuta();
  };
  if (dentro(posicion)) calcular(posicion);
  else {
    eligiendoSalida = calcular;
    $('sitio').hidden = true;
    aviso('Toca en el mapa el punto de salida: un aparcamiento, un pueblo o un refugio. (Con tu posición GPS activada, se usa sola.)', 30000);
  }
}

function salidaFecha() {
  const v = $('salida').value, d = new Date();
  if (v) { const [h, mi] = v.split(':').map(Number); d.setHours(h, mi, 0, 0); }
  return d;
}

function mostrarRuta() {
  plegarBusqueda();
  const { r, x } = rutaActual;
  const t0 = salidaFecha(), sol = C.sunTimes(t0, x.lat, x.lon);
  const destino = sitios.find((y) => y.lon === x.lon && y.lat === x.lat);
  $('ruta-titulo').textContent = `Ruta a ${tituloSitio(x)} · nota ${x.nota}`;
  $('ruta-resumen').textContent = `${fmtKm(r.dist)} · +${r.subida.toLocaleString('es')} m · −${r.bajada.toLocaleString('es')} m · ${fmtHoras(r.horas)} · ocaso ${hora(sol.sunset)}`;
  const en = S.sitiosEnRuta(r, sitios, distancia);
  $('perfil').innerHTML = perfilSVG(r, en);
  $('ruta-lista').innerHTML = en.length ? en.map((y) => {
    const llegada = new Date(t0.getTime() + y.horas * 3600e3), tarde = sol.sunset && llegada > sol.sunset, est = C.ESTADOS[y.estado];
    return `<li><button data-n="${y.n}"><span class="num" style="background:${colorNota(y.nota)};color:${textoNota(y.nota)}" aria-label="Nota ${y.nota}">${y.nota}</span>
      <span class="txt"><b>${esc(tituloSitio(y))}</b><small>km ${y.km.toLocaleString('es', { maximumFractionDigits: 1 })} · ${y.e.toLocaleString('es')} m · llegada ${hora(llegada)}${tarde ? ' · <em>tras el ocaso</em>' : ''}</small></span>
      <span class="est" style="color:${est.color}">${esc(est.nombre)}</span></button></li>`;
  }).join('') : '<li class="nada">Ningún sitio a esta distancia de la ruta. Prueba a ampliarla.</li>';
  $('sitio').hidden = true; $('panel-ruta').hidden = false;
}

function perfilSVG(r, en) {
  const W = 354, H = 120, top = 16, bot = 104;
  const pts = r.perfil.filter((p) => p.e != null);
  if (pts.length < 2) return '<p class="nota">Sin datos de altitud para el perfil.</p>';
  const D = r.dist || 1, emin = Math.min(...pts.map((p) => p.e)), emax = Math.max(...pts.map((p) => p.e)), rng = Math.max(50, emax - emin);
  const X = (d) => (d / D) * W, Y = (e) => bot - ((e - emin) / rng) * (bot - top);
  const linea = pts.map((p, i) => `${i ? 'L' : 'M'}${X(p.d).toFixed(1)} ${Y(p.e).toFixed(1)}`).join(' ');
  const bandas = en.map((y) => {
    const est = C.ESTADOS[y.estado], x0 = Math.min(W - 16, Math.max(0, X(y.km * 1000) - 8));
    return `<rect x="${x0.toFixed(1)}" y="${top}" width="16" height="${bot - top}" fill="${colorNota(y.nota)}" opacity="0.3"></rect><text x="${(x0 + 8).toFixed(1)}" y="12" text-anchor="middle" font-size="11" font-weight="700" fill="#F5E3B3">${y.nota}</text>`;
  }).join('');
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Perfil de altitud de la ruta">${bandas}
    <path d="${linea} L${W} ${bot} L0 ${bot} Z" fill="#262452"></path><path d="${linea}" fill="none" stroke="#E79B52" stroke-width="2.5"></path>
    <line x1="0" y1="${bot}" x2="${W}" y2="${bot}" stroke="#2c4a66"></line>
    <text x="0" y="118" font-size="11" fill="#b9c3cf">0 km · ${Math.round(emin).toLocaleString('es')} m</text>
    <text x="${W}" y="118" font-size="11" fill="#b9c3cf" text-anchor="end">${fmtKm(D)} · máx. ${Math.round(emax).toLocaleString('es')} m</text></svg>`;
}

function cerrarRuta() {
  $('panel-ruta').hidden = true;
  map.getSource('ruta')?.setData({ type: 'FeatureCollection', features: [] });
  map.getSource('salida')?.setData({ type: 'FeatureCollection', features: [] });
  if (rutaActual) { const x = sitios.find((y) => y.lon === rutaActual.x.lon && y.lat === rutaActual.x.lat); if (x) abrirSitio(x.n); }
  rutaActual = null;
  avisoVista();
}

// ---------- Arranque ----------
async function iniciar() {
  rules = await (await fetch('rules.json')).json();
  zonas = (await dbAll().catch(() => [])) || [];
  $('fecha').value = new Date().toLocaleDateString('sv');
  $('salida').value = new Date().toTimeString().slice(0, 5);
  $('leyenda-lista').innerHTML = '<li class="sub">Sitios de vivac</li>'
    + [[NOTA_VERDE, 'Nota 8–10: muy bueno'], [NOTA_AMARILLO, 'Nota 5–7: válido'], [NOTA_ROJO, 'Menos de 5: solo con permiso']].map(([c, t]) => `<li><i class="punto" style="background:${c}"></i>${t}</li>`).join('')
    + '<li class="nota-ley">El número es la nota del sitio: 5 si la norma lo permite (aprobado), y hasta 10 según lo llano, la superficie y el agua cerca. Menos de 5: solo con permiso del propietario.</li>'
    + '<li><i class="pasillo"></i>Zona de búsqueda</li>'
    + '<li><i class="zona-prohibida"></i>Prohibido dormir</li><li><i class="zona-sin-normas"></i>Sin normas cargadas</li>'
    + '<li class="sub"><label class="interruptor"><input type="checkbox" id="ver-celdas"> Normativa por celdas</label></li>'
    + Object.values(C.ESTADOS).map((e) => `<li><i style="background:${e.color}"></i>${esc(e.nombre)}</li>`).join('') + '<li><i class="tenue"></i>Terreno no apto</li>'
    + '<li class="sub">Senderos</li>'
    + ESTILO_CAMINO.slice().reverse().map((e) => `<li><i class="linea" style="border-top:3px ${e.dash ? 'dashed' : 'solid'} ${e.color}"></i>${esc(e.nombre)}</li>`).join('');
  for (const b of document.querySelectorAll('[data-modo]')) b.setAttribute('aria-pressed', b.dataset.modo === modalidad);

  const centro = JSON.parse(localGet('vista') || 'null') || { c: [11.4, 47.35], z: 10 };
  // Página vieja en caché con código nuevo: recarga una vez para traer la página actual.
  if (!$('motivo')) {
    if (!sessionStorage.getItem('recargado')) { sessionStorage.setItem('recargado', '1'); location.reload(); return; }
  } else sessionStorage.removeItem('recargado');
  map = new maplibregl.Map({ container: 'mapa', style: ESTILO, center: centro.c, zoom: centro.z, attributionControl: { compact: true } });
  map.addControl(new maplibregl.NavigationControl({ showCompass: true }), 'top-right');
  const geo = new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true });
  map.addControl(geo, 'top-right');
  geo.on?.('geolocate', (p) => { posicion = [p.coords.longitude, p.coords.latitude]; });
  map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
  map.on('moveend', () => { localSet('vista', JSON.stringify({ c: map.getCenter().toArray(), z: map.getZoom() })); avisoVista(); });

  map.on('load', () => {
    const primeraEtiqueta = map.getStyle().layers.find((l) => l.type === 'symbol')?.id;
    map.addSource('dem', { type: 'raster-dem', tiles: [DEM], encoding: 'terrarium', tileSize: 256, maxzoom: 12, attribution: 'Relieve: Mapzen/AWS Terrain Tiles' });
    map.addLayer({ id: 'sombreado', type: 'hillshade', source: 'dem', paint: { 'hillshade-exaggeration': 0.35 } }, primeraEtiqueta);
    map.addSource('celdas', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'celdas', type: 'fill', source: 'celdas', layout: { visibility: localGet('verCeldas') === '1' ? 'visible' : 'none' },
      paint: {
        'fill-color': ['match', ['get', 'e'], ...Object.entries(C.ESTADOS).flatMap(([k, v]) => [k, v.color]), '#8a8f98'],
        'fill-opacity': ['case', ['==', ['get', 'a'], 0], 0.12, 0.42],
      },
    }, primeraEtiqueta);
    // Siempre visibles (salvo con la vista por celdas): rojo donde la norma lo prohíbe, gris donde no hay normas.
    map.addLayer({
      id: 'no-dormir', type: 'fill', source: 'celdas', filter: ['in', ['get', 'e'], ['literal', ['prohibido', 'sin_datos']]],
      layout: { visibility: localGet('verCeldas') === '1' ? 'none' : 'visible' },
      paint: { 'fill-color': ['match', ['get', 'e'], 'prohibido', '#c8312b', '#5d6662'], 'fill-opacity': ['match', ['get', 'e'], 'prohibido', 0.2, 0.22], 'fill-antialias': false },
    }, primeraEtiqueta);
    map.addLayer({ id: 'celda-sel', type: 'line', source: 'celdas', filter: ['==', ['get', 'k'], -1], paint: { 'line-color': '#111', 'line-width': 2.5 } });
    capasSenderos(primeraEtiqueta);
    map.addSource('pasillo', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    const mpp = (z) => (156543.03 * Math.cos((map.getCenter().lat * Math.PI) / 180)) / 2 ** z;
    map.addLayer({
      id: 'pasillo', type: 'circle', source: 'pasillo', minzoom: 11,
      paint: {
        'circle-radius': ['interpolate', ['exponential', 2], ['zoom'], 11, 30 / mpp(11), 20, 30 / mpp(20)],
        'circle-color': '#262452', 'circle-opacity': 0.09, 'circle-blur': 0.6,
      },
    }, 'caminos-halo');
    curvasDeNivel('sendas-base');
    anchoPasillo();
    map.addSource('refugios', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({ id: 'refugios', type: 'circle', source: 'refugios', paint: { 'circle-radius': 5, 'circle-color': '#fff', 'circle-stroke-color': '#262452', 'circle-stroke-width': 2 } });
    map.addLayer({ id: 'refugios-nombre', type: 'symbol', source: 'refugios', minzoom: 12, layout: { 'text-field': ['get', 'name'], 'text-size': 12, 'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-font': ['Noto Sans Regular'] }, paint: { 'text-color': '#102336', 'text-halo-color': '#fff', 'text-halo-width': 1.5 } });
    const vacio = { type: 'FeatureCollection', features: [] };
    map.addSource('ruta', { type: 'geojson', data: vacio });
    map.addLayer({ id: 'ruta-halo', type: 'line', source: 'ruta', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#102336', 'line-width': 9 } });
    map.addLayer({ id: 'ruta', type: 'line', source: 'ruta', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#E79B52', 'line-width': 5 } });
    map.addSource('salida', { type: 'geojson', data: vacio });
    map.addLayer({ id: 'salida', type: 'circle', source: 'salida', paint: { 'circle-radius': 7, 'circle-color': '#F5E3B3', 'circle-stroke-color': '#102336', 'circle-stroke-width': 3 } });
    map.addSource('sitios', { type: 'geojson', data: vacio });
    map.addLayer({ id: 'sitio-sel', type: 'circle', source: 'sitios', filter: ['==', ['get', 'n'], -1], paint: { 'circle-radius': 22, 'circle-opacity': 0, 'circle-stroke-color': '#102336', 'circle-stroke-width': 3.5 } });
    map.addLayer({
      id: 'sitios', type: 'circle', source: 'sitios',
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 9, 5, 12, 8, 13.5, 11, 16, 14],
        'circle-color': ['step', ['get', 'nota'], NOTA_ROJO, 5, NOTA_AMARILLO, 8, NOTA_VERDE],
        'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2.5,
      },
    });
    map.addLayer({
      id: 'sitios-n', type: 'symbol', source: 'sitios', minzoom: 12.5,
      layout: { 'text-field': ['to-string', ['get', 'nota']], 'text-size': 12, 'text-font': ['Noto Sans Regular'], 'text-allow-overlap': true, 'text-ignore-placement': true },
      paint: { 'text-color': ['step', ['get', 'nota'], '#ffffff', 5, '#1d1500', 8, '#ffffff'] },
    });
    pintar();
    calcularSitios();
  });

  map.on('click', (e) => {
    if (eligiendoSalida) { const fn = eligiendoSalida; eligiendoSalida = null; fn([e.lngLat.lng, e.lngLat.lat]); return; }
    const s = map.queryRenderedFeatures(e.point, { layers: ['sitios'] })[0];
    if (s) { abrirSitio(s.properties.n); return; }
    const capa = map.getLayoutProperty('celdas', 'visibility') !== 'none' ? 'celdas' : 'no-dormir';
    const f = map.queryRenderedFeatures(e.point, { layers: [capa] }).find((x) => capa === 'celdas' || ['prohibido', 'sin_datos'].includes(x.properties.e));
    if (f) abrirFicha(f.properties.zid, f.properties.k, e.lngLat);
    else { cerrarFicha(); if (!$('sitio').hidden) cerrarSitio(); }
  });

  // Búsqueda: distancia y filtros
  $('buscar-pill').addEventListener('click', () => {
    const abierto = $('buscar-cuerpo').hidden;
    $('buscar-cuerpo').hidden = !abierto; $('buscar-pill').setAttribute('aria-expanded', abierto);
    avisoVista();
  });
  for (const id of ['dist', 'dist2']) $(id).addEventListener('input', (e) => cambiarDistancia(e.target.value));
  for (const b of document.querySelectorAll('[data-filtro]')) b.addEventListener('click', () => {
    const f = b.dataset.filtro;
    if (filtros.has(f)) filtros.delete(f); else filtros.add(f);
    b.setAttribute('aria-pressed', filtros.has(f));
    calcularSitios();
  });
  $('ver-celdas').checked = localGet('verCeldas') === '1';
  $('ver-celdas').addEventListener('change', (e) => {
    localSet('verCeldas', e.target.checked ? '1' : '0');
    map.setLayoutProperty('celdas', 'visibility', e.target.checked ? 'visible' : 'none');
    map.setLayoutProperty('no-dormir', 'visibility', e.target.checked ? 'none' : 'visible');
  });
  $('sitio-cerrar').addEventListener('click', () => { cerrarSitio(); avisoVista(); });
  $('motivo-ir')?.addEventListener('click', irAlMasCercano);
  $('motivo-norma')?.addEventListener('click', () => { const m = $('motivo')._ej; if (m) { $('motivo').hidden = true; abrirFicha(m.zid, m.k, m.lngLat); } });
  $('btn-siguiente').addEventListener('click', () => {
    if (!sitioSel || !sitios.length) return;
    const n = (sitioSel.n % sitios.length) + 1, x = sitios.find((y) => y.n === n);
    abrirSitio(n); map.easeTo({ center: [x.lon, x.lat] });
  });
  $('btn-ruta').addEventListener('click', () => sitioSel && rutaHasta(sitioSel));
  $('btn-normativa').addEventListener('click', () => sitioSel && normativaSitio(sitioSel));
  $('ruta-cerrar').addEventListener('click', cerrarRuta);
  $('salida').addEventListener('change', () => rutaActual && mostrarRuta());
  $('ruta-lista').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-n]'); if (!b) return;
    const x = sitios.find((y) => y.n === Number(b.dataset.n)); if (!x) return;
    map.setFilter('sitio-sel', ['==', ['get', 'n'], x.n]); map.easeTo({ center: [x.lon, x.lat] });
  });

  $('btn-preparar').addEventListener('click', prepararZona);
  $('btn-zonas').addEventListener('click', listarZonas);
  $('zonas-cerrar').addEventListener('click', () => { $('zonas').hidden = true; });
  $('ficha-cerrar').addEventListener('click', cerrarFicha);
  $('fecha').addEventListener('change', () => { if (sel) abrirFicha(sel.zid, sel.k, sel.lngLat); });
  $('btn-leyenda').addEventListener('click', () => { const l = $('leyenda'); l.hidden = !l.hidden; });
  for (const b of document.querySelectorAll('[data-modo]')) b.addEventListener('click', () => {
    modalidad = b.dataset.modo; localSet('modalidad', modalidad);
    for (const o of document.querySelectorAll('[data-modo]')) o.setAttribute('aria-pressed', o === b);
    pintar(); calcularSitios(); if (sel) abrirFicha(sel.zid, sel.k, sel.lngLat);
  });
  $('zonas-lista').addEventListener('click', async (e) => {
    const b = e.target.closest('button'); if (!b) return;
    const z = zonas.find((x) => x.id === b.dataset.id); if (!z) return;
    if (b.classList.contains('zona-ir')) { $('zonas').hidden = true; map.fitBounds([[z.bbox[0], z.bbox[1]], [z.bbox[2], z.bbox[3]]], { padding: 20 }); }
    else if (b.classList.contains('zona-borrar')) {
      if (b.dataset.confirmar !== '1') { b.dataset.confirmar = '1'; b.textContent = '¿Seguro?'; return; }
      await dbDel(z.id); cacheZona.delete(z.id); zonas = zonas.filter((x) => x !== z); pintar(); cerrarFicha(); cerrarSitio(); calcularSitios(); listarZonas();
    }
  });
  addEventListener('online', () => $('offline').hidden = true);
  addEventListener('offline', () => $('offline').hidden = false);
  $('offline').hidden = navigator.onLine;

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}

iniciar().catch((e) => { console.error(e); aviso('No se pudo iniciar la app: ' + e.message); });
