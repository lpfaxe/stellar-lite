// 绘图工具的统一错误类型：code 给程序判断，hint 给人下一步。
export class DiagramError extends Error {
  constructor(code, message, hint = '') {
    super(message);
    this.name = 'DiagramError';
    this.code = code;
    this.hint = hint;
  }
}

/** QQ 可视化的错误类型：沿用 code/hint 约定，便于工具回传安全降级。 */
export class VisualError extends DiagramError {
  constructor(code, message, hint = '') {
    super(code, message, hint);
    this.name = 'VisualError';
  }
}
