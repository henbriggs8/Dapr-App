// Drizzle preserves the pg driver error in Error.cause.
export function violatesUniqueConstraint(error: unknown, constraint: string): boolean {
  if (!(error instanceof Error)) return false;
  const pg = ("code" in error ? error : error.cause) as { code?: string; constraint?: string } | undefined;
  return pg?.code === "23505" && pg.constraint === constraint;
}
