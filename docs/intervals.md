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
| `INTERVALS_SYNC_CRON` | Regla cron del polling. Default `*/30 * * * *`. |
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
| `GET` | `/app/intervals/activities/:id/detail` | `:id` = running-activity. En vivo: tiempo en zonas de FC (bpm) y de ritmo, vueltas/series. Caché 30 min |
| `GET` | `/app/intervals/events?userId=&oldest=&newest=` | Calendario del atleta en intervals.icu (planeados, carreras, notas), solo lectura. Default −7…+28 días, máx 120 |
| `GET` | `/app/intervals/best-efforts?userId=&days=84` | Mejor tiempo por distancia (1 km, 5K, 10K, medio, maratón) en los últimos N días (28–365, default 84) con la actividad de origen, VDOT de Daniels (solo esfuerzos de 5K o más), ritmos de referencia E/T/I/R y FC máx/umbral/reposo de intervals.icu. Solo informativo: no guarda nada |

**Sin conexión no hay error:** los GET responden 200 con `data` vacía y `meta.connected: false`;
si intervals.icu no responde, `meta.unavailable: true` (detalle: `meta.available: false` con
`reason`). La UI muestra un estado vacío, nunca un error.

## Sync

- Cron cada 30 min: por cada conexión activa lee
  `/athlete/{id}/activities` desde `max(syncFrom, lastSyncedAt − 3 días)` hasta mañana.
- Solo `Run` / `VirtualRun` / `TrailRun`. Upsert por `sourceKey=intervals:<id>`.
- Alta nueva → notificación in-app + push (`type=intervals_activity`).
- En updates no se pisa `type` (corrección del coach).
- Si ya existe una actividad `source=strava` del mismo usuario a ±5 min, se omite
  (`strava_duplicate`) para no contar doble.
- Borrados en intervals.icu **no** se propagan (no hay webhook en modo coach).
- Errores se guardan en `lastSyncError` de la conexión.

## Mapeo

`distance`→`distanceKm` (m/1000), `moving_time`→`durationSec`, `average_heartrate`/
`max_heartrate`→`avgHr`/`maxHr`, `average_cadence`→`avgCadence` (por pierna, igual que
Strava), `icu_average_watts`→`avgWatts`, `icu_training_load`→`trainingLoad`,
`total_elevation_gain`→`elevationGain`, `race`→`race`, `name`→`notes`, `type`→`trote`.
