/* =====================================================================
   mission.js — данные миссии, расчёты (длина, время) и хранение в браузере
   ===================================================================== */
'use strict';

// Допустимые значения параметров
const LIMITS = {
  height:    { min: 2,   max: 500 }, // м, относительно точки взлёта
  speed:     { min: 1,   max: 15  }, // м/с
  gimbal:    { min: -90, max: 55  }, // градусы, -90 = камера вниз (диапазон Mini 5 Pro по DJI)
  heading:   { min: 0,   max: 359 }, // градусы, 0 = север, по часовой
  hoverTime: { min: 1,   max: 60  }, // сек
  photoInterval: { min: 1, max: 20 } // сек, как часто камера может снимать
};

const EU_MAX_HEIGHT = 120;      // м, категория Open
const STOP_TIME_PER_POINT = 2;  // сек на торможение/разгон в каждой точке (оценка)

/*
  Два режима съёмки (m.photoMode):
  'move' — фото на ходу, без остановки (по умолчанию).
     Проверено на полётах «Park» (02.12.2026, 1/800 с, до 5 м/с) и «Park2» (03.12.2026):
     смаза нет, снимки одинаково резкие. Но DJI Fly не ждёт камеру, а камера 50 МП
     снимает не чаще раза в m.photoInterval с. Поэтому скорость между снимками
     ограничивается: скорость ≤ расстояние до следующего снимка / интервал.
  'stop' — зависание → фото → зависание в каждой точке (медленно, но точно на месте).
*/
const PHOTO_SETTLE = 1;      // сек зависания перед снимком — дрон останавливается и успокаивается
const GIMBAL_SETTLE = 2;     // сек перед снимком, если камера меняет наклон
const PHOTO_HOLD_MIN = 1;    // сек зависания после снимка (минимум)
const FIRST_SETTLE = 3;      // сек перед первым снимком миссии — камера успевает опуститься
const TURN_STOP_ANGLE = 30;  // °, при таком повороте маршрута дрон всё равно тормозит
const PHOTO_INTERVAL = 5;    // сек между снимками по умолчанию: 50 МП у Mini 5 Pro (по снимкам «Park»)

// Названия действий для интерфейса
const ACTION_NAMES = {
  none: 'нет',
  photo: 'фото',
  hover: 'зависание',
  hover_photo: 'зависание + фото'
};

