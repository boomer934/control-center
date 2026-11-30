import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closePipesAfterExit } from './child-pipes';

function fakeChild() {
  const destroyed: string[] = [];
  const stream = (name: string) => ({ destroy: () => destroyed.push(name) });
  const child = Object.assign(new EventEmitter(), {
    stdin: stream('stdin'),
    stdout: stream('stdout'),
    stderr: stream('stderr'),
  });
  return { child: child as unknown as ChildProcess, destroyed };
}

/** Lets the promise chain after `exit` run, without moving the fake clock. */
const settle = () => vi.advanceTimersByTimeAsync(0);
const ALL = ['stdin', 'stdout', 'stderr'];

describe('closePipesAfterExit', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('closes the pipes a moment after the exit when nothing else closes them', async () => {
    const { child, destroyed } = fakeChild();
    closePipesAfterExit(child, { ms: 10 });
    child.emit('exit', 0, null);
    await settle();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(9);
    expect(destroyed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(destroyed).toEqual(ALL);
  });

  it('cancels the wait when close comes during it', async () => {
    const { child, destroyed } = fakeChild();
    closePipesAfterExit(child, { ms: 10 });
    child.emit('exit', 0, null);
    await settle();
    expect(vi.getTimerCount()).toBe(1);
    child.emit('close', 0, null);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(destroyed).toEqual([]);
  });

  it('arms no timer when close came first, also while the first step was pending', async () => {
    const { child } = fakeChild();
    let done!: () => void;
    closePipesAfterExit(child, { ms: 10, first: () => new Promise<void>((r) => (done = r)) });
    child.emit('exit', 0, null);
    await settle();
    child.emit('close', 0, null);
    done();
    await settle();
    expect(vi.getTimerCount()).toBe(0);

    const plain = fakeChild();
    closePipesAfterExit(plain.child, { ms: 10 });
    plain.child.emit('exit', 0, null);
    plain.child.emit('close', 0, null);
    await settle();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts the wait once the first step settled, failed or not', async () => {
    const { child, destroyed } = fakeChild();
    let fail!: (e: Error) => void;
    closePipesAfterExit(child, {
      ms: 5,
      first: () => new Promise<void>((_, reject) => (fail = reject)),
    });
    child.emit('exit', 0, null);
    await vi.advanceTimersByTimeAsync(100);
    expect(destroyed).toEqual([]);
    fail(new Error('drain failed'));
    await settle();
    await vi.advanceTimersByTimeAsync(5);
    expect(destroyed).toEqual(ALL);
  });

  it('still closes the pipes when the first step throws instead of returning a promise', async () => {
    const { child, destroyed } = fakeChild();
    closePipesAfterExit(child, {
      ms: 5,
      first: () => {
        throw new Error('no job');
      },
    });
    expect(() => child.emit('exit', 0, null)).not.toThrow();
    await settle();
    await vi.advanceTimersByTimeAsync(5);
    expect(destroyed).toEqual(ALL);
  });
});
