import type { AVATAR_COLOURS, AVATAR_PARTS } from "./Guestbook.constants.js";

export type GuestbookAvatar = { [K in keyof typeof AVATAR_PARTS]: (typeof AVATAR_PARTS)[K][number] } & {
  [K in (typeof AVATAR_COLOURS)[number]]: string;
};

export const GUESTBOOK_ACTIONS = ["up", "down", "left", "right", "say_hi", "say_greeting"] as const;
export type GuestbookAction = (typeof GUESTBOOK_ACTIONS)[number];

// ── Request bodies ──

export interface GuestbookJoinBody {
  nickname: string;
  tableNo: number;
  avatar: GuestbookAvatar;
}

export interface GuestbookAvatarBody {
  avatar: GuestbookAvatar;
}

export interface GuestbookMessageBody {
  publicText: string | null;
  privateText: string | null;
}

/** A field absent = unchanged; creating the guestbook needs `title` and `tableCount`. */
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
  maxGuestsPerTable: number;
  maxMessagesPerGuest: number;
  fullTables: number[];
}

export interface GuestbookGuestDto {
  id: number;
  nickname: string;
  tableNo: number;
  avatar: GuestbookAvatar;
}

export interface GuestbookOwnMessageDto {
  id: number;
  publicText: string | null;
  hasPrivateText: boolean;
  createdAt: number;
}

export interface GuestbookMeDto {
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

// ── Organiser responses ──

export interface GuestbookAdminEventDto extends GuestbookStateDto {
  joinToken: string;
  wallKey: string;
  guestCount: number;
  messageCount: number;
  createdAt: number;
}

export interface GuestbookAdminEventResultDto {
  event: GuestbookAdminEventDto | null;
}

export interface GuestbookAdminGuestDto extends GuestbookGuestDto {
  messageCount: number;
  createdAt: number;
}

export interface GuestbookAdminMessageDto {
  id: number;
  guestId: number;
  nickname: string;
  tableNo: number;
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

export interface GuestbookUpdatedDto {
  updated: true;
}

export interface GuestbookDeletedDto {
  deleted: true;
}
