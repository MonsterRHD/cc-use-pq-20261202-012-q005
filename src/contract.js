import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export class Problem extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function fail(code, message) {
  throw new Problem(code, message);
}

export function record(value, required = [], optional = []) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('shape', '需要 JSON 对象');
  }
  const keys = Object.keys(value);
  if (required.some(key => !Object.hasOwn(value, key)) ||
      keys.some(key => !required.includes(key) && !optional.includes(key))) {
    fail('shape', '对象字段不符');
  }
  return value;
}

export function id(value, name = '标识') {
  if (typeof value !== 'string' || value.length > 56 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value)) {
    fail('value', name + '不符合标识规则');
  }
  return value;
}

export function integer(value, field = '整数', min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    fail('value', field + '超出范围');
  }
  return value;
}

export function text(value, field = '文本', max = 160) {
  if (typeof value !== 'string' || !value.length || value.length > max ||
      value.trim() !== value || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) {
    fail('value', field + '不符合文本规则');
  }
  return value;
}

export function choose(value, choices, field) {
  if (!choices.includes(value)) {
    fail('value', field + '超出允许集合');
  }
  return value;
}

export function hashValue(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    fail('value', '需要 64 位小写摘要');
  }
  return value;
}

export function array(value, parser, limit = 32) {
  if (!Array.isArray(value) || !value.length || value.length > limit) {
    fail('value', '数组长度不符');
  }
  return value.map(parser);
}

export function distinct(value, parser, limit) {
  const parsed = array(value, parser, limit);
  if (new Set(parsed).size !== parsed.length) {
    fail('value', '数组出现重复值');
  }
  return parsed.sort();
}

function normalized(value, depth) {
  if (depth > 30) {
    fail('shape', 'JSON 层级过深');
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (Array.isArray(value)) return value.map(one => normalized(one, depth + 1));
  if (value && typeof value === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, normalized(value[key], depth + 1)]));
  }
  fail('shape', 'JSON 仅使用可核对的安全整数与普通对象');
}

export function canonical(value) {
  return JSON.stringify(normalized(value, 0));
}

export function parse(value, maxBytes = 65536) {
  if (Buffer.byteLength(value) > maxBytes) fail('size', '消息过大');
  try {
    const original = typeof value === 'string' ? value : new TextDecoder('utf-8', { fatal: true }).decode(value);
    const parsed = JSON.parse(original);
    if (canonical(parsed) !== original) fail('encoding', '消息必须是规范 JSON');
    return parsed;
  } catch (error) {
    if (error instanceof Problem) throw error;
    fail('encoding', '消息不可解析');
  }
}

export function digest(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

export function sign(key, context, value) {
  return createHmac('sha256', key).update('fieldwatch/' + context + '\0').update(canonical(value)).digest('hex');
}

export function matches(expected, received) {
  if (typeof received !== 'string' || !/^[a-f0-9]{64}$/.test(received)) return false;
  return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(received, 'hex'));
}

export function secret(value) {
  hashValue(value);
  return Buffer.from(value, 'hex');
}

export function page(value, maximum = 100) {
  return {
    after: integer(value.after ?? 0, '起点'),
    limit: integer(value.limit ?? 25, '页长', 1, maximum),
  };
}

export function selectPage(rows, limit, key) {
  return { items: rows.slice(0, limit), next: rows.length > limit ? rows[limit - 1][key] : null };
}
