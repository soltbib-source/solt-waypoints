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
  Остановка для снимка. DJI Fly на Mini не ждёт камеру: дрон пролетает точку,
  а снимок делается, когда камера освободится (проверено на полёте «Park», 02.12.2026:
  в режиме 50 МП камера снимала только раз в 5 с, снимки отставали на десятки метров).
  Поэтому в каждой точке с фото: зависание (дрон останавливается) → фото → зависание.
*/
const PHOTO_SETTLE = 1;      // сек зависания перед снимком — дрон останавливается и успокаивается
const GIMBAL_SETTLE = 2;     // сек перед снимком, если камера меняет наклон
const PHOTO_HOLD_MIN = 1;    // сек зависания после снимка (минимум)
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

// Время перелёта от точки i к точке i+1, сек (с торможением и разгоном)
function legTime(pts, i) {
  const e = pts[i], n = pts[i + 1];
  return Math.hypot(distance2D(e, n), n.height - e.height) / e.speed + STOP_TIME_PER_POINT;
}

/*
  План остановок в каждой точке: { gimbal, pre, post }
  gimbal — нужно ли повернуть камеру (наклон изменился или это первая точка);
  pre    — зависание до снимка (или просто зависание), сек;
  post   — зависание после снимка, сек: столько, чтобы до следующего снимка
           прошло не меньше m.photoInterval (камера успела освободиться).
*/
function photoPlan(m, pts) {
  const interval = m.photoInterval || PHOTO_INTERVAL;
  let prevGimbal = null;
  const plan = pts.map(e => {
    const gimbal = prevGimbal === null || Math.abs(e.gimbal - prevGimbal) > 0.5;
    prevGimbal = e.gimbal;
    let pre = 0;
    if (hasPhoto(e)) pre = gimbal ? GIMBAL_SETTLE : PHOTO_SETTLE;
    if (hasHover(e)) pre = Math.max(pre, e.hoverTime);
    return { gimbal: gimbal, pre: pre, post: 0 };
  });
  pts.forEach((e, i) => {
    if (!hasPhoto(e)) return;
    // Время до следующего снимка без нашей паузы после фото
    let t = 0, j = i;
    while (j + 1 < pts.length) {
      t += legTime(pts, j);
      j++;
      t += plan[j].pre;
      if (hasPhoto(pts[j])) break;
    }
    const next = j > i && hasPhoto(pts[j]);
    plan[i].post = next ? Math.max(PHOTO_HOLD_MIN, Math.ceil((interval - t) * 2) / 2) : PHOTO_HOLD_MIN;
  });
  return plan;
}

// Длина маршрута и примерное время полёта (без взлёта и возврата домой)
function routeStats(m) {
  const pts = m.points.map(p => effectivePoint(m, p));
  const plan = photoPlan(m, pts);
  let dist = 0, time = 0, maxHeight = 0, photos = 0;

  for (let i = 0; i < pts.length; i++) {
    const e = pts[i];
    maxHeight = Math.max(maxHeight, e.height);
    time += plan[i].pre + plan[i].post;
    if (hasPhoto(e)) photos++;

    if (i < pts.length - 1) {
      const n = pts[i + 1];
      // 3D-расстояние: по горизонтали и по высоте
      dist += Math.hypot(distance2D(e, n), n.height - e.height);
      // Скорость участка = скорость начальной точки (так в DJI WPML)
      time += legTime(pts, i);
    }
  }
  return { count: pts.length, distance: dist, time: time, maxHeight: maxHeight, photos: photos };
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
