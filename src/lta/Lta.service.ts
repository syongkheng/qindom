import type { Knex } from "knex";
import { Exceptions } from "../exceptions/AppExceptions.js";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { ITB_LTA_BUS_ROUTE } from "../models/databases/tb_lta_bus_route.js";
import { toMessage } from "../utils/ErrorUtilities.js";
import {
  BusArrivalServiceDto,
  BusArrivalsDto,
  BusServiceDto,
  BusServicesDto,
  NearbyBusStopDto,
  NearbyBusStopRow,
  NearbyBusStopsDto,
  NearbyBusStopsQuery,
  NearestMrtStationDto,
  NearestMrtStationRow,
  NearestMrtStationsDto,
  NearestMrtStationsQuery,
} from "./Lta.types.js";
import { logger } from "../utils/logging/Logger.js";

const LTA_BUS_STOP_TABLE = "tb_lta_bus_stop";
const LTA_BUS_ROUTE_TABLE = "tb_lta_bus_route";
const LTA_MRT_STATION_TABLE = "tb_lta_mrt_station";

const DATAMALL_SERVICE_NAME = "LTA DataMall";
const DATAMALL_BUS_ARRIVAL_URL = "https://datamall2.mytransport.sg/ltaodataservice/v3/BusArrival";

/** GET /lta/bus-stops/nearby returns at most this many stops (nearest first); `count` is still the full total. */
export const NEARBY_BUS_STOPS_MAX_ROWS = 10;

type BusInfoRow = Omit<ITB_LTA_BUS_ROUTE, "id" | "busstop_code" | "created_dt" | "created_by">;

/** Read lazily, on call (see config/README.md). Missing key = our misconfiguration (500). */
function getDataMallApiKey(): string {
  const apiKey = process.env.LTA_DATAMALL_API_KEY;
  if (!apiKey) {
    logger.error("LtaService.getDataMallApiKey", "LTA_DATAMALL_API_KEY is not set");
    throw new Exceptions.Unknown();
  }
  return apiKey;
}

export function toBusServiceDto(row: BusInfoRow): BusServiceDto {
  return {
    serviceNo: row.service_no,
    operator: row.operator,
    direction: row.direction,
    stopSequence: row.stop_sequence,
    distance: row.distance,
    weekdayFirstBus: row.wd_first_bus,
    weekdayLastBus: row.wd_last_bus,
    saturdayFirstBus: row.sat_first_bus,
    saturdayLastBus: row.sat_last_bus,
    sundayFirstBus: row.sun_first_bus,
    sundayLastBus: row.sun_last_bus,
  };
}

export function toNearbyBusStopDto(row: NearbyBusStopRow): NearbyBusStopDto {
  return {
    busStopCode: row.busstop_code,
    roadName: row.road_name,
    description: row.desc,
    distanceM: Math.round(Number(row.distance_m)),
  };
}

export function toNearestMrtStationDto(row: NearestMrtStationRow): NearestMrtStationDto {
  return { station: row.station, type: row.type, distanceM: Math.round(Number(row.distance_m)) };
}

/** Account deletion: `created_by` on the rows the user loaded. Compared byte for byte. */
export async function anonymiseLtaAuthor(tx: KnexSqlUtilities, username: string, placeholder: string): Promise<void> {
  const exact = (query: Knex.QueryBuilder) => void query.whereRaw("CAST(created_by AS BINARY) = ?", [username]);
  for (const table of [LTA_BUS_STOP_TABLE, LTA_BUS_ROUTE_TABLE, LTA_MRT_STATION_TABLE]) {
    // the three row types differ, but not in this column
    const loaded = await tx.find<ITB_LTA_BUS_ROUTE>(
      table,
      { created_by: username },
      { columns: ["created_by"], limit: 1, extraWhere: exact },
    );
    // `created_by` has no index: an UPDATE matching nothing would still lock the whole table
    if (loaded.length === 0) continue;
    await tx.updateMany<ITB_LTA_BUS_ROUTE>(table, { created_by: username }, { created_by: placeholder }, exact);
  }
}

