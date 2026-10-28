/* =====================================================================
   survey.js — фотограмметрия: сетка галсов (lawnmower) по полигону
   ===================================================================== */
'use strict';

// Камера DJI Mini 5 Pro — по официальным спецификациям DJI
// (dji.com/mini-5-pro/specs): 1″ CMOS, 50 МП, макс. размер снимка 8192×6144 (4:3),
// угол обзора (FOV) 84°, эквивалентное фокусное 24 мм.
// Других значений (размер матрицы в мм, размер для режима 12 МП) DJI не публикует —
// поэтому GSD считаем через угол обзора и число пикселей по диагонали.
const CAMERA = {
  name: 'DJI Mini 5 Pro, 50 МП',
  imageWidth: 8192,   // пикс, длинная сторона — поперёк галса
  imageHeight: 6144,  // пикс, короткая сторона — вдоль галса
  fovDiag: 84         // градусы, по диагонали
};

const DJI_FLY_POINTS_HINT = 200;  // ориентир по числу точек в DJI Fly (не официальный предел)

// Параметры съёмки по умолчанию
function newSurvey() {
  return {
    polygon: [],        // вершины [[lat, lng], ...]
    height: 60,         // м над точкой взлёта
    overlapFront: 80,   // % продольное перекрытие
    overlapSide: 70,    // % поперечное перекрытие
    angle: 0,           // направление галсов, ° от севера
    margin: 0,          // м, вылет галсов за границу участка
    speed: 5            // м/с
  };
}

// Размер пикселя на земле (м) для высоты h
function gsdAt(h) {
  const diagPx = Math.hypot(CAMERA.imageWidth, CAMERA.imageHeight);
  return 2 * h * Math.tan(CAMERA.fovDiag / 2 * Math.PI / 180) / diagPx;
}

// Высота (м) для нужного GSD (м)
function heightForGsd(gsd) {
  return gsd / gsdAt(1);
}

// Метрическая система для расчёта: UTM миссии, а для WGS84 — зона UTM по долготе
function metricCrs(crs, lng) {
  if (isUtm(crs)) return crs;
  const zone = Math.floor((lng + 180) / 6) + 1;
  const key = 'UTM' + zone;
  if (!proj4.defs(key)) proj4.defs(key, `+proj=utm +zone=${zone} +ellps=GRS80 +units=m +no_defs`);
  return key;
}

// Площадь многоугольника (м²) по координатам [[x, y], ...]
function polygonArea(xy) {
  let s = 0;
  for (let i = 0; i < xy.length; i++) {
    const [x1, y1] = xy[i], [x2, y2] = xy[(i + 1) % xy.length];
    s += x1 * y2 - x2 * y1;
  }
  return Math.abs(s) / 2;
}

// Азимут самой длинной стороны полигона (° от севера, 0..179)
function longestEdgeAngle(polygon, crs) {
  if (polygon.length < 2) return 0;
  const mc = metricCrs(crs, polygon[0][1]);
  const xy = polygon.map(([lat, lng]) => proj4('EPSG:4326', mc, [lng, lat]));
  let best = 0, bestLen = -1;
  for (let i = 0; i < xy.length; i++) {
    const a = xy[i], b = xy[(i + 1) % xy.length];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len > bestLen) {
      bestLen = len;
      best = Math.atan2(b[0] - a[0], b[1] - a[1]) * 180 / Math.PI;
    }
  }
  return Math.round(((best % 180) + 180) % 180);
}

