import { timingSafeEqual } from 'node:crypto';
import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { AppError } from './types.ts';

/** Header the Next proxy sends; the browser never talks to the API directly. */
export const PROXY_TOKEN_HEADER = 'x-testafila-proxy-token';

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * When API_PROXY_TOKEN is set, every route but the health check requires the
 * same value in PROXY_TOKEN_HEADER, so an API deployed on its own public URL
 * answers only to the front's server proxy. Unset (local development), it lets
 * everything through.
 */
@Injectable()
export class ProxyTokenGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const expected = process.env.API_PROXY_TOKEN;
    if (!expected) return true;
    const req = context.switchToHttp().getRequest<Request>();
    if (req.path === '/api/health') return true;
    const given = req.headers[PROXY_TOKEN_HEADER];
    if (typeof given === 'string' && sameSecret(given, expected)) return true;
    throw new AppError(401, 'UNAUTHORIZED', 'Acesso permitido apenas pelo front.');
  }
}
