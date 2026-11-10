export type XmlEvent =
  | { type: 'open'; name: string; attrs: Record<string, string> }
  | { type: 'text'; text: string }
  | { type: 'close'; name: string };

const NAME_CHARS = /[A-Za-z0-9_.:-]/;

function decodeEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, (whole, body: string) => {
    if (body === 'amp') return '&';
    if (body === 'lt') return '<';
    if (body === 'gt') return '>';
    if (body === 'quot') return '"';
    if (body === 'apos') return "'";
    const code = body.startsWith('#x') || body.startsWith('#X')
      ? parseInt(body.slice(2), 16)
      : parseInt(body.slice(1), 10);
    if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return whole;
    try {
      return String.fromCodePoint(code);
    } catch {
      return whole;
    }
  });
}

export function* tokenizeXml(text: string): Generator<XmlEvent, void, unknown> {
  const n = text.length;
  let i = 0;

  const readName = (): string => {
    const start = i;
    while (i < n && NAME_CHARS.test(text[i] ?? '')) i += 1;
    return text.slice(start, i);
  };

  const skipWs = (): void => {
    while (i < n && /\s/.test(text[i] ?? '')) i += 1;
  };

  while (i < n) {
    const lt = text.indexOf('<', i);
    if (lt === -1) {
      const tail = text.slice(i);
      if (tail.length > 0) yield { type: 'text', text: decodeEntities(tail) };
      return;
    }
    if (lt > i) {
      yield { type: 'text', text: decodeEntities(text.slice(i, lt)) };
    }
    i = lt;
    const next = text[i + 1];
    if (next === undefined) {
      yield { type: 'text', text: '<' };
      i += 1;
      continue;
    }
    if (next === '!') {
      if (text.startsWith('<!--', i)) {
        const end = text.indexOf('-->', i + 4);
        i = end === -1 ? n : end + 3;
        continue;
      }
      if (text.startsWith('<![CDATA[', i)) {
        const end = text.indexOf(']]>', i + 9);
        const body = end === -1 ? text.slice(i + 9) : text.slice(i + 9, end);
        yield { type: 'text', text: body };
        i = end === -1 ? n : end + 3;
        continue;
      }
      const end = text.indexOf('>', i + 2);
      i = end === -1 ? n : end + 1;
      continue;
    }
    if (next === '?') {
      const end = text.indexOf('?>', i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (next === '/') {
      i += 2;
      const name = readName();
      skipWs();
      if (text[i] === '>') i += 1;
      yield { type: 'close', name };
      continue;
    }
    if (!NAME_CHARS.test(next)) {
      yield { type: 'text', text: '<' };
      i += 1;
      continue;
    }
    i += 1;
    const name = readName();
    const attrs: Record<string, string> = {};
    let selfClosing = false;
    for (;;) {
      skipWs();
      if (i >= n) break;
      if (text[i] === '>') {
        i += 1;
        break;
      }
      if (text[i] === '/' && text[i + 1] === '>') {
        i += 2;
        selfClosing = true;
        break;
      }
      const attrName = readName();
      if (attrName === '') {
        i += 1;
        continue;
      }
      skipWs();
      if (text[i] !== '=') {
        attrs[attrName] = '';
        continue;
      }
      i += 1;
      skipWs();
      const quote = text[i];
      let value = '';
      if (quote === '"' || quote === "'") {
        i += 1;
        const start = i;
        while (i < n && text[i] !== quote) i += 1;
        value = text.slice(start, i);
        if (i < n) i += 1;
      } else {
        const start = i;
        while (i < n && !/[\s>]/.test(text[i] ?? '')) i += 1;
        value = text.slice(start, i);
      }
      attrs[attrName] = decodeEntities(value);
    }
    yield { type: 'open', name, attrs };
    if (selfClosing) yield { type: 'close', name };
  }
}

export function attrLocal(attrs: Record<string, string>, local: string): string | undefined {
  const direct = attrs[local];
  if (direct !== undefined) return direct;
  const wanted = local.toLowerCase();
  for (const key of Object.keys(attrs)) {
    const leaf = key.includes(':') ? key.slice(key.lastIndexOf(':') + 1) : key;
    if (leaf.toLowerCase() === wanted) return attrs[key];
  }
  return undefined;
}

export function localName(name: string): string {
  const idx = name.lastIndexOf(':');
  return (idx === -1 ? name : name.slice(idx + 1)).toLowerCase();
}
