// Vivac Alpps: sitios de vivac precalculados para los Alpes bávaros, Tirol, Salzburgo y Alta Austria.
import * as C from './core.js';
import * as S from './sitios.js';

const VERSION = 'v12 · 02/01/2027';
const DATOS = 'data/';
const CONTOUR = 'https://cdn.jsdelivr.net/npm/maplibre-contour@0.2.0/+esm';
const DEM = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const ESTILO = 'https://tiles.openfreemap.org/styles/liberty';
const COBERTURA = [9.9, 46.75, 14.9, 47.98];
const ESTADOS_OK = ['permitido', 'condiciones', 'permiso'];
const FILTRO_INICIAL = { nota: 5, dist: 150, agua: 0, refugio: 0, alt: 0 };

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function localGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function localSet(k, v) { try { localStorage.setItem(k, v); } catch { /* sin almacenamiento */ } }
const leerJSON = (k, def) => { try { return JSON.parse(localGet(k)) ?? def; } catch { return def; } };

let rules, map, datos = null, lugares = null, indice = null;
let modalidad = localGet('modalidad') || 'vivac';
let filtro = { ...FILTRO_INICIAL, ...leerJSON('filtro', {}) };
let sitios = [], sitioSel = null, sel = null, rutaActual = null, eligiendoSalida = null, posicion = null, zonaSel = null;
let descargadas = leerJSON('descargadas', {});
const cacheSitios = { vivac: new Map(), tienda: new Map() };
const teselas = new Map();         // id -> tesela cargada (rejilla legal, senderos)
const pedidas = new Map();         // id -> promesa en curso
let activas = [];                  // teselas dibujadas ahora