/*
  Рассчитать сетку галсов.
  Возвращает { lines: [[[lat,lng],[lat,lng]], ...], photos: [{lat, lng, heading}], info: {...} }
  или null, если в полигоне меньше 3 вершин.
*/
function buildGrid(s, crs) {
  if (!s.polygon || s.polygon.length < 3) return null;

  const mc = metricCrs(crs, s.polygon[0][1]);
  const xy = s.polygon.map(([lat, lng]) => proj4('EPSG:4326', mc, [lng, lat]));
  const toLL = (x, y) => { const [lng, lat] = proj4(mc, 'EPSG:4326', [x, y]); return [lat, lng]; };

  // Размеры снимка на земле
  const gsd = gsdAt(s.height);
  const footAcross = gsd * CAMERA.imageWidth;    // поперёк галса
  const footAlong = gsd * CAMERA.imageHeight;    // вдоль галса
  const lineSpacing = footAcross * (1 - s.overlapSide / 100);
  const photoSpacing = footAlong * (1 - s.overlapFront / 100);

  // Повернём систему: ось u — вдоль галсов, ось v — поперёк
  const a = s.angle * Math.PI / 180;
  const d = [Math.sin(a), Math.cos(a)];      // направление галса (Восток, Север)
  const p = [Math.cos(a), -Math.sin(a)];     // перпендикуляр
  const uv = xy.map(([x, y]) => [x * d[0] + y * d[1], x * p[0] + y * p[1]]);
  const fromUV = (u, v) => toLL(u * d[0] + v * p[0], u * d[1] + v * p[1]);

  const vs = uv.map(q => q[1]);
  const vMin = Math.min(...vs), vMax = Math.max(...vs);
  const nLines = Math.max(1, Math.ceil((vMax - vMin) / lineSpacing) + 1);
  const vStart = (vMin + vMax) / 2 - (nLines - 1) * lineSpacing / 2;

  const lines = [], photos = [];
  let k = 0;
  for (let i = 0; i < nLines; i++) {
    const vLine = vStart + i * lineSpacing;
    // Галс снимает полосу шириной lineSpacing. Длину галса берём такой,
    // чтобы покрыть всю часть участка внутри этой полосы (важно у косых краёв).
    const bandLo = Math.max(vMin, vLine - lineSpacing / 2);
    const bandHi = Math.min(vMax, vLine + lineSpacing / 2);
    if (bandLo > bandHi) continue;

    const us = [];
    // Вершины полигона внутри полосы
    uv.forEach(([u, v]) => { if (v >= bandLo && v <= bandHi) us.push(u); });
    // Пересечения сторон полигона с краями полосы
    for (const v of [bandLo, bandHi]) {
      for (let j = 0; j < uv.length; j++) {
        const [u1, v1] = uv[j], [u2, v2] = uv[(j + 1) % uv.length];
        if ((v1 <= v && v <= v2 || v2 <= v && v <= v1) && v1 !== v2) {
          us.push(u1 + (v - v1) / (v2 - v1) * (u2 - u1));
        }
      }
    }
    if (us.length < 2) continue;

    // Галс от минимального до максимального пересечения (+ запас)
    let u0 = Math.min(...us) - s.margin, u1 = Math.max(...us) + s.margin;
    // Змейка: каждый второй галс в обратную сторону
    const forward = k % 2 === 0;
    if (!forward) [u0, u1] = [u1, u0];
    const heading = ((s.angle + (forward ? 0 : 180)) % 360 + 360) % 360;

    const len = Math.abs(u1 - u0);
    const n = Math.max(2, Math.ceil(len / photoSpacing) + 1);
    for (let m = 0; m < n; m++) {
      const u = u0 + (u1 - u0) * m / (n - 1);
      const [lat, lng] = fromUV(u, vLine);
      photos.push({ lat: lat, lng: lng, heading: heading });
    }
    lines.push([fromUV(u0, vLine), fromUV(u1, vLine)]);
    k++;
  }

  return {
    lines: lines,
    photos: photos,
    info: {
      area: polygonArea(xy),
      gsd: gsd,
      footAcross: footAcross,
      footAlong: footAlong,
      lineSpacing: lineSpacing,
      photoSpacing: photoSpacing,
      lines: lines.length,
      photos: photos.length
    }
  };
}

// Превратить сетку в точки миссии (фото в каждой точке, камера вниз)
function gridToPoints(grid, s) {
  return grid.photos.map((ph, i) => {
    const p = newPoint(ph.lat, ph.lng);
    p.name = 'F' + (i + 1);
    p.height = s.height;
    p.speed = s.speed;
    p.gimbal = -90;
    p.headingMode = 'fixed';
    p.heading = Math.round(ph.heading * 10) / 10;
    p.action = 'photo';
    return p;
  });
}
