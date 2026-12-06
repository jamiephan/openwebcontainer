import { aValue } from './cycle-a.mjs';
export function cycleB() { return 'B(' + aValue + ')'; }
