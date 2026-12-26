/**
 * Express type augmentation. `authenticate` sets `req.account`; `identity` resolves the caller's
 * profile onto `req.userId`.
 */

declare global {
  namespace Express {
    interface Request {
      userId?: string;
      account?: { accountId: string; email: string; isAdmin: boolean };
    }
  }
}

export {};
