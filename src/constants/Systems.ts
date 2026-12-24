/** Account systems (`tb_aa_auth_user.system`). New sign-ups are allowed only under these. */
export const Systems = {
  /** fndom (the owner's apps). */
  FNDOM: "fnd",
  /** Twofold couple accounts (`couple` module). */
  COUPLE: "couple",
} as const;

export type Systems = (typeof Systems)[keyof typeof Systems];
