export interface AgentCommand {
  command: string;
  label: string;
  description: string;
  kind: 'command' | 'skill';
  insertText?: string;
}
