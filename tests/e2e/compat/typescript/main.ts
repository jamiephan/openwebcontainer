// ESM entry (syntax-detected: no package.json "type"), importing .mts and .cts.
import { greet, type Shape } from './lib.mts';
import util from './util.cts';

interface Point<T extends number = number> {
  x: T;
  y: T;
}
const p: Point = { x: 1, y: 2 } satisfies Point;
const area = (s: Shape): number => s.w * s.h;
function first<T>(xs: readonly T[]): T | undefined {
  return xs[0];
}
class Counter {
  private count: number = 0;
  inc(by?: number): this {
    this.count += by ?? 1;
    return this;
  }
  get value(): number {
    return this.count!;
  }
}
console.log(greet('ts'), util.double(p.x + p.y), area({ w: 3, h: 4 }), first<string>(['a', 'b']));
console.log(new Counter().inc().inc(5).value, import.meta.filename.endsWith('main.ts'), typeof require);
const err = new Error('where') as Error & { line?: number };
console.log('stack line', /main\.ts:(\d+):(\d+)/.exec(err.stack!)?.slice(1).join(':'));
