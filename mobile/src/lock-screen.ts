export function lockScreenPolicy(enabled: () => Promise<boolean>, disconnect: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  return (visible: boolean) => {
    const current = ++generation;
    clearTimeout(timer);
    if (visible) return;
    timer = setTimeout(async () => {
      // A failed native query is not permission to tear down a live socket.
      if (!await enabled().catch(() => true) && generation === current) disconnect();
    }, 120_000);
  };
}
