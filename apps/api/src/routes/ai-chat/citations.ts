const maxBufferLength = 48;
const singleNumber = /^\s*(\d+)\s*$/;
const numberList = /^\s*\d+(?:\s*[,，、;；]\s*\d+)+\s*$/;
const numberRange = /^\s*(\d+)\s*[-–—]\s*(\d+)\s*$/;

function normalizeBracket(raw: string, maxSource: number) {
  const inner = raw.slice(1, -1);
  const single = singleNumber.exec(inner);
  if (single) {
    const value = Number(single[1]);
    // 保留 [0]（如数组下标）及 >=1000（如年份 [2026]），仅规范化或过滤正整数引用。
    if (value === 0 || value >= 1000) return raw;
    return value <= maxSource ? `[${value}]` : '';
  }
  if (numberList.test(inner)) {
    const values = inner
      .split(/[,，、;；]/u)
      .map((part) => Number(part.trim()));
    if (values.some((value) => value === 0 || value >= 1000)) return raw;
    const seen = new Set<number>();
    let normalized = '';
    for (const value of values) {
      if (value >= 1 && value <= maxSource && !seen.has(value)) {
        seen.add(value);
        normalized += `[${value}]`;
      }
    }
    return normalized;
  }
  const range = numberRange.exec(inner);
  if (range) {
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (start >= 1 && start < end && end < 100 && end - start <= 20) {
      let normalized = '';
      for (let value = start; value <= end; value++) {
        if (value <= maxSource) normalized += `[${value}]`;
      }
      return normalized;
    }
    return raw;
  }
  return raw;
}

/**
 * 证据任务的流式引用规范化器：
 * 仅在遇到 '[' 时局部缓冲至多 48 字符，实时将 [1, 2]/[1、2]/[1-3] 规范为 [1][2]，
 * 过滤超出证据范围的引用编号，同时保留年份 [2026]、数组下标 [0] 等非引用方括号。
 */
export function createCitationNormalizer(maxSource: number) {
  let buffer = '';
  return {
    push(chunk: string) {
      if (!chunk) return '';
      let output = '';
      let index = 0;
      while (index < chunk.length) {
        if (!buffer) {
          const open = chunk.indexOf('[', index);
          if (open === -1) {
            output += chunk.slice(index);
            break;
          }
          if (open > index) output += chunk.slice(index, open);
          buffer = '[';
          index = open + 1;
          continue;
        }
        const char = chunk.charAt(index++);
        if (char === '[') {
          output += buffer;
          buffer = '[';
          continue;
        }
        if (char === '\r' || char === '\n') {
          output += buffer + char;
          buffer = '';
          continue;
        }
        buffer += char;
        if (char === ']') {
          output += normalizeBracket(buffer, maxSource);
          buffer = '';
          continue;
        }
        if (buffer.length > maxBufferLength) {
          output += buffer;
          buffer = '';
        }
      }
      return output;
    },
    flush() {
      const tail = buffer;
      buffer = '';
      return tail;
    },
  };
}
