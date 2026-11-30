/* =====================================================================
   flurstuecke.js — границы Flurstücke Баден-Вюртемберга (LGL BW, Open Data)

   Источники (бесплатно, «Datenlizenz Deutschland – Namensnennung – 2.0»):
   - WMS — картинка границ с номерами для показа на карте;
   - WFS — точный контур участка (по клику и для проверки соседей).
   Сервер LGL разрешает запросы из браузера (CORS), прокси не нужен.

   Геометрия (объединение, запас, пересечения) — библиотека Turf.js.
   Координаты в Turf — [lng, lat], в остальном приложении — [lat, lng].
   ===================================================================== */
'use strict';

const FLST = {
  WMS_URL: 'https://owsproxy.lgl-bw.de/owsproxy/ows/WMS_INSP_BW_Flst_ALKIS?',
  WMS_LAYER: 'alkis:CP.CadastralParcel',
  WFS_URL: 'https://owsproxy.lgl-bw.de/owsproxy/wfs/WFS_INSP_BW_Flst_ALKIS',
  MIN_ZOOM: 16,             // слой показывается и кликается только при большом масштабе
  MAX_CHECK_AREA: 4e6,      // м², больше — соседей не проверяем (слишком много участков)
  // Подпись по требованию лицензии: владелец, год получения данных, лицензия
  ATTRIBUTION: `© LGL-BW (${new Date().getFullYear()}), Open Data, ` +
    '<a href="https://www.govdata.de/dl-de/by-2-0" target="_blank" rel="noopener">dl-de/by-2-0</a>'
};

/*
  Запросить Flurstücke в прямоугольнике (UTM 32N, метры): [minE, minN, maxE, maxN].
  Возвращает массив { id, label, area, coords }, где coords — MultiPolygon в [lng, lat].
*/
async function fetchParcels(bbox) {
  const crs = 'urn:ogc:def:crs:EPSG::25832';
  const url = FLST.WFS_URL +
    '?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature&TYPENAMES=cp:CadastralParcel' +
    '&COUNT=2000&SRSNAME=' + crs +
    '&BBOX=' + bbox.map(v => v.toFixed(2)).join(',') + ',' + crs;
  let resp;
  try {
    resp = await fetch(url);
  } catch (e) {
    throw new Error('Сервер LGL недоступен (нет интернета или запрос заблокирован браузером).');
  }
  if (!resp.ok) throw new Error('Сервер LGL ответил ошибкой ' + resp.status);
  return parseParcelsGml(await resp.text());
}

// Разбор ответа WFS (GML 3.2) в простой вид
function parseParcelsGml(text) {
  const doc = new DOMParser().parseFromString(text, 'text/xml');
  if (doc.getElementsByTagNameNS('*', 'ExceptionReport').length) {
    throw new Error('Сервер LGL вернул ошибку запроса.');
  }
  const first = (el, name) => el.getElementsByTagNameNS('*', name)[0];
  // Строка "E N E N ..." (UTM 32N) → кольцо [[lng, lat], ...]
  const ring = (posList) => {
    const v = posList.textContent.trim().split(/\s+/).map(Number);
    const out = [];
    for (let i = 0; i + 1 < v.length; i += 2) out.push(proj4('EPSG:25832', 'EPSG:4326', [v[i], v[i + 1]]));
    return out;
  };

  return Array.from(doc.getElementsByTagNameNS('*', 'CadastralParcel')).map(el => {
    // Каждый gml:Polygon — внешнее кольцо + возможные «дыры»
    const polys = Array.from(el.getElementsByTagNameNS('*', 'Polygon')).map(pg => {
      const rings = [];
      const ext = first(pg, 'exterior');
      if (ext) rings.push(ring(first(ext, 'posList')));
      Array.from(pg.getElementsByTagNameNS('*', 'interior'))
        .forEach(inn => rings.push(ring(first(inn, 'posList'))));
      return rings;
    }).filter(r => r.length && r[0].length >= 4);
    const lab = first(el, 'label');
    const area = first(el, 'areaValue');
    const ref = first(el, 'nationalCadastralReference');
    return {
      id: ref ? ref.textContent.trim() : el.getAttribute('gml:id'),
      label: lab ? lab.textContent.trim() : '?',
      area: area ? Number(area.textContent) : null,
      coords: polys
    };
  }).filter(p => p.coords.length);
}

// Flurstück в виде объекта GeoJSON для Turf
function parcelFeature(p) {
  return turf.multiPolygon(p.coords, { id: p.id, label: p.label });
}

// Прямоугольник UTM 32N вокруг точек [lat, lng] (+ отступ в метрах)
function utmBBox(latlngs, pad) {
  const xy = latlngs.map(([lat, lng]) => proj4('EPSG:4326', 'EPSG:25832', [lng, lat]));
  const xs = xy.map(q => q[0]), ys = xy.map(q => q[1]);
  return [Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + pad];
}

// Flurstück в точке клика (или null)
async function parcelAt(latlng) {
  const list = await fetchParcels(utmBBox([[latlng.lat, latlng.lng]], 0.5));
  const pt = turf.point([latlng.lng, latlng.lat]);
  return list.find(p => turf.booleanPointInPolygon(pt, parcelFeature(p))) || list[0] || null;
}

