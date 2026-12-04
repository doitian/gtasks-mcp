export function parseAllowedEmails(value: string | undefined | null): string[] {
  return String(value ?? "")
    .split(/[\s,;]+/)
    .map(entry => entry.trim().toLowerCase())
    .filter(Boolean);
}

export function isEmailAllowed(value: string | undefined | null, email: string | undefined | null): boolean {
  const target = String(email ?? "").trim().toLowerCase();
  const at = target.lastIndexOf("@");
  if (at <= 0 || at === target.length - 1) return false;
  const domain = target.slice(at + 1);
  return parseAllowedEmails(value).some(entry => {
    if (entry === "*") return true;
    if (entry.startsWith("*@")) return domain === entry.slice(2);
    if (entry.startsWith("@")) return domain === entry.slice(1);
    return entry === target;
  });
}