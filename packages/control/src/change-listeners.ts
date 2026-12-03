export function notifyChangeListeners(listeners: ReadonlySet<() => void>): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Observers are independent of one another and of the daemon connection.
    }
  }
}
