export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const bad = (message) => new HttpError(400, message);
export const unavailable = (message) => new HttpError(503, message);
export const unauthorized = () => new HttpError(401, '请先登录');

export function text(value, key) {
  return typeof value?.[key] === 'string' ? value[key] : '';
}

export function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validName(value, max) {
  return typeof value === 'string' && [...value].length >= 1
    && [...value].length <= max && !/[\p{Cc}]/u.test(value);
}
