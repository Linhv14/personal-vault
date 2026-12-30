import {
  deriveAuthKey,
  deriveMasterKey,
  deriveWrappingKey,
  open as openSealed,
} from "#core/crypto.js";
import { toBase64 } from "#core/bytes.js";
import { ApiError } from "./api.js";
import { getLocal } from "./storage.js";

export async function requireAuthKey(password: string): Promise<string> {
  const authKey = await currentAuthKey(password);
  if (!authKey) {
    throw new ApiError("error.crypto.wrong_password", 403);
  }
  return authKey;
}

export async function currentAuthKey(password: string): Promise<string | null> {
  const local = await getLocal();
  if (!local.email || !local.kdf || !local.wrappedVaultKey) {
    return null;
  }
  try {
    const masterKey = await deriveMasterKey(local.email, password, local.kdf);
    await openSealed(await deriveWrappingKey(masterKey), local.wrappedVaultKey);
    return toBase64(await deriveAuthKey(masterKey));
  } catch {
    return null;
  }
}
