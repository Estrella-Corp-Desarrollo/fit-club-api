# intervals.icu → FitClub (modo coach + polling)

Alternativa a Strava sin tope de atletas. El atleta conecta su reloj (Garmin, Coros,
Polar, Suunto, Wahoo) **directo** a intervals.icu; FitClub lee sus actividades con la
API key del coach.

> Actividades que llegan a intervals.icu **desde Strava** vienen vacías por la API
> (términos de Strava) y se ignoran (`strava_stub`).

## Variables de entorno

| Variable | Uso |
| -------- | --- |
| `INTERVALS_API_KEY` | API key del coach (intervals.icu → Settings → Developer Settings). Obligatoria. |
| `INTERVALS_COACH_ID` | Athlete id del coach (`i12345`); se muestra al atleta como pista. |
| `INTERVALS_SYNC_CRON` | Regla cron del polling. Default `*/30 * * * *`. |
| `INTERVALS_SYNC_ENABLED` | `false` apaga el polling. |
| `CRON_ENABLED` | Cron de Strapi en general (default `true`). |

## Alta de un atleta

1. En intervals.icu: conectar el reloj, agregar al coach del club, y en
   Settings → Apps → "Who can access you" permitir apps de sus coaches.
2. En FitClub: `POST /app/intervals/connect` con `{ athleteId: "i12345", backfillDays?: 0..90 }`.
   El servidor valida acceso con `GET /athlete/{id}`; si responde 401/403/404 devuelve
   un mensaje con los pasos de arriba.

## Endpoints

| Método | Path | Notas |
| ------ | ---- | ----- |
| `GET` | `/app/intervals/status` | `data`: conexión o `null`; `meta.ready`, `meta.connected`, `meta.coachAthleteId` |
| `POST` | `/app/intervals/connect` | Vincula y hace un primer sync |
| `POST` | `/app/intervals/disconnect` | `active: false`; los km ya importados se conservan |
| `POST` | `/app/intervals/sync` | Sync inmediato del usuario actual |
| `GET` | `/app/intervals/fitness?userId=&oldest=&newest=` | CTL/ATL/forma + wellness diario, en vivo (caché 10 min, máx 365 días). Propio o coach del club activo |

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
