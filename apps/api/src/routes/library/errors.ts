export const errors = {
  UNAUTHORIZED: [401, '请重新登录账号。'],
  FORBIDDEN: [403, '无权访问内容库。'],
} as const;
export class LibraryError extends Error {
  constructor(readonly code: keyof typeof errors) {
    super(errors[code][1]);
  }
}
