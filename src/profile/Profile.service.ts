import { ITB_AA_AUTH_USER } from "../models/databases/tb_aa_auth_user.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { RecordStatus } from "../constants/RecordStatus.js";
import { signToken } from "../token/Token.service.js";
import { parseRoles } from "../auth/Permission.js";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { ProfileCountryDto, ProfilePhotoDto, ProfilePhotoUpdatedDto, ProfileUsernameDto } from "./Profile.types.js";
import { trace } from "../utils/logging/Trace.js";

const USER_TABLE = "tb_aa_auth_user";
// Older rows stored raw base64 without the data-URL header; they were always JPEG.
const LEGACY_PHOTO_PREFIX = "data:image/jpeg;base64,";
const DATA_URL_SCHEME = "data:";

/** All methods act on the logged-in user's active row, looked up by id (from the DB-verified JWT). */
export class ProfileService {
  constructor(private db: KnexSqlUtilities) {}

  getCountry(userId: number): Promise<ProfileCountryDto> {
    return trace.step("SERVICE", "Get country", async () => {
      const user = await this.db.findOne<ITB_AA_AUTH_USER>(USER_TABLE, activeUser(userId), ["country"]);
      return { country: user?.country || null };
    });
  }

  updateCountry(userId: number, country: string | null): Promise<ProfileCountryDto> {
    return trace.step("SERVICE", "Update country", async () => {
      await this.db.update<ITB_AA_AUTH_USER>(USER_TABLE, activeUser(userId), { country });
      return { country };
    });
  }

  getProfilePhoto(userId: number): Promise<ProfilePhotoDto> {
    return trace.step("SERVICE", "Get profile photo", async () => {
      const user = await this.db.findOne<ITB_AA_AUTH_USER>(USER_TABLE, activeUser(userId), ["pfp_picture_blob"]);
      const blob = user?.pfp_picture_blob;
      if (!blob) return { blobString: null };

      // LONGBLOB comes back as a Buffer.
      const decoded = Buffer.from(blob as unknown as Buffer).toString("utf8");
      return { blobString: decoded.startsWith(DATA_URL_SCHEME) ? decoded : `${LEGACY_PHOTO_PREFIX}${decoded}` };
    });
  }

  async updateProfilePhoto(userId: number, dataUrl: string): Promise<ProfilePhotoUpdatedDto> {
    return trace.step("SERVICE", "Update profile photo", async () => {
      await this.db.update<ITB_AA_AUTH_USER>(USER_TABLE, activeUser(userId), { pfp_picture_blob: dataUrl });
      return { updated: true };
    });
  }

  /**
   * Renames the user and re-issues their JWT (the username is in the token and in the
   * DB-revocation key `username_system`). Returns the new token for the controller to set as a cookie.
   */
  async updateUsername(
    userId: number,
    newUsername: string,
    system: string,
  ): Promise<ProfileUsernameDto & { token: string }> {
    return trace.step("SERVICE", "Update username", async () => {
      const user = await this.db.findOne<ITB_AA_AUTH_USER>(USER_TABLE, activeUser(userId), ["*"]);
      if (!user) throw new Exceptions.NotFound("User not found");

      const newUsernameSystem = `${newUsername}_${system}`;
      const conflict = await this.db.findOne<ITB_AA_AUTH_USER>(
        USER_TABLE,
        { username_system: newUsernameSystem, record_status: RecordStatus.ACTIVE },
        ["id"],
      );
      if (conflict) throw new Exceptions.UsernameAlreadyTaken();

      const token = signToken({
        id: userId,
        username: newUsername,
        system,
        roles: parseRoles(user.roles),
        lastLoggedInDt: user.last_logged_in_dt,
      });
      await this.db.update<ITB_AA_AUTH_USER>(USER_TABLE, activeUser(userId), {
        username: newUsername,
        username_system: newUsernameSystem,
        token,
      });

      return { token, username: newUsername };
    });
  }
}

function activeUser(userId: number) {
  return { id: userId, record_status: RecordStatus.ACTIVE };
}
