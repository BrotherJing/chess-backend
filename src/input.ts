export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
export function requireThat(condition: unknown, status: number, code: string, message: string): asserts condition {
  if (!condition) throw new ApiError(status, code, message);
}
export function object(value: unknown, keys: string[]): Record<string, unknown> {
  requireThat(value && typeof value === 'object' && !Array.isArray(value), 400, 'INVALID_INPUT', '请求格式不合法');
  const result = value as Record<string, unknown>;
  requireThat(Object.keys(result).every(key => keys.includes(key)), 400, 'INVALID_INPUT', '请求包含未定义字段');
  return result;
}
export function string(value: unknown, pattern: RegExp): string {
  requireThat(typeof value === 'string' && pattern.test(value), 400, 'INVALID_INPUT', '请求字段不合法');
  return value;
}
export function version(value: unknown): number {
  requireThat(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0, 400, 'INVALID_INPUT', '版本不合法');
  return value;
}
export function boolean(value: unknown): boolean {
  requireThat(typeof value === 'boolean', 400, 'INVALID_INPUT', '请求字段不合法');
  return value;
}
export const requestId = (value: unknown): string => string(value, /^[A-Za-z0-9_-]{12,100}$/);
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([k, v]) => JSON.stringify(k) + ':' + canonical(v)).join(',') + '}';
  }
  return JSON.stringify(value);
}
