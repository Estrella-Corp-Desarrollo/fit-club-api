# intervals.icu → FitClub (modo coach + polling)

Alternativa a Strava sin tope de atletas. El atleta conecta su reloj (Garmin, Coros,
Polar, Suunto, Wahoo) **directo** a intervals.icu; FitClub lee sus actividades con la
API key del coach.

> Actividades que llegan a intervals.icu **desde Strava** vienen vacías por la API
> (términos de Strava) y se ignoran (`strava_stub`).

## Cuenta de intervals.icu por club

Cada club usa **su propia** cuenta de intervals.icu: los atletas agregan esa cuenta como
coach y cualquier coach del club en FitClub ve la misma lista y vincula.

Se configura en el panel de Strapi → **Cuenta intervals.icu del club**
(`intervals-account`): `club`, `coachAthleteId` (`i12345`) y `apiKey` (Settings →
Developer Settings de esa cuenta).

- La key vive en su propio content-type (no en `club`): varios controladores devuelven
  el club populado sin sanitizar y la filtrarían. `intervals-account` no tiene rutas
  (`/api/intervals-accounts` → 404) y nadie lo popula.
- Cada `intervals-connection` guarda el `club` con el que se vinculó; la sync y las
  lecturas usan la cuenta de ese club (si falta, la del club del usuario).
- Club sin cuenta → se usan `INTERVALS_API_KEY` / `INTERVALS_COACH_ID` (respaldo). Si
  tampoco existen, los endpoints de coach responden `meta.configured: false` y
  vincular devuelve un mensaje para configurarla.

## Variables de entorno

| Variable | Uso |
| -------- | --- |
| `INTERVALS_API_KEY` | Respaldo: API key para clubes sin `intervals-account`. |
| `INTERVALS_COACH_ID` | Respaldo: athlete id de esa cuenta (`i12345`). |
| `INTERVALS_SYNC_CRON` | Regla cron del polling. Default `*/30 5-23 * * *` (cada 30 min de 5:00 a 23:30). |
| `INTERVALS_SYNC_TZ` | Zona horaria de esa regla. Default `America/Tijuana`. |
| `INTERVALS_SYNC_ENABLED` | `false` apaga el polling. |
| `CRON_ENABLED` | Cron de Strapi en general (default `true`). |

## Alta de un atleta

1. En intervals.icu el atleta conecta su reloj y agrega como coach a la cuenta del club.
2. El coach abre **Miembros → Vincular intervals.icu** en FitClubWeb: la lista sale de
   `GET /athlete/{coachId}/followers` (id, nombre, foto, permiso READ/WRITE; sin email)
   cruzada con los usuarios del club activo, con sugerencia por nombre
   (`src/utils/intervals-match.ts`). El coach confirma y vincula.
3. Alternativa: el propio atleta con `POST /app/intervals/connect`
   `{ athleteId: "i12345", backfillDays?: 0..90 }`.

## Endpoints

| Método | Path | Notas |
| ------ | ---- | ----- |
| `GET` | `/app/intervals/status` | `data`: conexión o `null`; `meta.ready`, `meta.connected`, `meta.coachAthleteId` |
| `POST` | `/app/intervals/connect` | Vincula y hace un primer sync |
| `POST` | `/app/intervals/disconnect` | `active: false`; los km ya importados se conservan |
| `POST` | `/app/intervals/sync` | Sync inmediato del usuario actual |
| `GET` | `/app/intervals/coach/athletes` | Coach: atletas de intervals.icu + vinculado/sugerido por miembro del club activo |
| `POST` | `/app/intervals/coach/link` | Coach: `{ userId, athleteId, backfillDays? }`; el athleteId debe tenerlo como coach |
| `POST` | `/app/intervals/coach/unlink` | Coach: `{ userId }`; conserva los km importados |
| `GET` | `/app/intervals/fitness?userId=&oldest=&newest=` | CTL/ATL/forma + wellness diario, en vivo (caché 10 min, máx 365 días). Propio o coach del club activo |
| `GET` | `/app/intervals/summary?userId=&weeks=12` | Km, tiempo, carga y carreras por semana (domingo–sábado) desde `running-activity` (todas las fuentes); no llama a intervals.icu. Máx 52 semanas |
| `GET` | `/app/intervals/coach/fitness` | Coach: por miembro del club activo, forma/CTL/ATL/rampa/HRV/FC reposo de hoy, banda (`transition`/`fresh`/`grey`/`optimal`/`high_risk`) y alertas (`ramp_rate`, `high_fatigue`, `resting_hr_high`, `hrv_low`) contra su línea base de 28 días |
| `GET` | `/app/coach/attention?date=&refresh=1` | Coach: "Atención" por atleta del club activo (ver abajo). `date` = hoy del coach (YYYY-MM-DD); `refresh=1` sincroniza antes a los atletas del club con intervals.icu |
| `GET` | `/app/intervals/activities/:id/detail` | `:id` = running-activity. En vivo: tiempo en zonas de FC (bpm) y de ritmo, vueltas/series. Caché 30 min |
| `GET` | `/app/intervals/events?userId=&oldest=&newest=` | Calendario del atleta en intervals.icu (planeados, carreras, notas), solo lectura. Default −7…+28 días, máx 120 |
| `GET` | `/app/intervals/best-efforts?userId=&days=84` | Mejor tiempo por distancia (1 km, 5K, 10K, medio, maratón) en los últimos N días (28–365, default 84) con la actividad de origen, VDOT de Daniels (solo esfuerzos de 5K o más), ritmos de referencia E/T/I/R y FC máx/umbral/reposo de intervals.icu. `prediction`: tiempo estimado por VDOT para 5K/10K/medio/maratón con el VDOT de las últimas 8 semanas (`now`) y de las 8 anteriores (`before`, ventanas sin traslape), y `target` con la carrera del perfil de carrera (distancia sacada del nombre: «Maratón…», «Medio…», «21k», «10K…»), días que faltan, meta (`goal` del perfil: «sub 3:20», «45:00», «1:35:00») y `gap` en segundos (negativo = ya por debajo). Solo informativo: no guarda nada |
| `GET` | `/app/intervals/performance-profile?userId=` | Perfil de rendimiento: 5 ejes 0–100 con fortalezas y áreas de mejora del propio atleta (ver abajo). Propio o coach del club activo |

