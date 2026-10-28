/* =====================================================================
   app.js — карта и интерфейс
   ===================================================================== */
'use strict';

/* ---------- Состояние ---------- */
let missions = Storage.loadAll();   // все миссии из браузера
let mission = null;                 // текущая миссия
let selected = -1;                  // индекс выбранной точки (-1 = нет)

const $ = (id) => document.getElementById(id);

/* ---------- Карта ---------- */
const map = L.map('map').setView([48.8375, 10.0933], 15); // Аален

const satLayer = L.tileLayer(
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
  { maxZoom: 21, maxNativeZoom: 19,
    attribution: 'Снимки © Esri, Maxar, Earthstar Geographics' });
const osmLayer = L.tileLayer(
  'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  { maxZoom: 21, maxNativeZoom: 19,
    attribution: '© OpenStreetMap contributors' });

satLayer.addTo(map);
L.control.layers({ 'Спутник': satLayer, 'Карта': osmLayer }).addTo(map);
L.control.scale({ imperial: false }).addTo(map);

// Линия маршрута + широкая невидимая линия, чтобы по ней было легко попасть пальцем
const routeLine = L.polyline([], { color: '#ffd400', weight: 3, interactive: false }).addTo(map);
const hitLine = L.polyline([], { color: '#000', weight: 20, opacity: 0.01 }).addTo(map);
let markers = [];

// Клик по карте — новая точка в конец маршрута
map.on('click', (ev) => {
  if (homeMode) { setHome(ev.latlng); return; }
  if (drawMode) { addVertex(ev.latlng); return; }
  if (!$('add-mode').checked) return;
  mission.points.push(newPoint(ev.latlng.lat, ev.latlng.lng));
  selected = mission.points.length - 1;
  changed();
});

// Клик по линии — вставить точку в ближайший участок
hitLine.on('click', (ev) => {
  L.DomEvent.stopPropagation(ev);
  if (homeMode) { setHome(ev.latlng); return; }
  if (drawMode) { addVertex(ev.latlng); return; }
  const seg = nearestSegment(ev.latlng);
  if (seg < 0) return;
  const p = newPoint(ev.latlng.lat, ev.latlng.lng);
  mission.points.splice(seg + 1, 0, p);
  selected = seg + 1;
  changed();
});

// Номер участка (i → i+1), ближайшего к месту клика (в пикселях экрана)
function nearestSegment(latlng) {
  const c = map.latLngToLayerPoint(latlng);
  let best = -1, bestDist = Infinity;
  for (let i = 0; i < mission.points.length - 1; i++) {
    const a = map.latLngToLayerPoint(mission.points[i]);
    const b = map.latLngToLayerPoint(mission.points[i + 1]);
    const d = L.LineUtil.pointToSegmentDistance(c, a, b);
    if (d < bestDist) { bestDist = d; best = i; }
  }
  return best;
}

/* ---------- Отрисовка карты ---------- */
function updateLines() {
  const latlngs = mission.points.map(p => [p.lat, p.lng]);
  routeLine.setLatLngs(latlngs);
  hitLine.setLatLngs(latlngs);
}

function markerIcon(i) {
  const e = effectivePoint(mission, mission.points[i]);
  const cls = 'wp ' + e.action + (i === selected ? ' sel' : '');
  return L.divIcon({
    className: 'wp-icon',
    html: `<div class="${cls}">${i + 1}</div>`,
    iconSize: [28, 28],
    iconAnchor: [14, 14]
  });
}

function renderMap() {
  markers.forEach(m => m.remove());
  markers = mission.points.map((p, i) => {
    const mk = L.marker([p.lat, p.lng], {
      icon: markerIcon(i),
      draggable: true,
      zIndexOffset: i === selected ? 1000 : 0
    }).addTo(map);
    if (p.name) mk.bindTooltip(p.name, { direction: 'top', offset: [0, -14] });

    mk.on('click', (ev) => { L.DomEvent.stopPropagation(ev); select(i); });
    // Во время перетаскивания двигаем только линию
    mk.on('drag', () => {
      const ll = mk.getLatLng();
      p.lat = ll.lat; p.lng = ll.lng;
      updateLines();
    });
    mk.on('dragend', () => { selected = i; changed(); });
    return mk;
  });
  updateLines();
}

/* ---------- Итоги ---------- */
function formatTime(sec) {
  const m = Math.floor(sec / 60), s = Math.round(sec % 60);
  return m + ':' + String(s).padStart(2, '0');
}

function formatDist(m) {
  return m >= 1000 ? (m / 1000).toFixed(2) + ' км' : Math.round(m) + ' м';
}

