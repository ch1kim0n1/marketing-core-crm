import { ImportError } from './types.ts';

const UTF8_BOM = [0xef, 0xbb, 0xbf];

export interface DecodedText {
  text: string;
  usedWindows1252: boolean;
}

export async function collectBytes(
  input: AsyncIterable<Uint8Array> | Uint8Array,
  maxBytes: number,
): Promise<Uint8Array> {
  if (input instanceof Uint8Array) {
    if (input.length > maxBytes) {
      throw new ImportError('UPLOAD_TOO_LARGE', `File is ${input.length} bytes, limit is ${maxBytes}`);
    }
    return input;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of input) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new ImportError('UPLOAD_TOO_LARGE', `File exceeds the ${maxBytes} byte limit`);
    }
    chunks.push(chunk);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export function decodeText(bytes: Uint8Array, encodingAck: 'windows-1252' | undefined): DecodedText {
  let body = bytes;
  if (
    body.length >= 3 &&
    body[0] === UTF8_BOM[0] &&
    body[1] === UTF8_BOM[1] &&
    body[2] === UTF8_BOM[2]
  ) {
    body = body.subarray(3);
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(body), usedWindows1252: false };
  } catch {
    if (encodingAck !== 'windows-1252') {
      throw new ImportError(
        'VALIDATION_ERROR',
        'The file is not valid UTF-8. Confirm the windows-1252 encoding acknowledgement to decode it as windows-1252.',
      );
    }
    return { text: new TextDecoder('windows-1252').decode(body), usedWindows1252: true };
  }
}
