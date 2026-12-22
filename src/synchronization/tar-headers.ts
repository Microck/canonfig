export const tarBlockBytes = 512;

const textDecoder = new TextDecoder("utf-8", { fatal: true });

export const tarString = (
  header: Uint8Array,
  offset: number,
  length: number,
): string => {
  const end = header.subarray(offset, offset + length).indexOf(0);
  const value = header.subarray(
    offset,
    offset + (end < 0 ? length : end),
  );
  return textDecoder.decode(value);
};

export const tarOctal = (
  header: Uint8Array,
  offset: number,
  length: number,
): number | undefined => {
  if (offset < 0 || length < 0 || offset + length > header.byteLength) return undefined;
  const slice = header.subarray(offset, offset + length);
  const nul = slice.indexOf(0);
  let start = 0;
  let end = nul < 0 ? slice.length : nul;
  while (start < end && slice[start] === 0x20) start += 1;
  while (end > start && slice[end - 1] === 0x20) end -= 1;
  if (start === end) return 0;
  let digits = "";
  for (let index = start; index < end; index += 1) {
    const byte = slice[index]!;
    if (byte < 0x30 || byte > 0x37) return undefined;
    digits += String.fromCharCode(byte);
  }
  const value = Number.parseInt(digits, 8);
  return Number.isSafeInteger(value) ? value : undefined;
};

export const tarChecksumValid = (header: Uint8Array): boolean => {
  if (header.byteLength !== tarBlockBytes) return false;
  const expected = tarOctal(header, 148, 8);
  if (expected === undefined) return false;
  let actual = 0;
  for (let index = 0; index < header.byteLength; index += 1) {
    actual += index >= 148 && index < 156 ? 0x20 : header[index]!;
  }
  return actual === expected;
};
