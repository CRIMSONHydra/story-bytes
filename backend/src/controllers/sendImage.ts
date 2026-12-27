/** One response shape for image bytes: explicit type, no sniffing, nothing executable. */

import { Response } from 'express';

import { env } from '../config/env';

export const sendImage = (res: Response, data: Buffer, mime: string): void => {
  res.set({
    'Content-Type': mime,
    // With accounts, a shared cache must not hold a private image, and the browser asks again so
    // the next account on the machine is checked.
    'Cache-Control': env.authMode === 'accounts' ? 'private, no-cache' : 'private, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
  });
  res.send(data);
};