function renderStats() {
  const s = routeStats(mission);
  $('stats').innerHTML = `
    <div><b>${s.count}</b><span>точек</span></div>
    <div><b>${formatDist(s.distance)}</b><span>маршрут</span></div>
    <div><b>≈ ${formatTime(s.time)}</b><span>время, мин</span></div>
    <div><b>${s.photos}</b><span>фото</span></div>`;

  const warn = [];
  if (s.maxHeight > EU_MAX_HEIGHT) {
    warn.push(`Высота до ${s.maxHeight} м — выше ${EU_MAX_HEIGHT} м (предел категории Open).`);
  }
  if (s.count > 0 && s.count < 2) warn.push('Для миссии нужно минимум 2 точки.');
  if (s.time > 20 * 60) warn.push('Миссия дольше 20 минут — может не хватить одного аккумулятора.');
  $('warnings').innerHTML = warn.map(w => `<div class="warning">${w}</div>`).join('');
  if (s.count > 0) {
    $('warnings').insertAdjacentHTML('beforeend',
      '<p class="hint">Время примерное, без взлёта, подлёта к первой точке и возврата.</p>');
  }
}

/* ---------- Список точек ---------- */
function pointSummary(i) {
  const p = mission.points[i];
  const e = effectivePoint(mission, p);
  // Жирным выделяем значения, изменённые у этой точки
  const v = (key, text) => (p[key] !== null && p[key] !== undefined) ? `<b>${text}</b>` : text;
  return (p.name ? `<span class="pname">${xmlEscape(p.name)}</span> ` : '') + [
    v('height', e.height + ' м'),
    v('speed', e.speed + ' м/с'),
    v('gimbal', e.gimbal + '°'),
    v('action', ACTION_NAMES[e.action])
  ].join(' · ');
}

function renderList() {
  const ol = $('point-list');
  if (!mission.points.length) {
    ol.innerHTML = '<li class="empty">Точек пока нет — кликните по карте.</li>';
    return;
  }
  ol.innerHTML = mission.points.map((p, i) => `
    <li data-i="${i}" class="${i === selected ? 'sel' : ''}">
      <span class="num">${i + 1}</span>
      <span class="info">${pointSummary(i)}</span>
      <button class="btn small" data-act="up" title="Выше" ${i === 0 ? 'disabled' : ''}>↑</button>
      <button class="btn small" data-act="down" title="Ниже" ${i === mission.points.length - 1 ? 'disabled' : ''}>↓</button>
      <button class="btn small danger" data-act="del" title="Удалить">✕</button>
    </li>`).join('');
}

$('point-list').addEventListener('click', (ev) => {
  const li = ev.target.closest('li[data-i]');
  if (!li) return;
  const i = +li.dataset.i;
  const act = ev.target.dataset.act;
  if (act === 'up' && i > 0) movePoint(i, i - 1);
  else if (act === 'down' && i < mission.points.length - 1) movePoint(i, i + 1);
  else if (act === 'del') deletePoint(i);
  else { select(i); map.panTo([mission.points[i].lat, mission.points[i].lng]); }
});

function movePoint(from, to) {
  const [p] = mission.points.splice(from, 1);
  mission.points.splice(to, 0, p);
  selected = to;
  changed();
}

function deletePoint(i) {
  mission.points.splice(i, 1);
  if (selected === i) selected = -1;
  else if (selected > i) selected--;
  changed();
}

$('btn-clear').addEventListener('click', () => {
  if (!mission.points.length) return;
  if (!confirm('Удалить все точки этой миссии?')) return;
  mission.points = [];
  selected = -1;
  changed();
});

function select(i) {
  selected = i;
  renderMap();
  renderList();
  renderEditor();
}

/* ---------- Редактор выбранной точки ---------- */
// Числовые поля точки: ключ, подпись, шаг
const NUM_FIELDS = [
  ['height', 'Высота, м', 1],
  ['speed', 'Скорость, м/с', 0.5],
  ['gimbal', 'Наклон камеры, °', 1],
  ['heading', 'Угол направления, °', 1],
  ['hoverTime', 'Зависание, с', 1]
];

