import type { ModelReply } from './types';

/**
 * 把模型回的文字整理成 { emotion, action, expression, text }。
 *
 * 规则与盲测 A 类 rev5 的容错解析一致：
 * 1. 先当成标准 JSON 解析；
 * 2. 不行就去掉 ``` 代码块外壳、取出第一个完整的 { … } 再解析；
 * 3. 还不行就修补 text 里没转义的双引号再解析；
 * 4. 最后只从文字里捞出 "text": "…" 的内容，其余三项用默认值。
 * 取值不在清单里的情绪、动作、表情，一律换成默认值（项目规格说明书 3.3）。
 */

/** 三项的合法取值（与 Jayin_Li_Prompt.txt 第十一节一致） */
export const EMOTIONS = [
  'happy',
  'surprised',
  'sad',
  'angry',
  'shy',
  'playful',
  'neutral',
] as const;
export const ACTIONS = ['greeting', 'wave', 'nod', 'shake', 'head_tilt', 'idle'] as const;
export const EXPRESSIONS = ['smile', 'frown', 'surprise', 'blush', 'neutral'] as const;

/** 缺栏位或取值不合法时的默认值 */
export const DEFAULT_REPLY_FIELDS = {
  emotion: 'neutral',
  action: 'idle',
  expression: 'neutral',
} as const;

/** 解析结果：reply 为 null 表示完全救不回来；mode 记录用了哪一步，写进调用日志 */
export interface ParseResult {
  reply: ModelReply | null;
  mode: 'strict' | 'tolerant' | 'repaired' | 'text_only' | 'failed';
  /** 有几项因为不合法被换成默认值 */
  defaulted: string[];
}

function pick(
  value: unknown,
  allowed: readonly string[],
  fallback: string,
  name: string,
  defaulted: string[],
): string {
  if (typeof value === 'string' && allowed.includes(value)) {
    return value;
  }
  defaulted.push(name);
  return fallback;
}

function normalize(obj: unknown, mode: ParseResult['mode']): ParseResult {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { reply: null, mode: 'failed', defaulted: [] };
  }
  const record = obj as Record<string, unknown>;
  const text = typeof record.text === 'string' ? record.text.trim() : '';
  if (!text) {
    return { reply: null, mode: 'failed', defaulted: [] };
  }
  const defaulted: string[] = [];
  return {
    reply: {
      emotion: pick(record.emotion, EMOTIONS, DEFAULT_REPLY_FIELDS.emotion, 'emotion', defaulted),
      action: pick(record.action, ACTIONS, DEFAULT_REPLY_FIELDS.action, 'action', defaulted),
      expression: pick(
        record.expression,
        EXPRESSIONS,
        DEFAULT_REPLY_FIELDS.expression,
        'expression',
        defaulted,
      ),
      text,
    },
    mode,
    defaulted,
  };
}

function tryParse(source: string): unknown {
  try {
    return JSON.parse(source);
  } catch {
    return undefined;
  }
}

/** 从字符串里取出第一个括号配对完整的 { … }（会略过字符串里的括号） */
export function firstJsonObject(source: string): string | null {
  const start = source.indexOf('{');
  if (start < 0) {
    return null;
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  return null;
}

/** 修补 "text": "…" 里面没有转义的双引号（模型偶尔会在台词里直接写引号） */
function escapeInnerQuotesInText(source: string): string {
  const match = /("text"\s*:\s*")([\s\S]*)("\s*}\s*)$/.exec(source.trim());
  if (!match) {
    return source;
  }
  const [, head, body, tail] = match;
  const fixed = (body ?? '').replace(/(?<!\\)"/g, '\\"');
  return source.trim().slice(0, match.index) + head + fixed + tail;
}

/** 最后一招：只捞 text 的内容 */
function extractTextField(source: string): string | null {
  const match = /"text"\s*:\s*"([\s\S]*?)"\s*(?:,|}|$)/.exec(source);
  if (!match?.[1]) {
    return null;
  }
  const raw = match[1];
  const decoded = tryParse(`"${raw}"`);
  return typeof decoded === 'string' ? decoded : raw;
}

export function parseModelReply(raw: string): ParseResult {
  const content = raw.trim();
  if (!content) {
    return { reply: null, mode: 'failed', defaulted: [] };
  }

  const strict = tryParse(content);
  if (strict !== undefined) {
    return normalize(strict, 'strict');
  }

  const unfenced = content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const candidate = firstJsonObject(unfenced);
  if (candidate) {
    const tolerant = tryParse(candidate);
    if (tolerant !== undefined) {
      return normalize(tolerant, 'tolerant');
    }
    const repaired = tryParse(escapeInnerQuotesInText(candidate));
    if (repaired !== undefined) {
      return normalize(repaired, 'repaired');
    }
  }

  const text = extractTextField(unfenced);
  if (text?.trim()) {
    return normalize({ text }, 'text_only');
  }
  return { reply: null, mode: 'failed', defaulted: [] };
}

/** 把一条历史里的角色回复组回模型看得懂的 JSON（与盲测多轮题的格式一致） */
export function replyToJson(reply: Partial<ModelReply> & { text: string }): string {
  return JSON.stringify({
    emotion: reply.emotion ?? DEFAULT_REPLY_FIELDS.emotion,
    action: reply.action ?? DEFAULT_REPLY_FIELDS.action,
    expression: reply.expression ?? DEFAULT_REPLY_FIELDS.expression,
    text: reply.text,
  });
}