/*
  Контур участка съёмки из выбранных Flurstücke:
  объединяем, расширяем на запас (м), упрощаем.
  Возвращает { polygon: [[lat, lng], ...], joined: true/false }.
  joined = false, если участки не соприкасаются — тогда берём общую выпуклую оболочку.
*/
function parcelsToPolygon(parcels, buffer) {
  if (!parcels.length) return null;
  let shape = parcels.length === 1
    ? parcelFeature(parcels[0])
    : turf.union(turf.featureCollection(parcels.map(parcelFeature)));
  if (buffer > 0) shape = turf.buffer(shape, buffer, { units: 'meters', steps: 4 });

  let joined = true;
  let outer;
  if (shape.geometry.type === 'Polygon') {
    outer = shape.geometry.coordinates[0];
  } else {
    // Несколько отдельных частей — объединяем выпуклой оболочкой
    joined = false;
    outer = turf.convex(shape).geometry.coordinates[0];
  }
  // Упрощаем мелкие изломы (≈ 0,2 м), чтобы не было сотен вершин
  outer = turf.simplify(turf.polygon([outer]), { tolerance: 0.000002, highQuality: true })
    .geometry.coordinates[0];
  // Без повторной последней вершины, в виде [lat, lng]
  return { polygon: outer.slice(0, -1).map(([lng, lat]) => [lat, lng]), joined: joined };
}

/*
  Разрешённая зона полёта: свои Flurstücke + соседи с согласием владельца.
  inset — отступ от границы внутрь (м), запас на точность GPS.
  Возвращает { outer, inner, insetOk } — кольца [[lat, lng], ...] без повторной последней вершины:
  outer — сама граница (пересекать нельзя), inner — граница с отступом (здесь кладём галсы).
  insetOk = false, если с таким отступом зона исчезает (тогда inner = outer).
*/
function allowedZone(parcels, inset) {
  if (!parcels.length) return null;
  let shape = parcels.length === 1
    ? parcelFeature(parcels[0])
    : turf.union(turf.featureCollection(parcels.map(parcelFeature)));
  const rings = (f) => {
    const g = f.geometry;
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
    return [].concat(...polys).map(r => r.slice(0, -1).map(([lng, lat]) => [lat, lng]));
  };
  const outer = rings(shape);
  let inner = outer, insetOk = true;
  // Даже при отступе 0 галсы и обходы кладём на 0,3 м внутрь — иначе путь «по самой границе»
  // нельзя отличить от пересечения границы
  const eff = Math.max(inset, 0.3);
  if (eff > 0) {
    let small = null;
    try { small = turf.buffer(shape, -eff, { units: 'meters', steps: 2 }); } catch (e) { small = null; }
    if (small && small.geometry && turf.area(small) > 1) {
      small = turf.simplify(small, { tolerance: 0.000002, highQuality: true });
      inner = rings(small);
    } else {
      insetOk = false;
    }
  }
  return { outer: outer, inner: inner, insetOk: insetOk };
}

/*
  Какие соседние Flurstücke задевает съёмка.
  polygon — участок съёмки (с запасом), routes — маршруты [[[lat, lng], ...], ...]
  (по одному на миссию: между отдельными миссиями дрон не летит),
  ownIds — id своих Flurstücke и соседей с согласием (их не считаем).
  routeOnly — считать только пролёт по маршруту (а не площадь съёмки с запасом).
  Возвращает массив { label, area, coords, overlap } (overlap — м² под участком съёмки).
*/
async function findAffectedParcels(polygon, routes, ownIds, routeOnly) {
  const all = polygon.concat(...routes);
  const bbox = utmBBox(all, 2);
  if ((bbox[2] - bbox[0]) * (bbox[3] - bbox[1]) > FLST.MAX_CHECK_AREA) {
    throw new Error('Участок слишком большой для проверки соседей.');
  }
  const list = await fetchParcels(bbox);

  const area = turf.polygon([polygon.concat([polygon[0]]).map(([lat, lng]) => [lng, lat])]);
  const lines = routes.filter(r => r.length >= 2).map(r => turf.lineString(r.map(([lat, lng]) => [lng, lat])));

  const out = [];
  list.forEach(p => {
    if (ownIds.includes(p.id)) return;
    const f = parcelFeature(p);
    let overlap = 0;
    if (!routeOnly) try {
      const cut = turf.intersect(turf.featureCollection([area, f]));
      if (cut) overlap = turf.area(cut);
    } catch (e) { /* сложная геометрия — проверим только по маршруту */ }
    // Общая граница даёт «пересечение» нулевой площади — его не считаем
    const crossed = overlap > 1 || lines.some(line => turf.booleanIntersects(line, f) && insideMoreThanTouch(line, f));
    if (crossed) out.push(Object.assign({}, p, { overlap: overlap }));
  });
  return out.sort((a, b) => b.overlap - a.overlap);
}

// Маршрут действительно заходит в участок (а не только касается границы)
function insideMoreThanTouch(line, f) {
  const c = line.geometry.coordinates;
  // Проверяем точки вдоль маршрута через каждые ~2 м
  for (let i = 0; i + 1 < c.length; i++) {
    const len = distance2D({ lat: c[i][1], lng: c[i][0] }, { lat: c[i + 1][1], lng: c[i + 1][0] });
    const n = Math.max(1, Math.ceil(len / 2));
    for (let k = 0; k <= n; k++) {
      const q = [c[i][0] + (c[i + 1][0] - c[i][0]) * k / n, c[i][1] + (c[i + 1][1] - c[i][1]) * k / n];
      if (turf.booleanPointInPolygon(turf.point(q), f, { ignoreBoundary: true })) return true;
    }
  }
  return false;
}
