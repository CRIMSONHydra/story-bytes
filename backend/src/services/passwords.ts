/** argon2id with the library's defaults (19 MiB, 2 passes, 1 lane); verification is constant time. */

import { hash, verify } from '@node-rs/argon2';

export const MIN_PASSWORD_CHARS = 12;
/** Hashing cost grows with the input, so it is bounded. */
export const MAX_PASSWORD_CHARS = 200;

export const hashPassword = (password: string): Promise<string> => hash(password);

let decoy: Promise<string> | null = null;

/**
 * False for a wrong password, a missing hash or one that is not argon2 (the local account's). Those
 * still cost one verification, so timing does not tell which emails exist.
 */
export const verifyPassword = async (stored: string | null, password: string): Promise<boolean> => {
  if (stored?.startsWith('$argon2')) return verify(stored, password);
  decoy ??= hashPassword('no account has this password');
  await verify(await decoy, password);
  return false;
};
