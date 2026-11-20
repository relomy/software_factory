export const ERROR_EXCERPT_LIMIT = 4000;

export function errorExcerpt(value) {
  return String(value).slice(-ERROR_EXCERPT_LIMIT);
}
