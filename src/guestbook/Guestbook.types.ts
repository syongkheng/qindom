import type { AVATAR_COLOURS, AVATAR_PARTS } from "./Guestbook.constants.js";

export type GuestbookAvatar = { [K in keyof typeof AVATAR_PARTS]: (typeof AVATAR_PARTS)[K][number] } & {
  [K in (typeof AVATAR_COLOURS)[number]]: string;
};

export const GUESTBOOK_ACTIONS = ["up", "down", "left", "right", "say_hi", "say_greeting", "jump"] as const;
export type GuestbookAction = (typeof GUESTBOOK_ACTIONS)[number];

/**
 * Wedding moments the owner plays on the screen, plus the evening lights and stop. Keep in sync with
 * fndom and docs/guestbook-protocol.md.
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
  "lights",
  "stop",
] as const;
export type GuestbookCue = (typeof GUESTBOOK_CUES)[number];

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

/** A field absent = unchanged; creating a guestbook needs `title` and `tableCount`. */
export interface GuestbookEventBody {
  title?: string;
  tableCount?: number;
  isOpen?: boolean;
  isPaused?: boolean;
}

// ── Public responses (no privateText, no secrets) ──

export interface GuestbookStateDto {
  title: string;
  tableCount: number;
  isOpen: boolean;
  isPaused: boolean;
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

export interface GuestbookMeDto {
  guestbookId: number;
  guest: GuestbookGuestDto;
  event: GuestbookStateDto;
  messages: GuestbookOwnMessageDto[];
  messagesRemaining: number;
}

export interface GuestbookJoinedDto extends GuestbookMeDto {
  guestToken: string;
}

export interface GuestbookPostedDto {
  message: GuestbookOwnMessageDto;
  messagesRemaining: number;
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
}

// ── Owner responses ──

/** One row of the owner's list: no secrets. */
export interface GuestbookAdminSummaryDto extends GuestbookStateDto {
  id: number;
  guestCount: number;
  messageCount: number;
  createdAt: number;
}

export interface GuestbookAdminEventDto extends GuestbookAdminSummaryDto {
  joinToken: string;
  wallKey: string;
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
  privateText: string | null;
  isHidden: boolean;
  createdAt: number;
}

export interface GuestbookAdminGuestListDto {
  guests: GuestbookAdminGuestDto[];
}

export interface GuestbookAdminMessageListDto {
  messages: GuestbookAdminMessageDto[];
}

export interface GuestbookCueDto {
  /** Open screens the moment was sent to; 0 = nobody is watching. */
  screens: number;
}

export interface GuestbookUpdatedDto {
  updated: true;
}

export interface GuestbookDeletedDto {
  deleted: true;
}
