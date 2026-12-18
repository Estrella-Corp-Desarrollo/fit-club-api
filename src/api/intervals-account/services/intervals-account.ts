/**
 * intervals-account service (no controller/routes on purpose: admin-panel only).
 */

import { factories } from "@strapi/strapi";

export default factories.createCoreService("api::intervals-account.intervals-account");
