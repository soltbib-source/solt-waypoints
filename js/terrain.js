/* =====================================================================
   terrain.js — высоты рельефа: онлайн (Terrain Tiles, AWS) или свой DGM (XYZ)
   ===================================================================== */
'use strict';

// Онлайн-источник: открытые тайлы высот «Terrarium» (Mapzen / AWS Open Data).
// В Германии в основе SRTM / EU-DEM, разрешение порядка 30 м, точность — метры.
const TERRAIN_TILE_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const TERRAIN_ZOOM = 14;   // пиксель ≈ 6 м на широте 49°

const tileCache = new Map();   // 'z/x/y' → Promise<Float32Array(256*256)>

// Загрузить тайл и раскодировать высоты: h = R*256 + G + B/256 − 32768
function loadTerrainTile(z, x, y) {
  const key = z + '/' + x + '/' + y;
  if (tileCache.has(key)) return tileCache.get(key);
  const promise = new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = c.height = 256;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0);
      const px = ctx.getImageData(0, 0, 256, 256).data;
      const h = new Float32Array(256 * 256);
      for (let i = 0; i < h.length; i++) {
        h[i] = px[i * 4] * 256 + px[i * 4 + 1] + px[i * 4 + 2] / 256 - 32768;
      }
      resolve(h);
    };
    img.onerror = () => { tileCache.delete(key); reject(new Error('Нет связи с сервером высот')); };
    img.src = TERRAIN_TILE_URL.replace('{z}', z).replace('{x}', x).replace('{y}', y);
  });
  tileCache.set(key, promise);
  return promise;
}

// Высота онлайн (билинейная интерполяция между пикселями)
async function onlineElevation(lat, lng) {
  const z = TERRAIN_ZOOM, n = Math.pow(2, z) * 256;
  const phi = lat * Math.PI / 180;
  const fx = (lng + 180) / 360 * n - 0.5;
  const fy = (1 - Math.log(Math.tan(phi) + 1 / Math.cos(phi)) / Math.PI) / 2 * n - 0.5;
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const tx = fx - x0, ty = fy - y0;

  const pixel = async (px, py) => {
    const tile = await loadTerrainTile(z, Math.floor(px / 256), Math.floor(py / 256));
    return tile[(py % 256) * 256 + (px % 256)];
  };
  const [h00, h10, h01, h11] = await Promise.all([
    pixel(x0, y0), pixel(x0 + 1, y0), pixel(x0, y0 + 1), pixel(x0 + 1, y0 + 1)]);
  return (h00 * (1 - tx) + h10 * tx) * (1 - ty) + (h01 * (1 - tx) + h11 * tx) * ty;
}

/* ---------- Свой DGM (XYZ ASCII: Rechtswert Hochwert Höhe) ---------- */

// Загруженные сетки (только в памяти — после перезагрузки страницы загрузить снова)
const localGrids = [];
const MAX_GRID_NODES = 40e6;

// Разобрать XYZ-файл с регулярной сеткой в системе crs
function parseXyzGrid(text, crs, name) {
  const es = [], ns = [], hs = [];
  let pos = 0;
  while (pos < text.length) {
    let end = text.indexOf('\n', pos);
    if (end < 0) end = text.length;
    const line = text.slice(pos, end).trim();
    pos = end + 1;
    if (!line) continue;
    let f = line.split(/[\s;]+/);
    if (f.length < 3) f = line.split(',');
    const e = +f[0], n = +f[1], h = +f[2];
    if (!isFinite(e) || !isFinite(n) || !isFinite(h)) continue;   // заголовок и т.п.
    es.push(stripZonePrefix(e, crs)); ns.push(n); hs.push(h);
  }
  if (es.length < 4) throw new Error('В файле не найдено точек сетки (E N H).');

  // Шаг сетки — наименьшая ненулевая разница соседних координат
  let step = Infinity;
  for (let i = 1; i < Math.min(es.length, 5000); i++) {
    const de = Math.abs(es[i] - es[i - 1]), dn = Math.abs(ns[i] - ns[i - 1]);
    if (de > 1e-6) step = Math.min(step, de);
    if (dn > 1e-6) step = Math.min(step, dn);
  }
  if (!isFinite(step)) throw new Error('Не удалось определить шаг сетки.');

  let e0 = Infinity, n0 = Infinity, e1 = -Infinity, n1 = -Infinity;
  for (let i = 0; i < es.length; i++) {
    if (es[i] < e0) e0 = es[i]; if (es[i] > e1) e1 = es[i];
    if (ns[i] < n0) n0 = ns[i]; if (ns[i] > n1) n1 = ns[i];
  }
  const nx = Math.round((e1 - e0) / step) + 1, ny = Math.round((n1 - n0) / step) + 1;
  if (nx * ny > MAX_GRID_NODES) throw new Error('Сетка слишком большая для браузера.');

  const data = new Float32Array(nx * ny).fill(NaN);
  for (let i = 0; i < es.length; i++) {
    const ix = Math.round((es[i] - e0) / step), iy = Math.round((ns[i] - n0) / step);
    data[iy * nx + ix] = hs[i];
  }
  return { name: name, crs: crs, e0: e0, n0: n0, step: step, nx: nx, ny: ny, data: data, count: es.length };
}

