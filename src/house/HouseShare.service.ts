import crypto from "crypto";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { ITB_HOUSE_SHARE } from "../models/databases/tb_house_share.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import {
  HouseDeletedDto,
  HouseLayoutBody,
  HouseShareListDto,
  HouseShareSummaryDto,
  HouseShareViewDto,
} from "./House.types.js";
import { trace } from "../utils/logging/Trace.js";

const HOUSE_SHARE_TABLE = "tb_house_share";
const MAX_SHARES_PER_USER = 20;
const SUMMARY_COLUMNS = ["token", "name", "item_count", "created_dt"] as const;

function toSummaryDto(row: Pick<ITB_HOUSE_SHARE, (typeof SUMMARY_COLUMNS)[number]>): HouseShareSummaryDto {
  return { token: row.token, name: row.name, itemCount: row.item_count, createdAt: Number(row.created_dt) };
}

/** Read-only snapshot links of a layout. Created/listed/revoked by the owner; viewed publicly by token. */
export class HouseShareService {
  constructor(private db: KnexSqlUtilities) {}

  list(userId: number): Promise<HouseShareListDto> {
    return trace.step("SERVICE", "List share links", async () => {
      const rows = await this.db.find<ITB_HOUSE_SHARE>(
        HOUSE_SHARE_TABLE,
        { created_by_id: userId, record_status: RecordStatus.ACTIVE },
        { columns: SUMMARY_COLUMNS, orderBy: "created_dt", orderDirection: "desc" },
      );
      return { shares: rows.map(toSummaryDto) };
    });
  }

  /** Stores a copy of the layout: later edits to the saved layout don't change the link. */
  create(userId: number, body: HouseLayoutBody): Promise<HouseShareSummaryDto> {
    return trace.step("SERVICE", "Create share link", async () => {
      const count = await this.db.count<ITB_HOUSE_SHARE>(HOUSE_SHARE_TABLE, {
        created_by_id: userId,
        record_status: RecordStatus.ACTIVE,
      });
      if (count >= MAX_SHARES_PER_USER) throw new Exceptions.InvalidRequest("shares", "limit");

      const row = await this.db.insert<ITB_HOUSE_SHARE>(HOUSE_SHARE_TABLE, {
        token: crypto.randomUUID(),
        name: body.name,
        data: body.dataJson,
        item_count: body.itemCount,
        record_status: RecordStatus.ACTIVE,
        created_dt: Date.now(),
        created_by_id: userId,
      });
      return toSummaryDto(row);
    });
  }

  /** Public read by token: name, snapshot and date only, never who made it. */
  view(token: string): Promise<HouseShareViewDto> {
    return trace.step("SERVICE", "View shared house", async () => {
      const row = await this.db.findOne<ITB_HOUSE_SHARE>(
        HOUSE_SHARE_TABLE,
        { token, record_status: RecordStatus.ACTIVE },
        ["name", "created_dt", "data"],
      );
      if (!row) throw new Exceptions.NotFound("Share link not found");
      return { name: row.name, createdAt: Number(row.created_dt), data: JSON.parse(row.data) };
    });
  }

  /** Owner-only soft delete; the link stops working immediately. */
  async revoke(userId: number, token: string): Promise<HouseDeletedDto> {
    return trace.step("SERVICE", "Revoke share link", async () => {
      const owned = { token, created_by_id: userId, record_status: RecordStatus.ACTIVE };
      const row = await this.db.findOne<ITB_HOUSE_SHARE>(HOUSE_SHARE_TABLE, owned, ["id"]);
      if (!row) throw new Exceptions.NotFound("Share link not found");
      await this.db.update<ITB_HOUSE_SHARE>(HOUSE_SHARE_TABLE, owned, { record_status: RecordStatus.DELETED });
      return { deleted: true };
    });
  }
}
