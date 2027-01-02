import type { AVATAR_COLOURS, AVATAR_PARTS } from "./Guestbook.constants.js";

export type GuestbookAvatar = { [K in keyof typeof AVATAR_PARTS]: (typeof AVATAR_PARTS)[K][number] } & {
  [K in (typeof AVATAR_COLOURS)[number]]: string;
};

export const GUESTBOOK_ACTIONS = ["up", "down", "left", "right", "say_hi", "say_greeting", "jump"] as const;
export type GuestbookAction = (typeof GUESTBOOK_ACTIONS)[number];

/**
 * Wedding moments the owner plays on the screen, plus the evening lights, stop, and reset (the couple off
 * the stage again). Keep in sync with fndom and docs/guestbook-protocol.md.
 */
export const GUESTBOOK_CUES = [
  "march",
  "rings",
  "kiss",
  "toast",
  "cake",
  "dance",
  "bouquet",
  "photo",
  "finale",
  "farewell",
  "lights",
  "stop",
  "reset",
] as const;
export type GuestbookCue = (typeof GUESTBOOK_CUES)[number];

const CONTROLS = ["lights", "stop", "reset"] as const;
/** The cues that play out as a moment with the couple: all but the screen's controls. */
export type GuestbookMoment = Exclude<GuestbookCue, (typeof CONTROLS)[number]>;
export const isGuestbookMoment = (cue: unknown): cue is GuestbookMoment =>
  GUESTBOOK_CUES.includes(cue as GuestbookCue) && !(CONTROLS as readonly unknown[]).includes(cue);

/** What a screen reports having played. The lights are told by how they were left, not by the switch. */
export const GUESTBOOK_PLAYED = [
  ...GUESTBOOK_CUES.filter(isGuestbookMoment),
  "lights_on",
  "lights_off",
  "stop",
  "reset",
] as const;
export type GuestbookPlayed = (typeof GUESTBOOK_PLAYED)[number];

/** A wall's `played` message, once validated. */
export interface PlayedReport {
  cue: GuestbookPlayed;
  /** Who caught the bouquet; null when nobody did. */
  catcherId: number | null;
  /** How long ago it was played: 0 unless the screen was offline then. */
  agoMs: number;
  /** The screen's number for it, its own on that page; an earlier screen gives none. */
  id?: number;
}

/** Where the couple are on a screen: yet to march in, on the stage, or gone home after everyone. */
export const GUESTBOOK_STAGES = ["away", "here", "gone"] as const;
export type GuestbookStage = (typeof GUESTBOOK_STAGES)[number];

// ── Room view (see docs/guestbook-protocol.md) ──

/** `x` and `y` in ten-thousandths of the floor; the times are what is left of a wave and a hop. */
export type ScenePosition = [guestId: number, x: number, y: number, hiMs?: number, hopMs?: number];
/** `name` is "" between moments; `catcherId` is 0 when nobody is to catch anything. */
export type SceneMoment = [name: GuestbookMoment | "", elapsedMs: number, catcherId: number];
export type SceneNote = [messageId: number, greeting: 0 | 1, remainingMs: number];
/** A note as a phone gets it: the server adds who said it and the words. */
export type RoomNote = [messageId: number, guestId: number, text: string, greeting: 0 | 1, remainingMs: number];
/** `back` are the guests who have walked in again since everyone went home. */
export type SceneStage = [stage: GuestbookStage, back: number[]];

/** What a wall reports, once validated. */
export interface SceneFrame {
  v: number;
  full: boolean;
  /** Given only to say how the screen's own switch stands: nothing else in the frame counts then. */
  off?: boolean;
  size?: [width: number, height: number];
  p?: ScenePosition[];
  moment?: SceneMoment;
  evening?: boolean;
  notes?: SceneNote[];
  stage?: SceneStage;
}

/**
 * A message choice on the guests' phones: a ready-made one by its id (fndom holds its words), or the
 * owner's own words, in English, Chinese or both, with one of fndom's icons.
 */
export type GuestbookWish = { id: string } | { icon: string; en?: string; zh?: string };

// ── Request bodies ──

export interface GuestbookJoinBody {
  nickname: string;
  avatar: GuestbookAvatar;
  /** As sent: only checked when a new guest is made, not when a phone gets its own back. */
  consentVersion?: unknown;
}

