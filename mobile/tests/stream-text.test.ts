import { describe, expect, it } from 'vitest';
import { mergeStreamText, OrderedTextStream } from '../src/stream-text';

describe('stream-text', () => {
  it('merges overlapping prefixes and repeated patterns in linear time', () => {
    expect(mergeStreamText('hello world', 'world!')).toBe('hello world!');
    expect(mergeStreamText('hello world', 'hello')).toBe('hello world');
    expect(mergeStreamText('hel', 'hello world')).toBe('hello world');
    expect(mergeStreamText('ababa', 'ababac')).toBe('ababac');
    const repeated = 'a'.repeat(5000);
    expect(mergeStreamText(repeated + 'b', repeated + 'c')).toBe(repeated + 'b' + repeated + 'c');
  });

  it('appends ordered chunks directly and re-sorts only on out-of-order insertion', () => {
    const stream = new OrderedTextStream();
    stream.set(1, 'hello ');
    stream.set(2, 'world');
    expect(stream.text()).toBe('hello world');
    stream.set(0, '>> ');
    expect(stream.text()).toBe('>> hello world');
    stream.set(2, 'world');
    expect(stream.size).toBe(3);
  });
});
