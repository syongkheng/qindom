import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { AnalyticsSystemService } from "../analytics/AnalyticsSystem.service.js";
import { AnalyticsDashboardService } from "../analytics/AnalyticsDashboard.service.js";
import { CoupleAnalyticsService } from "./CoupleAnalytics.service.js";
import { CoupleBigDayService } from "./CoupleBigDay.service.js";
import { CoupleGuestService } from "./CoupleGuest.service.js";
import { CoupleOrderService, createOwnerNotifier } from "./CoupleOrder.service.js";
import { CoupleSeatingService } from "./CoupleSeating.service.js";
import { CoupleWeddingService } from "./CoupleWedding.service.js";

/** The couple module's services, wired once per controller. */
export interface CoupleServices {
  weddings: CoupleWeddingService;
  guests: CoupleGuestService;
  seating: CoupleSeatingService;
  analytics: CoupleAnalyticsService;
  orders: CoupleOrderService;
  bigDay: CoupleBigDayService;
}

export function createCoupleServices(db: KnexSqlUtilities): CoupleServices {
  const weddings = new CoupleWeddingService(db);
  const guests = new CoupleGuestService(db, weddings);
  const dashboard = new AnalyticsDashboardService(db, new AnalyticsSystemService(db));
  return {
    weddings,
    guests,
    seating: new CoupleSeatingService(db, weddings),
    analytics: new CoupleAnalyticsService(db, weddings, dashboard),
    orders: new CoupleOrderService(db, weddings, createOwnerNotifier(db)),
    bigDay: new CoupleBigDayService(db, weddings, guests),
  };
}
