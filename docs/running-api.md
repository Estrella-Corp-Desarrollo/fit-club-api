# API de carrera (fitclub-api)

Documentación espejo del contrato web. Fuente canónica para el front: `FitClubWeb/docs/running-api.md`.

- Content-types: `running-profile`, `planned-run`, `training-block`, `running-activity`, `strava-connection`
- Endpoints `/app/...` en los respectivos `*-app.ts`
- Ranking de club: `GET /app/running-ranking` (agregado planned + activities + profiles; semana domingo–sábado; km reales sin filtrar por `completed`)
- Feed del club: `GET /app/running-activities/club-feed?from=YYYY-MM-DD&to=YYYY-MM-DD` (cualquier miembro del club activo; default semana domingo–sábado actual, máx 31 días). Una entrada por atleta y día local (un día de pista en varias piezas = un entrenamiento): `kind` (`carrera`/`pista`/`larga`/`trote`), `title`, `place` (ciudad del nombre de Garmin), km, tiempo, ritmo, `fastKm`, desnivel. `meta`: `athletes`, `trainings`, `distanceKm`. Sin FC ni mapa; las actividades de Strava no se incluyen (términos de su API)
- Create/update manual de actividades acepta métricas opcionales: `avgHr`, `maxHr`, `avgCadence`, `avgWatts`, `maxWatts`
- Import Sheets: [sheets-import-plan.md](./sheets-import-plan.md) + `scripts/import-sheets-running.mjs`
- Strava OAuth + webhook: [strava.md](./strava.md)
- intervals.icu (modo coach + polling): [intervals.md](./intervals.md)

`workout` / `workout-session` no se usan para km de carrera.
