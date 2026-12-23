import { sql } from 'drizzle-orm';
import { type AnySQLiteColumn, customType } from 'drizzle-orm/sqlite-core';

// SQLite 的类型亲和性不拒绝小数／文本；时间还须能安全映射为 Date。
export const nowMilliseconds = sql`(cast(unixepoch('subsecond') * 1000 as integer))`;

export function validMilliseconds(column: AnySQLiteColumn) {
  return sql`typeof(${column}) = 'integer' and ${column} between -8640000000000000 and 8640000000000000`;
}

export function validUuid(column: AnySQLiteColumn) {
  return sql`typeof(${column}) = 'text' and length(cast(${column} as blob)) = 36
    and substr(${column}, 9, 1) = '-' and substr(${column}, 14, 1) = '-'
    and substr(${column}, 19, 1) = '-' and substr(${column}, 24, 1) = '-'
    and length(replace(${column}, '-', '')) = 32
    and replace(${column}, '-', '') not glob '*[^0-9a-f]*'`;
}

export function validHash(column: AnySQLiteColumn) {
  return sql`typeof(${column}) = 'text' and length(cast(${column} as blob)) = 64 and length(${column}) = 64 and ${column} not glob '*[^0-9a-f]*'`;
}

// TEXT 传输避免驱动 number 模式截断 int64；写事务内用 BigInt 计算。
export const decimalBigInt = customType<{ data: bigint; driverData: string }>({
  dataType: () => 'text',
  toDriver: (value) => value.toString(),
  fromDriver: (value) => BigInt(value),
});
