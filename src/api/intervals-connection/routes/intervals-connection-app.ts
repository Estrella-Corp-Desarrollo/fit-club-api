export default {
  routes: [
    {
      method: "GET",
      path: "/app/intervals/status",
      handler: "intervals-connection.appStatus",
      config: { policies: [], middlewares: [] },
    },
    {
      method: "POST",
      path: "/app/intervals/connect",
      handler: "intervals-connection.appConnect",
      config: { policies: [], middlewares: [] },
    },
    {
      method: "POST",
      path: "/app/intervals/disconnect",
      handler: "intervals-connection.appDisconnect",
      config: { policies: [], middlewares: [] },
    },
    {
      method: "POST",
      path: "/app/intervals/sync",
      handler: "intervals-connection.appSync",
      config: { policies: [], middlewares: [] },
    },
    {
      method: "GET",
      path: "/app/intervals/fitness",
      handler: "intervals-connection.appFitness",
      config: { policies: [], middlewares: [] },
    },
    {
      method: "GET",
      path: "/app/intervals/coach/athletes",
      handler: "intervals-connection.appCoachAthletes",
      config: { policies: [], middlewares: [] },
    },
    {
      method: "POST",
      path: "/app/intervals/coach/link",
      handler: "intervals-connection.appCoachLink",
      config: { policies: [], middlewares: [] },
    },
    {
      method: "POST",
      path: "/app/intervals/coach/unlink",
      handler: "intervals-connection.appCoachUnlink",
      config: { policies: [], middlewares: [] },
    },
    {
      method: "GET",
      path: "/app/intervals/summary",
      handler: "intervals-connection.appSummary",
      config: { policies: [], middlewares: [] },
    },
    {
      method: "GET",
      path: "/app/coach/attention",
      handler: "intervals-connection.appCoachAttention",
      config: { policies: [], middlewares: [] },
    },
    {
      method: "GET",
      path: "/app/intervals/coach/fitness",
      handler: "intervals-connection.appCoachFitness",
      config: { policies: [], middlewares: [] },
    },
    {
      method: "GET",
      path: "/app/intervals/activities/:id/detail",
      handler: "intervals-connection.appActivityDetail",
      config: { policies: [], middlewares: [] },
    },
    {
      method: "GET",
      path: "/app/intervals/events",
      handler: "intervals-connection.appEvents",
      config: { policies: [], middlewares: [] },
    },
    {
      method: "GET",
      path: "/app/intervals/best-efforts",
      handler: "intervals-connection.appBestEfforts",
      config: { policies: [], middlewares: [] },
    },
    {
      method: "GET",
      path: "/app/intervals/performance-profile",
      handler: "intervals-connection.appPerformanceProfile",
      config: { policies: [], middlewares: [] },
    },
  ],
};
