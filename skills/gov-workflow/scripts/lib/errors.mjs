/** 面向使用者的错误：消息直接给人看，不带堆栈。 */
export class UserError extends Error {
  constructor(message, { code } = {}) {
    super(message);
    this.name = 'UserError';
    if (code !== undefined) {
      this.code = code;
    }
  }
}
