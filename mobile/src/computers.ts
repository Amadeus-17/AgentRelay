export type Computer = { id: string; name: string; origin: string; expired?: boolean };
export type Binding = { computerId?: string; connectionVersion?: number };
export function sameConnection(a: Binding, b: Binding) {
  return a.computerId === b.computerId && a.connectionVersion === b.connectionVersion;
}

export function belongsToComputer(key: string, origin: string) {
  if (key === 'agentrelay.voice.archiveAudio:' + origin || key === 'deskduo:antigravity-new-chat:' + origin || key === 'deskduo:new-chat:' + origin ||
      key.startsWith('agentrelay.workbench.v1:' + origin + ':')) return true;
  const prefix = JSON.stringify([origin]).slice(0, -1) + ',';
  if (['dd.codex.skippedQuestions:', 'deskduo:provider-operation:', 'deskduo-antigravity-control:']
      .some(name => key.startsWith(name + prefix))) return true;
  if (!key.startsWith('["agent-')) return false;
  try {
    const [name, , host] = JSON.parse(key);
    return (name === 'agent-model' || name === 'agent-permission') && host === origin;
  } catch { return false; }
}

export function notificationComputer(computers: Computer[] | undefined, target: { gateway: string; computerId?: string }) {
  return computers?.find(row => row.origin === target.gateway && (!target.computerId || row.id === target.computerId));
}