function renderEditor() {
  const box = $('editor-box');
  if (selected < 0 || selected >= mission.points.length) { box.hidden = true; return; }
  box.hidden = false;

  const p = mission.points[selected];
  const d = mission.defaults;
  $('editor-title').textContent = 'Точка ' + (selected + 1);

  const numInput = ([key, label, step]) => {
    const val = (p[key] === null || p[key] === undefined) ? '' : p[key];
    return `<label class="field">${label}
      <input data-key="${key}" type="number" step="${step}" inputmode="decimal"
             value="${val}" placeholder="${d[key]}" class="${val === '' ? '' : 'override'}"></label>`;
  };
  const sel = (key, label, options) => {
    const opts = Object.entries(options).map(([v, t]) =>
      `<option value="${v}" ${p[key] === v ? 'selected' : ''}>${t}</option>`).join('');
    return `<label class="field">${label}
      <select data-key="${key}">
        <option value="" ${p[key] == null ? 'selected' : ''}>как в миссии (${options[d[key]]})</option>
        ${opts}
      </select></label>`;
  };

  // Координаты в системе миссии: UTM (Rechtswert/Hochwert) или WGS84
  const utm = isUtm(mission.crs);
  const c = fromLatLng(p.lat, p.lng, mission.crs);
  const coordInputs = utm
    ? `<label class="field">Rechtswert (E), м <input data-key="E" type="number" step="0.001" value="${c.e.toFixed(3)}"></label>
       <label class="field">Hochwert (N), м <input data-key="N" type="number" step="0.001" value="${c.n.toFixed(3)}"></label>`
    : `<label class="field">Долгота <input data-key="E" type="number" step="0.0000001" value="${c.e.toFixed(8)}"></label>
       <label class="field">Широта <input data-key="N" type="number" step="0.0000001" value="${c.n.toFixed(8)}"></label>`;

  $('editor').innerHTML =
    `<label class="field">Имя <input data-key="name" type="text" value="${xmlEscape(p.name || '')}"></label>
     <label class="field">Высота точки (NHN), м <input data-key="elev" type="number" step="0.001" inputmode="decimal"
       value="${p.elev === null || p.elev === undefined ? '' : p.elev}" placeholder="—"></label>` +
    numInput(NUM_FIELDS[0]) + numInput(NUM_FIELDS[1]) + numInput(NUM_FIELDS[2]) +
    sel('action', 'Действие', ACTION_NAMES) +
    sel('headingMode', 'Направление', { auto: 'по маршруту', fixed: 'задать угол' }) +
    numInput(NUM_FIELDS[3]) + numInput(NUM_FIELDS[4]) + '<span></span>' +
    coordInputs +
    (p.ground !== null && p.ground !== undefined
      ? `<p class="hint field wide">Рельеф по модели: ${p.ground} м NHN (при последнем пересчёте).</p>` : '');
}

// Изменение поля в редакторе
$('editor').addEventListener('change', (ev) => {
  const key = ev.target.dataset.key;
  if (!key) return;
  const p = mission.points[selected];
  const raw = ev.target.value.trim();

  if (key === 'E' || key === 'N') {
    // Берём оба поля и пересчитываем в широту/долготу
    const e = parseNum($('editor').querySelector('[data-key="E"]').value);
    const n = parseNum($('editor').querySelector('[data-key="N"]').value);
    if (isFinite(e) && isFinite(n)) {
      const ll = toLatLng(e, n, mission.crs);
      if (Math.abs(ll.lat) <= 85 && Math.abs(ll.lng) <= 180) { p.lat = ll.lat; p.lng = ll.lng; }
    }
  } else if (key === 'name') {
    p.name = raw;
  } else if (key === 'elev') {
    const v = parseNum(raw);
    p.elev = isFinite(v) ? v : null;
  } else if (key === 'action' || key === 'headingMode') {
    p[key] = raw === '' ? null : raw;
  } else {
    const v = parseFloat(raw.replace(',', '.'));
    p[key] = (raw === '' || !isFinite(v)) ? null : clamp(v, LIMITS[key]);
  }
  changed();
});

/* ---------- Значения по умолчанию ---------- */
const DEF_NUM = ['height', 'speed', 'gimbal', 'heading', 'hoverTime'];
const DEF_SEL = ['headingMode', 'action'];

function renderDefaults() {
  DEF_NUM.concat(DEF_SEL).forEach(k => { $('def-' + k).value = mission.defaults[k]; });
  $('def-pathMode').value = mission.pathMode;
  $('def-finishAction').value = mission.finishAction;
  $('def-rcLostAction').value = mission.rcLostAction;
}

DEF_NUM.forEach(k => $('def-' + k).addEventListener('change', (ev) => {
  const v = parseFloat(ev.target.value.replace(',', '.'));
  if (isFinite(v)) mission.defaults[k] = clamp(v, LIMITS[k]);
  ev.target.value = mission.defaults[k];
  changed();
}));
DEF_SEL.forEach(k => $('def-' + k).addEventListener('change', (ev) => {
  mission.defaults[k] = ev.target.value;
  changed();
}));
$('def-pathMode').addEventListener('change', (ev) => { mission.pathMode = ev.target.value; changed(); });
$('def-finishAction').addEventListener('change', (ev) => { mission.finishAction = ev.target.value; changed(); });
$('def-rcLostAction').addEventListener('change', (ev) => { mission.rcLostAction = ev.target.value; changed(); });

