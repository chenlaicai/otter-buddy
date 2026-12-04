/** The runtime uses a sibling for the conventional sessions directory, otherwise the explicit directory itself. */
export function durableSessionDir(sessionDir: string): string {
  return sessionDir.replace(/([\\/])sessions[\\/]?$/, "$1durable-sessions");
}