export interface GuestbookAvatarBody {
  avatar: GuestbookAvatar;
}

export interface GuestbookMessageBody {
  publicText: string | null;
  privateText: string | null;
}

export interface GuestbookCueBody {
  cue: GuestbookCue;
}

export interface GuestbookExtrasBody {
  /** As long as the number of extras wanted; a new extra takes the look at its place in the list. */
  avatars: GuestbookAvatar[];
}

/** A field absent = unchanged; creating a guestbook needs `title` and `tableCount`. */
export interface GuestbookEventBody {
  title?: string;
  tableCount?: number;
  isOpen?: boolean;
  isPaused?: boolean;
  /** 1 to 6 choices; null goes back to the standard ones. */
  wishes?: GuestbookWish[] | null;
}

/** A new guestbook: its settings, the creator's consent, and whose email reads the secret notes. */
export interface GuestbookCreateBody extends GuestbookEventBody {
  consentVersion?: unknown;
  /** The creator is one of the couple: their account's email is used, and `coupleEmail` ignored. */
  isCouple: boolean;
  coupleEmail?: string;
}

export interface GuestbookCoupleEmailBody {
  coupleEmail: string;
}

export interface GuestbookUnlockBody {
  code: string;
}

// ── Public responses (no privateText, no secrets) ──

export interface GuestbookStateDto {
  title: string;
  tableCount: number;
  isOpen: boolean;
  isPaused: boolean;
  /** The owner's message choices; null = the standard ones. */
  wishes: GuestbookWish[] | null;
}

export interface GuestbookPublicEventDto extends GuestbookStateDto {
  /** Phones key their stored session by it, so one phone can join several guestbooks. */
  guestbookId: number;
  maxMessagesPerGuest: number;
}

export interface GuestbookGuestDto {
  id: number;
  nickname: string;
  avatar: GuestbookAvatar;
}

export interface GuestbookOwnMessageDto {
  id: number;
  publicText: string | null;
  hasPrivateText: boolean;
  createdAt: number;
}

/** What a guest may still send: messages for the screen, and notes for the couple alone, apart. */
export interface GuestbookAllowanceDto {
  messagesRemaining: number;
  secretNotesRemaining: number;
}

export interface GuestbookMeDto extends GuestbookAllowanceDto {
  guestbookId: number;
  guest: GuestbookGuestDto;
  event: GuestbookStateDto;
  messages: GuestbookOwnMessageDto[];
}

export interface GuestbookJoinedDto extends GuestbookMeDto {
  guestToken: string;
}

export interface GuestbookPostedDto extends GuestbookAllowanceDto {
  message: GuestbookOwnMessageDto;
}

export interface GuestbookWallMessageDto {
  id: number;
  guestId: number;
  publicText: string;
  createdAt: number;
}

export interface GuestbookWallDto extends GuestbookStateDto {
  guests: GuestbookGuestDto[];
  messages: GuestbookWallMessageDto[];
  /** What screens have played in the last day, oldest first, for one that is opened again to go on from. */
  recent: GuestbookRecentDto[];
  /** Ids of those who have joined since the last farewell in `recent` began: they are still in the room. */
  newcomers?: number[];
  /** The server's clock as this was made, to tell from a message's time how long ago it was written. */
  now?: number;
}

export interface GuestbookRecentDto {
  cue: GuestbookPlayed;
  /** How many ms ago. */
  ago: number;
}

// ── Owner responses ──

/**
 * What deleting the signed-in user's account does to a guestbook: it is deleted; it passes to its couple,
 * another account, to manage; or it stays with its organiser and the user's email is taken off it.
 */
export type GuestbookDeletionOutcome = "deleted" | "to_couple" | "couple_email_removed";

export interface GuestbookDeletionImpactDto {
  id: number;
  title: string;
  /** Notes still there, hidden ones included. */
  secretNoteCount: number;
  /** The user is the couple: deleting the account ends their way to the secret notes. */
  isCouple: boolean;
  outcome: GuestbookDeletionOutcome;
}

/** One row of the owner's list: no secrets. */
export interface GuestbookAdminSummaryDto extends GuestbookStateDto {
  id: number;
  guestCount: number;
  /** Characters the owner added: not part of `guestCount`. */
  extraCount: number;
  messageCount: number;
  createdAt: number;
  /** False where the signed-in user is the couple and someone else made it. */
  isCreator: boolean;
  /** The creator, or the couple once the creator has no account any more. */
  canDelete: boolean;
}

