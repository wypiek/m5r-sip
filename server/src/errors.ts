/** Something the person asking can understand and act on. Sent to them as is. */
export class UserError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}
