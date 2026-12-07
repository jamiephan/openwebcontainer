// Mounted into the container as src/geometry.ts.
export interface Point {
  x: number;
  y: number;
}

export type Shape =
  | { kind: 'circle'; center: Point; radius: number }
  | { kind: 'rect'; origin: Point; width: number; height: number };

export function area(shape: Shape): number {
  switch (shape.kind) {
    case 'circle':
      return Math.PI * shape.radius ** 2;
    case 'rect':
      return shape.width * shape.height;
  }
}