**Sin conexión no hay error:** los GET responden 200 con `data` vacía y `meta.connected: false`;
si intervals.icu no responde, `meta.unavailable: true` (detalle: `meta.available: false` con
`reason`). La UI muestra un estado vacío, nunca un error.

## Sync

- Cron cada 30 min: por cada conexión activa lee
  `/athlete/{id}/activities` desde `max(syncFrom, lastSyncedAt − 3 días)` hasta mañana.
- Solo `Run` / `VirtualRun` / `TrailRun`. Upsert por `sourceKey=intervals:<id>`.
- Alta nueva → notificación in-app + push (`type=intervals_activity`).
- En updates no se pisa `type` (corrección del coach).
- Si ya existe una actividad `source=strava` del mismo usuario a ±5 min, intervals la
  **reemplaza** (misma fila pasa a `source=intervals`, se conservan `type` y plan; sin
  notificación). Así no se cuenta doble y el entrenamiento sale en el feed del club
  (que no puede mostrar datos de Strava a otros atletas).
- Al revés, la sync de Strava omite una actividad si ya hay una de intervals a ±5 min
  (`intervals_duplicate`).
- Borrados en intervals.icu **no** se propagan (no hay webhook en modo coach).
- Errores se guardan en `lastSyncError` de la conexión.

## Km de calidad (pista detectada por ritmo)

Para no depender de que el atleta use el modo pista del reloj, cada sync analiza
hasta 25 carreras de intervals de los últimos 63 días que aún no tienen
`qualityPaceSec` (las más nuevas primero; el cron se pone al día solo):

- Corte = umbral del atleta + 15 s/km. Umbral: `thresholdPace` del perfil de carrera
  (lo pone el coach); si no hay, el ritmo T de Daniels por su VDOT de 84 días. Sin
  ninguno de los dos, no se analiza (se reintenta en el siguiente sync).
- Lee `/activity/{id}/streams` (tiempo y distancia) y guarda en `qualityKm` los km
  corridos a ese ritmo o más rápido en tramos de ≥ 150 m (velocidad promediada en
  10 s, pausas de ≤ 8 s dentro de una serie no cortan). `qualityPaceSec` = corte usado;
  `qualityTimeSec` = segundos en esos tramos (`qualityTimeSec / qualityKm` = ritmo de
  las series). Las carreras analizadas antes de existir `qualityTimeSec` (con
  `qualityKm > 0`) se vuelven a analizar solas.
- Un fallo del análisis nunca falla el sync.

Reparto de la semana (`src/utils/run-quality.ts` → `splitWeek`, igual que
FitClubWeb `src/utils/weekPlan.js`), por día:

1. Actividad tipo `pista` o con "pista"/"track" en el nombre (modo pista del reloj):
   esa es pista, más los km de calidad de las otras actividades del día; el resto, trote.
2. Tirada larga (tipo `tirada_larga`, o el día más largo que llegue al 70% de la
   planeada): entera, aunque tenga final rápido.
3. Si el día suma ≥ 1.5 km de calidad, esos km son pista y el resto trote.

Las carreras no cuentan como pista: `race` de intervals, o en el ranking los días
de una participación registrada (edición) o de la fecha de evento del perfil.

## Perfil de rendimiento

`src/utils/performance-profile.ts` (pruebas: `npm run test:performance-profile`). Todo se
basa en ritmo y FC: los atletas del club no traen watts por actividad. 60 = lo esperable,
salvo resistencia (90).

