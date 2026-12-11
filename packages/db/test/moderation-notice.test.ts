import { describe, expect, it } from 'vitest';
import {
  MODERATION_CHANNEL,
  MODERATION_NOTICE_ACTIONS,
  moderationPayload,
  parseModerationNotice,
} from '../src/index.ts';

const TOKEN = `0x${'0'.repeat(61)}abc`;

describe('moderation notices', () => {
  it('names its own channel and every action a listener may hear', () => {
    expect(MODERATION_CHANNEL).toBe('starkets_moderation');
    expect(MODERATION_NOTICE_ACTIONS).toEqual([
      'hidden',
      'flagged',
      'clear',
      'refetch',
      'metadata',
    ]);
  });

  it('round-trips every action as JSON with the token and the action only', () => {
    for (const action of MODERATION_NOTICE_ACTIONS) {
      const payload = moderationPayload({ token: TOKEN, action });
      expect(JSON.parse(payload)).toEqual({ token: TOKEN, action });
      expect(parseModerationNotice(payload)).toEqual({ token: TOKEN, action });
    }
  });

  it.each([
    ['not json', 'not a payload'],
    ['an array', '[]'],
    ['null', 'null'],
    ['no token', JSON.stringify({ action: 'hidden' })],
    ['a short token', JSON.stringify({ token: '0xabc', action: 'hidden' })],
    ['an uppercase token', JSON.stringify({ token: TOKEN.toUpperCase(), action: 'hidden' })],
    ['a numeric token', JSON.stringify({ token: 1, action: 'hidden' })],
    ['no action', JSON.stringify({ token: TOKEN })],
    ['an unknown action', JSON.stringify({ token: TOKEN, action: 'deleted' })],
    ['a block', JSON.stringify({ token: TOKEN, action: 'hidden', block: 5 })],
  ])('reads %s as no notice', (_name, payload) => {
    expect(parseModerationNotice(payload)).toBeNull();
  });
});
