/** CLI usage error thrown on invalid commands, flags, or option values. */
export class UsageError extends Error {}

/**
 * Walks `--flag value` / `--flag=value` options in `argv`, invoking `onFlag(flag, take)` for each token.
 * `take()` returns the inline `=` value or consumes the next token, throwing UsageError if missing.
 */
export function parseFlags(
  argv: readonly string[],
  onFlag: (flag: string, take: () => string) => void,
): void {
  for (let i = 0; i < argv.length; i += 1) {
    let flag = argv[i] ?? "";
    let value: string | undefined;
    const eq = flag.indexOf("=");
    if (flag.startsWith("--") && eq !== -1) {
      value = flag.slice(eq + 1);
      flag = flag.slice(0, eq);
    }
    const take = () => {
      if (value !== undefined) return value;
      i += 1;
      const next = argv[i];
      if (next === undefined || next.startsWith("--"))
        throw new UsageError(`${flag} needs a value`);
      return next;
    };
    onFlag(flag, take);
  }
}
