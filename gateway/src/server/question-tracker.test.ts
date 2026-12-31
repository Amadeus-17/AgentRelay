import { describe, expect, it } from 'vitest';
import { QuestionTracker } from './question-tracker.js';
import { questionItemId, serializeQuestionReplies } from '../shared/async-user-input.js';
import { EventJournal } from './event-journal.js';

const question = (id = 'synthetic-question') => ({ type: 'agentMessage', id, text: '', delivery: 'async',
  questions: [{ title: 'Choose?', options: ['A', 'B'] }, { title: 'Details?', options: null }] });
const reply = (indices = [0, 1]) => ({ type: 'userMessage', id: 'answer', content: [{ type: 'text',
  text: serializeQuestionReplies(indices.map(index => ({ questionItemId: questionItemId('synthetic-question', index),
    question: 'Synthetic question', answer: 'Synthetic answer' }))) }] });

describe('count-only native question summaries', () => {
  it('tracks unseen chat questions, whole-turn arrivals, repeated events and partial replies', () => {
    const tracker = new QuestionTracker();
    expect(tracker.event('turn/started', { threadId: 'unwatched', turn: { id: 'first', items: [question()] } })).toBe(true);
    expect(tracker.snapshot()).toEqual({ unwatched: 2 });
    expect(tracker.event('item/completed', { threadId: 'unwatched', item: question() })).toBe(false);
    expect(tracker.event('turn/started', { threadId: 'unwatched', turn: { id: 'goal-next', items: [] } })).toBe(false);
    expect(tracker.event('item/started', { threadId: 'unwatched', item: reply([0]) })).toBe(true);
    expect(tracker.snapshot()).toEqual({ unwatched: 1 });
    tracker.event('turn/completed', { threadId: 'unwatched', turn: { items: [reply()] } });
    expect(tracker.snapshot()).toEqual({});
    // An old history response completing after a native reply cannot resurrect it.
    expect(tracker.ingest('unwatched', [question()])).toBe(false);
    expect(tracker.snapshot()).toEqual({});
  });
  it('hydrates existing bounded history without depending on reply ordering', () => {
    const tracker = new QuestionTracker();
    tracker.ingest('history', [reply([0]), question()]);
    expect(tracker.snapshot()).toEqual({ history: 1 });
    expect(tracker.event('thread/archived', { threadId: 'history' })).toBe(true);
    expect(tracker.snapshot()).toEqual({});
  });
  it('does not infer answers from prose or malformed external data', () => {
    const tracker = new QuestionTracker();
    for (const params of [{}, { threadId: 42 }, { threadId: 'chat', turn: null }, { threadId: 'chat', turn: { items: {} } }]) {
      expect(tracker.event('turn/completed', params)).toBe(false);
    }
    tracker.ingest('chat', [null, {}, { type: 'agentMessage', id: 42, questions: question().questions },
      { ...question(), questions: [{ title: 42 }] }, { type: 'userMessage', content: [null, { type: 'text', text: 'A' }] }]);
    expect(tracker.snapshot()).toEqual({});
    tracker.ingest('chat', [question(), { type: 'userMessage', content: [{ type: 'text', text: 'A' }] }]);
    expect(tracker.snapshot()).toEqual({ chat: 2 });
  });
  it('removes reverted questions and rehydrates only retained history', () => {
    const tracker = new QuestionTracker();
    tracker.ingest('chat', [question('removed')]);
    tracker.ingest('other', [question('kept')]);
    expect(tracker.event('thread/reverted', { threadId: 'chat' })).toBe(true);
    expect(tracker.snapshot()).toEqual({ other: 2 });
    tracker.ingest('chat', [question('retained')]);
    expect(tracker.snapshot()).toEqual({ other: 2, chat: 2 });
  });
  it('bounds memory and publishes no private bodies through the global replay path', () => {
    const tracker = new QuestionTracker({ threads: 2, idsPerThread: 2 });
    for (const threadId of ['first', 'second', 'third']) tracker.ingest(threadId, [question(), question('next')]);
    expect(tracker.snapshot()).toEqual({ second: 2, third: 2 });
    const journal = new EventJournal();
    journal.append({ type: 'questions.snapshot', counts: tracker.snapshot() });
    const entries = journal.resume(journal.epoch, 0, new Set(['unrelated'])).entries;
    expect(entries).toHaveLength(1);
    expect(JSON.parse(entries[0]!.payload).counts).toEqual(tracker.snapshot());
    expect(entries[0]!.payload).not.toContain('Choose?');
    expect(entries[0]!.payload).not.toContain('Synthetic answer');
  });
  it('dismisses skipped async questions without resurrecting them on history replay', () => {
    const tracker = new QuestionTracker();
    tracker.ingest('chat', [question('q-skip')]);
    expect(tracker.snapshot()).toEqual({ chat: 2 });
    const ids = [questionItemId('q-skip', 0), questionItemId('q-skip', 1)];
    expect(tracker.dismiss('chat', ids)).toBe(true);
    expect(tracker.snapshot()).toEqual({});
    expect(tracker.dismiss('chat', ids)).toBe(false);
    expect(tracker.ingest('chat', [question('q-skip')])).toBe(false);
    expect(tracker.snapshot()).toEqual({});
  });
  it('retires earlier async prompts when an ordinary user message arrives and ignores heartbeats', () => {
    const followUp = { type: 'userMessage', id: 'ordinary', content: [{ type: 'text', text: '继续下一个问题' }] };
    const tracker = new QuestionTracker();
    tracker.ingest('other', [question()]);
    tracker.ingest('chat', [question()]);
    expect(tracker.event('item/started', { threadId: 'chat', item: followUp })).toBe(true);
    expect(tracker.snapshot()).toEqual({ other: 2 });
    expect(tracker.pendingIds('chat').size).toBe(0);
    tracker.ingest('chat', [question()]);
    expect(tracker.snapshot()).toEqual({ other: 2 });
    tracker.ingest('chat', [followUp, question('second')]);
    expect(tracker.snapshot()).toEqual({ other: 2, chat: 2 });
    tracker.ingest('chat', [{ ...followUp, id: 'hb', content: [{ type: 'text', text: '<heartbeat><current_time_iso>now</current_time_iso><instructions>hi</instructions></heartbeat>' }] }]);
    expect(tracker.snapshot()).toEqual({ other: 2, chat: 2 });
  });
  it('reconciles authoritative turn summaries without resurrecting explicitly dismissed questions', () => {
    const initial = { type: 'userMessage', id: 'u0', content: [{ type: 'text', text: '.' }] };
    const followUp = { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: '.' }] };
    const tracker = new QuestionTracker();
    // Simulate a live question falsely closed when an older initial prompt arrived out-of-order.
    tracker.ingest('chat', [question('q1')]);
    tracker.ingest('chat', [initial]);
    expect(tracker.snapshot()).toEqual({});
    // Authoritative chronological summary [initial, q1] recovers the still-live question.
    expect(tracker.reconcileSummary('chat', [initial, question('q1')])).toBe(true);
    expect(tracker.snapshot()).toEqual({ chat: 2 });
    // Explicit skip stays dismissed even on subsequent summary reconciliations.
    expect(tracker.dismiss('chat', [questionItemId('q1', 0)])).toBe(true);
    expect(tracker.reconcileSummary('chat', [initial, question('q1')])).toBe(false);
    expect(tracker.snapshot()).toEqual({ chat: 1 });
    // A newer follow-up message after q1 closes the remaining question.
    expect(tracker.reconcileSummary('chat', [initial, question('q1'), followUp])).toBe(true);
    expect(tracker.snapshot()).toEqual({});
  });
  it('never resurrects an explicitly replied mid-turn question when summary omits the mid-turn reply', () => {
    const initial = { type: 'userMessage', id: 'u0', content: [{ type: 'text', text: '.' }] };
    const tracker = new QuestionTracker();
    expect(tracker.reconcileSummary('chat', [initial, question('synthetic-question')])).toBe(true);
    expect(tracker.snapshot()).toEqual({ chat: 2 });
    // Real mid-turn reply arrives via live item/completed or thread/items/list.
    expect(tracker.ingest('chat', [reply([0, 1])])).toBe(true);
    expect(tracker.snapshot()).toEqual({});
    // Later probeActiveThreadQuestions summary omits mid-turn reply: must remain closed!
    expect(tracker.reconcileSummary('chat', [initial, question('synthetic-question')])).toBe(false);
    expect(tracker.snapshot()).toEqual({});
  });
});
