/** Tracks whether asynchronous work still belongs to the current selection. */
export function createRequestVersion() {
  let version = 0;
  return {
    advance() {
      version++;
    },
    check() {
      const current = version;
      return () => version === current;
    },
  };
}
