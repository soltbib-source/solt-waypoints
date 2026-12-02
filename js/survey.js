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

// Типы съёмки
//  single  — одна сетка, камера вниз: ортофото, план, точки (быстро, меньше снимков)
//  cross   — «крест»: две сетки под 90°, камера вниз: рельеф (DGM), объёмы, точнее по высоте
//  oblique — 3D-модель: две сетки под 90°, камера наклонена и смотрит по ходу полёта,
//            поэтому объекты снимаются со всех 4 сторон (фасады, откосы, отвалы)
//  nadir_oblique — ортофото + 3D: проход камерой вниз, затем наклонный проход под 90°
//            (наклонные снимки — с 2 сторон)
//  full3d  — полное 3D: камера вниз + два наклонных прохода крест-накрест (все 4 стороны)
const SURVEY_PATTERNS = {
  single:  'Ортофото / план — 1 сетка, камера вниз',
  cross:   'Крест — рельеф, DGM, объёмы (2 сетки, камера вниз)',
  oblique: '3D-модель — здания, откосы (2 сетки, камера наклонена)',
  nadir_oblique: 'Ортофото + 3D — 2 прохода: вниз и наклон',
  full3d:  'Полное 3D — 3 прохода: вниз и 2 наклона крест-накрест',
  orbit:   'Облёт вокруг объекта — дом, крыша (круги, камера на центр)'
};

// Проходы каждого типа: поворот галсов относительно «Направления галсов» (°)
// и камера: вниз (false) или с наклоном (true)
const SURVEY_PASSES = {
  single:  [{ turn: 0, tilted: false }],
  cross:   [{ turn: 0, tilted: false }, { turn: 90, tilted: false }],
  oblique: [{ turn: 0, tilted: true }, { turn: 90, tilted: true }],
  nadir_oblique: [{ turn: 0, tilted: false }, { turn: 90, tilted: true }],
  full3d:  [{ turn: 0, tilted: false }, { turn: 90, tilted: true }, { turn: 0, tilted: true }],
  orbit:   []   // облёт считается отдельно (buildOrbit), наклон камеры — автоматически
};

// Есть ли в типе съёмки наклонная камера
const patternHasTilt = (pattern) => (SURVEY_PASSES[pattern] || []).some(p => p.tilted);

// Рекомендуемые настройки для Mini 5 Pro и обработки в 3Dsurvey.
// Это обычная практика фотограмметрии, а не данные DJI:
// 80 % вдоль / 70 % поперёк — надёжная склейка (у 3D больше перекрытие, т.к. снимки косые);
// 60 м — GSD около 1 см/пикс, безопасно ниже 120 м;
// наклон 65° от горизонта — обычный выбор для 3D (диапазон 60–70°).
const SURVEY_PRESETS = {
  single:  { height: 60, overlapFront: 80, overlapSide: 70, tilt: -65, speed: 2.5, splitPasses: true },
  cross:   { height: 60, overlapFront: 80, overlapSide: 70, tilt: -65, speed: 2.5, splitPasses: true },
  oblique: { height: 60, overlapFront: 80, overlapSide: 75, tilt: -65, speed: 2.5, splitPasses: true },
  nadir_oblique: { height: 60, overlapFront: 80, overlapSide: 75, tilt: -65, speed: 2.5, splitPasses: true },
  full3d:  { height: 60, overlapFront: 80, overlapSide: 75, tilt: -65, speed: 2.5, splitPasses: true },
  // Облёт: 2 круга, 24 снимка на круг (через 15°), радиус — автоматически, медленнее
  orbit:   { orbitRings: 2, orbitPhotos: 24, orbitRadius: 0, speed: 2.5, splitPasses: false }
};

