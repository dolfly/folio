import { describe, it, expect } from 'vitest';
import {
  clamp,
  lerp,
  invLerp,
  smoothstep,
  easeInOutCubic,
  easeOutCubic,
  easeInOutSine,
  seg,
  smoothDamp,
  hash01,
  rng,
} from '@/engine/anim.js';

describe('clamp', () => {
  it('leaves values inside the range untouched', () => {
    expect(clamp(5, 0, 10)).toBe(5);
  });
  it('clamps to the lower bound', () => {
    expect(clamp(-1, 0, 10)).toBe(0);
  });
  it('clamps to the upper bound', () => {
    expect(clamp(11, 0, 10)).toBe(10);
  });
});

describe('lerp', () => {
  it('interpolates linearly', () => {
    expect(lerp(0, 10, 0.5)).toBe(5);
    expect(lerp(0, 10, 0)).toBe(0);
    expect(lerp(0, 10, 1)).toBe(10);
  });
  it('extrapolates outside [0,1]', () => {
    expect(lerp(0, 10, 2)).toBe(20);
  });
});

describe('invLerp', () => {
  it('inverts lerp', () => {
    expect(invLerp(0, 10, 5)).toBe(0.5);
  });
  it('clamps to [0,1]', () => {
    expect(invLerp(0, 10, -5)).toBe(0);
    expect(invLerp(0, 10, 15)).toBe(1);
  });
});

describe('smoothstep', () => {
  it('is 0 at the start, 1 at the end, and 0.5 in the middle', () => {
    expect(smoothstep(0, 1, 0)).toBe(0);
    expect(smoothstep(0, 1, 1)).toBe(1);
    expect(smoothstep(0, 1, 0.5)).toBe(0.5);
  });
});

describe('easing functions', () => {
  it.each([easeInOutCubic, easeOutCubic, easeInOutSine])('start at 0 and end at 1', (ease) => {
    expect(ease(0)).toBeCloseTo(0);
    expect(ease(1)).toBeCloseTo(1);
  });
});

describe('seg', () => {
  it('maps a time window onto 0..1', () => {
    expect(seg(0, 1, 2)).toBe(0);
    expect(seg(2, 1, 2)).toBe(0.5);
    expect(seg(3, 1, 2)).toBe(1);
  });
  it('clamps outside the window', () => {
    expect(seg(5, 1, 2)).toBe(1);
    expect(seg(-1, 1, 2)).toBe(0);
  });
});

describe('smoothDamp', () => {
  it('moves toward the target without overshooting past it', () => {
    const state = { v: 0 };
    const out = smoothDamp(0, 10, state, 0.5, 0.1);
    expect(out).toBeGreaterThan(0);
    expect(out).toBeLessThanOrEqual(10);
  });
  it('returns the current value when dt is not positive', () => {
    expect(smoothDamp(3, 10, { v: 1 }, 0.5, 0)).toBe(3);
    expect(smoothDamp(3, 10, { v: 1 }, 0.5, -0.1)).toBe(3);
  });
  it('converges to the target over time', () => {
    const state = { v: 0 };
    let v = 0;
    for (let i = 0; i < 200; i++) v = smoothDamp(v, 1, state, 0.1, 0.016);
    expect(v).toBeCloseTo(1, 4);
  });
});

describe('hash01', () => {
  it('is deterministic', () => {
    expect(hash01('abc')).toBe(hash01('abc'));
  });
  it('stays in [0,1)', () => {
    for (const s of ['', 'a', 'hello', 'Folio']) {
      const h = hash01(s);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThan(1);
    }
  });
  it('differs across inputs', () => {
    expect(hash01('abc')).not.toBe(hash01('abd'));
  });
});

describe('rng', () => {
  it('is reproducible from the same seed', () => {
    const a = rng(0.5);
    const b = rng(0.5);
    for (let i = 0; i < 5; i++) expect(a()).toBe(b());
  });
  it('stays in [0,1)', () => {
    const g = rng(0.25);
    for (let i = 0; i < 200; i++) {
      const v = g();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });
});