/** Owns the LTA tables (`tb_lta_bus_stop`, `tb_lta_bus_route`, `tb_lta_mrt_station`) and the DataMall call. */
export class LtaService {
  constructor(private db: KnexSqlUtilities) {}

  /**
   * Live arrivals at a stop, straight from LTA DataMall. A network error, non-OK
   * status or unreadable body is a 502 (`ExternalRequest`).
   */
  async getBusArrivals(busStopCode: string): Promise<BusArrivalsDto> {
    const apiKey = getDataMallApiKey();
    const url = `${DATAMALL_BUS_ARRIVAL_URL}?${new URLSearchParams({ BusStopCode: busStopCode })}`;

    let services: BusArrivalServiceDto[];
    try {
      const response = await fetch(url, { headers: { AccountKey: apiKey, Accept: "application/json" } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = (await response.json()) as { Services?: BusArrivalServiceDto[] };
      services = data.Services ?? [];
    } catch (error) {
      logger.error("LtaService.getBusArrivals", `${DATAMALL_SERVICE_NAME} failed: ${toMessage(error)}`);
      throw Object.assign(new Exceptions.ExternalRequest(DATAMALL_SERVICE_NAME), { cause: error });
    }

    return { records: services };
  }

  /** Bus services that call at a stop, ordered by service number (numeric first, then suffix: 13, 13A, 50). */
  async listBusServices(busStopCode: string): Promise<BusServicesDto> {
    const rows = await this.db.raw<BusInfoRow[]>(
      `SELECT service_no, operator, direction, stop_sequence, distance,
                wd_first_bus, wd_last_bus, sat_first_bus, sat_last_bus, sun_first_bus, sun_last_bus
         FROM ${LTA_BUS_ROUTE_TABLE}
         WHERE busstop_code = ?
         ORDER BY CAST(service_no AS UNSIGNED), service_no`,
      [busStopCode],
    );

    return { services: rows.map(toBusServiceDto), count: rows.length };
  }

  /** Bus stops within `radiusM` metres of a point, nearest first (capped at `NEARBY_BUS_STOPS_MAX_ROWS`). */
  async findBusStopsNear({ lat, lng, radiusM }: NearbyBusStopsQuery): Promise<NearbyBusStopsDto> {
    const rows = await this.db.raw<NearbyBusStopRow[]>(
      `SELECT b.busstop_code, b.road_name, b.desc,
                ST_Distance_Sphere(POINT(b.lng, b.lat), POINT(?, ?)) AS distance_m
         FROM ${LTA_BUS_STOP_TABLE} b
         WHERE ST_Distance_Sphere(POINT(b.lng, b.lat), POINT(?, ?)) <= ?
         ORDER BY distance_m ASC`,
      [lng, lat, lng, lat, radiusM],
    );

    return { busStops: rows.slice(0, NEARBY_BUS_STOPS_MAX_ROWS).map(toNearbyBusStopDto), count: rows.length };
  }

  /** The `limit` nearest MRT/LRT stations to a point (one row per station, using its closest exit). */
  async findNearestMrtStations({ lat, lng, limit }: NearestMrtStationsQuery): Promise<NearestMrtStationsDto> {
    // NOT a typo: tb_lta_mrt_station stores latitude in `lng` and longitude in `lat`
    // (swapped at import). POINT(e.lat, e.lng) is therefore POINT(longitude, latitude),
    // matching POINT(b.lng, b.lat) for bus stops. Don't "fix" one without the other.
    const rows = await this.db.raw<NearestMrtStationRow[]>(
      `SELECT e.station, e.type,
                MIN(ST_Distance_Sphere(POINT(e.lat, e.lng), POINT(?, ?))) AS distance_m
         FROM ${LTA_MRT_STATION_TABLE} e
         GROUP BY e.station, e.type
         ORDER BY distance_m ASC
         LIMIT ?`,
      [lng, lat, limit],
    );

    return { stations: rows.map(toNearestMrtStationDto), count: rows.length };
  }
}
