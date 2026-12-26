/** Bound the stop and the wait for idle together. A late receipt must never trigger a send. */
export async function waitForInterrupt<T>(stop: Promise<unknown>, ready: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 6000;
  const timeout = new Error('等待停止超时，新消息未发送，草稿已保留。请核对原对话。');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([stop, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(timeout), 6000);
    })]);
  } finally { clearTimeout(timer); }
  while (Date.now() < deadline) {
    const result = ready();
    if (result !== undefined) return result;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw timeout;
}
