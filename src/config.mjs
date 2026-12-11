import { homedir } from 'node:os';
import { resolve } from 'node:path';

export const defaultDataDir = () => resolve(homedir(), '.all-running-by-a-work');
export const terminalStatuses = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);
export function positiveInteger(value, name, max = 16) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > max) throw new Error(`${name} must be an integer from 1 to ${max}`);
  return number;
}
