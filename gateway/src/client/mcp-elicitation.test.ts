import { describe, expect, it } from 'vitest';
import { elicitationResponse, readElicitation } from './mcp-elicitation';

describe('readElicitation and elicitationResponse', () => {
  const mcpToolParams = {
    threadId: '01a2c227-bc70-7462-a7ac-df553d527812',
    turnId: '01a2c227-d5ed-7743-9559-2a2f9eb71764',
    serverName: 'cross_agent_reader',
    mode: 'form',
    message: 'Allow the cross_agent_reader MCP server to run tool "read_agy_transcript"?',
    requestedSchema: { type: 'object', properties: {} },
    _meta: {
      codex_approval_kind: 'mcp_tool_call',
      persist: ['session', 'always'],
      tool_name: 'read_agy_transcript',
      tool_params_display: [
        { name: 'conversationId', value: '69c94140-349e-4342-b082-6264af4ee75a', display_name: 'conversationId' },
        { name: 'includeThinking', value: false, display_name: 'includeThinking' }
      ]
    }
  };

  it('parses Codex Desktop MCP tool approval elicitation with tool parameters and persistence options', () => {
    const card = readElicitation(mcpToolParams);
    expect(card.server).toBe('cross_agent_reader');
    expect(card.fields).toEqual([]);
    expect(card.options.map(o => o.decision)).toEqual(['accept', 'acceptForSession', 'acceptAlways', 'decline']);
    expect(card.context).toContain('MCP · cross_agent_reader');
    expect(card.context).toContain('conversationId: 69c94140-349e-4342-b082-6264af4ee75a');
    expect(card.context).toContain('includeThinking: false');
  });

  it('builds valid native accept/persist/decline responses', () => {
    const card = readElicitation(mcpToolParams);
    expect(elicitationResponse(card, 'accept')).toEqual({ action: 'accept', content: {}, _meta: null });
    expect(elicitationResponse(card, 'acceptForSession')).toEqual({ action: 'accept', content: {}, _meta: { persist: 'session' } });
    expect(elicitationResponse(card, 'acceptAlways')).toEqual({ action: 'accept', content: {}, _meta: { persist: 'always' } });
    expect(elicitationResponse(card, 'decline')).toEqual({ action: 'decline', content: null, _meta: null });
  });
});
