/** One response shape for image bytes: explicit type, no sniffing, nothing executable. */

import { Response } from 'express';

export const sendImage = (res: Response, data: Buffer, mime: string): void => {
  res.set({
    'Content-Type': mime,
    'Cache-Control': 'public, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'",
  });
  res.send(data);
};
