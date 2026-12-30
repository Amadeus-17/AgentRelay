import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ApprovalDock } from './ApprovalDock';
import { QuestionCard } from './QuestionDock';

describe('approval rendering with real React', () => {
  it('keeps unknown request diagnostics visible in a collapsed disclosure without inventing approval actions', () => {
    const html = renderToStaticMarkup(createElement(ApprovalDock, {
      requests: [{ requestId: 'unknown', method: 'future/native/requestApproval', params: { reason: '<unsafe>', value: 'x'.repeat(25_000) } }],
      onRespond: vi.fn(), onError: vi.fn()
    }));
    expect(html).toContain('需要在 Desktop 处理');
    expect(html).toContain('复制请求');
    expect(html).toContain('<details class="approval-details">');
    expect(html).toContain('future/native/requestApproval');
    expect(html).toContain('&lt;unsafe&gt;');
    expect(html).not.toContain('x'.repeat(20_000));
    expect(html).not.toContain('允许一次');
    expect(html).not.toContain('<details class="approval-details" open');
  });

  it('starts real native question choices unselected with submission disabled and skip enabled', () => {
    const html = renderToStaticMarkup(createElement(QuestionCard, {
      group: { id: 'question', questions: [{ id: 'choice', title: 'Choose?', options: ['A', 'B'] }] },
      disabled: false, onSubmit: vi.fn(), onSkip: vi.fn(), onError: vi.fn()
    }));
    expect(html.match(/aria-pressed="false"/g)).toHaveLength(2);
    expect(html).not.toContain('aria-pressed="true"');
    expect(html).toContain('class="primary-button" disabled=""');
    expect(html).toContain('class="secondary-button">跳过</button>');
  });

  it('renders skip button for Codex item/tool/requestUserInput while preserving cancel for Antigravity', () => {
    const codexHtml = renderToStaticMarkup(createElement(ApprovalDock, {
      agentName: 'Codex',
      requests: [{
        requestId: 'q-codex',
        method: 'item/tool/requestUserInput',
        params: {
          threadId: 't1',
          questions: [{ id: 'q1', header: '范围', question: '请选择范围', options: [{ label: '全部' }] }],
        },
      }],
      onRespond: vi.fn(), onError: vi.fn(),
    }));
    expect(codexHtml).toContain('提交回答');
    expect(codexHtml).toContain('class="secondary-button">跳过</button>');
    expect(codexHtml).not.toContain('取消提问');

    const agyHtml = renderToStaticMarkup(createElement(ApprovalDock, {
      agentName: 'Antigravity',
      requests: [{
        requestId: 'q-agy',
        method: 'item/tool/requestUserInput',
        params: {
          threadId: 't2',
          canCancel: true,
          questions: [{ id: 'q1', header: '范围', question: '请选择范围', options: [{ label: '全部' }] }],
        },
      }],
      onRespond: vi.fn(), onError: vi.fn(),
    }));
    expect(agyHtml).toContain('取消提问');
    expect(agyHtml).not.toContain('>跳过<');
  });

  it('renders item/tool/requestOptionPicker with selectable options, freeform input and skip button', () => {
    const html = renderToStaticMarkup(createElement(ApprovalDock, {
      requests: [{
        requestId: 'opt-1',
        method: 'item/tool/requestOptionPicker',
        params: {
          threadId: 't1',
          question: 'Pick a target framework',
          options: [{ label: 'React', description: 'UI library' }, { label: 'Vue' }],
          allowMultiple: true,
          submitLabel: '确认选择',
          skipLabel: '暂不选择',
        },
      }],
      onRespond: vi.fn(), onError: vi.fn(),
    }));
    expect(html).toContain('Pick a target framework');
    expect(html).toContain('React');
    expect(html).toContain('UI library');
    expect(html).toContain('确认选择');
    expect(html).toContain('暂不选择');
    expect(html).toContain('自定义补充内容');
  });

  it('marks openai/userVerification and browser_auth elicitations desktop-only without offering allow', () => {
    const html = renderToStaticMarkup(createElement(ApprovalDock, {
      requests: [
        {
          requestId: 'uv-1',
          method: 'mcpServer/elicitation/request',
          params: {
            threadId: 't1',
            serverName: 'codex_apps',
            mode: 'openai/userVerification',
            title: 'Verify identity',
            description: 'Touch ID required',
          },
        },
        {
          requestId: 'ba-1',
          method: 'mcpServer/elicitation/request',
          params: {
            threadId: 't1',
            serverName: 'password_manager',
            mode: 'form',
            message: 'Fill credentials?',
            _meta: { codex_approval_kind: 'browser_auth' },
          },
        },
      ],
      onRespond: vi.fn(), onError: vi.fn(),
    }));
    expect(html).toContain('Verify identity');
    expect(html).toContain('WebAuthn');
    expect(html).toContain('密码管理器');
    expect(html).not.toContain('允许一次');
    expect(html).toContain('拒绝');
  });

  it('renders custom confirm title and target for Antigravity/Claude tool approvals', () => {
    const html = renderToStaticMarkup(createElement(ApprovalDock, {
      agentName: 'Antigravity',
      singleRequestDecisions: true,
      requests: [{
        requestId: 'mcp-1',
        method: 'item/permissions/requestApproval',
        params: {
          threadId: 't1',
          permissionKind: 'confirm',
          permissionTitle: '允许调用 MCP 工具？',
          reason: '请求调用 MCP · github / create_issue',
          permissions: { action: 'mcp_tool', target: 'MCP · github / create_issue' },
          availableDecisions: ['decline', 'accept'],
        },
      }],
      onRespond: vi.fn(), onError: vi.fn(),
    }));
    expect(html).toContain('允许调用 MCP 工具？');
    expect(html).toContain('MCP · github / create_issue');
    expect(html).toContain('允许一次');
    expect(html).toContain('拒绝');
  });
});