| Eje | Cálculo |
| --- | ------- |
| `speed` | Mejor 400 m en 84 días contra el estándar de su edad y sexo. **Sin tabla de 400 m todavía:** `score: null`, `reason: no_reference_table` |
| `threshold` | `thresholdPace` del coach o, si no hay, VDOT → 10K equivalente contra el estándar de ruta 2025 (18–90 años, `src/utils/age-standards.ts`, CC0) |
| `endurance` | Mediana de `decouplingPct` de 3–6 tiradas de ≥ 60 min en 84 días, sin carreras, series ni mucho desnivel (≤ 5% = 90–100) |
| `efficiency` | GAP / FC de cada carrera de las últimas 6 semanas contra las de los 6 meses previos con pulso similar (±5 lpm). Mide progreso, no nivel |
| `consistency` | Mitad CTL de carrera / su máximo del año; mitad días corridos por semana en las últimas 6 (3 = completo). En `tapering` se lee como estaba 14 días antes |

- Un eje sin datos trae `score: null` y `reason`, nunca 0. `meta.missing` dice si falta
  `birthdate` o `gender`; `meta.sexMismatch`, si no coincide con intervals.icu (el registro
  preselecciona `M`).
- `unreliable_gps`: marca más rápida que el estándar mundial (GPS malo o una bici guardada
  como carrera); no se puntúa.
- `strengths` / `improvements`: ejes a ≥ 8 puntos del promedio del propio atleta, cada uno
  medido desde lo esperable en ese eje. Con menos de 3 ejes confiables, `enoughData: false`.
- `decouplingPct` se calcula en cada sync (hasta 8 tiradas por atleta) porque intervals.icu
  deja vacío su campo `decoupling`. `decouplingChecked` marca las ya leídas; más de ±25% se
  descarta como dato malo. No hay datos de clima, así que el calor no se descuenta.

## Atención del coach

`GET /app/coach/attention` (solo coach, sin cron: la UI lo pide con un botón). Por
atleta del club activo devuelve `alerts` (`level` high/medium/low, `code`, `message`)
y `highlights` (lo que salió bien, para dar kudos), más `week`/`lastWeek` (km hechos
vs planeados), `lastRunDate`, `daysSinceRun`, `thresholdPaceSec`, `easyPaceSec` y
`form` (banda de intervals.icu). Ordenado por gravedad. Reglas
(`src/utils/coach-attention.ts`):

- `inactive`: con plan esta semana o la pasada, ≥ 4 días sin correr (medium), ≥ 7 (high).
- `over_plan`: esta semana (a la fecha) o la pasada > 110% de los km del plan; > 130% high.
- `missed_track` / `missed_long`: pista o tirada larga planeada en los últimos 7 días
  (hoy no cuenta) sin pista / larga hecha ese día ±1.
- `easy_too_fast`: trotes (4–18 km, sin pista ni larga) de los últimos 7 días más rápidos
  que su ritmo suave − 5 s. Ritmo suave = umbral × 0.88/0.70 (Daniels: E al 70% y T al
  88% de vVO2max); umbral del perfil o, si no, el que usó el análisis de calidad.
- `series_slow` / `series_fast`: pista planeada con `targetPace` ("3:50" o "3:45-3:55")
  vs ritmo de las series (`qualityTimeSec / qualityKm` del día ±1): > máx + 5 s lento
  (medium), < mín − 8 s rápido (low); dentro, highlight `series_on_target`.
- De intervals.icu en vivo: `high_fatigue` (high), `ramp_rate`, `hrv_low`,
  `resting_hr_high` (medium), igual que `/app/intervals/coach/fitness`.
- Highlight `week_met`: la semana pasada ≥ 90% del plan sin pasar de 110%.

Con `refresh=1` tarda unos segundos por atleta (la primera vez más, por el análisis
de calidad de las carreras pendientes); `meta.sync` dice cuántos se sincronizaron.

## Ranking: sesiones y puntaje

`GET /app/running-ranking` agrega en cada semana de `history`: `over` (% real vs
plan sin tope), `longPlanned`/`longDone`, `trackPlanned` (días con pista en el
plan)/`trackDone` y `score` (0–100: km 60%, tirada larga 20%, pista 20%; lo que no
se planeó esa semana no pesa). Cada atleta trae `recent`: promedio de las últimas
4 semanas terminadas con plan (`score`, `kmPercent`, `metWeeks` ≥ 90%,
`overWeeks` > 110%, tiradas largas y pistas hechas/planeadas).

Lectura acotada: el ranking solo usa las últimas 12 semanas con plan y los últimos
2 meses con plan, así que lee los planes de las 30 semanas anteriores al último y
las carreras desde el domingo de la más antigua de esas semanas/meses
(`rankingActivitiesFrom`), con solo las columnas que usa. La respuesta se guarda
5 min por club (`src/utils/ranking-cache.ts`) y se borra al crear, editar o borrar
planes, carreras o perfiles de carrera.

## Mapeo

`distance`→`distanceKm` (m/1000), `moving_time`→`durationSec`, `average_heartrate`/
`max_heartrate`→`avgHr`/`maxHr`, `average_cadence`→`avgCadence` (por pierna, igual que
Strava), `icu_average_watts`→`avgWatts`, `icu_training_load`→`trainingLoad`,
`total_elevation_gain`→`elevationGain`, `race`→`race`, `name`→`notes`, `type`→`trote`.
`qualityKm`/`qualityPaceSec` los llena el análisis de calidad, no el mapeo.
