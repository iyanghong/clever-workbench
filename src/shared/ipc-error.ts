export function cleanIpcError(cause: unknown): string {
  return (cause instanceof Error ? cause.message : String(cause)).replace(
    /^(?:Error: )?Error invoking remote method '[^']+': (?:Error: )?/,
    '',
  );
}