// Высота из своего DGM (null, если точка вне загруженных сеток)
function localElevation(lat, lng) {
  for (const g of localGrids) {
    const c = fromLatLng(lat, lng, g.crs);
    const fx = (c.e - g.e0) / g.step, fy = (c.n - g.n0) / g.step;
    if (fx < 0 || fy < 0 || fx > g.nx - 1 || fy > g.ny - 1) continue;
    const x0 = Math.min(Math.floor(fx), g.nx - 2), y0 = Math.min(Math.floor(fy), g.ny - 2);
    const tx = fx - x0, ty = fy - y0;
    const v = (ix, iy) => g.data[iy * g.nx + ix];
    const h = (v(x0, y0) * (1 - tx) + v(x0 + 1, y0) * tx) * (1 - ty) +
              (v(x0, y0 + 1) * (1 - tx) + v(x0 + 1, y0 + 1) * tx) * ty;
    if (isFinite(h)) return h;
  }
  return null;
}

// Высота рельефа в точке из выбранного источника ('online' или 'local')
async function terrainElevation(lat, lng, source) {
  if (source === 'local') return localElevation(lat, lng);
  return onlineElevation(lat, lng);
}

/* ---------- Расчёты для миссии ---------- */

// Высота рельефа в точке взлёта (введённая вручную или из модели)
async function homeGround(m) {
  const t = m.terrain;
  if (t.homeElev !== null && t.homeElev !== undefined) return t.homeElev;
  if (!t.home) return null;
  return terrainElevation(t.home[0], t.home[1], t.source);
}

/*
  Пересчитать высоты точек: высота = рельеф(точка) + AGL − рельеф(взлёт).
  Возвращает число точек без данных рельефа.
*/
async function applyTerrain(m) {
  const h0 = await homeGround(m);
  if (h0 === null) throw new Error('Нет высоты точки взлёта.');
  let missing = 0;
  for (const p of m.points) {
    const g = await terrainElevation(p.lat, p.lng, m.terrain.source);
    if (g === null) { missing++; continue; }
    p.ground = Math.round(g * 10) / 10;
    p.height = clamp(Math.round((g + m.terrain.agl - h0) * 10) / 10, LIMITS.height);
  }
  return missing;
}

/*
  Проверить маршрут: запас над рельефом вдоль всех отрезков и макс. высота над землёй.
  Возвращает { minClear, minAt: [lat,lng], maxAgl, samples, missing } или null.
*/
async function checkTerrain(m) {
  if (m.points.length < 2) return null;
  const h0 = await homeGround(m);
  if (h0 === null) throw new Error('Нет высоты точки взлёта.');

  const pts = m.points.map(p => effectivePoint(m, p));
  const total = routeStats(m).distance;
  const baseStep = m.terrain.source === 'local' ? 5 : 15;
  const step = Math.max(baseStep, total / 3000);   // не больше ~3000 проверок

  let minClear = Infinity, minAt = null, maxAgl = -Infinity, samples = 0, missing = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const n = Math.max(1, Math.ceil(distance2D(a, b) / step));
    for (let k = (i === 0 ? 0 : 1); k <= n; k++) {
      const t = k / n;
      const lat = a.lat + (b.lat - a.lat) * t, lng = a.lng + (b.lng - a.lng) * t;
      const g = await terrainElevation(lat, lng, m.terrain.source);
      if (g === null) { missing++; continue; }
      const alt = h0 + a.height + (b.height - a.height) * t;   // высота дрона над NHN
      const clear = alt - g;
      samples++;
      if (clear < minClear) { minClear = clear; minAt = [lat, lng]; }
      if (clear > maxAgl) maxAgl = clear;
    }
  }
  if (!samples) return { minClear: null, maxAgl: null, samples: 0, missing: missing };
  return { minClear: minClear, minAt: minAt, maxAgl: maxAgl, samples: samples, missing: missing, home: h0 };
}
