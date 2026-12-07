// Mounted into the container as src/app.ts. `node src/app.ts` runs it directly: Node strips the
// type annotations (no build step). `tsc --noEmit` type-checks the same files.
import { area, type Shape } from './geometry.ts';

const shapes: Shape[] = [
  { kind: 'circle', center: { x: 0, y: 0 }, radius: 2 },
  { kind: 'rect', origin: { x: 1, y: 1 }, width: 3, height: 4 },
];

for (const shape of shapes) {
  console.log(`${shape.kind.padEnd(6)} area = ${area(shape).toFixed(2)}`);
}

const total: number = shapes.reduce((sum, s) => sum + area(s), 0);
console.log(`total: ${total.toFixed(2)}`);