// ---------- Utilidades ----------
function aviso(texto, ms = 6000) {
  const a = $('aviso');
  a.textContent = texto; a.hidden = !texto;
  clearTimeout(aviso.t); if (texto) aviso.t = setTimeout(() => { a.hidden = true; }, ms);
}
const fmtM = (m) => `${Math.round(m).toLocaleString('es')} m`;
const fmtKm = (m) => `${(m / 1000).toLocaleString('es', { maximumFractionDigits: 1 })} km`;
const fmtDist = (m) => (m < 1000 ? fmtM(m) : fmtKm(m));
const fmtHoras = (h) => { const m = Math.round(h * 60); return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`; };
const nSitios = (n) => `${n.toLocaleString('es')} sitio${n === 1 ? '' : 's'}`;
const hora = (d) => d ? d.toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' }) : '—';
const norm = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ß/g, 'ss').toLowerCase();
// Color según la nota: verde 8–10, amarillo 5–7, rojo menos de 5.
const NOTA_VERDE = '#2e9e4f', NOTA_AMARILLO = '#e8a317', NOTA_ROJO = '#c8312b';
const colorNota = (n) => (n >= 8 ? NOTA_VERDE : n >= 5 ? NOTA_AMARILLO : NOTA_ROJO);
const textoNota = (n) => (n >= 8 || n < 5 ? '#fff' : '#1d1500');
const COLOR_PASO = (campo) => ['step', ['get', campo], NOTA_ROJO, 5, NOTA_AMARILLO, 8, NOTA_VERDE];
const enBbox = (x, b) => x.lon >= b[0] && x.lon <= b[2] && x.lat >= b[1] && x.lat <= b[3];
const bboxVista = () => { const b = map.getBounds(); return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]; };
const cerrarPaneles = (salvo) => { for (const id of ['filtros', 'zonas', 'zona', 'sitio', 'panel-ruta', 'ficha']) if (id !== salvo) $(id).hidden = true; };

// ---------- Datos precalculados ----------
function sitioDe(i) {
  const cache = cacheSitios[modalidad];
  if (cache.has(i)) return cache.get(i);
  const [x5, y5, e, s, d, area, agua, refD, refN, reg, cats, nom, zona] = datos.sitios[i];
  const region = datos.REG[reg], catsL = datos.CATS.filter((_, c) => cats & (1 << c));
  const v = C.evaluate({ region, cats: catsL, forest: false, elev: e }, modalidad, rules);
  let x = null;
  if (ESTADOS_OK.includes(v.estado)) {
    const aguaM = agua >= 0 ? agua : null;
    const { nota, partes } = S.notaSitio({ s, area, agua: aguaM, estado: v.estado });
    const name = typeof refN === 'number' ? datos.refugios[refN]?.[2] : refN;
    x = { i, lon: x5 / 1e5, lat: y5 / 1e5, e, s, d, area, agua: aguaM, refugio: refD >= 0 && name ? { name, d: refD } : null,
      region, cats: catsL, nombre: nom >= 0 ? datos.nombres[nom] : null, zona, estado: v.estado, regla: v.id, nota, partes };
  }
  cache.set(i, x);
  return x;
}

function aplicarFiltros() {
  if (!datos) return;
  let lista;
  if (datos.capas) lista = datos.capas[modalidad]?.[filtro.dist] || [];   // formato antiguo (v1)
  else {
    // v2: cada sitio lleva una máscara con las distancias y modalidades en que aparece.
    const bit = 1 << (datos.modalidades.indexOf(modalidad) * datos.distancias.length + datos.distancias.indexOf(filtro.dist));
    lista = [];
    for (let i = 0; i < datos.sitios.length; i++) if (datos.sitios[i][13] & bit) lista.push(i);
  }
  sitios = lista.map(sitioDe).filter((x) => x && x.nota >= filtro.nota
    && (!filtro.agua || (x.agua != null && x.agua <= filtro.agua))
    && (!filtro.refugio || (x.refugio && x.refugio.d <= filtro.refugio))
    && x.e >= filtro.alt)
    .sort((a, b) => b.nota - a.nota || a.s - b.s || a.d - b.d);
  sitios.forEach((x, k) => { x.n = k + 1; });
  map?.getSource('sitios')?.setData({ type: 'FeatureCollection', features: sitios.map((x) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [x.lon, x.lat] }, properties: { n: x.n, nota: x.nota } })) });
  const extra = [filtro.agua && `agua ≤ ${filtro.agua} m`, filtro.refugio && `refugio ≤ ${fmtDist(filtro.refugio)}`, filtro.alt && `desde ${filtro.alt.toLocaleString('es')} m`].filter(Boolean);
  $('filtros-resumen').textContent = `${nSitios(sitios.length)} · ${filtro.nota ? `nota ${filtro.nota}+` : 'todas las notas'} · ≤ ${filtro.dist} m del sendero${extra.length ? ` · +${extra.length}` : ''}`;
  $('filtros-ver').textContent = `Ver ${nSitios(sitios.length)}`;
  for (const g of document.querySelectorAll('.seg[data-filtro]')) for (const b of g.children) b.setAttribute('aria-pressed', String(Number(b.dataset.v) === filtro[g.dataset.filtro]));
  if (sitioSel) cerrarSitio();
  if (!$('zonas').hidden) listarZonas();
  if (!$('zona').hidden && zonaSel != null) abrirZona(zonaSel, false);
  avisoVista();
}

function cambiarFiltro(clave, v) {
  filtro[clave] = v; localSet('filtro', JSON.stringify(filtro));
  aplicarFiltros();
}

// ---------- Teselas (rejilla legal y senderos), bajo demanda ----------
const idTesela = (lon, lat) => `${Math.floor(lon / datos.tam)}_${Math.floor(lat / datos.tam)}`;
function teselasEn(b) {
  const T = datos.tam, ids = [];
  for (let ix = Math.floor(b[0] / T); ix <= Math.floor(b[2] / T); ix++)
    for (let iy = Math.floor(b[1] / T); iy <= Math.floor(b[3] / T); iy++) {
      const id = `${ix}_${iy}`;
      if (datos.teselas.includes(id)) ids.push(id);
    }
  return ids;
}
function cargarTesela(id) {
  if (teselas.has(id)) return Promise.resolve(teselas.get(id));
  if (pedidas.has(id)) return pedidas.get(id);
  const p = fetch(`${DATOS}t/${id}.json`).then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); }).then((t) => {
    const N = t.reg.length, celdas = new Array(N);
    for (let k = 0; k < N; k++) {
      celdas[k] = {
        r: t.REG[t.reg[k]], c: t.CATS.filter((_, c) => t.cats[k] & (1 << c)), n: t.nm[k] >= 0 ? [t.nombres[t.nm[k]]] : [],
        e: t.e[k] === -32768 ? null : t.e[k], s: t.s[k] < 0 ? null : t.s[k], f: t.fl[k] & 1, g: (t.fl[k] >> 1) & 1, w: (t.fl[k] >> 2) & 1,
      };
    }
    const z = { id, fecha: t.fecha, bbox: t.b, grid: t.g, celdas, caminos: t.caminos };
    teselas.set(id, z);
    if (teselas.size > 16) for (const k of teselas.keys()) { if (!activas.includes(k) && teselas.size > 16) teselas.delete(k); }
    return z;
  }).finally(() => pedidas.delete(id));
  pedidas.set(id, p);
  return p;
}
function adaptar(c) { return { region: c.r, cats: c.c, forest: !!c.f, elev: c.e, slope: c.s, glacier: !!c.g, water: !!c.w }; }

async function actualizarTeselas() {
  if (!datos || !map) return;
  if (map.getZoom() < 10.5) { if (activas.length) { activas = []; pintar(); } avisoVista(); return; }
  const ids = teselasEn(bboxVista()).slice(0, 9);
  await Promise.allSettled(ids.map(cargarTesela));
  const nuevas = ids.filter((id) => teselas.has(id));
  if (nuevas.join() !== activas.join()) { activas = nuevas; pintar(); }
  avisoVista();
}

function pintar() {
  const todas = localGet('verCeldas') === '1', feats = [];
  for (const id of activas) {
    const z = teselas.get(id), g = z.grid;
    z.celdas.forEach((c, k) => {
      const cell = adaptar(c), v = C.evaluate(cell, modalidad, rules);
      if (!todas && v.estado !== 'prohibido' && v.estado !== 'sin_datos') return;
      feats.push({ type: 'Feature', geometry: { type: 'Polygon', coordinates: C.cellPolygon(g, k % g.cols, Math.floor(k / g.cols)) }, properties: { zid: id, k, e: v.estado, a: C.terreno(cell).apto ? 1 : 0 } });
    });
  }
  map.getSource('celdas')?.setData({ type: 'FeatureCollection', features: feats });
  map.getSource('caminos')?.setData({
    type: 'FeatureCollection',
    features: activas.flatMap((id) => teselas.get(id).caminos.map((c) => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: c.c }, properties: { g: c.g, n: c.n } }))),
  });
}

// ---------- Ficha legal ----------
function refugiosCerca(lat, lon, n = 3) {
  return (datos?.refugios || []).map(([x, y, name, type]) => ({ name, type, d: C.haversine(lat, lon, y, x) }))
    .sort((a, b) => a.d - b.d).slice(0, n).filter((h) => h.d < 8000);
}
function fichaHTML(cell, nombres, lngLat, fechaDatos) {
  const v = C.evaluate(cell, modalidad, rules), ter = C.terreno(cell), reg = rules.regiones[cell.region];
  const fecha = $('fecha').value ? new Date(`${$('fecha').value}T12:00`) : new Date();
  const sol = C.sunTimes(fecha, lngLat.lat, lngLat.lng), cerca = refugiosCerca(lngLat.lat, lngLat.lng);
  const est = C.ESTADOS[v.estado], catTxt = cell.cats.map((c) => C.CATEGORIAS[c]).join(', ');
  return `
    <div class="veredicto" style="--c:${est.color}"><span>${esc(est.nombre)}</span> · ${esc(modalidad === 'vivac' ? 'Vivac' : 'Tienda')}</div>
    <h2>${esc(v.titulo)}</h2>
    ${v.condiciones?.length ? `<ul>${v.condiciones.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>` : ''}
    <dl>
      <dt>Región</dt><dd>${esc(reg?.nombre || (cell.region === 'frontera' ? 'Zona fronteriza' : 'Sin normas cargadas'))}</dd>
      <dt>Altitud</dt><dd>${cell.elev != null ? `${cell.elev.toLocaleString('es')} m` : '—'}${reg ? ` · límite del bosque estimado ${reg.cota_bosque_m.toLocaleString('es')} m` : ''}</dd>
      <dt>Terreno</dt><dd>${esc(ter.motivo)}${cell.forest ? ' · bosque' : ''}${ter.apto ? '' : ' · no apto para dormir'}</dd>
      <dt>Protección</dt><dd>${cell.cats.length ? `${esc(nombres.filter(Boolean).join(', ') || catTxt)} (${esc(catTxt)})` : 'Ningún espacio protegido en OSM'}</dd>
      <dt>Sol</dt><dd>Ocaso ${hora(sol.sunset)} · orto ${hora(sol.sunrise)}</dd>
      <dt>Cerca</dt><dd>${cerca.length ? cerca.map((h) => `${esc(h.name)} (${esc(h.type.toLowerCase())}, ${fmtDist(h.d)})`).join('<br>') : 'Ningún refugio a menos de 8 km'}</dd>
    </dl>
    ${v.fuentes?.length ? `<p class="fuentes">Fuente: ${v.fuentes.map((f) => `<a href="${esc(f.url)}" target="_blank" rel="noopener">${esc(f.t)}</a>`).join(' · ')}</p>` : ''}
    <p class="nota">${esc(rules.aviso_general)} Normas revisadas: ${esc(rules.version)}. Datos de OpenStreetMap: ${esc(new Date(fechaDatos).toLocaleDateString('es'))}.</p>`;
}
function abrirFicha(zid, k, lngLat) {
  const z = teselas.get(zid);
  if (!z) return;
  sel = { zid, k, lngLat, cell: null };
  map.setFilter('celda-sel', ['all', ['==', ['get', 'zid'], zid], ['==', ['get', 'k'], k]]);
  $('ficha-cuerpo').innerHTML = fichaHTML(adaptar(z.celdas[k]), z.celdas[k].n, lngLat, z.fecha);
  cerrarPaneles('ficha'); $('ficha').hidden = false; $('motivo').hidden = true;
}
function abrirFichaSitio(x) {
  const cell = { region: x.region, cats: x.cats, forest: false, elev: x.e, slope: x.s, glacier: false, water: false };
  sel = { cell, nombres: [x.nombre], lngLat: { lng: x.lon, lat: x.lat } };
  $('ficha-cuerpo').innerHTML = fichaHTML(cell, [x.nombre], sel.lngLat, datos.fecha);
  cerrarPaneles('ficha'); $('ficha').hidden = false; $('motivo').hidden = true;
}
function refrescarFicha() {
  if (!sel || $('ficha').hidden) return;
  if (sel.cell) $('ficha-cuerpo').innerHTML = fichaHTML(sel.cell, sel.nombres, sel.lngLat, datos.fecha);
  else abrirFicha(sel.zid, sel.k, sel.lngLat);
}
function cerrarFicha() { $('ficha').hidden = true; sel = null; map?.setFilter('celda-sel', ['==', ['get', 'k'], -1]); avisoVista(); }

// ---------- Aviso "aquí no hay sitios" ----------
function diagnosticoVista(b) {
  const [W, S_, E, N] = b;
  const grupos = { prohibido: 0, region: 0, frontera: 0, terreno: 0 }, nombres = new Map(), ejemplo = {};
  let total = 0, permiso = 0;
  for (const id of activas) {
    const z = teselas.get(id), g = z.grid;
    const i0 = Math.max(0, Math.floor((W - g.w) / g.dLon)), i1 = Math.min(g.cols - 1, Math.floor((E - g.w) / g.dLon));
    const j0 = Math.max(0, Math.floor((S_ - g.s) / g.dLat)), j1 = Math.min(g.rows - 1, Math.floor((N - g.s) / g.dLat));
    if (i0 > i1 || j0 > j1) continue;
    const paso = Math.max(1, Math.ceil(Math.sqrt(((i1 - i0 + 1) * (j1 - j0 + 1)) / 3000)));
    for (let j = j0; j <= j1; j += paso) for (let i = i0; i <= i1; i += paso) {
      const k = j * g.cols + i, c = z.celdas[k], cell = adaptar(c), v = C.evaluate(cell, modalidad, rules);
      const grupo = v.estado === 'prohibido' ? 'prohibido' : v.estado !== 'sin_datos' ? 'terreno' : cell.region === 'frontera' ? 'frontera' : 'region';
      grupos[grupo]++; total++;
      if (v.estado === 'permiso') permiso++;
      if (grupo === 'prohibido') {
        const clave = v.si?.proteccion_alguna ? (c.n?.[0] || C.CATEGORIAS[cell.cats[0]] || '') : '';
        const n = nombres.get(clave) || { n: 0, v, zid: id, k, i, j, g };
        n.n++; nombres.set(clave, n);
      }
      ejemplo[grupo] ||= { zid: id, k, i, j, g, v };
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
    texto = `${parte}la app solo conoce las normas de ${Object.values(rules.regiones).map((r) => esc(r.nombre)).join(', ')}. Aquí no puede saber si se puede dormir.`;
  } else if (grupo === 'frontera') {
    titulo = 'Zona fronteriza';
    texto = 'Cerca de la frontera la app no sabe qué normas aplicar. Comprueba en qué país estás.';
  } else {
    titulo = 'Ningún sitio con estos filtros';
    texto = `${parte}${permiso / n > 0.5 ? 'Solo se puede dormir con permiso del propietario. ' : ''}No hay sitios que cumplan tus filtros en esta vista (terreno llano y despejado a menos de ${filtro.dist} m del sendero${filtro.nota ? `, nota ${filtro.nota}+` : ''}). Prueba a relajar los filtros.`;
  }
  const [lng, lat] = C.cellCenter(ej.g, ej.i, ej.j);
  return { titulo, texto, ej: { zid: ej.zid, k: ej.k, lngLat: { lng, lat } }, tipo: grupo === 'prohibido' ? 'prohibido' : grupo === 'terreno' ? 'otro' : 'sin-normas' };
}

function avisoVista() {
  const caja = $('motivo');
  if (!caja) return;
  const ocupado = !$('resultados').hidden || ['filtros', 'zonas', 'zona', 'sitio', 'panel-ruta', 'ficha'].some((id) => !$(id).hidden);
  if (!map || !datos || ocupado || map.getZoom() < 11) { caja.hidden = true; return; }
  const b = bboxVista();
  if (sitios.some((x) => enBbox(x, b))) { caja.hidden = true; return; }
  let d = diagnosticoVista(b);
  if (!d) {
    const cubierta = teselasEn(b).length > 0;
    d = cubierta
      ? { titulo: navigator.onLine ? 'Cargando normas…' : 'Sin normas descargadas aquí', texto: navigator.onLine ? 'Un momento.' : 'Descarga esta zona con conexión para ver las normas sin cobertura.', ej: null, tipo: 'otro' }
      : { titulo: 'Fuera de la región cubierta', texto: 'La app cubre los Alpes bávaros, Tirol, Salzburgo y la parte alpina de Alta Austria.', ej: null, tipo: 'sin-normas' };
  }
  $('motivo-titulo').textContent = d.titulo;
  $('motivo-texto').innerHTML = d.texto;
  caja._ej = d.ej; caja.dataset.tipo = d.tipo;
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

// ---------- Zonas ----------
function recuentos() {
  const r = datos.zonas.map(() => ({ v: 0, a: 0, r: 0, t: 0 }));
  for (const x of sitios) {
    if (x.zona < 0 || !r[x.zona]) continue;
    const z = r[x.zona]; z.t++;
    if (x.nota >= 8) z.v++; else if (x.nota >= 5) z.a++; else z.r++;
  }
  return r;
}
const chips = (c) => `<span class="v" aria-label="${c.v} con nota 8 o más">${c.v}</span><span class="a" aria-label="${c.a} con nota 5 a 7">${c.a}</span>${c.r ? `<span class="r" aria-label="${c.r} con nota menor de 5">${c.r}</span>` : ''}`;
function listarZonas() {
  if (!datos) { aviso('Los sitios aún no se han cargado.'); return; }
  const orden = document.querySelector('#zonas-orden [aria-pressed=true]').dataset.orden;
  const rc = recuentos(), ref = posicion ? { lng: posicion[0], lat: posicion[1] } : map.getCenter();
  let filas = datos.zonas.map((z, i) => {
    const cx = (z.bb[0] + z.bb[2]) / 2, cy = (z.bb[1] + z.bb[3]) / 2;
    return { z, i, c: rc[i], dist: C.haversine(ref.lat, ref.lng, cy, cx) };
  });
  if (orden === 'bajadas') filas = filas.filter((f) => descargadas[f.z.n]);
  else if (orden !== 'nombre') filas = filas.filter((f) => f.c.t > 0);
  filas.sort(orden === 'buenos' ? (a, b) => b.c.v - a.c.v || b.c.a - a.c.a : orden === 'cerca' ? (a, b) => a.dist - b.dist : (a, b) => a.z.n.localeCompare(b.z.n, 'de'));
  $('zonas-sub').textContent = `${datos.zonas.length} zona${datos.zonas.length === 1 ? '' : 's'} · recuento con tus filtros (${$('filtros-resumen').textContent.split(' · ').slice(1).join(' · ')})`;
  $('zonas-lista').innerHTML = filas.length ? filas.map((f) => `<li><button class="zona-fila" data-zona="${f.i}">
      <span class="txt">${esc(f.z.n)}${descargadas[f.z.n] ? '<span class="bajada">sin conexión</span>' : ''}<small>${f.c.t ? nSitios(f.c.t) : 'ningún sitio con estos filtros'} · a ${fmtKm(f.dist)}</small></span>
      <span class="recuento">${chips(f.c)}</span></button></li>`).join('')
    : `<li class="nada">${orden === 'bajadas' ? 'Aún no has descargado ninguna zona.' : 'Ninguna zona con sitios que cumplan tus filtros.'}</li>`;
  $('zonas-lista').insertAdjacentHTML('beforeend', `<li class="nada">Versión ${esc(VERSION)} · normas ${esc(rules.version)} · datos ${esc(new Date(datos.fecha).toLocaleDateString('es'))}</li>`);
  cerrarPaneles('zonas'); $('zonas').hidden = false; $('motivo').hidden = true;
}

function abrirZona(i, volar = true) {
  const z = datos.zonas[i];
  if (!z) return;
  zonaSel = i;
  if (volar) map.fitBounds([[z.bb[0], z.bb[1]], [z.bb[2], z.bb[3]]], { padding: { top: 120, bottom: Math.round(innerHeight * 0.5), left: 30, right: 30 }, maxZoom: 13 });
  const enZona = sitios.filter((x) => x.zona === i), c = recuentos()[i];
  $('zona-titulo').textContent = z.n;
  $('zona-sub').textContent = enZona.length ? `${nSitios(enZona.length)} con tus filtros` : 'Ningún sitio con tus filtros';
  $('zona-recuento').innerHTML = `${chips(c)}<small class="sub" style="margin-left:6px">verde 8–10 · amarillo 5–7</small>`;
  $('zona-lista').innerHTML = enZona.slice(0, 8).map((x) => `<li><button data-n="${x.n}"><span class="num" style="background:${colorNota(x.nota)};color:${textoNota(x.nota)}">${x.nota}</span>
    <span class="txt"><b>${esc(tituloSitio(x))}</b><small>${x.e.toLocaleString('es')} m · ${fmtM(x.d)} del sendero${x.agua != null ? ` · agua a ${fmtDist(x.agua)}` : ''}</small></span></button></li>`).join('') || '<li class="nada">Relaja los filtros para ver sitios aquí.</li>';
  estadoDescarga(z);
  cerrarPaneles('zona'); $('zona').hidden = false; $('motivo').hidden = true;
}

// ---------- Descargar zona para usarla sin conexión ----------
function urlsZona(z) {
  const m = 0.02, bb = [z.bb[0] - m, z.bb[1] - m, z.bb[2] + m, z.bb[3] + m], urls = [];
  const plantilla = map.getSource('openmaptiles')?.tiles?.[0];
  if (plantilla) for (let zz = 8; zz <= 14; zz++) for (const [, x, y] of C.tilesForBbox(bb, zz)) urls.push(plantilla.replace('{z}', zz).replace('{x}', x).replace('{y}', y));
  for (let zz = 8; zz <= 12; zz++) for (const [, x, y] of C.tilesForBbox(bb, zz)) urls.push(DEM.replace('{z}', zz).replace('{x}', x).replace('{y}', y));
  const datosT = teselasEn(bb).map((id) => new URL(`${DATOS}t/${id}.json`, location.href).href);
  return { urls: [...datosT, ...urls], mapa: !!plantilla, nDatos: datosT.length };
}
function estadoDescarga(z) {
  const d = descargadas[z.n], { urls, nDatos } = urlsZona(z);
  const mb = Math.max(1, Math.round((urls.length - nDatos) * 0.035 + nDatos * 0.7));
  $('zona-descarga-txt').textContent = d
    ? `Descargada el ${new Date(d.fecha).toLocaleDateString('es')}: mapa, relieve, senderos y normas funcionan sin cobertura.`
    : `Los sitios ya funcionan sin conexión. Descarga el mapa detallado, los senderos y las normas de esta zona (unos ${mb} MB) antes de salir.`;
  $('zona-bajar').textContent = d ? 'Actualizar descarga' : `Descargar (≈ ${mb} MB)`;
  $('zona-borrar').hidden = !d;
}
async function bajarZona() {
  const z = datos.zonas[zonaSel];
  if (!z) return;
  if (!navigator.onLine) { aviso('Hace falta conexión para descargar la zona.'); return; }
  const { urls, mapa } = urlsZona(z);
  const barra = $('zona-barra'), boton = $('zona-bajar');
  barra.hidden = false; boton.disabled = true;
  let hechas = 0, fallos = 0;
  for (let i = 0; i < urls.length; i += 8) {
    await Promise.all(urls.slice(i, i + 8).map((u) => fetch(u).then((r) => { if (!r.ok && r.status !== 404) fallos++; }, () => { fallos++; })));
    hechas = Math.min(urls.length, i + 8);
    barra.firstElementChild.style.width = `${(100 * hechas) / urls.length}%`;
    boton.textContent = `Descargando… ${Math.round((100 * hechas) / urls.length)} %`;
  }
  barra.hidden = true; boton.disabled = false;
  if (fallos > urls.length * 0.1) { aviso(`No se pudo descargar todo (${fallos} fallos). Vuelve a intentarlo con mejor conexión.`); estadoDescarga(z); return; }
  descargadas[z.n] = { fecha: new Date().toISOString(), bb: z.bb };
  localSet('descargadas', JSON.stringify(descargadas));
  estadoDescarga(z);
  aviso(`${z.n} descargada${mapa ? '' : ' (sin el mapa base: abre el mapa con conexión y vuelve a descargar)'}. Ya funciona sin cobertura.`);
}
async function borrarZona() {
  const z = datos.zonas[zonaSel];
  if (!z) return;
  const b = $('zona-borrar');
  if (b.dataset.confirmar !== '1') { b.dataset.confirmar = '1'; b.textContent = '¿Seguro?'; return; }
  b.dataset.confirmar = ''; b.textContent = 'Borrar';
  const { urls } = urlsZona(z);
  // Las teselas compartidas con otra zona descargada se conservan.
  const otras = new Set(Object.entries(descargadas).filter(([n]) => n !== z.n).flatMap(([, d]) => urlsZona({ bb: d.bb }).urls));
  for (const nombre of await caches.keys()) {
    const c = await caches.open(nombre);
    for (const u of urls) if (!otras.has(u)) await c.delete(u);
  }
  delete descargadas[z.n]; localSet('descargadas', JSON.stringify(descargadas));
  estadoDescarga(z);
  aviso(`Descarga de ${z.n} borrada.`);
}

// ---------- Buscador ----------
async function prepararIndice() {
  if (indice || !datos) return indice;
  if (!lugares) lugares = await fetch(`${DATOS}lugares.json`).then((r) => (r.ok ? r.json() : null)).catch(() => null) || { picos: [], pueblos: [] };
  indice = [
    ...datos.zonas.map((z, i) => ({ n: z.n, tipo: 'zona', etiqueta: 'Zona', i, lon: (z.bb[0] + z.bb[2]) / 2, lat: (z.bb[1] + z.bb[3]) / 2 })),
    ...datos.refugios.map(([lon, lat, n, t, ele]) => ({ n, tipo: 'refugio', etiqueta: 'Refugio', lon, lat, extra: [t, ele && `${ele.toLocaleString('es')} m`].filter(Boolean).join(' · ') })),
    ...lugares.picos.map(([n, lon, lat, ele]) => ({ n, tipo: 'pico', etiqueta: 'Pico', lon, lat, extra: ele ? `${ele.toLocaleString('es')} m` : '' })),
    ...lugares.pueblos.map(([n, lon, lat]) => ({ n, tipo: 'pueblo', etiqueta: 'Pueblo', lon, lat })),
  ].filter((x) => x.n);
  for (const x of indice) x.nn = norm(x.n);
  return indice;
}
const PRIORIDAD = { zona: 0, refugio: 1, pico: 2, pueblo: 3 };
async function buscar(texto) {
  const q = norm(texto.trim()), lista = $('resultados');
  $('q-borrar').hidden = !texto;
  if (q.length < 2) { lista.hidden = true; avisoVista(); return; }
  await prepararIndice();
  if (!indice) return;
  const res = [];
  for (const x of indice) {
    const p = x.nn.indexOf(q);
    if (p < 0) continue;
    const inicioPalabra = p === 0 ? 0 : /[\s\-/(]/.test(x.nn[p - 1]) ? 1 : 2;
    res.push({ x, s: inicioPalabra * 10 + PRIORIDAD[x.tipo] + x.n.length / 100 });
  }
  res.sort((a, b) => a.s - b.s);
  const rc = datos ? recuentos() : [];
  lista.innerHTML = res.length ? res.slice(0, 8).map(({ x }, k) => `<li><button data-k="${k}"><span class="tipo ${x.tipo}">${x.etiqueta}</span>
    <span>${esc(x.n)}<small>${x.tipo === 'zona' ? `${nSitios(rc[x.i]?.t || 0)} con tus filtros` : esc(x.extra || '')}</small></span></button></li>`).join('')
    : '<li class="nada">Nada encontrado en la región cubierta.</li>';
  lista._res = res.slice(0, 8).map((r) => r.x);
  lista.hidden = false; $('motivo').hidden = true;
}
function irA(x) {
  $('resultados').hidden = true; $('q').value = x.n; $('q').blur();
  if (x.tipo === 'zona') { abrirZona(x.i); return; }
  cerrarPaneles();
  map.flyTo({ center: [x.lon, x.lat], zoom: x.tipo === 'pueblo' ? 12.5 : 14 });
}

// ---------- Sitio ----------
function tituloSitio(x) {
  if (x.agua != null && x.agua <= 300) return x.s <= 6 ? 'Llano junto al agua' : 'Rellano junto al agua';
  if (x.refugio && x.refugio.d <= 800) return `Cerca de ${x.refugio.name}`;
  return x.s <= 6 ? 'Prado llano' : 'Rellano';
}
function enlacesExternos(x) {
  const ll = `${x.lat.toFixed(5)},${x.lon.toFixed(5)}`, nombre = `Vivac ${x.nota}/10 · ${tituloSitio(x)}`;
  const android = /android/i.test(navigator.userAgent);
  const tienda = 'https://play.google.com/store/apps/details?id=com.mapswithme.maps.pro';
  $('btn-mapsme').href = android
    ? `intent://map?v=1&ll=${ll}&n=${encodeURIComponent(nombre)}#Intent;scheme=mapsme;package=com.mapswithme.maps.pro;S.browser_fallback_url=${encodeURIComponent(tienda)};end`
    : `mapsme://map?v=1&ll=${ll}&n=${encodeURIComponent(nombre)}`;
  $('btn-geo').href = `geo:${ll}?q=${ll}(${encodeURIComponent(nombre)})`;
  $('btn-copiar').dataset.ll = ll;
}
function abrirSitio(n) {
  const x = sitios.find((y) => y.n === n);
  if (!x) return;
  sitioSel = x;
  map.setFilter('sitio-sel', ['==', ['get', 'n'], n]);
  const est = C.ESTADOS[x.estado], num = $('sitio-num');
  num.textContent = x.nota; num.style.background = colorNota(x.nota); num.style.color = textoNota(x.nota);
  num.setAttribute('aria-label', `Nota ${x.nota} sobre 10`);
  $('sitio-titulo').textContent = tituloSitio(x);
  const zona = datos.zonas[x.zona]?.n;
  $('sitio-sub').textContent = `Nota ${x.nota}/10 · ${est.nombre}${zona ? ` · ${zona}` : ''}`;
  const pt = x.partes;
  $('sitio-nota').innerHTML = [['Norma', pt.norma, 5], ['Llano', pt.llano, 2], ['Superficie', pt.superficie, 1], ['Agua', pt.agua, 2]]
    .map(([k, v, m]) => `<span><i style="width:${(v / m) * 100}%"></i></span><b>${esc(k)} ${v}/${m}</b>`).join('');
  const cuarto = x.agua != null ? [fmtDist(x.agua), 'al agua'] : x.refugio ? [fmtDist(x.refugio.d), 'al refugio'] : ['—', 'agua cerca'];
  $('sitio-datos').innerHTML = [[x.e.toLocaleString('es'), 'metros'], [`${x.s}°`, 'pendiente'], [fmtM(x.d), 'al sendero'], cuarto]
    .map(([v, l]) => `<div><b>${esc(v)}</b><span>${esc(l)}</span></div>`).join('');
  enlacesExternos(x);
  $('resultados').hidden = true;
  cerrarPaneles('sitio'); $('sitio').hidden = false; $('motivo').hidden = true;
}
function cerrarSitio() { $('sitio').hidden = true; sitioSel = null; map?.setFilter('sitio-sel', ['==', ['get', 'n'], -1]); }
function siguienteSitio() {
  if (!sitioSel) return;
  // El siguiente mejor sitio dentro de la vista; si no hay más, el siguiente de la lista.
  const b = bboxVista(), visibles = sitios.filter((x) => enBbox(x, b));
  const pos = visibles.indexOf(sitioSel);
  const x = visibles.length > 1 ? visibles[(pos + 1) % visibles.length] : sitios[sitioSel.n % sitios.length];
  abrirSitio(x.n); map.easeTo({ center: [x.lon, x.lat] });
}

