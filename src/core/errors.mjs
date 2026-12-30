/**
 * Error carrying a machine-readable `code`.
 *
 * Thrown for malformed input / programmer errors. Normal rule rejections are
 * returned as `{ ok: false, code }` or `{ applied: false, code }` instead.
 */
export class MemoryRuleError extends Error {
  /**
   * @param {string} code
   * @param {string} [detail]
   * @param {ErrorOptions} [options]
   */
  constructor(code, detail, options) {
    super(detail ?? code, options);
    this.name = 'MemoryRuleError';
    this.code = code;
    /** @type {string | undefined} */
    this.detail = detail;
  }
}