// Параметры съёмки по умолчанию
function newSurvey() {
  return {
    polygon: [],        // вершины [[lat, lng], ...]
    pattern: 'single',  // тип съёмки (см. SURVEY_PATTERNS)
    height: 60,         // м над точкой взлёта
    overlapFront: 80,   // % продольное перекрытие
    overlapSide: 70,    // % поперечное перекрытие
    angle: 0,           // направление галсов, ° от севера
    margin: 0,          // м, вылет галсов за границу участка
    speed: 2.5,          // м/с
    tilt: -65,          // наклон камеры для 3D, ° (−90 = вниз)
    splitPasses: true,  // каждый проход — отдельной миссией
    strictBounds: true, // летать только над своими Flurstücke (и где есть согласие)
    boundaryInset: 2,   // м, отступ галсов от границы (запас на точность GPS)
    consented: [],      // соседние Flurstücke, владельцы которых дали согласие
    parcels: [],        // выбранные Flurstücke: [{ id, label, area, coords }]
    parcelBuffer: 10,   // м, запас вокруг Flurstücke
    // Облёт вокруг объекта (pattern = 'orbit'); полигон — контур дома
    objHeight: 10,      // м, высота объекта (конёк) над точкой взлёта
    orbitRadius: 0,     // м, радиус круга; 0 = автоматически
    orbitRings: 2,      // кругов (каждый следующий выше)
    orbitPhotos: 24     // снимков на круг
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
  Рассчитать одну сетку галсов в направлении angle (°).
  extraExt — на сколько метров удлинить каждый галс с обоих концов (для наклонной камеры).
  clip — разрешённая зона полёта (кольца [[lat, lng], ...]) или null.
         Если задана, галсы кладутся только внутри неё и обрезаются по её границе.
  Возвращает { lines: [[[lat,lng],[lat,lng]], ...], photos: [{lat, lng, heading}], info: {...} }
  или null, если в полигоне меньше 3 вершин.
*/
function buildGrid(s, crs, angle, extraExt, clip) {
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
  const a = angle * Math.PI / 180;
  const d = [Math.sin(a), Math.cos(a)];      // направление галса (Восток, Север)
  const p = [Math.cos(a), -Math.sin(a)];     // перпендикуляр
  const toUV = ([x, y]) => [x * d[0] + y * d[1], x * p[0] + y * p[1]];
  const uv = xy.map(toUV);
  const fromUV = (u, v) => toLL(u * d[0] + v * p[0], u * d[1] + v * p[1]);

  // Разрешённая зона в тех же осях
  const clipUV = clip ? clip.map(r => r.map(([lat, lng]) => toUV(proj4('EPSG:4326', mc, [lng, lat])))) : null;

  let vMin = Math.min(...uv.map(q => q[1])), vMax = Math.max(...uv.map(q => q[1]));
  let vLines = [];
  if (clipUV) {
    // Галсы — только внутри зоны: делим её ширину на равные полосы, галс — по середине полосы
    const cv = [].concat(...clipUV).map(q => q[1]);
    vMin = Math.max(vMin, Math.min(...cv));
    vMax = Math.min(vMax, Math.max(...cv));
    if (vMax <= vMin) return emptyGrid();
    const n = Math.max(1, Math.ceil((vMax - vMin) / lineSpacing));
    for (let i = 0; i < n; i++) vLines.push(vMin + (i + 0.5) * (vMax - vMin) / n);
  } else {
    const n = Math.max(1, Math.ceil((vMax - vMin) / lineSpacing) + 1);
    const vStart = (vMin + vMax) / 2 - (n - 1) * lineSpacing / 2;
    for (let i = 0; i < n; i++) vLines.push(vStart + i * lineSpacing);
  }

  const lines = [], photos = [];
  let k = 0;
  vLines.forEach(vLine => {
    // Галс снимает полосу шириной lineSpacing. Длину галса берём такой,
    // чтобы покрыть всю часть участка внутри этой полосы (важно у косых краёв).
    const bandLo = Math.max(vMin, vLine - lineSpacing / 2);
    const bandHi = Math.min(vMax, vLine + lineSpacing / 2);
    if (bandLo > bandHi) return;

    const us = [];
    // Вершины полигона внутри полосы
    uv.forEach(([u, v]) => { if (v >= bandLo && v <= bandHi) us.push(u); });
    // Пересечения сторон полигона с краями полосы
    for (const v of [bandLo, bandHi]) us.push(...crossings(uv, v));
    if (us.length < 2) return;

    // Галс от минимального до максимального пересечения (+ запас)
    let pieces = [[Math.min(...us) - s.margin - extraExt, Math.max(...us) + s.margin + extraExt]];
    // Обрезка по разрешённой зоне: остаются только куски внутри неё
    if (clipUV) pieces = intersectIntervals(pieces, insideIntervals(clipUV, vLine)).filter(q => q[1] - q[0] > 0.5);
    if (!pieces.length) return;

    // Змейка: каждый второй галс в обратную сторону
    const forward = k % 2 === 0;
    const heading = ((angle + (forward ? 0 : 180)) % 360 + 360) % 360;
    if (!forward) pieces = pieces.reverse().map(([x, y]) => [y, x]);

    pieces.forEach(([u0, u1]) => {
      const len = Math.abs(u1 - u0);
      const n = Math.max(2, Math.ceil(len / photoSpacing) + 1);
      for (let m = 0; m < n; m++) {
        const u = u0 + (u1 - u0) * m / (n - 1);
        const [lat, lng] = fromUV(u, vLine);
        photos.push({ lat: lat, lng: lng, heading: heading });
      }
      lines.push([fromUV(u0, vLine), fromUV(u1, vLine)]);
    });
    k++;
  });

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

  function emptyGrid() {
    return { lines: [], photos: [], info: { area: polygonArea(xy), gsd: gsd, footAcross: footAcross,
      footAlong: footAlong, lineSpacing: lineSpacing, photoSpacing: photoSpacing, lines: 0, photos: 0 } };
  }
}

// Точки пересечения сторон кольца (в осях u, v) с прямой v = const → список u
function crossings(ring, v) {
  const out = [];
  for (let j = 0; j < ring.length; j++) {
    const [u1, v1] = ring[j], [u2, v2] = ring[(j + 1) % ring.length];
    if ((v1 <= v && v < v2 || v2 <= v && v < v1)) out.push(u1 + (v - v1) / (v2 - v1) * (u2 - u1));
  }
  return out;
}

// Отрезки прямой v = const внутри зоны (все кольца, правило чёт-нечет — «дыры» учитываются)
function insideIntervals(rings, v) {
  const us = [].concat(...rings.map(r => crossings(r, v))).sort((x, y) => x - y);
  const out = [];
  for (let i = 0; i + 1 < us.length; i += 2) out.push([us[i], us[i + 1]]);
  return out;
}

// Пересечение двух наборов отрезков [[a, b], ...]
function intersectIntervals(A, B) {
  const out = [];
  A.forEach(([a0, a1]) => B.forEach(([b0, b1]) => {
    const lo = Math.max(a0, b0), hi = Math.min(a1, b1);
    if (hi > lo) out.push([lo, hi]);
  }));
  return out.sort((x, y) => x[0] - y[0]);
}

/*
  Полная съёмка по типу s.pattern: 1–3 прохода (см. SURVEY_PASSES).
  У каждого снимка есть номер прохода (pass) и наклон камеры (gimbal).
  zone — разрешённая зона полёта или null:
    { inner: кольца с отступом от границы (галсы кладём внутри),
      outer: кольца самой границы (её пересекать нельзя),
      home: [lat, lng] точки взлёта или null, back: true — после миссии возврат домой },
    кольца — [[lat, lng], ...].
*/
function buildSurvey(s, crs, zone, home) {
  if (s.pattern === 'orbit') return buildOrbit(s, crs, zone, home);
  const passes = SURVEY_PASSES[s.pattern] || SURVEY_PASSES.single;
  // Наклонная камера смотрит вперёд: центр снимка на h / tan(наклона) впереди дрона.
  // Удлиняем такие галсы на это расстояние, чтобы края участка тоже попали в кадр.
  const ext = s.height / Math.tan(Math.abs(s.tilt) * Math.PI / 180);

  const grids = passes.map(ps => {
    const g = buildGrid(s, crs, s.angle + ps.turn, ps.tilted ? ext : 0, zone ? zone.inner : null);
    if (g) g.gimbal = ps.tilted ? s.tilt : -90;
    return g;
  });
  if (!grids[0]) return null;

  // Каждый следующий проход начинаем с того конца, который ближе к концу предыдущего
  for (let i = 1; i < grids.length; i++) {
    const prev = grids[i - 1].photos, g = grids[i];
    if (!prev.length || !g.photos.length) continue;
    const end = prev[prev.length - 1];
    if (distance2D(end, g.photos[g.photos.length - 1]) < distance2D(end, g.photos[0])) {
      g.photos.reverse();
      g.photos.forEach(ph => { ph.heading = (ph.heading + 180) % 360; });
      g.lines.reverse();
      g.lines.forEach(l => l.reverse());
    }
  }

  let photos = [];
  const lines = [];
  grids.forEach((g, i) => {
    g.photos.forEach(ph => photos.push(Object.assign(ph, { pass: i + 1, gimbal: g.gimbal })));
    g.lines.forEach(l => lines.push(l));
  });

  // Переходы между галсами — в обход по границе, если прямой путь выходит из зоны
  let unresolved = 0;
  if (zone && photos.length) {
    const r = addDetours(photos, zone, crs, s.splitPasses);
    photos = r.photos;
    unresolved = r.unresolved;
    if (zone.home) {
      const h = addHomeLegs(photos, zone, crs, s.splitPasses);
      photos = h.photos;
      unresolved += h.unresolved;
    }
  }

  return {
    lines: lines,
    photos: photos,
    info: Object.assign({}, grids[0].info, {
      lines: lines.length,
      photos: photos.filter(ph => ph.photo !== false).length,
      points: photos.length,                       // точек маршрута вместе с точками обхода
      detours: photos.filter(ph => ph.photo === false).length,
      unresolved: unresolved,                      // переходы, которые не удалось провести внутри зоны
      clipped: !!zone,
      passes: grids.length,
      photosPerPass: grids.map(g => g.photos.length),
      gimbalPerPass: grids.map(g => g.gimbal),
      tilted: passes.some(p => p.tilted),
      ext: ext
    })
  };
}

/*
  Обход по границе зоны. Для каждой пары соседних точек маршрута проверяем,
  что прямой путь между ними не пересекает границу (zone.outer). Если пересекает —
  вставляем промежуточные точки (без фото) по контуру с отступом (zone.inner).
  Возвращает { photos, unresolved } — unresolved = сколько переходов обойти не удалось.
*/
function addDetours(photos, zone, crs, splitPasses) {
  const mc = metricCrs(crs, photos[0].lng);
  const toXY = (ll) => proj4('EPSG:4326', mc, [ll[1], ll[0]]);
  const toLL = ([x, y]) => { const [lng, lat] = proj4(mc, 'EPSG:4326', [x, y]); return { lat: lat, lng: lng }; };
  const outer = zone.outer.map(r => r.map(toXY));
  const inner = zone.inner.map(r => r.map(toXY));

  const out = [photos[0]];
  let unresolved = 0;
  for (let i = 1; i < photos.length; i++) {
    const A = photos[i - 1], B = photos[i];
    // Между проходами, которые станут разными миссиями, дрон не летит
    const skip = splitPasses && A.pass !== B.pass;
    const a = toXY([A.lat, A.lng]), b = toXY([B.lat, B.lng]);
    if (!skip && !segmentInside(a, b, outer)) {
      const path = detourPath(a, b, inner, outer);
      if (path) {
        path.forEach(q => out.push(Object.assign(toLL(q),
          { heading: A.heading, pass: A.pass, gimbal: A.gimbal, photo: false })));
      } else {
        unresolved++;
      }
    }
    out.push(B);
  }
  return { photos: out, unresolved: unresolved };
}

/*
  Путь от точки взлёта к первой точке каждой миссии и от последней — обратно.
  DJI летит туда по прямой; если прямая выходит из зоны, добавляем в начало
  (и в конец, при возврате домой) точки обхода по границе.
*/
function addHomeLegs(photos, zone, crs, splitPasses) {
  const mc = metricCrs(crs, photos[0].lng);
  const toXY = (ll) => proj4('EPSG:4326', mc, [ll[1], ll[0]]);
  const toLL = ([x, y]) => { const [lng, lat] = proj4(mc, 'EPSG:4326', [x, y]); return { lat: lat, lng: lng }; };
  const outer = zone.outer.map(r => r.map(toXY));
  const inner = zone.inner.map(r => r.map(toXY));
  let home = toXY(zone.home);
  if (!pointInZone(home, outer)) return { photos: photos, unresolved: 0 };   // взлёт вне зоны — об этом отдельное предупреждение
  // Точка взлёта на самой границе — для расчёта пути сдвигаем её чуть внутрь (к ближайшей точке контура с отступом)
  if (!pointInRings(home, inner)) home = nearestOnRings(home, inner) || home;

  // Миссии: по проходам (если каждый — отдельно) или одна общая
  const groups = [];
  photos.forEach(ph => {
    const g = splitPasses ? ph.pass : 1;
    if (!groups.length || groups[groups.length - 1].id !== g) groups.push({ id: g, list: [] });
    groups[groups.length - 1].list.push(ph);
  });

  let unresolved = 0;
  const leg = (from, to, ref) => {
    if (segmentInside(from, to, outer)) return [];
    const path = detourPath(from, to, inner, outer);
    if (!path) { unresolved++; return []; }
    return path.map(q => Object.assign(toLL(q), { heading: ref.heading, pass: ref.pass, gimbal: ref.gimbal, photo: false }));
  };
  const out = [];
  groups.forEach(g => {
    const first = g.list[0], last = g.list[g.list.length - 1];
    out.push(...leg(home, toXY([first.lat, first.lng]), first), ...g.list);
    if (zone.back) out.push(...leg(toXY([last.lat, last.lng]), home, last));
  });
  return { photos: out, unresolved: unresolved };
}

// Точка внутри зоны или на её границе (допуск tol, м — точность клика по карте)
function pointInZone(q, rings, tol) {
  if (pointInRings(q, rings)) return true;
  const n = nearestOnRings(q, rings);
  return !!n && Math.hypot(n[0] - q[0], n[1] - q[1]) <= (tol === undefined ? 1 : tol);
}

// Ближайшая к q точка на сторонах колец
function nearestOnRings(q, rings) {
  let best = null, bd = Infinity;
  rings.forEach(r => r.forEach((a, i) => {
    const b = r[(i + 1) % r.length];
    const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy;
    const k = L2 ? Math.max(0, Math.min(1, ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / L2)) : 0;
    const p = [a[0] + k * dx, a[1] + k * dy];
    const d = Math.hypot(p[0] - q[0], p[1] - q[1]);
    if (d < bd) { bd = d; best = p; }
  }));
  return best;
}

// Точка внутри зоны (правило чёт-нечет по всем кольцам)
function pointInRings(q, rings) {
  let inside = false;
  rings.forEach(r => {
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const [xi, yi] = r[i], [xj, yj] = r[j];
      if ((yi > q[1]) !== (yj > q[1]) && q[0] < (xj - xi) * (q[1] - yi) / (yj - yi) + xi) inside = !inside;
    }
  });
  return inside;
}

// Отрезки ab и cd пересекаются (собственно, не касанием концов)
function segmentsCross(a, b, c, d) {
  const o = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const d1 = o(c, d, a), d2 = o(c, d, b), d3 = o(a, b, c), d4 = o(a, b, d);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

// Прямой путь a→b целиком внутри зоны
function segmentInside(a, b, rings) {
  for (const r of rings) {
    for (let i = 0; i < r.length; i++) {
      if (segmentsCross(a, b, r[i], r[(i + 1) % r.length])) return false;
    }
  }
  const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  return pointInRings(mid, rings);
}

// Путь a→b по вершинам контура с отступом; null — если не нашли
function detourPath(a, b, inner, outer) {
  const dist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
  let best = null, bestLen = Infinity;
  inner.forEach(ring => {
    const n = ring.length;
    // Ближайшие вершины контура, к которым можно пролететь напрямую
    const nearest = (p) => {
      let bi = -1, bd = Infinity;
      ring.forEach((v, i) => { const dd = dist(p, v); if (dd < bd && segmentInside(p, v, outer)) { bd = dd; bi = i; } });
      return bi;
    };
    const i0 = nearest(a), i1 = nearest(b);
    if (i0 < 0 || i1 < 0) return;
    // Идём по контуру в обе стороны, берём более короткий путь
    [1, -1].forEach(step => {
      const path = [];
      let i = i0, guard = 0;
      while (true) {
        path.push(ring[i]);
        if (i === i1 || ++guard > n) break;
        i = (i + step + n) % n;
      }
      if (path[path.length - 1] !== ring[i1]) return;
      const pts = shortcut([a].concat(path, [b]), outer);
      let len = 0;
      for (let k = 1; k < pts.length; k++) len += dist(pts[k - 1], pts[k]);
      if (len < bestLen) { bestLen = len; best = pts.slice(1, -1); }
    });
  });
  return best;
}

// Убрать лишние вершины: летим к самой дальней точке пути, до которой можно напрямую
function shortcut(pts, outer) {
  const out = [pts[0]];
  let i = 0;
  while (i < pts.length - 1) {
    let j = pts.length - 1;
    while (j > i + 1 && !segmentInside(pts[i], pts[j], outer)) j--;
    out.push(pts[j]);
    i = j;
  }
  return out;
}

// Превратить сетку в точки миссии (фото в каждой точке).
// pass — взять только этот проход (1, 2 или 3), без него — все снимки.
function gridToPoints(grid, s, pass) {
  return grid.photos
    .filter(ph => !pass || ph.pass === pass)
    .map((ph, i) => {
      const p = newPoint(ph.lat, ph.lng);
      p.name = (ph.photo === false ? 'P' : 'F') + (i + 1);   // P — точка обхода, без снимка
      p.height = ph.height !== undefined ? ph.height : s.height;
      p.speed = s.speed;
      p.gimbal = ph.gimbal;
      p.headingMode = 'fixed';
      p.heading = Math.round(ph.heading * 10) / 10;
      p.action = ph.photo === false ? 'none' : 'photo';
      return p;
    });
}

/* ---------- Облёт вокруг объекта (орбита) ---------- */
const ORBIT_CLEARANCE = 10;  // м, автоматический радиус = размер объекта + этот запас
const ORBIT_STEP = 10;       // м, круг k летит на высоте объекта + k × 10 м
const ORBIT_AIM = 0.6;       // камера смотрит на 60 % высоты объекта (верх стен и крыша)

/*
  Круги вокруг объекта. Полигон — контур объекта (например, дома).
  Центр круга — центр полигона, радиус — до самой дальней вершины + запас.
  Каждый круг — отдельный проход (pass), выше предыдущего; камера всегда смотрит на центр,
  наклон рассчитывается так, чтобы объект был в середине кадра.
  zone — разрешённая зона (только для проверки: круг не обрезается), home — [lat, lng] взлёта или null.
*/
function buildOrbit(s, crs, zone, home) {
  if (!s.polygon || s.polygon.length < 3) return null;
  const mc = metricCrs(crs, s.polygon[0][1]);
  const toXY = ([lat, lng]) => proj4('EPSG:4326', mc, [lng, lat]);
  const toLL = (x, y) => { const [lng, lat] = proj4(mc, 'EPSG:4326', [x, y]); return [lat, lng]; };
  // Координаты относительно первой вершины — иначе большие числа UTM теряют точность
  const o = toXY(s.polygon[0]);
  const xy = s.polygon.map(q => { const [x, y] = toXY(q); return [x - o[0], y - o[1]]; });

  // Центр тяжести полигона (если площадь ~0 — среднее вершин)
  let A = 0, cx = 0, cy = 0;
  for (let i = 0; i < xy.length; i++) {
    const [x1, y1] = xy[i], [x2, y2] = xy[(i + 1) % xy.length];
    const f = x1 * y2 - x2 * y1;
    A += f; cx += (x1 + x2) * f; cy += (y1 + y2) * f;
  }
  if (Math.abs(A) > 1e-6) { cx /= 3 * A; cy /= 3 * A; }
  else { cx = xy.reduce((a, q) => a + q[0], 0) / xy.length; cy = xy.reduce((a, q) => a + q[1], 0) / xy.length; }

  const rObj = Math.max(...xy.map(([x, y]) => Math.hypot(x - cx, y - cy)));
  cx += o[0]; cy += o[1];   // обратно в UTM
  const R = s.orbitRadius > 0 ? s.orbitRadius : Math.ceil(rObj + ORBIT_CLEARANCE);
  const aim = s.objHeight * ORBIT_AIM;
  const N = Math.round(s.orbitPhotos);

  // Начинаем круг со стороны точки взлёта (если она известна)
  let az0 = 0;
  if (home) {
    const h = toXY(home);
    if (Math.hypot(h[0] - cx, h[1] - cy) > 1) az0 = Math.atan2(h[0] - cx, h[1] - cy) * 180 / Math.PI;
  }

  // Ширина кадра по горизонтали: угол из диагонального FOV и формата 4:3
  const halfH = Math.atan(Math.tan(CAMERA.fovDiag / 2 * Math.PI / 180) * 0.8);

  const photos = [], lines = [], perPass = [];
  for (let k = 1; k <= Math.round(s.orbitRings); k++) {
    const H = Math.round((s.objHeight + ORBIT_STEP * k) * 10) / 10;
    const pitch = Math.max(-85, Math.min(-10, -Math.round(Math.atan2(H - aim, R) * 180 / Math.PI)));
    const dist = Math.hypot(R, H - aim);    // от камеры до центра объекта
    const ring = [];
    for (let j = 0; j < N; j++) {
      const az = az0 + 360 * j / N;          // по часовой стрелке
      const a = az * Math.PI / 180;
      const [lat, lng] = toLL(cx + R * Math.sin(a), cy + R * Math.cos(a));
      ring.push([lat, lng]);
      photos.push({ lat: lat, lng: lng, heading: ((az + 180) % 360 + 360) % 360,
        pass: k, gimbal: pitch, height: H });
    }
    lines.push(ring.concat([ring[0]]));
    perPass.push({ height: H, gimbal: pitch, gsd: gsdAt(dist), photos: N,
      frameWidth: 2 * dist * Math.tan(halfH) });
  }

  // Сколько снимков вне разрешённой зоны (над чужими участками)
  let outside = 0;
  if (zone) {
    const outer = zone.outer.map(r => r.map(toXY));
    outside = photos.filter(ph => !pointInZone(toXY([ph.lat, ph.lng]), outer)).length;
  }

  return {
    lines: lines,
    photos: photos,
    info: {
      orbit: true,
      area: polygonArea(xy),
      gsd: perPass[0].gsd,
      center: toLL(cx, cy),
      radius: R,
      objRadius: rObj,
      tooClose: R < rObj + 5,                               // круг почти над объектом
      tooWide: perPass.some(p => 2 * rObj > 0.9 * p.frameWidth),  // объект не помещается в кадр
      perPass: perPass,
      passes: perPass.length,
      photosPerPass: perPass.map(p => p.photos),
      gimbalPerPass: perPass.map(p => p.gimbal),
      photos: photos.length,
      points: photos.length,
      lines: perPass.length,
      detours: 0,
      unresolved: 0,
      outside: outside,
      clipped: false,
      tilted: false
    }
  };
}
