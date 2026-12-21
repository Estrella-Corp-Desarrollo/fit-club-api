import {
  getIntervalsSyncRule,
  getIntervalsSyncTz,
  isIntervalsSyncEnabled,
} from '../src/utils/intervals-config';
import { syncAllConnections } from '../src/api/intervals-connection/services/intervals-sync';

export default {
  intervalsSync: {
    task: async ({ strapi }) => {
      if (!isIntervalsSyncEnabled()) return;
      try {
        await syncAllConnections(strapi);
      } catch (error) {
        strapi.log.error('[intervals] cron sync failed', error);
      }
    },
    options: {
      rule: getIntervalsSyncRule(),
      tz: getIntervalsSyncTz(),
    },
  },
};
