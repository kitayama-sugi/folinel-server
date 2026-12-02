export const errors = {
  INVALID_REQUEST: [422, '内容库参数无效。'],
  LIBRARY_NOT_FOUND: [404, '内容不存在。'],
  LIBRARY_CONFLICT: [409, '数据已变更或标识冲突，请获取最新记录。'],
  FOLDER_NOT_FOUND: [404, '文件夹不存在。'],
  FOLDER_NAME_TAKEN: [409, '同一级已有这个名称的文件夹。'],
  FOLDER_CONFLICT: [409, '文件夹已变更，请刷新后重试。'],
  FOLDER_LIMIT: [409, '文件夹数量已达上限。'],
  UNAUTHORIZED: [401, '请重新登录账号。'],
  FORBIDDEN: [403, '无权访问内容库。'],
} as const;
export class LibraryError extends Error {
  constructor(readonly code: keyof typeof errors) {
    super(errors[code][1]);
  }
}
