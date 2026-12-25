import { validateDirDiffSettings } from './validation';

export function validatePreferences(key: string, value: unknown) {
  if (key === 'dirDiffSettings') validateDirDiffSettings(value);
}
