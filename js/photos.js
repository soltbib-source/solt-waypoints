/* =====================================================================
   photos.js — исправление высот снимков DJI для 3Dsurvey

   Проблема: Mini 5 Pro (без RTK) пишет в снимок неверную абсолютную высоту
   (AbsoluteAltitude). На полёте «Park» 02.12.2026: записано 405 м, а земля там
   около 459 м NHN — камеры в 3Dsurvey оказались под землёй.
   Высота над точкой взлёта (RelativeAltitude, барометр) при этом точная (±1–2 м).

   Решение: высота снимка = высота точки взлёта (NHN) + RelativeAltitude.
   Снимки не изменяются — программа читает из них данные и делает CSV
   с позициями камер для импорта в 3Dsurvey.
   Файлы читаются только в браузере, никуда не отправляются.
   ===================================================================== */
'use strict';

const PHOTO_META_BYTES = 512 * 1024;   // XMP DJI лежит в начале файла — читаем только начало

// Прочитать данные DJI из одного JPG (File) → объект или null, если данных нет
async function readDjiPhoto(file) {
  const buf = await file.slice(0, PHOTO_META_BYTES).arrayBuffer();
  // latin1: каждый байт → один символ, XMP — обычный текст
  const text = new TextDecoder('latin1').decode(buf);
  const xmp = (text.match(/<x:xmpmeta[\s\S]*?<\/x:xmpmeta>/) || [''])[0];
  if (!xmp) return null;
  // Значение поля drone-dji: в виде атрибута name="..." или тега <name>...</name>
  const get = (name) => {
    const m = xmp.match(new RegExp('drone-dji:' + name + '="([^"]*)"')) ||
              xmp.match(new RegExp('<drone-dji:' + name + '>([^<]*)<'));
    return m ? parseFloat(m[1]) : NaN;
  };
  const lat = get('GpsLatitude');
  const lng = isFinite(get('GpsLongitude')) ? get('GpsLongitude') : get('GpsLongtitude'); // старые DJI — с опечаткой
  const rel = get('RelativeAltitude');
  if (!isFinite(lat) || !isFinite(lng) || !isFinite(rel)) return null;
  const date = (xmp.match(/xmp:CreateDate="([^"]*)"/) || [])[1] || '';
  return {
    name: file.name,
    lat: lat, lng: lng,
    rel: rel,                          // м над точкой взлёта
    abs: get('AbsoluteAltitude'),      // м, как записал дрон (неточно)
    pitch: get('GimbalPitchDegree'),
    yaw: get('GimbalYawDegree'),
    roll: get('GimbalRollDegree'),
    date: date
  };
}

// Прочитать много снимков; onProgress(готово, всего)
async function readDjiPhotos(files, onProgress) {
  const out = [], skipped = [];
  for (let i = 0; i < files.length; i++) {
    let p = null;
    try { p = await readDjiPhoto(files[i]); } catch (e) { p = null; }
    if (p) out.push(p); else skipped.push(files[i].name);
    if (onProgress) onProgress(i + 1, files.length);
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return { photos: out, skipped: skipped };
}

/*
  CSV позиций камер для 3Dsurvey (разделитель «;», десятичная точка).
  crs — система для Rechtswert/Hochwert (UTM); для WGS84 — долгота/широта.
  homeElev — высота точки взлёта, м NHN.
*/
function photosToCsv(photos, crs, homeElev) {
  const utm = isUtm(crs);
  const head = (utm ? 'Bild;Rechtswert;Hochwert' : 'Bild;Laenge;Breite') +
    ';Hoehe_NHN;Hoehe_ueber_Start;Hoehe_DJI_alt;Gimbal_Pitch;Gimbal_Yaw;Gimbal_Roll';
  const lines = photos.map(p => {
    const c = fromLatLng(p.lat, p.lng, crs);
    const d = utm ? 3 : 8;
    return [p.name, csvNum(c.e, d), csvNum(c.n, d), csvNum(homeElev + p.rel, 2), csvNum(p.rel, 2),
      csvNum(p.abs, 2), csvNum(p.pitch, 1), csvNum(p.yaw, 1), csvNum(p.roll, 1)].join(';');
  });
  return [head].concat(lines).join('\r\n') + '\r\n';
}
