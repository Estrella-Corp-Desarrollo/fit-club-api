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
  ],
};