// Уникальный id для миссии
function makeId() {
  return 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

// Новая пустая миссия
function newMission(name) {
  const now = Date.now();
  return {
    id: makeId(),
    name: name || 'Новая миссия',
    created: now,
    updated: now,
    // Значения по умолчанию для всех точек
    defaults: {
      height: 50,
      speed: 2.5,  // м/с — спокойный полёт, без резких разгонов
      gimbal: -90,
      headingMode: 'auto', // 'auto' = по направлению маршрута, 'fixed' = заданный угол
      heading: 0,
      action: 'photo',
      hoverTime: 3
    },
    photoInterval: PHOTO_INTERVAL, // сек — камера не снимает чаще (50 МП ≈ 5 с)
    photoMode: 'move',       // 'move' = фото на ходу, 'stop' = с остановкой в каждой точке
    crs: 'EPSG:25832',       // система координат для ввода/вывода (UTM 32N)
    pathMode: 'straight',    // 'straight' = прямые отрезки с остановкой в точках, 'smooth' = плавная кривая
    finishAction: 'goHome',  // что делать после последней точки
    rcLostAction: 'goBack',  // что делать при потере связи с пультом
    survey: newSurvey(),     // участок для фотограмметрии (survey.js)
    project: '',             // название проекта (например «BV Bolsinger»)
    // Учёт рельефа (terrain.js)
    terrain: {
      source: 'online',      // 'online' = Terrain Tiles, 'local' = свой DGM
      agl: 60,               // м, нужная высота над землёй
      home: null,            // [lat, lng] точки взлёта
      homeElev: null         // м NHN, если введена вручную (иначе из модели)
    },
    points: []
  };
}

// Новая точка: null = «как в миссии по умолчанию»
function newPoint(lat, lng) {
  return {
    lat: lat, lng: lng,
    name: '',     // имя точки (например из CSV)
    elev: null,   // высота местности/точки из файла (NHN), м — только для справки и экспорта
    ground: null, // высота рельефа по модели (NHN), м — после пересчёта по рельефу
    height: null, speed: null, gimbal: null,
    headingMode: null, heading: null,
    action: null, hoverTime: null
  };
}

// Итоговые значения точки (своё значение или значение миссии)
function effectivePoint(m, p) {
  const d = m.defaults;
  const pick = (k) => (p[k] === null || p[k] === undefined) ? d[k] : p[k];
  return {
    lat: p.lat, lng: p.lng,
    height: pick('height'),
    speed: pick('speed'),
    gimbal: pick('gimbal'),
    headingMode: pick('headingMode'),
    heading: pick('heading'),
    action: pick('action'),
    hoverTime: pick('hoverTime')
  };
}

// Расстояние между двумя точками по поверхности Земли, м (формула гаверсинусов)
function distance2D(a, b) {
  const R = 6371008.8;
  const toRad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toRad;
  const dLng = (b.lng - a.lng) * toRad;
  const h = Math.sin(dLat / 2) ** 2 +
            Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

const hasPhoto = (e) => e.action === 'photo' || e.action === 'hover_photo';
const hasHover = (e) => e.action === 'hover' || e.action === 'hover_photo';

// 3D-расстояние между соседними точками, м
function legDist(pts, i) {
  const e = pts[i], n = pts[i + 1];
  return Math.hypot(distance2D(e, n), n.height - e.height);
}

// Время перелёта от точки i к точке i+1, сек.
// plan (если есть) даёт скорость участка и признак остановки в конце участка.
function legTime(pts, i, plan) {
  const speed = plan ? plan[i].speed : pts[i].speed;
  const stop = plan ? plan[i + 1].stop : true;
  return legDist(pts, i) / speed + (stop ? STOP_TIME_PER_POINT : 0);
}

// Угол поворота маршрута в точке i, ° (0 = прямо)
function turnAngle(pts, i) {
  if (i <= 0 || i >= pts.length - 1) return 0;
  const az = (a, b) => Math.atan2((b.lng - a.lng) * Math.cos(a.lat * Math.PI / 180), b.lat - a.lat);
  let d = Math.abs(az(pts[i], pts[i + 1]) - az(pts[i - 1], pts[i])) * 180 / Math.PI;
  return d > 180 ? 360 - d : d;
}

/*
  План для каждой точки: { gimbal, pre, post, speed, stop }
  gimbal — нужно ли повернуть камеру (наклон изменился или это первая точка);
  pre    — зависание до снимка (или просто зависание), сек;
  post   — зависание после снимка, сек;
  speed  — скорость участка от этой точки до следующей, м/с;
  stop   — дрон тормозит в этой точке (для оценки времени).
*/
function photoPlan(m, pts) {
  const interval = m.photoInterval || PHOTO_INTERVAL;
  const move = m.photoMode !== 'stop';
  let prevGimbal = null, firstPhoto = true;
  const plan = pts.map((e, i) => {
    const gimbal = prevGimbal === null || Math.abs(e.gimbal - prevGimbal) > 0.5;
    prevGimbal = e.gimbal;
    let pre = 0;
    if (hasPhoto(e)) {
      if (firstPhoto) pre = FIRST_SETTLE;            // начало миссии: камера ещё поднята
      else if (gimbal) pre = GIMBAL_SETTLE;          // камера меняет наклон
      else if (!move) pre = PHOTO_SETTLE;
      firstPhoto = false;
    }
    if (hasHover(e)) pre = Math.max(pre, e.hoverTime);
    return { gimbal: gimbal, pre: pre, post: 0, speed: e.speed, stop: true };
  });

  pts.forEach((e, i) => {
    if (!hasPhoto(e)) return;
    // Следующая точка со снимком
    let j = i + 1;
    while (j < pts.length && !hasPhoto(pts[j])) j++;
    if (j >= pts.length) { if (!move) plan[i].post = PHOTO_HOLD_MIN; return; }

    if (move) {
      // Скорость: до следующего снимка лететь не быстрее, чем камера успевает
      let path = 0;
      for (let k = i; k < j; k++) path += legDist(pts, k);
      const cap = path / interval;
      if (cap >= LIMITS.speed.min) {
        for (let k = i; k < j; k++) plan[k].speed = Math.min(plan[k].speed, Math.floor(cap * 10 + 1e-6) / 10);
      } else {
        // Снимки слишком близко даже для 1 м/с — подождать после снимка
        for (let k = i; k < j; k++) plan[k].speed = LIMITS.speed.min;
        plan[i].post = Math.ceil((interval - path / LIMITS.speed.min) * 2) / 2;
      }
    } else {
      // С остановкой: после снимка ждать, чтобы камера успела освободиться
      let t = 0;
      for (let k = i; k < j; k++) t += legTime(pts, k) + (k + 1 < j ? plan[k + 1].pre : 0);
      t += plan[j].pre;
      plan[i].post = Math.max(PHOTO_HOLD_MIN, Math.ceil((interval - t) * 2) / 2);
    }
  });

  // Где дрон тормозит: зависания, резкие повороты, начало и конец
  if (move) {
    plan.forEach((p, i) => {
      p.stop = i === 0 || i === pts.length - 1 || p.pre + p.post > 0 ||
               turnAngle(pts, i) > TURN_STOP_ANGLE ||
               (i > 0 && Math.abs(plan[i - 1].speed - p.speed) > 0.5);
    });
  }
  return plan;
}

// Длина маршрута и примерное время полёта (без взлёта и возврата домой)
function routeStats(m) {
  const pts = m.points.map(p => effectivePoint(m, p));
  const plan = photoPlan(m, pts);
  let dist = 0, time = 0, maxHeight = 0, photos = 0, minSpeed = Infinity;

  for (let i = 0; i < pts.length; i++) {
    const e = pts[i];
    maxHeight = Math.max(maxHeight, e.height);
    time += plan[i].pre + plan[i].post;
    if (hasPhoto(e)) photos++;

    if (i < pts.length - 1) {
      // 3D-расстояние: по горизонтали и по высоте
      dist += legDist(pts, i);
      // Скорость участка = скорость начальной точки (так в DJI WPML)
      time += legTime(pts, i, plan);
      if (plan[i].speed < e.speed - 0.05) minSpeed = Math.min(minSpeed, plan[i].speed);
    }
  }
  return { count: pts.length, distance: dist, time: time, maxHeight: maxHeight, photos: photos,
           slowed: isFinite(minSpeed) ? minSpeed : 0 };  // slowed — до какой скорости пришлось снизить
}

// Ограничить число диапазоном
function clamp(v, lim) {
  return Math.min(lim.max, Math.max(lim.min, v));
}

// Привести загруженную миссию к полному виду (на случай старых/чужих файлов)
function normalizeMission(raw) {
  const m = newMission(raw && raw.name);
  if (!raw || typeof raw !== 'object') return m;
  if (raw.id) m.id = raw.id;
  if (raw.created) m.created = raw.created;
  if (raw.updated) m.updated = raw.updated;
  Object.assign(m.defaults, raw.defaults || {});
  if (isFinite(raw.photoInterval)) m.photoInterval = clamp(+raw.photoInterval, LIMITS.photoInterval);
  if (raw.photoMode === 'stop' || raw.photoMode === 'move') m.photoMode = raw.photoMode;
  if (raw.crs) m.crs = raw.crs;
  if (raw.pathMode) m.pathMode = raw.pathMode;
  if (raw.finishAction) m.finishAction = raw.finishAction;
  if (raw.rcLostAction) m.rcLostAction = raw.rcLostAction;
  Object.assign(m.survey, raw.survey || {});
  Object.assign(m.terrain, raw.terrain || {});
  if (raw.project) m.project = String(raw.project);
  m.points = (raw.points || [])
    .filter(p => isFinite(p.lat) && isFinite(p.lng))
    .map(p => Object.assign(newPoint(+p.lat, +p.lng), p));
  return m;
}

/* ---------- Хранение в браузере (localStorage) ---------- */
const Storage = {
  KEY: 'soltWaypoints.missions',
  CURRENT: 'soltWaypoints.currentId',

  loadAll() {
    try {
      const list = JSON.parse(localStorage.getItem(this.KEY)) || [];
      return list.map(normalizeMission);
    } catch (e) {
      return [];
    }
  },

  saveAll(list) {
    try {
      localStorage.setItem(this.KEY, JSON.stringify(list));
    } catch (e) {
      console.warn('Не удалось сохранить в браузере', e);
    }
  },

  getCurrentId() {
    try { return localStorage.getItem(this.CURRENT); } catch (e) { return null; }
  },

  setCurrentId(id) {
    try { localStorage.setItem(this.CURRENT, id); } catch (e) { /* ничего */ }
  }
};
