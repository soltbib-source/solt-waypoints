/* =====================================================================
   geodesy.js — системы координат (proj4js), импорт и экспорт CSV/TXT
   ===================================================================== */
'use strict';

// Системы координат. ETRS89 и WGS84 для целей дрона считаем совпадающими
// (разница в Германии сейчас около 1 м — это меньше точности GPS дрона).
const CRS = {
  'EPSG:25832': { name: 'ETRS89 / UTM 32N (EPSG:25832)', zone: 32,
    def: '+proj=utm +zone=32 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs' },
  'EPSG:25833': { name: 'ETRS89 / UTM 33N (EPSG:25833)', zone: 33,
    def: '+proj=utm +zone=33 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs' },
  'EPSG:4326':  { name: 'WGS84 (широта / долгота)', zone: null }
};
proj4.defs('EPSG:25832', CRS['EPSG:25832'].def);
proj4.defs('EPSG:25833', CRS['EPSG:25833'].def);

function isUtm(crs) { return CRS[crs] && CRS[crs].zone !== null; }

// Rechtswert/Hochwert (или долгота/широта для WGS84) → {lat, lng}
function toLatLng(e, n, crs) {
  if (!isUtm(crs)) return { lat: n, lng: e };
  const [lng, lat] = proj4(crs, 'EPSG:4326', [e, n]);
  return { lat: lat, lng: lng };
}

// {lat, lng} → {e, n} в выбранной системе
function fromLatLng(lat, lng, crs) {
  if (!isUtm(crs)) return { e: lng, n: lat };
  const [e, n] = proj4('EPSG:4326', crs, [lng, lat]);
  return { e: e, n: n };
}

/* ---------- Разбор CSV/TXT ---------- */

// Порядок столбцов в файле
const CSV_FORMATS = {
  name_e_n_h: { label: 'Имя, Rechtswert, Hochwert, Высота', name: true,  swap: false },
  name_n_e_h: { label: 'Имя, Hochwert, Rechtswert, Высота', name: true,  swap: true },
  e_n_h:      { label: 'Rechtswert, Hochwert, Высота (без имени)', name: false, swap: false },
  n_e_h:      { label: 'Hochwert, Rechtswert, Высота (без имени)', name: false, swap: true }
};

// Число из текста: понимает и «123.45», и «123,45»
function parseNum(s) {
  if (s === undefined) return NaN;
  s = String(s).trim().replace(/^"|"$/g, '');
  if (/^[-+]?\d+,\d+$/.test(s)) s = s.replace(',', '.');
  if (!/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s)) return NaN;
  return Number(s);
}

// Разбить строку по разделителю
function splitLine(line, delim) {
  const parts = delim === ' ' ? line.trim().split(/\s+/) : line.split(delim);
  return parts.map(s => s.trim().replace(/^"|"$/g, ''));
}

// Угадать разделитель: тот, при котором больше всего строк дают ≥3 числа
function detectDelimiter(lines) {
  let best = ';', bestScore = -1;
  for (const d of [';', '\t', ',', ' ']) {
    let score = 0;
    for (const line of lines.slice(0, 50)) {
      const nums = splitLine(line, d).filter(f => isFinite(parseNum(f)));
      if (nums.length >= 2) score++;
    }
    if (score > bestScore) { best = d; bestScore = score; }
  }
  return best;
}

// Убрать номер зоны перед Rechtswert (например 32571234.5 → 571234.5)
function stripZonePrefix(e, crs) {
  if (!isUtm(crs)) return e;
  const z = CRS[crs].zone * 1e6;
  return (e >= z && e < z + 1e6) ? e - z : e;
}

/*
  Разобрать текст файла.
  Возвращает { rows: [{line, name, e, n, h, lat, lng}], errors: [строки], skipped, delimiter, swapped }
*/
function parsePointsText(text, crs, formatKey) {
  const fmt = CSV_FORMATS[formatKey];
  const lines = text.split(/\r?\n/).filter(l => l.trim() && !/^\s*#/.test(l));
  const delim = detectDelimiter(lines);
  const res = { rows: [], errors: [], skipped: 0, delimiter: delim, swapped: false };

  lines.forEach((line, idx) => {
    const f = splitLine(line, delim);
    let name = '', vals = f;
    if (fmt.name) { name = f[0]; vals = f.slice(1); }
    let a = parseNum(vals[0]), b = parseNum(vals[1]);
    const h = parseNum(vals[2]);

    // Строка без координат (например заголовок) — пропускаем
    if (!isFinite(a) || !isFinite(b)) { res.skipped++; return; }

    let e = fmt.swap ? b : a;
    let n = fmt.swap ? a : b;
    e = stripZonePrefix(e, crs);

    res.rows.push({ line: idx + 1, name: name, e: e, n: n, h: isFinite(h) ? h : null });
  });

  // Проверка: в UTM Hochwert (миллионы) должен быть больше Rechtswert.
  // Если почти во всех строках наоборот — столбцы перепутаны, меняем местами.
  if (isUtm(crs) && res.rows.length) {
    const wrong = res.rows.filter(r => stripZonePrefix(r.n, crs) < r.e).length;
    if (wrong > res.rows.length / 2) {
      res.swapped = true;
      res.rows.forEach(r => { const t = r.e; r.e = stripZonePrefix(r.n, crs); r.n = t; });
    }
  }

  // Пересчёт в WGS84 и проверка диапазонов
  res.rows = res.rows.filter(r => {
    if (isUtm(crs) && (r.e < 100000 || r.e > 900000 || r.n < 0 || r.n > 9400000)) {
      res.errors.push(`Строка ${r.line}: координаты не похожи на UTM (${r.e}, ${r.n})`);
      return false;
    }
    const ll = toLatLng(r.e, r.n, crs);
    if (!(Math.abs(ll.lat) <= 85 && Math.abs(ll.lng) <= 180)) {
      res.errors.push(`Строка ${r.line}: координаты вне допустимого диапазона`);
      return false;
    }
    r.lat = ll.lat; r.lng = ll.lng;
    return true;
  });

  return res;
}

/* ---------- Экспорт CSV ---------- */

// Число с точкой и заданным числом знаков, пустое если нет значения
function csvNum(v, digits) {
  return (v === null || v === undefined || !isFinite(v)) ? '' : Number(v).toFixed(digits);
}

// CSV точек миссии в выбранной системе (разделитель «;», десятичная точка)
function missionToCsv(m, crs) {
  const utm = isUtm(crs);
  const head = utm
    ? 'Name;Rechtswert;Hochwert;Hoehe;Flughoehe_rel'
    : 'Name;Laenge;Breite;Hoehe;Flughoehe_rel';
  const lines = m.points.map((p, i) => {
    const e = effectivePoint(m, p);
    const c = fromLatLng(p.lat, p.lng, crs);
    const digits = utm ? 3 : 8;
    const name = (p.name || ('P' + (i + 1))).replace(/;/g, ',');
    return [name, csvNum(c.e, digits), csvNum(c.n, digits), csvNum(p.elev, 3), csvNum(e.height, 1)].join(';');
  });
  return [head].concat(lines).join('\r\n') + '\r\n';
}
