# API de carrera (fitclub-api)

Documentación espejo del contrato web. Fuente canónica para el front: `FitClubWeb/docs/running-api.md`.

- Content-types: `running-profile`, `planned-run`, `training-block`, `running-activity`, `strava-connection`
- Endpoints `/app/...` en los respectivos `*-app.ts`
- Ranking de club: `GET /app/running-ranking` (agregado planned + activities + profiles; semana domingo–sábado; km reales sin filtrar por `completed`)
- Feed del club: `GET /app/running-activities/club-feed?from=YYYY-MM-DD&to=YYYY-MM-DD` (cualquier miembro del club activo; default semana domingo–sábado actual, máx 31 días). Una entrada por atleta y día local (un día de pista en varias piezas = un entrenamiento): `kind` (`carrera`/`pista`/`larga`/`trote`), `title`, `place` (ciudad del nombre de Garmin), km, tiempo, ritmo, `fastKm`, desnivel. `meta`: `athletes`, `trainings`, `distanceKm`. Sin FC ni mapa; las actividades de Strava no se incluyen (términos de su API). También trae las metas aprobadas por el coach en el rango (`kind: "meta"`, solo el nombre). Con `goalsOnly=1` devuelve solo esas metas, sin leer entrenamientos (la lista "Metas logradas · último mes" de la web). Cada entrada trae `targetType`/`targetKey` y `kudos: { count, mine, names }` (nombres de pila: "Tú", "Carlos", "Carlos P." si dos se llaman igual)
- Kudos: `POST /app/kudos/toggle { targetType: "training" | "goal", targetKey }` da o quita el kudo (training: id de la entrada del feed `<userId>|YYYY-MM-DD`; goal: id de una meta aprobada por el coach). Solo mismo club, nunca a uno mismo; al darlo notifica al atleta (`type: kudos`)
- Create/update manual de actividades acepta métricas opcionales: `avgHr`, `maxHr`, `avgCadence`, `avgWatts`, `maxWatts`
- Import Sheets: [sheets-import-plan.md](./sheets-import-plan.md) + `scripts/import-sheets-running.mjs`
- Strava OAuth + webhook: [strava.md](./strava.md)
- intervals.icu (modo coach + polling): [intervals.md](./intervals.md)

`workout` / `workout-session` no se usan para km de carrera.
