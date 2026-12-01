import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { ITB_SUGGESTION_PACKING } from "../models/databases/tb_suggestion_packing.js";
import { ITB_SUGGESTION_NOTE } from "../models/databases/tb_suggestion_note.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import {
  NoteSuggestionBody,
  NoteSuggestionDto,
  PackingSuggestionBody,
  PackingSuggestionDto,
  SuggestionDeletedDto,
} from "./Suggestion.types.js";
import { trace } from "../utils/logging/Trace.js";

const SUGGESTION_PACKING_TABLE = "tb_suggestion_packing";
const SUGGESTION_NOTE_TABLE = "tb_suggestion_note";

function toPackingDto(row: ITB_SUGGESTION_PACKING): PackingSuggestionDto {
  return {
    id: row.id,
    tripType: row.trip_type,
    label: row.label,
    labelKey: row.label_key,
    category: row.category,
  };
}

function toNoteDto(row: ITB_SUGGESTION_NOTE): NoteSuggestionDto {
  return {
    id: row.id,
    country: row.country,
    title: row.title,
    url: row.url,
    category: row.category,
    mandatory: !!row.mandatory,
    minDaysBeforeArrival: row.min_days_before_arrival,
    maxAdvanceHours: row.max_advance_hours,
    notes: row.notes,
  };
}

/** Admin-curated trip suggestions: packing items (all trips) and country notes (visas, arrival cards). */
export class SuggestionService {
  constructor(private readonly db: KnexSqlUtilities) {}

  getAllPacking(): Promise<PackingSuggestionDto[]> {
    return trace.step("SERVICE", "List packing suggestions", async () => {
      const rows = await this.db.find<ITB_SUGGESTION_PACKING>(
        SUGGESTION_PACKING_TABLE,
        { record_status: RecordStatus.ACTIVE },
        { orderBy: "trip_type" },
      );
      return rows.map(toPackingDto);
    });
  }

  createPacking(body: PackingSuggestionBody): Promise<PackingSuggestionDto> {
    return trace.step("SERVICE", "Create packing suggestion", async () => {
      const row = await this.db.insert<ITB_SUGGESTION_PACKING>(SUGGESTION_PACKING_TABLE, {
        trip_type: body.tripType,
        label: body.label,
        label_key: body.labelKey,
        category: body.category,
        record_status: RecordStatus.ACTIVE,
        created_dt: Date.now(),
      });
      return toPackingDto(row);
    });
  }

  async deletePacking(id: number): Promise<SuggestionDeletedDto> {
    return trace.step("SERVICE", "Delete packing suggestion", async () => {
      await this.db.update<ITB_SUGGESTION_PACKING>(
        SUGGESTION_PACKING_TABLE,
        { id },
        { record_status: RecordStatus.DELETED },
      );
      return { deleted: true };
    });
  }

  /** Exact, case-insensitive country match: the list is small and curated, so no fuzzy search. */
  getNotesByCountry(country: string): Promise<NoteSuggestionDto[]> {
    return trace.step("SERVICE", "List note suggestions", async () => {
      const rows = await this.db.find<ITB_SUGGESTION_NOTE>(
        SUGGESTION_NOTE_TABLE,
        { record_status: RecordStatus.ACTIVE },
        { extraWhere: (q) => q.whereRaw("LOWER(country) = LOWER(?)", [country]), orderBy: "id" },
      );
      return rows.map(toNoteDto);
    });
  }

  createNote(body: NoteSuggestionBody): Promise<NoteSuggestionDto> {
    return trace.step("SERVICE", "Create note suggestion", async () => {
      const row = await this.db.insert<ITB_SUGGESTION_NOTE>(SUGGESTION_NOTE_TABLE, {
        country: body.country,
        title: body.title,
        url: body.url,
        category: body.category,
        mandatory: body.mandatory ? 1 : 0,
        min_days_before_arrival: body.minDaysBeforeArrival,
        max_advance_hours: body.maxAdvanceHours,
        notes: body.notes,
        record_status: RecordStatus.ACTIVE,
        created_dt: Date.now(),
      });
      return toNoteDto(row);
    });
  }

  async deleteNote(id: number): Promise<SuggestionDeletedDto> {
    return trace.step("SERVICE", "Delete note suggestion", async () => {
      await this.db.update<ITB_SUGGESTION_NOTE>(SUGGESTION_NOTE_TABLE, { id }, { record_status: RecordStatus.DELETED });
      return { deleted: true };
    });
  }
}
