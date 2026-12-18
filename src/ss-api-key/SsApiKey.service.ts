import crypto from "crypto";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { sha256Hex } from "../utils/HashUtilities.js";
import { ITB_SIRI_API_KEY } from "../models/databases/tb_siri_api_key.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { SsApiKeyGeneratedDto, SsApiKeyRevokedDto, SsApiKeyStatusDto } from "./SsApiKey.types.js";
import { trace } from "../utils/logging/Trace.js";

/** Prefix stored in `api_key_prefix` and shown as `ss_<hex>`; `RequestApiKeyFilter("ss")` accepts it. */
export const SS_KEY_PREFIX = "ss";

const SIRI_API_KEY_TABLE = "tb_siri_api_key";
const KEY_RANDOM_BYTES = 32;
const KEY_HINT_LENGTH = 5;
const DEFAULT_KEY_NAME = "Siri Shortcuts";

const NO_KEY: SsApiKeyStatusDto = { hasKey: false, name: null, createdDt: null, keyHint: null };

/**
 * The "ss_" API key used by every Siri Shortcuts / Scriptable integration
 * (Apple Pay ingestion, to-do widget). One active key per user; only its SHA-256 hash is stored.
 */
export class SsApiKeyService {
  constructor(private readonly db: KnexSqlUtilities) {}

  getKeyStatus(userId: number): Promise<SsApiKeyStatusDto> {
    return trace.step("SERVICE", "Get API key status", async () => {
      const existing = await this.db.findOne<ITB_SIRI_API_KEY>(
        SIRI_API_KEY_TABLE,
        { user_id: userId, record_status: RecordStatus.ACTIVE },
        ["id", "name", "key_hint", "created_dt"],
      );
      if (!existing) return NO_KEY;
      return {
        hasKey: true,
        name: existing.name ?? null,
        createdDt: existing.created_dt,
        keyHint: existing.key_hint ?? null,
      };
    });
  }

  /** Revokes the current key (if any) and issues a new one. The raw key is only ever returned here. */
  generateKey(userId: number): Promise<SsApiKeyGeneratedDto> {
    return trace.step("SERVICE", "Generate API key", async () => {
      const now = Date.now();

      await this.deactivateActiveKey(userId, now);

      const rawValue = crypto.randomBytes(KEY_RANDOM_BYTES).toString("hex");
      await this.db.insert<ITB_SIRI_API_KEY>(SIRI_API_KEY_TABLE, {
        user_id: userId,
        api_key_prefix: SS_KEY_PREFIX,
        api_key_hash: sha256Hex(rawValue),
        key_hint: rawValue.slice(0, KEY_HINT_LENGTH),
        name: DEFAULT_KEY_NAME,
        created_dt: now,
        created_by_id: userId,
        record_status: RecordStatus.ACTIVE,
      });

      return { key: `${SS_KEY_PREFIX}_${rawValue}` };
    });
  }

  /**
   * Renames the active key's label only. The key value/hash is untouched, so an
   * already-configured Shortcut keeps working (unlike generateKey).
   */
  renameKey(userId: number, name: string): Promise<SsApiKeyStatusDto> {
    return trace.step("SERVICE", "Rename API key", async () => {
      const activeKey = { user_id: userId, record_status: RecordStatus.ACTIVE };

      const existing = await this.db.findOne<ITB_SIRI_API_KEY>(SIRI_API_KEY_TABLE, activeKey, ["id"]);
      if (!existing) throw new Exceptions.NotFound("No active API key");

      await this.db.update<ITB_SIRI_API_KEY>(SIRI_API_KEY_TABLE, activeKey, {
        name,
        updated_dt: Date.now(),
        updated_by_id: userId,
      });
      return this.getKeyStatus(userId);
    });
  }

  async revokeKey(userId: number): Promise<SsApiKeyRevokedDto> {
    return trace.step("SERVICE", "Revoke API key", async () => {
      await this.deactivateActiveKey(userId, Date.now());
      return { revoked: true };
    });
  }

  private async deactivateActiveKey(userId: number, now: number): Promise<void> {
    await this.db.update<ITB_SIRI_API_KEY>(
      SIRI_API_KEY_TABLE,
      { user_id: userId, record_status: RecordStatus.ACTIVE },
      { record_status: RecordStatus.DELETED, updated_dt: now, updated_by_id: userId },
    );
  }
}
