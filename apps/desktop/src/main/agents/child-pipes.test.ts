import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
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

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('closePipesAfterExit', () => {
  it('closes the pipes a moment after the exit when nothing else closes them', async () => {
    const { child, destroyed } = fakeChild();
    closePipesAfterExit(child, { ms: 10 });
    child.emit('exit', 0, null);
    await wait(5);
    expect(destroyed).toEqual([]);
    await wait(30);
    expect(destroyed).toEqual(['stdin', 'stdout', 'stderr']);
  });

  it('leaves them alone when close comes during the wait', async () => {
    const { child, destroyed } = fakeChild();
    closePipesAfterExit(child, { ms: 10 });
    child.emit('exit', 0, null);
    await wait(1);
    child.emit('close', 0, null);
    await wait(30);
    expect(destroyed).toEqual([]);
  });

  it('arms nothing when close came before the first step settled', async () => {
    const { child, destroyed } = fakeChild();
    let settle!: () => void;
    const first = () => new Promise<void>((r) => (settle = r));
    closePipesAfterExit(child, { ms: 0, first });
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
    settle();
    await wait(20);
    expect(destroyed).toEqual([]);
  });

  it('starts the wait only once the first step settled, failed or not', async () => {
    const { child, destroyed } = fakeChild();
    let fail!: (e: Error) => void;
    const first = () => new Promise<void>((_, reject) => (fail = reject));
    closePipesAfterExit(child, { ms: 5, first });
    child.emit('exit', 0, null);
    await wait(30);
    expect(destroyed).toEqual([]);
    fail(new Error('drain failed'));
    await wait(30);
    expect(destroyed).toEqual(['stdin', 'stdout', 'stderr']);
  });
});
