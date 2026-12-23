// 统一按非空白 Unicode 码点计数，不用 UTF-16 长度或视觉字形数量代替。
export function countAiCharacters(text: string) {
  let count = 0;
  for (const character of text) if (!/\s/u.test(character)) count++;
  return count;
}

// 按剩余可见字符与 UTF-16 长度上限截取前缀；只遍历一次码点。
export function takeAiCharacters(
  text: string,
  maxCharacters: number,
  maxLength: number,
) {
  let characters = 0;
  let end = 0;
  for (const character of text) {
    if (end + character.length > maxLength || characters >= maxCharacters)
      break;
    if (!/\s/u.test(character)) characters++;
    end += character.length;
  }
  return {
    text: end === text.length ? text : text.slice(0, end),
    characters,
    hitLimit:
      end < text.length || characters >= maxCharacters || end >= maxLength,
  };
}