export interface GuestbookAdminEventDto extends GuestbookAdminSummaryDto {
  joinToken: string;
  wallKey: string;
  /** The signed-in user's verified email is the couple's: they may unlock the secret notes. */
  isCouple: boolean;
  /** Whole for the couple, masked for anyone else. */
  coupleEmail: string;
  /** False once a secret note has arrived, for all but the couple. */
  canChangeCoupleEmail: boolean;
  /** A secret note has arrived at some time: changing the email then takes an unlock. */
  hasHadSecretNote: boolean;
}

export interface GuestbookAdminListDto {
  guestbooks: GuestbookAdminSummaryDto[];
  maxGuestbooks: number;
}

export interface GuestbookAdminGuestDto extends GuestbookGuestDto {
  messageCount: number;
  createdAt: number;
}

export interface GuestbookAdminMessageDto {
  id: number;
  guestId: number;
  nickname: string;
  publicText: string | null;
  /** Only with a verified unlock; null otherwise. */
  privateText: string | null;
  hasPrivateText: boolean;
  /** Unlocked, but this note cannot be decrypted. */
  noteUnreadable?: true;
  isHidden: boolean;
  createdAt: number;
}

// ── Replay (owner only; the day itself never carries a private note, those are asked for apart) ──

export interface GuestbookReplayGuestDto extends GuestbookGuestDto {
  createdAt: number;
}

export interface GuestbookReplayMomentDto {
  cue: GuestbookPlayed;
  catcherId: number | null;
  createdAt: number;
}

/** What is still on show of a guestbook, with when each thing happened. */
export interface GuestbookReplayDto {
  title: string;
  tableCount: number;
  guests: GuestbookReplayGuestDto[];
  messages: GuestbookWallMessageDto[];
  moments: GuestbookReplayMomentDto[];
  /** The signed-in user may unlock the secret notes to show beside it. */
  isCouple: boolean;
}

/** A private note that may be shown when the day is played back, with who wrote it. */
export interface GuestbookReplayNoteDto {
  id: number;
  guestId: number;
  nickname: string;
  text: string;
  /** It cannot be decrypted: `text` is "". */
  unreadable?: true;
  createdAt: number;
}

export interface GuestbookReplayNoteListDto {
  notes: GuestbookReplayNoteDto[];
}

export interface GuestbookAdminGuestListDto {
  guests: GuestbookAdminGuestDto[];
}

export interface GuestbookAdminMessageListDto {
  messages: GuestbookAdminMessageDto[];
  /** The request came with an unlock that still holds. */
  notesUnlocked: boolean;
}

export interface GuestbookNotesCodeSentDto {
  sent: true;
  resendInSeconds: number;
}

export interface GuestbookUnlockDto {
  token: string;
  expiresInSeconds: number;
}

export interface GuestbookCueDto {
  /** Open screens the moment was sent to; 0 = nobody is watching. */
  screens: number;
  /** Set when it was not sent: the screens say the couple are not on stage, so it waits for the march-in. */
  refused?: true;
}

export interface GuestbookUpdatedDto {
  updated: true;
}

export interface GuestbookDeletedDto {
  deleted: true;
}

// ── Operator recovery of secret notes (`GuestbookRecovery.service.ts`) ──

/** What one audit row is about. */
export const RecoveryStep = {
  /** An attempt began: written before anything is looked up. */
  REQUEST: "request",
  REASON: "reason",
  ADMIN: "admin",
  EVENT: "event",
  OUTPUT: "output",
  PROOF: "proof",
  CODE_SENT: "code_sent",
  CODE_CHECK: "code_check",
  DECRYPT: "decrypt",
  FILE: "file",
  NOTICE: "notice",
  PROOF_EXPORT: "proof_export",
  ERROR: "error",
} as const;
export type RecoveryStep = (typeof RecoveryStep)[keyof typeof RecoveryStep];

export const RecoveryOutcome = {
  STARTED: "started",
  OK: "ok",
  REFUSED: "refused",
  FAILED: "failed",
} as const;
export type RecoveryOutcome = (typeof RecoveryOutcome)[keyof typeof RecoveryOutcome];
