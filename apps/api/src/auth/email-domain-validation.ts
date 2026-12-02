import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import { z } from 'zod';

export function normalizeEmailDomain(domain: string): string {
  return domainToASCII(domain.trim()).toLowerCase().replace(/\.$/u, '');
}

export const blockedEmailDomainSchema = z
  .string()
  .max(1024)
  .trim()
  .min(1)
  // IDNA 转换可能截掉路径或解码百分号，必须先拒绝非域名输入。
  .refine((domain) => !/[\s/@\\:#?%*]/u.test(domain))
  .transform(normalizeEmailDomain)
  .pipe(z.hostname().max(253))
  .refine(
    (domain) =>
      domain.includes('.') && !domain.endsWith('.') && isIP(domain) === 0,
  );