/* ---------- Миссии (список, создание, удаление) ---------- */
// Список проектов (без пустого), по алфавиту
function projectNames() {
  return [...new Set(missions.map(m => m.project).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

// Выпадающий список миссий, сгруппированный по проектам
function renderMissionSelect() {
  const opt = m => `<option value="${m.id}" ${m.id === mission.id ? 'selected' : ''}>${xmlEscape(m.name)}</option>`;
  const groups = projectNames().map(pr =>
    `<optgroup label="${xmlEscape(pr)}">${missions.filter(m => m.project === pr).map(opt).join('')}</optgroup>`);
  const loose = missions.filter(m => !m.project);
  if (loose.length) groups.push(`<optgroup label="Без проекта">${loose.map(opt).join('')}</optgroup>`);
  $('mission-select').innerHTML = groups.join('');
  $('project-list').innerHTML = projectNames().map(p => `<option value="${xmlEscape(p)}">`).join('');
  $('mission-name').value = mission.name;
  $('mission-project').value = mission.project;
  $('mission-crs').value = mission.crs;
}

$('mission-project').addEventListener('change', (ev) => {
  mission.project = ev.target.value.trim();
  save();
  renderMissionSelect();
});

// Списки систем координат (в миссии и в окне импорта)
function fillCrsSelect(el) {
  el.innerHTML = Object.entries(CRS).map(([k, c]) => `<option value="${k}">${c.name}</option>`).join('');
}
fillCrsSelect($('mission-crs'));
fillCrsSelect($('imp-crs'));

$('mission-crs').addEventListener('change', (ev) => {
  mission.crs = ev.target.value;
  changed();
});

function openMission(m, fit) {
  mission = m;
  selected = -1;
  Storage.setCurrentId(m.id);
  renderMissionSelect();
  renderDefaults();
  renderSurveyInputs();
  renderTerrainInputs();
  renderDgmInfo();
  renderAll();
  if (fit && m.points.length) {
    map.fitBounds(L.latLngBounds(m.points.map(p => [p.lat, p.lng])), { padding: [40, 40], maxZoom: 18 });
  }
}

$('mission-select').addEventListener('change', (ev) => {
  const m = missions.find(x => x.id === ev.target.value);
  if (m) openMission(m, true);
});

$('mission-name').addEventListener('input', (ev) => {
  mission.name = ev.target.value;
  save();
  const opt = $('mission-select').selectedOptions[0];
  if (opt) opt.textContent = mission.name;
});

$('btn-new').addEventListener('click', () => {
  const m = newMission('Миссия ' + (missions.length + 1));
  m.project = mission.project;   // новая миссия — в том же проекте
  missions.push(m);
  save();
  openMission(m, false);
  $('mission-name').select();
});

$('btn-delete-mission').addEventListener('click', () => {
  if (!confirm(`Удалить миссию «${mission.name}»?`)) return;
  missions = missions.filter(m => m.id !== mission.id);
  if (!missions.length) missions.push(newMission());
  save();
  openMission(missions[0], true);
});

/* ---------- Сохранение и общая перерисовка ---------- */
function save() {
  mission.updated = Date.now();
  Storage.saveAll(missions);
}

function renderAll() {
  renderMap();
  renderList();
  renderEditor();
  renderStats();
  renderSurvey();
  renderHome();
  // После любых изменений старая проверка рельефа уже не верна
  showTerrainResult(null);
}

/* ---------- Фотограмметрия: полигон и сетка ---------- */
let drawMode = false;
let currentGrid = null;    // последняя рассчитанная сетка
let vertexMarkers = [];

const polyLayer = L.polygon([], { color: '#ff8c00', weight: 2, fillOpacity: 0.12, interactive: false }).addTo(map);
const gridLayer = L.layerGroup().addTo(map);

function addVertex(latlng) {
  mission.survey.polygon.push([latlng.lat, latlng.lng]);
  changed();
}

function setDrawMode(on) {
  drawMode = on;
  $('btn-draw').textContent = on ? 'Готово' : 'Рисовать участок';
  $('btn-draw').classList.toggle('primary', on);
  map.getContainer().style.cursor = on ? 'crosshair' : '';
  renderSurvey();
}

$('btn-draw').addEventListener('click', () => {
  setDrawMode(!drawMode);
  if (drawMode) $('survey-box').open = true;
});
$('btn-undo-vertex').addEventListener('click', () => {
  mission.survey.polygon.pop();
  changed();
});
$('btn-clear-poly').addEventListener('click', () => {
  if (!mission.survey.polygon.length || !confirm('Удалить участок?')) return;
  mission.survey.polygon = [];
  changed();
});

// Только карта участка и сетки (быстро — вызывается и при перетаскивании вершин)
function drawSurveyLayers() {
  const s = mission.survey;
  polyLayer.setLatLngs(s.polygon);
  gridLayer.clearLayers();
  currentGrid = buildGrid(s, mission.crs);
  if (!currentGrid) return;
  currentGrid.lines.forEach(l =>
    L.polyline(l, { color: '#00c2ff', weight: 1.5, dashArray: '5 5', interactive: false }).addTo(gridLayer));
  // Переходы между галсами
  for (let i = 0; i < currentGrid.lines.length - 1; i++) {
    L.polyline([currentGrid.lines[i][1], currentGrid.lines[i + 1][0]],
      { color: '#00c2ff', weight: 1, opacity: 0.6, interactive: false }).addTo(gridLayer);
  }
  currentGrid.photos.forEach(ph =>
    L.circleMarker([ph.lat, ph.lng], { radius: 2.5, color: '#fff', weight: 1, fillColor: '#00c2ff',
      fillOpacity: 1, interactive: false }).addTo(gridLayer));
}

function renderSurvey() {
  const s = mission.survey;
  drawSurveyLayers();

  // Вершины полигона — видны и перетаскиваются в режиме рисования
  vertexMarkers.forEach(m => m.remove());
  vertexMarkers = !drawMode ? [] : s.polygon.map((v, i) => {
    const mk = L.marker(v, {
      draggable: true,
      icon: L.divIcon({ className: 'wp-icon', html: '<div class="vertex"></div>', iconSize: [14, 14], iconAnchor: [7, 7] })
    }).addTo(map);
    mk.on('click', (ev) => L.DomEvent.stopPropagation(ev));
    mk.on('drag', () => { const ll = mk.getLatLng(); s.polygon[i] = [ll.lat, ll.lng]; drawSurveyLayers(); });
    mk.on('dragend', () => changed());
    return mk;
  });

  $('draw-hint').hidden = s.polygon.length >= 3 && !drawMode;
  renderSurveyResult();
}

function renderSurveyResult() {
  const g = currentGrid;
  const box = $('survey-result');
  $('btn-make-grid').disabled = !g || !g.photos.length;
  $('sv-gsd').value = (gsdAt(mission.survey.height) * 100).toFixed(2);
  if (!g) {
    box.innerHTML = mission.survey.polygon.length
      ? `<p class="hint">Вершин: ${mission.survey.polygon.length}. Нужно минимум 3.</p>` : '';
    return;
  }

  // Время и длину считаем так же, как для обычной миссии
  const tmp = newMission();
  tmp.points = gridToPoints(g, mission.survey);
  const st = routeStats(tmp);
  const i = g.info;
  const area = i.area >= 10000 ? (i.area / 10000).toFixed(2) + ' га' : Math.round(i.area) + ' м²';

  let html = `<div class="stats" style="margin-top:10px">
      <div><b>${(i.gsd * 100).toFixed(2)}</b><span>GSD, см/пикс</span></div>
      <div><b>${i.photos}</b><span>снимков</span></div>
      <div><b>${i.lines}</b><span>галсов</span></div>
      <div><b>≈ ${formatTime(st.time)}</b><span>время, мин</span></div>
    </div>
    <p class="hint">Площадь ${area} · маршрут ${formatDist(st.distance)} ·
      снимок на земле ${i.footAcross.toFixed(0)} × ${i.footAlong.toFixed(0)} м ·
      между галсами ${i.lineSpacing.toFixed(1)} м · между снимками ${i.photoSpacing.toFixed(1)} м</p>`;

  const warn = [];
  if (mission.survey.height > EU_MAX_HEIGHT) warn.push(`Высота больше ${EU_MAX_HEIGHT} м (предел категории Open).`);
  if (i.photos > DJI_FLY_POINTS_HINT) {
    warn.push(`${i.photos} точек — больше ${DJI_FLY_POINTS_HINT}. DJI Fly может не загрузить такую миссию. ` +
      'Уменьшите перекрытие, поднимите высоту или разделите участок.');
  }
  if (st.time > 20 * 60) warn.push('Дольше 20 минут — может не хватить одного аккумулятора.');
  html += warn.map(w => `<div class="warning">${w}</div>`).join('');
  box.innerHTML = html;
}

// Поля параметров съёмки
const SV_LIMITS = {
  height: LIMITS.height,
  overlapFront: { min: 10, max: 95 },
  overlapSide: { min: 10, max: 95 },
  angle: { min: 0, max: 359 },
  margin: { min: 0, max: 200 },
  speed: LIMITS.speed
};

function renderSurveyInputs() {
  Object.keys(SV_LIMITS).forEach(k => { $('sv-' + k).value = mission.survey[k]; });
}

Object.keys(SV_LIMITS).forEach(k => $('sv-' + k).addEventListener('change', (ev) => {
  const v = parseNum(ev.target.value);
  if (isFinite(v)) mission.survey[k] = clamp(v, SV_LIMITS[k]);
  ev.target.value = mission.survey[k];
  changed();
}));

// Ввод GSD → пересчёт высоты
$('sv-gsd').addEventListener('change', (ev) => {
  const v = parseNum(ev.target.value);
  if (isFinite(v) && v > 0) {
    mission.survey.height = clamp(Math.round(heightForGsd(v / 100) * 10) / 10, LIMITS.height);
  }
  renderSurveyInputs();
  changed();
});

$('btn-auto-angle').addEventListener('click', () => {
  mission.survey.angle = longestEdgeAngle(mission.survey.polygon, mission.crs);
  renderSurveyInputs();
  changed();
});

$('btn-make-grid').addEventListener('click', () => {
  if (!currentGrid) return;
  if (mission.points.length && !confirm('Заменить текущие точки миссии точками сетки?')) return;
  mission.points = gridToPoints(currentGrid, mission.survey);
  mission.terrain.agl = mission.survey.height;   // для учёта рельефа — та же высота над землёй
  renderTerrainInputs();
  selected = -1;
  setDrawMode(false);
  changed();
});

/* ---------- Учёт рельефа ---------- */
let homeMode = false;      // режим «указать точку взлёта»
let homeMarker = null;
let warnMarker = null;     // место наименьшего запаса над рельефом
let terrainBusy = false;

function setHomeMode(on) {
  homeMode = on;
  $('btn-home').classList.toggle('primary', on);
  $('btn-home').textContent = on ? 'Кликните по карте…' : 'Указать точку взлёта';
  map.getContainer().style.cursor = on ? 'crosshair' : '';
}

$('btn-home').addEventListener('click', () => setHomeMode(!homeMode));

function setHome(latlng) {
  mission.terrain.home = [latlng.lat, latlng.lng];
  setHomeMode(false);
  changed();
}

function renderHome() {
  if (homeMarker) { homeMarker.remove(); homeMarker = null; }
  const h = mission.terrain.home;
  $('home-info').textContent = h ? '' : 'не указана';
  if (!h) return;
  homeMarker = L.marker(h, {
    draggable: true, zIndexOffset: 2000,
    icon: L.divIcon({ className: 'wp-icon', html: '<div class="home">H</div>', iconSize: [28, 28], iconAnchor: [14, 14] })
  }).addTo(map).bindTooltip('Точка взлёта');
  homeMarker.on('click', (ev) => L.DomEvent.stopPropagation(ev));
  homeMarker.on('dragend', () => {
    const ll = homeMarker.getLatLng();
    mission.terrain.home = [ll.lat, ll.lng];
    changed();
  });
}

function renderTerrainInputs() {
  const t = mission.terrain;
  $('tr-source').value = t.source;
  $('tr-agl').value = t.agl;
  $('tr-homeElev').value = (t.homeElev === null || t.homeElev === undefined) ? '' : t.homeElev;
}

$('tr-source').addEventListener('change', (ev) => { mission.terrain.source = ev.target.value; changed(); });
$('tr-agl').addEventListener('change', (ev) => {
  const v = parseNum(ev.target.value);
  if (isFinite(v)) mission.terrain.agl = clamp(v, LIMITS.height);
  ev.target.value = mission.terrain.agl;
  changed();
});
$('tr-homeElev').addEventListener('change', (ev) => {
  const v = parseNum(ev.target.value);
  mission.terrain.homeElev = isFinite(v) ? v : null;
  changed();
});

// Загрузка своего DGM (можно несколько файлов-тайлов сразу)
$('btn-dgm').addEventListener('click', () => $('file-dgm').click());
$('file-dgm').addEventListener('change', async (ev) => {
  const files = [...ev.target.files];
  ev.target.value = '';
  for (const f of files) {
    $('dgm-info').textContent = 'Читаю ' + f.name + '…';
    try {
      const g = parseXyzGrid(await f.text(), mission.crs, f.name);
      localGrids.push(g);
    } catch (e) {
      alert(f.name + ': ' + e.message);
    }
  }
  mission.terrain.source = 'local';
  renderTerrainInputs();
  renderDgmInfo();
  changed();
});

function renderDgmInfo() {
  $('dgm-info').innerHTML = localGrids.length
    ? 'Загружено DGM: ' + localGrids.map(g =>
        `${xmlEscape(g.name)} (шаг ${g.step} м, ${(g.nx * g.step / 1000).toFixed(1)}×${(g.ny * g.step / 1000).toFixed(1)} км)`).join(', ') +
      '. Хранится до перезагрузки страницы.'
    : 'Свой DGM: файл XYZ (Rechtswert Hochwert Höhe) в системе координат миссии, например DGM1 от LGL.';
}

// Показать результат проверки
function showTerrainResult(r, note) {
  if (warnMarker) { warnMarker.remove(); warnMarker = null; }
  const box = $('terrain-result');
  if (!r) { box.innerHTML = note ? `<p class="hint">${note}</p>` : ''; return; }
  if (!r.samples) { box.innerHTML = '<div class="warning">Для маршрута нет данных рельефа (точки вне DGM?).</div>'; return; }

  let html = `<p class="hint">${note ? note + ' ' : ''}Рельеф в точке взлёта: ${r.home.toFixed(1)} м NHN.
    Проверено ${r.samples} мест вдоль маршрута.</p>
    <div class="stats" style="grid-template-columns:1fr 1fr">
      <div><b>${r.minClear.toFixed(0)} м</b><span>мин. запас над рельефом</span></div>
      <div><b>${r.maxAgl.toFixed(0)} м</b><span>макс. высота над землёй</span></div>
    </div>`;
  if (r.minClear < 0) html += '<div class="warning"><b>Маршрут проходит НИЖЕ рельефа!</b> Поднимите высоту.</div>';
  else if (r.minClear < 20) html += '<div class="warning">Запас над рельефом меньше 20 м — опасно у деревьев и зданий.</div>';
  if (r.maxAgl > EU_MAX_HEIGHT) html += `<div class="warning">Над землёй больше ${EU_MAX_HEIGHT} м (предел категории Open).</div>`;
  if (r.missing) html += `<div class="warning">Без данных рельефа: ${r.missing} мест (вне DGM).</div>`;
  box.innerHTML = html;

  if (r.minAt) {
    warnMarker = L.circleMarker(r.minAt, { radius: 9, color: '#ff3b30', weight: 3, fill: false, interactive: false })
      .addTo(map).bindTooltip('Мин. запас ' + r.minClear.toFixed(0) + ' м', { permanent: true, direction: 'right' });
  }
}

async function runTerrain(apply) {
  if (terrainBusy) return;
  if (!mission.terrain.home) { alert('Сначала укажите точку взлёта (H).'); return; }
  if (mission.terrain.source === 'local' && !localGrids.length) { alert('Сначала загрузите свой DGM.'); return; }
  if (apply && !confirm(`Высоты всех точек будут пересчитаны: ${mission.terrain.agl} м над землёй. Продолжить?`)) return;
  terrainBusy = true;
  $('terrain-result').innerHTML = '<p class="hint">Считаю…</p>';
  try {
    let note = '';
    if (apply) {
      const missing = await applyTerrain(mission);
      note = 'Высоты пересчитаны.' + (missing ? ` Без данных рельефа: ${missing} точек (оставлены как были).` : '');
      changed();
    }
    showTerrainResult(await checkTerrain(mission), note);
  } catch (e) {
    showTerrainResult(null, 'Ошибка: ' + e.message);
  } finally {
    terrainBusy = false;
  }
}

$('btn-apply-terrain').addEventListener('click', () => runTerrain(true));
$('btn-check-terrain').addEventListener('click', () => runTerrain(false));

// Вызывается после любого изменения миссии
function changed() {
  save();
  renderAll();
}

/* ---------- Файлы ---------- */
function safeFileName(name) {
  return (name || 'mission').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'mission';
}

function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

$('btn-kmz').addEventListener('click', async () => {
  if (mission.points.length < 2) { alert('Для экспорта нужно минимум 2 точки.'); return; }
  const blob = await buildKmz(mission);
  downloadBlob(blob, safeFileName(mission.name) + '.kmz');
});

$('btn-save-json').addEventListener('click', () => {
  const data = { app: 'SOLT Waypoints', version: 1, mission: mission };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  downloadBlob(blob, safeFileName(mission.name) + '.json');
});

$('btn-save-project').addEventListener('click', () => {
  if (!mission.project) { alert('У миссии не указан проект.'); return; }
  const list = missions.filter(m => m.project === mission.project);
  const data = { app: 'SOLT Waypoints', version: 1, project: mission.project, missions: list };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  downloadBlob(blob, safeFileName(mission.project) + '_projekt.json');
});

$('btn-open-json').addEventListener('click', () => $('file-json').click());

$('file-json').addEventListener('change', async (ev) => {
  const file = ev.target.files[0];
  ev.target.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    // Файл проекта содержит список missions, файл миссии — одну mission
    const list = Array.isArray(data.missions) ? data.missions : [data.mission || data];
    const added = list.map(raw => {
      const m = normalizeMission(raw);
      // Если миссия с таким id уже есть — сохраняем как копию
      if (missions.some(x => x.id === m.id)) m.id = makeId();
      missions.push(m);
      return m;
    });
    save();
    openMission(added[0], true);
    if (added.length > 1) alert('Загружено миссий: ' + added.length);
  } catch (e) {
    alert('Не удалось прочитать файл проекта: ' + e.message);
  }
});

/* ---------- Экспорт CSV ---------- */
$('btn-export-csv').addEventListener('click', () => {
  if (!mission.points.length) { alert('В миссии нет точек.'); return; }
  const csv = missionToCsv(mission, mission.crs);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const suffix = '_' + mission.crs.replace(':', '');
  downloadBlob(blob, safeFileName(mission.name) + suffix + '.csv');
});

/* ---------- Импорт CSV/TXT ---------- */
let importResult = null;   // результат разбора для кнопки «Добавить»

$('imp-format').innerHTML = Object.entries(CSV_FORMATS)
  .map(([k, f]) => `<option value="${k}">${f.label}</option>`).join('');

$('btn-import-csv').addEventListener('click', () => {
  $('imp-crs').value = mission.crs;
  $('import').hidden = false;
  updateImportPreview();
});

$('imp-choose').addEventListener('click', () => $('imp-file').click());
$('imp-file').addEventListener('change', async (ev) => {
  const file = ev.target.files[0];
  ev.target.value = '';
  if (!file) return;
  $('imp-filename').textContent = file.name;
  $('imp-text').value = await file.text();
  updateImportPreview();
});

['imp-text', 'imp-crs', 'imp-format', 'imp-hmode', 'imp-h0', 'imp-offset'].forEach(id =>
  $(id).addEventListener('input', updateImportPreview));

// Высота полёта для импортированной точки (null = как в миссии)
function importHeight(h) {
  const mode = $('imp-hmode').value;
  if (h === null || mode === 'ignore') return null;
  if (mode === 'relative') return clamp(h, LIMITS.height);
  const h0 = parseNum($('imp-h0').value);
  const off = parseNum($('imp-offset').value);
  if (!isFinite(h0) || !isFinite(off)) return null;
  return clamp(Math.round((h - h0 + off) * 10) / 10, LIMITS.height);
}

function updateImportPreview() {
  const abs = $('imp-hmode').value === 'absolute';
  document.querySelectorAll('.imp-abs').forEach(el => { el.style.display = abs ? '' : 'none'; });

  const text = $('imp-text').value;
  const box = $('imp-preview');
  importResult = null;
  $('imp-ok').disabled = true;
  if (!text.trim()) { box.innerHTML = ''; return; }

  const crs = $('imp-crs').value;
  const r = parsePointsText(text, crs, $('imp-format').value);
  importResult = r;

  const delimName = { ';': 'точка с запятой', '\t': 'табуляция', ',': 'запятая', ' ': 'пробел' }[r.delimiter];
  const utm = isUtm(crs);
  const digits = utm ? 3 : 8;
  let html = `<p class="hint">Найдено точек: <b>${r.rows.length}</b>. Разделитель: ${delimName}.` +
    (r.skipped ? ` Пропущено строк без координат (заголовок и т.п.): ${r.skipped}.` : '') + '</p>';
  if (r.swapped) html += '<div class="warning">Rechtswert и Hochwert были перепутаны в файле — поменял местами.</div>';
  if (abs && !isFinite(parseNum($('imp-h0').value))) {
    html += '<div class="warning">Укажите высоту точки взлёта, иначе будет высота миссии.</div>';
  }
  html += r.errors.slice(0, 5).map(e => `<div class="error">${e}</div>`).join('');
  if (r.errors.length > 5) html += `<div class="error">… и ещё ошибок: ${r.errors.length - 5}</div>`;

  if (r.rows.length) {
    const fmtH = (v, d) => v === null ? '—' : v.toFixed(d);
    html += `<div class="preview"><table>
      <tr><th>Имя</th><th>${utm ? 'Rechtswert' : 'Долгота'}</th><th>${utm ? 'Hochwert' : 'Широта'}</th>
          <th>H файл</th><th>H полёта</th></tr>` +
      r.rows.slice(0, 200).map(row => `<tr>
        <td>${xmlEscape(row.name || '—')}</td><td>${row.e.toFixed(digits)}</td><td>${row.n.toFixed(digits)}</td>
        <td>${fmtH(row.h, 3)}</td><td>${fmtH(importHeight(row.h) ?? mission.defaults.height, 1)}</td></tr>`).join('') +
      '</table></div>';
    $('imp-ok').disabled = false;
  }
  box.innerHTML = html;
}

$('imp-ok').addEventListener('click', () => {
  if (!importResult || !importResult.rows.length) return;
  const pts = importResult.rows.map(r => {
    const p = newPoint(r.lat, r.lng);
    p.name = r.name;
    p.elev = r.h;
    p.height = importHeight(r.h);
    return p;
  });
  if ($('imp-mode').value === 'replace') mission.points = pts;
  else mission.points = mission.points.concat(pts);
  // Система координат миссии = система файла
  mission.crs = $('imp-crs').value;
  selected = -1;
  $('import').hidden = true;
  renderMissionSelect();
  changed();
  map.fitBounds(L.latLngBounds(mission.points.map(p => [p.lat, p.lng])), { padding: [40, 40], maxZoom: 18 });
});

/* ---------- Окна (инструкция, импорт) ---------- */
$('btn-help').addEventListener('click', () => { $('help').hidden = false; });
document.querySelectorAll('.modal').forEach(modal => modal.addEventListener('click', (ev) => {
  if (ev.target === modal || ev.target.hasAttribute('data-close')) modal.hidden = true;
}));

/* ---------- Запуск ---------- */
if (!missions.length) missions.push(newMission());
const startMission = missions.find(m => m.id === Storage.getCurrentId()) || missions[0];
openMission(startMission, true);
