import * as C from './core.js';

const CELDA_M = 250;            // tamaño de celda
const MAX_KM2 = 600;            // zona máxima por preparación
const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
const VERSION = 'v4 · 19/12/2026';
const CONTOUR = 'https://cdn.jsdelivr.net/npm/maplibre-contour@0.2.0/+esm';
const DEM = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const ESTILO = 'https://tiles.openfreemap.org/styles/liberty';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let rules, map, zonas = [], modalidad = localGet('modalidad') || 'vivac', sel = null;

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
function aviso(texto) {
  const a = $('aviso');
  a.textContent = texto; a.hidden = false;
  a.onclick = () => { a.hidden = true; };
  clearTimeout(aviso.t); aviso.t = setTimeout(() => { a.hidden = true; }, 6000);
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
      creada: fecha.toISOString(), bbox, grid: g, celdas, refugios: capas.huts, caminos,
      resumen: { protegidos: capas.protected.length, bosques: capas.forest.length, refugios: capas.huts.length },
    };
    await dbPut(zona);
    zonas.push(zona);
    pintar();
    await precargarMapaBase(bbox);
    progreso('');
    aviso(`Zona guardada: ${N.toLocaleString('es')} celdas, ${capas.huts.length} refugios, ${caminos.length.toLocaleString('es')} tramos de sendero. Ya funciona sin conexión.${notaCaminos}`);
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
  $('ficha').hidden = false;
}
function cerrarFicha() { $('ficha').hidden = true; sel = null; map.setFilter('celda-sel', ['==', ['get', 'k'], -1]); }

// ---------- Zonas ----------
function listarZonas() {
  $('zonas-lista').innerHTML = zonas.length ? zonas.map((z) => `
    <li><button class="zona-ir" data-id="${esc(z.id)}">${esc(z.nombre)}<small>${z.celdas.length.toLocaleString('es')} celdas · ${z.refugios.length} refugios</small></button>
    <button class="zona-borrar" data-id="${esc(z.id)}" aria-label="Borrar zona">Borrar</button></li>`).join('')
    : '<li class="nada">Aún no has guardado ninguna zona.</li>';
  $('zonas-lista').insertAdjacentHTML('beforeend', `<li class="nada">Versión de la app: ${esc(VERSION)} · normas ${esc(rules.version)}</li>`);
  $('zonas').hidden = false;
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

// ---------- Arranque ----------
async function iniciar() {
  rules = await (await fetch('rules.json')).json();
  zonas = (await dbAll().catch(() => [])) || [];
  $('fecha').value = new Date().toLocaleDateString('sv');
  $('leyenda-lista').innerHTML = Object.values(C.ESTADOS).map((e) => `<li><i style="background:${e.color}"></i>${esc(e.nombre)}</li>`).join('') + '<li><i class="tenue"></i>Terreno no apto</li>'
    + '<li class="sub">Senderos</li>'
    + ESTILO_CAMINO.slice().reverse().map((e) => `<li><i class="linea" style="border-top:3px ${e.dash ? 'dashed' : 'solid'} ${e.color}"></i>${esc(e.nombre)}</li>`).join('');
  for (const b of document.querySelectorAll('[data-modo]')) b.setAttribute('aria-pressed', b.dataset.modo === modalidad);

  const centro = JSON.parse(localGet('vista') || 'null') || { c: [11.4, 47.35], z: 10 };
  map = new maplibregl.Map({ container: 'mapa', style: ESTILO, center: centro.c, zoom: centro.z, attributionControl: { compact: true } });
  map.addControl(new maplibregl.NavigationControl({ showCompass: true }), 'top-right');
  map.addControl(new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true }), 'top-right');
  map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
  map.on('moveend', () => localSet('vista', JSON.stringify({ c: map.getCenter().toArray(), z: map.getZoom() })));

  map.on('load', () => {
    const primeraEtiqueta = map.getStyle().layers.find((l) => l.type === 'symbol')?.id;
    map.addSource('dem', { type: 'raster-dem', tiles: [DEM], encoding: 'terrarium', tileSize: 256, maxzoom: 12, attribution: 'Relieve: Mapzen/AWS Terrain Tiles' });
    map.addLayer({ id: 'sombreado', type: 'hillshade', source: 'dem', paint: { 'hillshade-exaggeration': 0.35 } }, primeraEtiqueta);
    map.addSource('celdas', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({
      id: 'celdas', type: 'fill', source: 'celdas',
      paint: {
        'fill-color': ['match', ['get', 'e'], ...Object.entries(C.ESTADOS).flatMap(([k, v]) => [k, v.color]), '#8a8f98'],
        'fill-opacity': ['case', ['==', ['get', 'a'], 0], 0.12, 0.42],
      },
    }, primeraEtiqueta);
    map.addLayer({ id: 'celda-sel', type: 'line', source: 'celdas', filter: ['==', ['get', 'k'], -1], paint: { 'line-color': '#111', 'line-width': 2.5 } });
    capasSenderos(primeraEtiqueta);
    curvasDeNivel('sendas-base');
    map.addSource('refugios', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({ id: 'refugios', type: 'circle', source: 'refugios', paint: { 'circle-radius': 5, 'circle-color': '#fff', 'circle-stroke-color': '#17332b', 'circle-stroke-width': 2 } });
    map.addLayer({ id: 'refugios-nombre', type: 'symbol', source: 'refugios', minzoom: 12, layout: { 'text-field': ['get', 'name'], 'text-size': 12, 'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-font': ['Noto Sans Regular'] }, paint: { 'text-color': '#17332b', 'text-halo-color': '#fff', 'text-halo-width': 1.5 } });
    pintar();
  });

  map.on('click', (e) => {
    const f = map.queryRenderedFeatures(e.point, { layers: ['celdas'] })[0];
    if (f) abrirFicha(f.properties.zid, f.properties.k, e.lngLat); else cerrarFicha();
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
    pintar(); if (sel) abrirFicha(sel.zid, sel.k, sel.lngLat);
  });
  $('zonas-lista').addEventListener('click', async (e) => {
    const b = e.target.closest('button'); if (!b) return;
    const z = zonas.find((x) => x.id === b.dataset.id); if (!z) return;
    if (b.classList.contains('zona-ir')) { $('zonas').hidden = true; map.fitBounds([[z.bbox[0], z.bbox[1]], [z.bbox[2], z.bbox[3]]], { padding: 20 }); }
    else if (b.classList.contains('zona-borrar')) {
      if (b.dataset.confirmar !== '1') { b.dataset.confirmar = '1'; b.textContent = '¿Seguro?'; return; }
      await dbDel(z.id); zonas = zonas.filter((x) => x !== z); pintar(); cerrarFicha(); listarZonas();
    }
  });
  addEventListener('online', () => $('offline').hidden = true);
  addEventListener('offline', () => $('offline').hidden = false);
  $('offline').hidden = navigator.onLine;

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}

iniciar().catch((e) => { console.error(e); aviso('No se pudo iniciar la app: ' + e.message); });
