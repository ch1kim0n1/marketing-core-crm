import { describe, expect, it } from 'vitest';

import { parseDotEnv } from '../src/env.ts';

describe('parseDotEnv', () => {
  it('parses keys, strips quotes and ignores comments and blanks', () => {
    const parsed = parseDotEnv(
      [
        '# comment',
        '',
        'FOO=bar',
        'QUOTED="hello world"',
        "SINGLE='it works'",
        'EMPTY=',
        'not a pair',
        'BAD-KEY=x',
      ].join('\n'),
    );
    expect(parsed).toEqual({
      FOO: 'bar',
      QUOTED: 'hello world',
      SINGLE: 'it works',
      EMPTY: '',
    });
  });

  it('handles CRLF line endings', () => {
    expect(parseDotEnv('A=1\r\nB=2\r\n')).toEqual({ A: '1', B: '2' });
  });
});
