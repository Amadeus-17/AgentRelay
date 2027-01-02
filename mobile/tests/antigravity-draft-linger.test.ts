import { describe, expect, it } from 'vitest';
import { matchesSubmittedDraft, shouldHideSubmittedDraft } from '../src/antigravity';

describe('Antigravity submitted-draft linger guard', () => {
  it('hides an accepted draft immediately on re-entry while keeping in-flight pending drafts intact', () => {
    expect(shouldHideSubmittedDraft('hello world', 2, {
      status: 'accepted', text: 'hello world', draftText: 'hello world', draftRevision: 2,
    })).toBe(true);

    expect(shouldHideSubmittedDraft('hello world', 0, {
      status: 'accepted', text: 'hello world', draftText: 'hello world', draftRevision: 4,
    })).toBe(true);

    expect(shouldHideSubmittedDraft('hello world', 2, {
      status: 'pending', text: 'hello world', draftText: 'hello world', draftRevision: 2,
    })).toBe(false);
  });

  it('reveals the draft immediately if the op becomes unknown so unsent text is never lost', () => {
    expect(shouldHideSubmittedDraft('hello world', 2, {
      status: 'unknown', text: 'hello world', draftText: 'hello world', draftRevision: 2,
    })).toBe(false);
  });

  it('never hides or wipes a newer draft edited in the same session', () => {
    expect(shouldHideSubmittedDraft('new message', 3, {
      status: 'accepted', text: 'old message', draftText: 'old message', draftRevision: 2,
    })).toBe(false);

    expect(matchesSubmittedDraft('old message', 4, {
      text: 'old message', draftText: 'old message', draftRevision: 2,
    })).toBe(false);
  });

  it('still clears stale drafts after WebView reload when revision reset to 0 and text matches', () => {
    expect(matchesSubmittedDraft('hello world', 0, {
      text: 'hello world', draftText: 'hello world', draftRevision: 7,
    })).toBe(true);
  });
});
