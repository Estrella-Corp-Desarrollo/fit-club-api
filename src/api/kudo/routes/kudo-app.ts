export default {
  routes: [
    {
      method: "POST",
      path: "/app/kudos/toggle",
      handler: "kudo.appToggle",
      config: { policies: [] },
    },
  ],
};
