import { t } from 'elysia';

type ErrorCodeModel =
  | ReturnType<typeof t.Literal>
  | ReturnType<typeof t.Union>
  | ReturnType<typeof t.UnionEnum>;

// 保留调用方的字面量／联合类型和文档表达，只统一项目错误外层结构。
export const errorResponseModel = <Code extends ErrorCodeModel>(code: Code) =>
  t.Object({
    error: t.Object({ code, message: t.String() }),
  });
