/* =====================================================================
   kmz.js — экспорт миссии в KMZ (формат DJI WPML) для DJI Fly
   Структура сделана по образцу KMZ для DJI Fly (samples/09FB4104-….kmz).
   ВНИМАНИЕ: этот образец из стороннего источника, не из DJI Fly с Mini 5 Pro —
   сверить ещё раз, когда будет KMZ, созданный на пульте RC 2 с Mini 5 Pro.
     wpmz/template.kml   — только настройки миссии (без точек)
     wpmz/waylines.wpml  — маршрут с точками и действиями
   ===================================================================== */
'use strict';

// Тип дрона в файле. В образце стоит 68 (Mini 4 Pro).
// Значение для Mini 5 Pro ещё не подтверждено — проверить по KMZ,
// созданному в DJI Fly именно с подключённым Mini 5 Pro.
const DJI_DRONE_ENUM = 68;
const DJI_DRONE_SUB_ENUM = 0;

// Версия формата — как в образце
const WPML_NS = 'http://www.dji.com/wpmz/1.0.2';

// Экранирование текста для XML
function xmlEscape(s) {
  return String(s).replace(/[<>&'"]/g, c =>
    ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
}

// Число без лишних нулей
function num(v, digits) {
  return String(Number(Number(v).toFixed(digits)));
}

// Направление 0..359 → диапазон DJI -180..180
function djiHeading(deg) {
  deg = ((deg % 360) + 360) % 360;
  return deg > 180 ? deg - 360 : deg;
}

// Азимут от точки a к точке b, градусы 0..360 от севера
function bearing(a, b) {
  const toRad = Math.PI / 180;
  const y = Math.sin((b.lng - a.lng) * toRad) * Math.cos(b.lat * toRad);
  const x = Math.cos(a.lat * toRad) * Math.sin(b.lat * toRad) -
            Math.sin(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.cos((b.lng - a.lng) * toRad);
  return (Math.atan2(y, x) / toRad + 360) % 360;
}

// Общий блок настроек миссии (одинаковый в обоих файлах)
function missionConfigXml(m) {
  return `
    <wpml:missionConfig>
      <wpml:flyToWaylineMode>safely</wpml:flyToWaylineMode>
      <wpml:finishAction>${m.finishAction}</wpml:finishAction>
      <wpml:exitOnRCLost>executeLostAction</wpml:exitOnRCLost>
      <wpml:executeRCLostAction>${m.rcLostAction}</wpml:executeRCLostAction>
      <wpml:globalTransitionalSpeed>${num(m.defaults.speed, 1)}</wpml:globalTransitionalSpeed>
      <wpml:droneInfo>
        <wpml:droneEnumValue>${DJI_DRONE_ENUM}</wpml:droneEnumValue>
        <wpml:droneSubEnumValue>${DJI_DRONE_SUB_ENUM}</wpml:droneSubEnumValue>
      </wpml:droneInfo>
    </wpml:missionConfig>`;
}

/*
  Направление дрона в точке. Как в образце: режим всегда smoothTransition с углом.
  «По маршруту» — угол на следующую точку (у последней — направление с предыдущей),
  waypointHeadingAngleEnable = 0. Заданный угол — waypointHeadingAngleEnable = 1.
*/
function headingXml(pts, i) {
  const e = pts[i];
  const fixed = e.headingMode === 'fixed';
  let angle;
  if (fixed) angle = e.heading;
  else if (i < pts.length - 1) angle = bearing(e, pts[i + 1]);
  else if (i > 0) angle = bearing(pts[i - 1], e);
  else angle = 0;
  return `
        <wpml:waypointHeadingParam>
          <wpml:waypointHeadingMode>smoothTransition</wpml:waypointHeadingMode>
          <wpml:waypointHeadingAngle>${num(djiHeading(angle), 1)}</wpml:waypointHeadingAngle>
          <wpml:waypointPoiPoint>0.000000,0.000000,0.000000</wpml:waypointPoiPoint>
          <wpml:waypointHeadingAngleEnable>${fixed ? 1 : 0}</wpml:waypointHeadingAngleEnable>
          <wpml:waypointHeadingPathMode>followBadArc</wpml:waypointHeadingPathMode>
        </wpml:waypointHeadingParam>`;
}

/*
  Как дрон проходит точку.
  'straight' — прямой отрезок до точки, остановка, поворот, дальше по прямой
               (как геодезические дроны): Stop + useStraightLine = 1 во всех точках.
  'smooth'   — плавная кривая: остановка только для фото и зависания, в остальных пролёт.
*/
function isStopPoint(m, e) {
  return m.pathMode !== 'smooth' || e.action !== 'none';
}

function turnXml(m, e) {
  const stop = isStopPoint(m, e);
  return `
        <wpml:waypointTurnParam>
          <wpml:waypointTurnMode>${stop ? 'toPointAndStopWithContinuityCurvature' : 'toPointAndPassWithContinuityCurvature'}</wpml:waypointTurnMode>
          <wpml:waypointTurnDampingDist>0</wpml:waypointTurnDampingDist>
        </wpml:waypointTurnParam>`;
}

/*
  Действия в точке (по очереди):
    поворот камеры — только если наклон изменился (или первая точка);
    зависание pre  — только если нужно: начало миссии, смена наклона камеры,
                     режим «с остановкой» или действие «зависание»;
    фото           — в режиме «на ходу» снимок делается без остановки;
    зависание post — только в режиме «с остановкой» или если снимки слишком близко
                     (см. photoPlan в mission.js).
  plan — { gimbal, pre, post } для этой точки. counter — сквозная нумерация действий.
  Возвращает '' если действий нет.
*/
function actionGroupXml(e, index, plan, counter) {
  const actions = [];
  const hover = (sec) => `
            <wpml:actionActuatorFunc>hover</wpml:actionActuatorFunc>
            <wpml:actionActuatorFuncParam>
              <wpml:hoverTime>${num(sec, 1)}</wpml:hoverTime>
            </wpml:actionActuatorFuncParam>`;

  if (plan.gimbal) {
    actions.push(`
            <wpml:actionActuatorFunc>gimbalRotate</wpml:actionActuatorFunc>
            <wpml:actionActuatorFuncParam>
              <wpml:gimbalHeadingYawBase>aircraft</wpml:gimbalHeadingYawBase>
              <wpml:gimbalRotateMode>absoluteAngle</wpml:gimbalRotateMode>
              <wpml:gimbalPitchRotateEnable>1</wpml:gimbalPitchRotateEnable>
              <wpml:gimbalPitchRotateAngle>${num(e.gimbal, 1)}</wpml:gimbalPitchRotateAngle>
              <wpml:gimbalRollRotateEnable>0</wpml:gimbalRollRotateEnable>
              <wpml:gimbalRollRotateAngle>0</wpml:gimbalRollRotateAngle>
              <wpml:gimbalYawRotateEnable>0</wpml:gimbalYawRotateEnable>
              <wpml:gimbalYawRotateAngle>0</wpml:gimbalYawRotateAngle>
              <wpml:gimbalRotateTimeEnable>0</wpml:gimbalRotateTimeEnable>
              <wpml:gimbalRotateTime>0</wpml:gimbalRotateTime>
              <wpml:payloadPositionIndex>0</wpml:payloadPositionIndex>
            </wpml:actionActuatorFuncParam>`);
  }

  // В образце нет зависания и фото — эти действия сделаны по спецификации DJI WPML
  if (plan.pre > 0) actions.push(hover(plan.pre));

  if (hasPhoto(e)) {
    actions.push(`
            <wpml:actionActuatorFunc>takePhoto</wpml:actionActuatorFunc>
            <wpml:actionActuatorFuncParam>
              <wpml:payloadPositionIndex>0</wpml:payloadPositionIndex>
              <wpml:useGlobalPayloadLensIndex>0</wpml:useGlobalPayloadLensIndex>
            </wpml:actionActuatorFuncParam>`);
    if (plan.post > 0) actions.push(hover(plan.post));
  }
  if (!actions.length) return '';

  const body = actions.map(a => `
          <wpml:action>
            <wpml:actionId>${counter.next++}</wpml:actionId>${a}
          </wpml:action>`).join('');

  return `
        <wpml:actionGroup>
          <wpml:actionGroupId>${counter.group++}</wpml:actionGroupId>
          <wpml:actionGroupStartIndex>${index}</wpml:actionGroupStartIndex>
          <wpml:actionGroupEndIndex>${index}</wpml:actionGroupEndIndex>
          <wpml:actionGroupMode>${actions.length > 1 ? 'sequence' : 'parallel'}</wpml:actionGroupMode>
          <wpml:actionTrigger>
            <wpml:actionTriggerType>reachPoint</wpml:actionTriggerType>
          </wpml:actionTrigger>${body}
        </wpml:actionGroup>`;
}

// Файл wpmz/template.kml — как в образце, только настройки миссии
function templateXml(m) {
  const now = Date.now();
  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="${WPML_NS}">
  <Document>
    <wpml:author>fly</wpml:author>
    <wpml:createTime>${m.created || now}</wpml:createTime>
    <wpml:updateTime>${now}</wpml:updateTime>${missionConfigXml(m)}
  </Document>
</kml>
`;
}

// Файл wpmz/waylines.wpml
function waylinesXml(m) {
  const stats = routeStats(m);
  const pts = m.points.map(p => effectivePoint(m, p));
  const plan = photoPlan(m, pts);
  const counter = { next: 1, group: 1 };
  const placemarks = pts.map((e, i) => `
      <Placemark>
        <Point>
          <coordinates>${num(e.lng, 9)},${num(e.lat, 9)}</coordinates>
        </Point>
        <wpml:index>${i}</wpml:index>
        <wpml:executeHeight>${num(e.height, 1)}</wpml:executeHeight>
        <wpml:waypointSpeed>${num(plan[i].speed, 1)}</wpml:waypointSpeed>${headingXml(pts, i)}${turnXml(m, e)}
        <wpml:useStraightLine>${m.pathMode === 'smooth' ? 0 : 1}</wpml:useStraightLine>${actionGroupXml(e, i, plan[i], counter)}
      </Placemark>`).join('');

  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="${WPML_NS}">
  <Document>${missionConfigXml(m)}
    <Folder>
      <wpml:templateId>0</wpml:templateId>
      <wpml:executeHeightMode>relativeToStartPoint</wpml:executeHeightMode>
      <wpml:waylineId>0</wpml:waylineId>
      <wpml:distance>${num(stats.distance, 1)}</wpml:distance>
      <wpml:duration>${num(stats.time, 1)}</wpml:duration>
      <wpml:autoFlightSpeed>${num(m.defaults.speed, 1)}</wpml:autoFlightSpeed>${placemarks}
    </Folder>
  </Document>
</kml>
`;
}

// Собрать KMZ-архив (возвращает Promise<Blob>)
function buildKmz(m) {
  const zip = new JSZip();
  // Без отдельной записи папки wpmz/ — как в образце
  zip.file('wpmz/template.kml', templateXml(m), { createFolders: false });
  zip.file('wpmz/waylines.wpml', waylinesXml(m), { createFolders: false });
  return zip.generateAsync({
    type: 'blob',
    mimeType: 'application/vnd.google-earth.kmz',
    compression: 'DEFLATE'
  });
}
