// Small helpers for pulling typed fields out of loosely-typed JSON records
// (provider event payloads, tool call args, etc). Shared by agent-provider.ts
// and agent-usage.ts — kept in their own module so neither has to import the
// other just for these.

export const jsonRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null
    ? value as Record<string, unknown>
    : undefined;

export const stringField = (
  record: Record<string, unknown>,
  field: string,
): string | undefined => {
  const value = record[field];
  return typeof value === "string" ? value : undefined;
};

export const numberField = (
  record: Record<string, unknown>,
  field: string,
): number | undefined => {
  const value = record[field];
  return typeof value === "number" ? value : undefined;
};