// ---------- Ruta ----------
async function cargarRelieve(bbox) {
  const z = 12, tiles = C.tilesForBbox(bbox, z), mapa = new Map();
  await Promise.all(tiles.map(async ([tz, x, y]) => {
    try {
      const r = await fetch(DEM.replace('{z}', tz).replace('{x}', x).replace('{y}', y));
      if (!r.ok) return;
      const bmp = await createImageBitmap(await r.blob());
      const cv = document.createElement('canvas'); cv.width = cv.height = 256;
      const cx = cv.getContext('2d', { willReadFrequently: true });
      cx.drawImage(bmp, 0, 0);
      mapa.set(`${x}/${y}`, cx.getImageData(0, 0, 256, 256).data);
    } catch { /* tesela sin datos */ }
  }));
  return (lon, lat) => {
    const [px, py] = C.lonLatToPixel(lon, lat, z);
    const d = mapa.get(`${Math.floor(px / 256)}/${Math.floor(py / 256)}`);
    if (!d) return NaN;
    const i = ((Math.floor(py) % 256) * 256 + (Math.floor(px) % 256)) * 4;
    return C.terrarium(d[i], d[i + 1], d[i + 2]);
  };
}
let redRutas = null;
async function red(x) {
  const bb = [x.lon - 0.12, x.lat - 0.08, x.lon + 0.12, x.lat + 0.08], ids = teselasEn(bb);
  const clave = ids.join();
  if (redRutas?.clave === clave) return redRutas;
  aviso('Preparando senderos y relieve para la ruta…', 20000);
  const ts = (await Promise.allSettled(ids.map(cargarTesela))).filter((r) => r.status === 'fulfilled').map((r) => r.value);
  const caminos = ts.flatMap((t) => t.caminos);
  if (!caminos.length) return null;
  const altura = await cargarRelieve(bb);
  redRutas = { clave, bb, altura, grafo: S.grafo(caminos, altura) };
  aviso('');
  return redRutas;
}
async function rutaHasta(x) {
  const r0 = await red(x).catch(() => null);
  if (!r0) { aviso(navigator.onLine ? 'No hay senderos cerca de este sitio.' : 'Sin conexión: descarga esta zona antes para calcular rutas.'); return; }
  const dentro = (p) => p && enBbox({ lon: p[0], lat: p[1] }, r0.bb);
  const calcular = (origen) => {
    if (!dentro(origen)) { aviso('El punto de salida está demasiado lejos (máx. unos 9 km). Elige uno más cercano.'); abrirSitio(x.n); return; }
    const r = S.ruta(r0.grafo, origen, [x.lon, x.lat], r0.altura);
    if (r.error) { aviso(r.error); abrirSitio(x.n); return; }
    rutaActual = { r, x, origen };
    map.getSource('ruta').setData({ type: 'Feature', geometry: { type: 'LineString', coordinates: r.coords }, properties: {} });
    map.getSource('salida').setData({ type: 'Feature', geometry: { type: 'Point', coordinates: origen }, properties: {} });
    const lons = r.coords.map((p) => p[0]), lats = r.coords.map((p) => p[1]);
    map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: { top: 80, bottom: Math.round(innerHeight * 0.55), left: 30, right: 30 } });
    aviso('');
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
  const { r, x } = rutaActual;
  const t0 = salidaFecha(), sol = C.sunTimes(t0, x.lat, x.lon);
  $('ruta-titulo').textContent = `Ruta a ${tituloSitio(x)} · nota ${x.nota}`;
  $('ruta-resumen').textContent = `${fmtKm(r.dist)} · +${r.subida.toLocaleString('es')} m · −${r.bajada.toLocaleString('es')} m · ${fmtHoras(r.horas)} · ocaso ${hora(sol.sunset)}`;
  const en = S.sitiosEnRuta(r, sitios.filter((y) => enBbox(y, redRutas.bb)), filtro.dist);
  $('perfil').innerHTML = perfilSVG(r, en);
  $('ruta-lista').innerHTML = en.length ? en.map((y) => {
    const llegada = new Date(t0.getTime() + y.horas * 3600e3), tarde = sol.sunset && llegada > sol.sunset, est = C.ESTADOS[y.estado];
    return `<li><button data-n="${y.n}"><span class="num" style="background:${colorNota(y.nota)};color:${textoNota(y.nota)}" aria-label="Nota ${y.nota}">${y.nota}</span>
      <span class="txt"><b>${esc(tituloSitio(y))}</b><small>km ${y.km.toLocaleString('es', { maximumFractionDigits: 1 })} · ${y.e.toLocaleString('es')} m · llegada ${hora(llegada)}${tarde ? ' · <em>tras el ocaso</em>' : ''}</small></span>
      <span class="est" style="color:${est.color}">${esc(est.nombre)}</span></button></li>`;
  }).join('') : '<li class="nada">Ningún sitio con tus filtros a lo largo de la ruta.</li>';
  cerrarPaneles('panel-ruta'); $('panel-ruta').hidden = false;
}
function perfilSVG(r, en) {
  const W = 354, H = 120, top = 16, bot = 104;
  const pts = r.perfil.filter((p) => p.e != null);
  if (pts.length < 2) return '<p class="nota">Sin datos de altitud para el perfil.</p>';
  const D = r.dist || 1, emin = Math.min(...pts.map((p) => p.e)), emax = Math.max(...pts.map((p) => p.e)), rng = Math.max(50, emax - emin);
  const X = (d) => (d / D) * W, Y = (e) => bot - ((e - emin) / rng) * (bot - top);
  const linea = pts.map((p, i) => `${i ? 'L' : 'M'}${X(p.d).toFixed(1)} ${Y(p.e).toFixed(1)}`).join(' ');
  const bandas = en.map((y) => {
    const x0 = Math.min(W - 16, Math.max(0, X(y.km * 1000) - 8));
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
  if (rutaActual && sitios.includes(rutaActual.x)) abrirSitio(rutaActual.x.n);
  rutaActual = null;
  avisoVista();
}

// ---------- Capas del mapa ----------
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
  const base = { type: 'line', source: 'openmaptiles', 'source-layer': 'transportation', minzoom: 12 };
  map.addLayer({ ...base, id: 'sendas-base', filter: ['==', ['get', 'class'], 'path'], paint: { 'line-color': '#b3261e', 'line-width': ANCHO(0.8), 'line-dasharray': [2, 1.5], 'line-opacity': 0.85 } }, antes);
  map.addLayer({ ...base, id: 'pistas-base', filter: ['==', ['get', 'class'], 'track'], paint: { 'line-color': '#8d5a2b', 'line-width': ANCHO(0.8), 'line-opacity': 0.85 } }, antes);
  map.addSource('caminos', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: 'caminos-halo', type: 'line', source: 'caminos', minzoom: 11, paint: { 'line-color': '#ffffff', 'line-opacity': 0.8, 'line-width': ANCHO(2.2) } }, antes);
  for (const e of ESTILO_CAMINO) {
    map.addLayer({
      id: `caminos-${e.id}`, type: 'line', source: 'caminos', minzoom: 11, filter: ['in', ['get', 'g'], ['literal', e.grados]],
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
function capas() {
  const primeraEtiqueta = map.getStyle().layers.find((l) => l.type === 'symbol')?.id;
  const vacio = { type: 'FeatureCollection', features: [] };
  map.addSource('dem', { type: 'raster-dem', tiles: [DEM], encoding: 'terrarium', tileSize: 256, maxzoom: 12, attribution: 'Relieve: Mapzen/AWS Terrain Tiles' });
  map.addLayer({ id: 'sombreado', type: 'hillshade', source: 'dem', paint: { 'hillshade-exaggeration': 0.35 } }, primeraEtiqueta);
  const verCeldas = localGet('verCeldas') === '1';
  map.addSource('celdas', { type: 'geojson', data: vacio });
  map.addLayer({
    id: 'celdas', type: 'fill', source: 'celdas', layout: { visibility: verCeldas ? 'visible' : 'none' },
    paint: { 'fill-color': ['match', ['get', 'e'], ...Object.entries(C.ESTADOS).flatMap(([k, v]) => [k, v.color]), '#8a8f98'], 'fill-opacity': ['case', ['==', ['get', 'a'], 0], 0.12, 0.42] },
  }, primeraEtiqueta);
  map.addLayer({
    id: 'no-dormir', type: 'fill', source: 'celdas', filter: ['in', ['get', 'e'], ['literal', ['prohibido', 'sin_datos']]],
    layout: { visibility: verCeldas ? 'none' : 'visible' },
    paint: { 'fill-color': ['match', ['get', 'e'], 'prohibido', '#c8312b', '#5d6662'], 'fill-opacity': ['match', ['get', 'e'], 'prohibido', 0.2, 0.22], 'fill-antialias': false },
  }, primeraEtiqueta);
  map.addLayer({ id: 'celda-sel', type: 'line', source: 'celdas', filter: ['==', ['get', 'k'], -1], paint: { 'line-color': '#111', 'line-width': 2.5 } });
  capasSenderos(primeraEtiqueta);
  curvasDeNivel('sendas-base');
  map.addSource('refugios', { type: 'geojson', data: { type: 'FeatureCollection', features: (datos?.refugios || []).map(([lon, lat, name, type]) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] }, properties: { name, type } })) } });
  map.addLayer({ id: 'refugios', type: 'circle', source: 'refugios', minzoom: 10, paint: { 'circle-radius': 5, 'circle-color': '#fff', 'circle-stroke-color': '#262452', 'circle-stroke-width': 2 } });
  map.addLayer({ id: 'refugios-nombre', type: 'symbol', source: 'refugios', minzoom: 12, layout: { 'text-field': ['get', 'name'], 'text-size': 12, 'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-font': ['Noto Sans Regular'] }, paint: { 'text-color': '#102336', 'text-halo-color': '#fff', 'text-halo-width': 1.5 } });
  map.addSource('ruta', { type: 'geojson', data: vacio });
  map.addLayer({ id: 'ruta-halo', type: 'line', source: 'ruta', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#102336', 'line-width': 9 } });
  map.addLayer({ id: 'ruta', type: 'line', source: 'ruta', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#E79B52', 'line-width': 5 } });
  map.addSource('salida', { type: 'geojson', data: vacio });
  map.addLayer({ id: 'salida', type: 'circle', source: 'salida', paint: { 'circle-radius': 7, 'circle-color': '#F5E3B3', 'circle-stroke-color': '#102336', 'circle-stroke-width': 3 } });
  // Sitios: agrupados al alejar el mapa; el color del grupo es el de su mejor sitio.
  map.addSource('sitios', { type: 'geojson', data: vacio, cluster: true, clusterMaxZoom: 11, clusterRadius: 42, clusterProperties: { mejor: ['max', ['get', 'nota']] } });
  map.addLayer({
    id: 'grupos', type: 'circle', source: 'sitios', filter: ['has', 'point_count'],
    paint: { 'circle-color': COLOR_PASO('mejor'), 'circle-radius': ['step', ['get', 'point_count'], 14, 10, 17, 50, 21, 200, 26], 'circle-stroke-color': '#102336', 'circle-stroke-width': 2.5, 'circle-opacity': 0.92 },
  });
  map.addLayer({
    id: 'grupos-n', type: 'symbol', source: 'sitios', filter: ['has', 'point_count'],
    layout: { 'text-field': ['get', 'point_count_abbreviated'], 'text-size': 12, 'text-font': ['Noto Sans Bold'], 'text-allow-overlap': true },
    paint: { 'text-color': ['step', ['get', 'mejor'], '#ffffff', 5, '#1d1500', 8, '#ffffff'] },
  });
  map.addLayer({ id: 'sitio-sel', type: 'circle', source: 'sitios', filter: ['==', ['get', 'n'], -1], paint: { 'circle-radius': 22, 'circle-opacity': 0, 'circle-stroke-color': '#102336', 'circle-stroke-width': 3.5 } });
  map.addLayer({
    id: 'sitios', type: 'circle', source: 'sitios', filter: ['!', ['has', 'point_count']],
    paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 9, 6, 12, 8, 13.5, 11, 16, 14], 'circle-color': COLOR_PASO('nota'), 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2.5 },
  });
  map.addLayer({
    id: 'sitios-n', type: 'symbol', source: 'sitios', minzoom: 12.5, filter: ['!', ['has', 'point_count']],
    layout: { 'text-field': ['to-string', ['get', 'nota']], 'text-size': 12, 'text-font': ['Noto Sans Regular'], 'text-allow-overlap': true, 'text-ignore-placement': true },
    paint: { 'text-color': ['step', ['get', 'nota'], '#ffffff', 5, '#1d1500', 8, '#ffffff'] },
  });
}

function leyenda() {
  $('leyenda-lista').innerHTML = '<li class="sub">Sitios</li>'
    + [[NOTA_VERDE, 'Nota 8–10: muy bueno'], [NOTA_AMARILLO, 'Nota 5–7: válido'], [NOTA_ROJO, 'Menos de 5: solo con permiso']].map(([c, t]) => `<li><i class="punto" style="background:${c}"></i>${t}</li>`).join('')
    + '<li class="nota-ley">El número es la nota: 5 si la norma lo permite, y hasta 10 según lo llano, la superficie y el agua cerca. Al alejar el mapa los sitios se agrupan; el color del grupo es el de su mejor sitio.</li>'
    + '<li><i class="zona-prohibida"></i>Prohibido dormir</li><li><i class="zona-sin-normas"></i>Sin normas cargadas</li>'
    + '<li class="sub"><label class="interruptor"><input type="checkbox" id="ver-celdas"> Normativa por celdas</label></li>'
    + Object.values(C.ESTADOS).map((e) => `<li><i style="background:${e.color}"></i>${esc(e.nombre)}</li>`).join('') + '<li><i class="tenue"></i>Terreno no apto</li>'
    + '<li class="sub">Senderos</li>'
    + ESTILO_CAMINO.slice().reverse().map((e) => `<li><i class="linea" style="border-top:3px ${e.dash ? 'dashed' : 'solid'} ${e.color}"></i>${esc(e.nombre)}</li>`).join('');
  $('ver-celdas').checked = localGet('verCeldas') === '1';
  $('ver-celdas').addEventListener('change', (e) => {
    localSet('verCeldas', e.target.checked ? '1' : '0');
    map.setLayoutProperty('celdas', 'visibility', e.target.checked ? 'visible' : 'none');
    map.setLayoutProperty('no-dormir', 'visibility', e.target.checked ? 'none' : 'visible');
    pintar();
  });
}

// ---------- Arranque ----------
async function cargarDatos() {
  try {
    const r = await fetch(`${DATOS}sitios.json`);
    if (!r.ok) throw new Error(r.status);
    datos = await r.json();
    $('cargando').hidden = true;
  } catch {
    datos = null;
    $('filtros-resumen').textContent = 'Sin datos de sitios';
    $('cargando').textContent = navigator.onLine
      ? 'Los sitios de vivac se están calculando. Vuelve a abrir la app en un rato.'
      : 'Sin conexión y sin datos guardados. Abre la app una vez con conexión para descargar los sitios.';
    $('cargando').hidden = false;
  }
}

async function iniciar() {
  try { indexedDB.deleteDatabase('vivac'); } catch { /* zonas de la versión anterior */ }
  // Página vieja en caché con código nuevo: recarga una vez para traer la página actual.
  if (!$('btn-filtros')) {
    if (!sessionStorage.getItem('recargado')) { sessionStorage.setItem('recargado', '1'); location.reload(); return; }
  } else sessionStorage.removeItem('recargado');
  rules = await (await fetch('rules.json')).json();
  await cargarDatos();
  $('fecha').value = new Date().toLocaleDateString('sv');
  $('salida').value = new Date().toTimeString().slice(0, 5);
  for (const b of document.querySelectorAll('[data-modo]')) b.setAttribute('aria-pressed', String(b.dataset.modo === modalidad));

  const vista = leerJSON('vista', null);
  map = new maplibregl.Map({ container: 'mapa', style: ESTILO, center: vista?.c || [12.2, 47.35], zoom: vista?.z ?? 7.2, attributionControl: { compact: true } });
  map.addControl(new maplibregl.NavigationControl({ showCompass: true }), 'top-right');
  const geo = new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true }, trackUserLocation: true });
  map.addControl(geo, 'top-right');
  geo.on?.('geolocate', (p) => { posicion = [p.coords.longitude, p.coords.latitude]; });
  map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
  map.on('moveend', () => {
    localSet('vista', JSON.stringify({ c: map.getCenter().toArray(), z: map.getZoom() }));
    clearTimeout(actualizarTeselas.t); actualizarTeselas.t = setTimeout(actualizarTeselas, 250);
  });
  map.on('load', () => {
    capas();
    leyenda();
    aplicarFiltros();
    actualizarTeselas();
  });

  map.on('click', async (e) => {
    if (eligiendoSalida) { const fn = eligiendoSalida; eligiendoSalida = null; fn([e.lngLat.lng, e.lngLat.lat]); return; }
    $('resultados').hidden = true;
    const grupo = map.queryRenderedFeatures(e.point, { layers: ['grupos'] })[0];
    if (grupo) {
      const z = await map.getSource('sitios').getClusterExpansionZoom?.(grupo.properties.cluster_id).catch?.(() => null);
      map.easeTo({ center: grupo.geometry.coordinates, zoom: Number.isFinite(z) ? z + 0.2 : map.getZoom() + 2 });
      return;
    }
    const s = map.queryRenderedFeatures(e.point, { layers: ['sitios'] })[0];
    if (s) { abrirSitio(s.properties.n); return; }
    const capa = map.getLayoutProperty('celdas', 'visibility') !== 'none' ? 'celdas' : 'no-dormir';
    const f = map.queryRenderedFeatures(e.point, { layers: [capa] }).find((x) => capa === 'celdas' || ['prohibido', 'sin_datos'].includes(x.properties.e));
    if (f) abrirFicha(f.properties.zid, f.properties.k, e.lngLat);
    else { cerrarPaneles(); cerrarSitio(); cerrarFicha(); }
  });

  // Buscador
  $('q').addEventListener('input', (e) => { clearTimeout(buscar.t); buscar.t = setTimeout(() => buscar(e.target.value), 120); });
  $('q').addEventListener('focus', () => { prepararIndice(); cerrarPaneles(); if ($('q').value.trim().length >= 2) buscar($('q').value); });
  $('q').addEventListener('keydown', (e) => { if (e.key === 'Enter') { const r = $('resultados')._res; if (r?.length) irA(r[0]); } if (e.key === 'Escape') { $('resultados').hidden = true; $('q').blur(); } });
  $('q-borrar').addEventListener('click', () => { $('q').value = ''; $('q-borrar').hidden = true; $('resultados').hidden = true; $('q').focus(); });
  $('resultados').addEventListener('click', (e) => { const b = e.target.closest('button[data-k]'); if (b) irA($('resultados')._res[Number(b.dataset.k)]); });

  // Filtros
  $('btn-filtros').addEventListener('click', () => { if (!datos) return; $('resultados').hidden = true; cerrarPaneles('filtros'); $('filtros').hidden = !$('filtros').hidden; avisoVista(); });
  for (const g of document.querySelectorAll('.seg[data-filtro]')) g.addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) cambiarFiltro(g.dataset.filtro, Number(b.dataset.v)); });
  $('filtros-ver').addEventListener('click', () => { $('filtros').hidden = true; avisoVista(); });
  $('filtros-reset').addEventListener('click', () => { filtro = { ...FILTRO_INICIAL, nota: 0 }; localSet('filtro', JSON.stringify(filtro)); aplicarFiltros(); });
  $('filtros-cerrar').addEventListener('click', () => { $('filtros').hidden = true; avisoVista(); });

  // Zonas
  $('btn-zonas').addEventListener('click', listarZonas);
  $('zonas-cerrar').addEventListener('click', () => { $('zonas').hidden = true; avisoVista(); });
  $('zonas-orden').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    for (const o of $('zonas-orden').children) o.setAttribute('aria-pressed', String(o === b));
    listarZonas();
  });
  $('zonas-lista').addEventListener('click', (e) => { const b = e.target.closest('button[data-zona]'); if (b) abrirZona(Number(b.dataset.zona)); });
  $('zona-cerrar').addEventListener('click', () => { $('zona').hidden = true; zonaSel = null; avisoVista(); });
  $('zona-bajar').addEventListener('click', bajarZona);
  $('zona-borrar').addEventListener('click', borrarZona);
  $('zona-lista').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-n]'); if (!b) return;
    const x = sitios.find((y) => y.n === Number(b.dataset.n)); if (!x) return;
    map.flyTo({ center: [x.lon, x.lat], zoom: Math.max(map.getZoom(), 14) }); abrirSitio(x.n);
  });

  // Sitio y ruta
  $('sitio-cerrar').addEventListener('click', () => { cerrarSitio(); avisoVista(); });
  $('btn-siguiente').addEventListener('click', siguienteSitio);
  $('btn-ruta').addEventListener('click', () => sitioSel && rutaHasta(sitioSel));
  $('btn-normativa').addEventListener('click', async () => {
    const x = sitioSel; if (!x) return;
    const id = idTesela(x.lon, x.lat);
    const z = await cargarTesela(id).catch(() => null);
    if (!z) { abrirFichaSitio(x); return; }
    const g = z.grid, i = Math.floor((x.lon - g.w) / g.dLon), j = Math.floor((x.lat - g.s) / g.dLat);
    abrirFicha(id, j * g.cols + i, { lng: x.lon, lat: x.lat });
  });
  $('btn-copiar').addEventListener('click', async (e) => {
    const ll = e.currentTarget.dataset.ll;
    aviso(`Coordenadas: ${ll}`, 8000);
    navigator.clipboard?.writeText(ll).then(() => aviso(`Coordenadas copiadas: ${ll}`, 4000), () => {});
  });
  $('ruta-cerrar').addEventListener('click', cerrarRuta);
  $('salida').addEventListener('change', () => rutaActual && mostrarRuta());
  $('ruta-lista').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-n]'); if (!b) return;
    const x = sitios.find((y) => y.n === Number(b.dataset.n)); if (!x) return;
    map.setFilter('sitio-sel', ['==', ['get', 'n'], x.n]); map.easeTo({ center: [x.lon, x.lat] });
  });
  $('motivo-ir').addEventListener('click', irAlMasCercano);
  $('motivo-norma').addEventListener('click', () => { const m = $('motivo')._ej; if (m) abrirFicha(m.zid, m.k, m.lngLat); });
  $('ficha-cerrar').addEventListener('click', cerrarFicha);
  $('fecha').addEventListener('change', refrescarFicha);
  $('btn-leyenda').addEventListener('click', () => { const l = $('leyenda'); l.hidden = !l.hidden; });
  for (const b of document.querySelectorAll('[data-modo]')) b.addEventListener('click', () => {
    modalidad = b.dataset.modo; localSet('modalidad', modalidad);
    for (const o of document.querySelectorAll('[data-modo]')) o.setAttribute('aria-pressed', String(o === b));
    pintar(); aplicarFiltros(); refrescarFicha();
  });
  addEventListener('online', () => { $('offline').hidden = true; if (!datos) cargarDatos().then(() => { if (datos) { aplicarFiltros(); map.getSource('refugios')?.setData({ type: 'FeatureCollection', features: datos.refugios.map(([lon, lat, name, type]) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] }, properties: { name, type } })) }); } }); });
  addEventListener('offline', () => { $('offline').hidden = false; });
  $('offline').hidden = navigator.onLine;

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}

iniciar().catch((e) => { console.error(e); aviso('No se pudo iniciar la app: ' + e.message, 15000); });
