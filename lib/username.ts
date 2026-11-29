export const USERNAME_REGEX = /^[a-z0-9_.]{3,30}$/;

export const RESERVED_USERNAMES = new Set([
  "admin",
  "administrator",
  "root",
  "system",
  "support",
  "help",
  "zline",
  "zlineapp",
  "official",
  "security",
  "moderator",
  "mod",
  "staff",
  "billing",
  "api",
  "auth",
  "login",
  "register",
  "signup",
  "settings",
  "null",
  "undefined",
]);

export function normalizeUsername(input: string): string {
  if (!input) return "";
  let cleaned = input.trim().toLowerCase();
  if (cleaned.startsWith("@")) {
    cleaned = cleaned.substring(1);
  }
  return cleaned;
}

export function isValidUsername(username: string): { valid: boolean; error?: string } {
  const normalized = normalizeUsername(username);
  if (!normalized) {
    return { valid: false, error: "Username is required" };
  }
  if (normalized.length < 3) {
    return { valid: false, error: "Username must be at least 3 characters" };
  }
  if (normalized.length > 30) {
    return { valid: false, error: "Username must be at most 30 characters" };
  }
  if (!USERNAME_REGEX.test(normalized)) {
    return {
      valid: false,
      error: "Username can only contain lowercase letters, numbers, underscores, and dots",
    };
  }
  if (RESERVED_USERNAMES.has(normalized)) {
    return {
      valid: false,
      error: "This username is reserved and cannot be claimed",
    };
  }
  return { valid: true };
}
