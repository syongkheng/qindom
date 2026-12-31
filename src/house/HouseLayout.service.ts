import crypto from "crypto";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { ITB_HOUSE_LAYOUT } from "../models/databases/tb_house_layout.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import {
  HouseDeletedDto,
  HouseLayoutBody,
  HouseLayoutDto,
  HouseLayoutListDto,
  HouseLayoutSummaryDto,
  HouseLayoutUpdateBody,
} from "./House.types.js";
import type { AccountAnonymisation } from "../auth/Auth.types.js";

const HOUSE_LAYOUT_TABLE = "tb_house_layout";
const MAX_LAYOUTS_PER_USER = 30;
const EMPTY_LAYOUT = "{}";
const SUMMARY_COLUMNS = ["uuid", "name", "item_count", "created_dt", "updated_dt"] as const;

function toSummaryDto(row: Pick<ITB_HOUSE_LAYOUT, (typeof SUMMARY_COLUMNS)[number]>): HouseLayoutSummaryDto {
  return {
    id: row.uuid,
    name: row.name,
    itemCount: row.item_count,
    // BIGINT columns can come back as strings.
    createdAt: Number(row.created_dt),
    updatedAt: Number(row.updated_dt ?? row.created_dt),
  };
}

/** Account deletion: names and floor plans are emptied, and the layouts stop existing. */
export async function anonymiseHouseLayouts(
  tx: KnexSqlUtilities,
  { userId, placeholder, now }: AccountAnonymisation,
): Promise<void> {
  await tx.updateMany<ITB_HOUSE_LAYOUT>(
    HOUSE_LAYOUT_TABLE,
    { created_by_id: userId },
    {
      name: placeholder,
      data: EMPTY_LAYOUT,
      record_status: RecordStatus.DELETED,
      updated_dt: now,
      updated_by_id: userId,
    },
  );
}

/** Saved house-planner layouts (the planner itself works logged out via localStorage). Owner-scoped; uuid is the public id. */
export class HouseLayoutService {
  constructor(private db: KnexSqlUtilities) {}

  /** Summaries only, newest first; the layout body is fetched on demand. */
  async list(userId: number): Promise<HouseLayoutListDto> {
    const rows = await this.db.find<ITB_HOUSE_LAYOUT>(
      HOUSE_LAYOUT_TABLE,
      { created_by_id: userId, record_status: RecordStatus.ACTIVE },
      { columns: SUMMARY_COLUMNS },
    );
    return { layouts: rows.map(toSummaryDto).sort((a, b) => b.updatedAt - a.updatedAt) };
  }

  async get(userId: number, uuid: string): Promise<HouseLayoutDto> {
    const row = await this.loadOrThrow(userId, uuid);
    return { ...toSummaryDto(row), data: JSON.parse(row.data) };
  }

  async create(userId: number, body: HouseLayoutBody): Promise<HouseLayoutSummaryDto> {
    const count = await this.db.count<ITB_HOUSE_LAYOUT>(HOUSE_LAYOUT_TABLE, {
      created_by_id: userId,
      record_status: RecordStatus.ACTIVE,
    });
    if (count >= MAX_LAYOUTS_PER_USER) throw new Exceptions.InvalidRequest("layouts", "limit");

    const row = await this.db.insert<ITB_HOUSE_LAYOUT>(HOUSE_LAYOUT_TABLE, {
      uuid: crypto.randomUUID(),
      name: body.name,
      data: body.dataJson,
      item_count: body.itemCount,
      record_status: RecordStatus.ACTIVE,
      created_dt: Date.now(),
      created_by_id: userId,
    });
    return toSummaryDto(row);
  }

  async update(userId: number, uuid: string, body: HouseLayoutUpdateBody): Promise<HouseLayoutSummaryDto> {
    await this.loadOrThrow(userId, uuid);
    const patch: Partial<ITB_HOUSE_LAYOUT> = { updated_dt: Date.now(), updated_by_id: userId };
    if (body.name !== undefined) patch.name = body.name;
    if (body.dataJson !== undefined) {
      patch.data = body.dataJson;
      patch.item_count = body.itemCount;
    }
    const [updated] = await this.db.update<ITB_HOUSE_LAYOUT>(
      HOUSE_LAYOUT_TABLE,
      { uuid, created_by_id: userId },
      patch,
    );
    return toSummaryDto(updated);
  }

  async delete(userId: number, uuid: string): Promise<HouseDeletedDto> {
    await this.loadOrThrow(userId, uuid);
    await this.db.update<ITB_HOUSE_LAYOUT>(
      HOUSE_LAYOUT_TABLE,
      { uuid, created_by_id: userId },
      { record_status: RecordStatus.DELETED, updated_dt: Date.now(), updated_by_id: userId },
    );
    return { deleted: true };
  }

  private async loadOrThrow(userId: number, uuid: string): Promise<ITB_HOUSE_LAYOUT> {
    const row = await this.db.findOne<ITB_HOUSE_LAYOUT>(
      HOUSE_LAYOUT_TABLE,
      { uuid, created_by_id: userId, record_status: RecordStatus.ACTIVE },
      ["*"],
    );
    if (!row) throw new Exceptions.NotFound("Layout not found");
    return row;
  }
}
