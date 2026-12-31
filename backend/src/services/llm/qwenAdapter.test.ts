import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BLOCKED_REPLY, createQwenAdapter } from './qwenAdapter';
import { parseModelReply } from './replyParser';

/** 假的千问接口：按顺序回传预先准备的回应，并记下每次送出的请求 */
function fakeFetch(responses: ({ status: number; body: unknown } | Error)[]) {
  const requests: Record<string, unknown>[] = [];
  const impl = (async (_url: string, init: { body: string }) => {
    requests.push(JSON.parse(init.body) as Record<string, unknown>);
    const next = responses.shift() ?? { status: 500, body: 'no more' };
    if (next instanceof Error) {
      throw next;
    }
    const text = typeof next.body === 'string' ? next.body : JSON.stringify(next.body);
    return { status: next.status, text: async () => text };
  }) as unknown as typeof fetch;
  return { impl, requests };
}

function ok(content: string) {
  return {
    status: 200,
    body: {
      model: 'qwen3.8-flash',
      choices: [{ message: { content }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 2650,
        completion_tokens: 90,
        prompt_tokens_details: { cached_tokens: 2048 },
      },
    },
  };
}

function setup(responses: ({ status: number; body: unknown } | Error)[]) {
  const dir = mkdtempSync(path.join(tmpdir(), 'persona-'));
  writeFileSync(path.join(dir, 'jiayin.txt'), '你是佳尹。\n═══ 长期记忆 ═══\n{{MEMORY}}\n');
  const fetcher = fakeFetch(responses);
  const adapter = createQwenAdapter({
    apiKey: 'test-key',
    baseUrl: 'https://example.invalid/v1',
    model: 'qwen3.8-flash',
    personaDir: dir,
    personaFiles: { lijiaying: 'jiayin.txt', yuchengnuo: 'missing.txt' },
    enableThinking: true,
    reasoningEffort: 'low',
    temperature: 0.7,
    topP: 0.95,
    maxTokens: 2048,
    callLogPath: path.join(dir, 'llm_calls.jsonl'),
    fetchImpl: fetcher.impl,
  });
  return { adapter, requests: fetcher.requests, logPath: path.join(dir, 'llm_calls.jsonl') };
}

const input = {
  characterId: 'lijiaying' as const,
  username: 'Ko',
  history: [
    { role: 'user' as const, content: '在吗' },
    {
      role: 'assistant' as const,
      content: '在呀！',
      emotion: 'happy',
      action: 'wave',
      expression: 'smile',
    },
    { role: 'user' as const, content: '今天好累' },
  ],
};

describe('千问适配器', () => {
  it('送出的参数与盲测相同，人设放最前面、记忆占位符清空，历史回复组回 JSON', async () => {
    const { adapter, requests } = setup([
      ok('{"emotion":"sad","action":"nod","expression":"neutral","text":"辛苦啦"}'),
    ]);
    const reply = await adapter.reply(input, new AbortController().signal);
    expect(reply).toEqual({ emotion: 'sad', action: 'nod', expression: 'neutral', text: '辛苦啦' });
    const body = requests[0] as { messages: { role: string; content: string }[] } & Record<
      string,
      unknown
    >;
    expect(body).toMatchObject({
      model: 'qwen3.8-flash',
      temperature: 0.7,
      top_p: 0.95,
      max_tokens: 2048,
      stream: false,
      enable_thinking: true,
      reasoning_effort: 'low',
    });
    expect(body.messages[0]?.content.startsWith('你是佳尹。\n═══ 长期记忆 ═══')).toBe(true);
    expect(body.messages[0]?.content.includes('{{MEMORY}}')).toBe(false);
    expect(body.messages[0]?.content.includes('「Ko」')).toBe(true);
    expect(body.messages[2]?.content).toBe(
      '{"emotion":"happy","action":"wave","expression":"smile","text":"在呀！"}',
    );
  });

  it('平台内容安全拦截时回固定台词，不让用户一直重试', async () => {
    const { adapter } = setup([
      {
        status: 400,
        body: '<400> InternalError.Algo.DataInspectionFailed: Input text data may contain inappropriate content.',
      },
    ]);
    expect(await adapter.reply(input, new AbortController().signal)).toEqual(BLOCKED_REPLY);
  });

  it('5xx 自动重试一次；Key 错误回 MODEL_UNAVAILABLE；缺人设的角色回 MODEL_UNAVAILABLE', async () => {
    const flaky = setup([{ status: 503, body: 'busy' }, ok('{"text":"嗯嗯"}')]);
    expect((await flaky.adapter.reply(input, new AbortController().signal)).text).toBe('嗯嗯');
    expect(flaky.requests.length).toBe(2);

    const bad = setup([{ status: 401, body: 'Invalid API-key' }]);
    await expect(bad.adapter.reply(input, new AbortController().signal)).rejects.toMatchObject({
      code: 'MODEL_UNAVAILABLE',
    });
    await expect(
      bad.adapter.reply({ ...input, characterId: 'yuchengnuo' }, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  });

  it('调用日志记下模型、用量与解析方式，但不写对话内容与 Key', async () => {
    const { adapter, logPath } = setup([ok('```json\n{"text":"好呀"}\n```')]);
    await adapter.reply(input, new AbortController().signal);
    const log = readFileSync(logPath, 'utf8');
    const entry = JSON.parse(log.trim()) as Record<string, unknown>;
    expect(entry).toMatchObject({
      ok: true,
      model_returned: 'qwen3.8-flash',
      parse_mode: 'tolerant',
      usage: { input: 2650, output: 90, cached: 2048 },
    });
    expect(log.includes('今天好累')).toBe(false);
    expect(log.includes('test-key')).toBe(false);
  });

  it('失败时日志只记代号：平台把原话写在错误里，也不会写进日志', async () => {
    const echoed = setup([
      {
        status: 422,
        body: { error: { code: 'InvalidParameter', message: 'bad input: 今天好累' } },
      },
    ]);
    await expect(echoed.adapter.reply(input, new AbortController().signal)).rejects.toMatchObject({
      code: 'MODEL_UNAVAILABLE',
    });
    const httpLog = readFileSync(echoed.logPath, 'utf8');
    expect(httpLog.includes('今天好累')).toBe(false);
    expect(JSON.parse(httpLog)).toMatchObject({
      ok: false,
      http_status: 422,
      error: 'http_error',
      error_code: 'InvalidParameter',
    });

    // 两次都连不上，例外讯息里带着原话
    const cause = Object.assign(new Error('x'), { code: 'ECONNREFUSED' });
    const refused = setup([
      new Error('今天好累', { cause }),
      new Error('failed while sending 今天好累', { cause }),
    ]);
    await expect(refused.adapter.reply(input, new AbortController().signal)).rejects.toMatchObject({
      code: 'MODEL_UNAVAILABLE',
    });
    const networkLog = readFileSync(refused.logPath, 'utf8');
    expect(networkLog.includes('今天好累')).toBe(false);
    expect(JSON.parse(networkLog)).toMatchObject({
      ok: false,
      error: 'network',
      error_code: 'ECONNREFUSED',
      attempts: 2,
    });

    // 不认得的代号：就算长得像代号，也只记 other
    const odd = setup([{ status: 400, body: { error: { code: 'HelloThere22' } } }]);
    await expect(odd.adapter.reply(input, new AbortController().signal)).rejects.toMatchObject({
      code: 'MODEL_UNAVAILABLE',
    });
    expect(JSON.parse(readFileSync(odd.logPath, 'utf8'))).toMatchObject({ error_code: 'other' });
  });

  it('成功时平台的每个栏位都只记已知的值：放错地方的原话不会写进日志', async () => {
    const content = '{"emotion":"happy","action":"nod","expression":"smile","text":"好呀"}';
    const said = '今天好累 HelloThere22';
    const wrong = setup([
      {
        status: 200,
        body: {
          id: said,
          model: said,
          choices: [{ message: { content }, finish_reason: said }],
          usage: {
            prompt_tokens: said,
            completion_tokens: said,
            prompt_tokens_details: { cached_tokens: said },
          },
        },
      },
    ]);
    expect((await wrong.adapter.reply(input, new AbortController().signal)).text).toBe('好呀');
    const log = readFileSync(wrong.logPath, 'utf8');
    expect(log.includes('HelloThere22')).toBe(false);
    expect(JSON.parse(log)).toMatchObject({
      ok: true,
      model_returned: 'other',
      request_id: null,
      finish_reason: 'other',
      usage: { input: null, output: null, cached: null },
    });

    // 正常的编号与快照名照样记下来，向平台查问题、看模型有没有换版本时要用
    const id = 'chatcmpl-3f2b8c1e-9a4d-4c6b-8e21-5d7f0a9b1c2d';
    const usual = setup([
      {
        status: 200,
        body: {
          id,
          model: 'qwen3.8-flash-2027-01-01',
          choices: [{ message: { content }, finish_reason: 'stop' }],
        },
      },
    ]);
    await usual.adapter.reply(input, new AbortController().signal);
    expect(JSON.parse(readFileSync(usual.logPath, 'utf8'))).toMatchObject({
      request_id: id,
      model_returned: 'qwen3.8-flash-2027-01-01',
      finish_reason: 'stop',
    });
  });
});

describe('回复解析', () => {
  it('标准 JSON、代码块、台词里的引号、不合法的取值', () => {
    expect(
      parseModelReply('{"emotion":"happy","action":"wave","expression":"smile","text":"嗨"}').mode,
    ).toBe('strict');
    expect(parseModelReply('好的\n```json\n{"text":"嗨"}\n```').mode).toBe('tolerant');
    expect(parseModelReply('{"emotion":"happy","text":"她说"加油"哦"}').reply?.text).toBe(
      '她说"加油"哦',
    );
    expect(parseModelReply('{"emotion":"excited","action":"dance","text":"好耶"}').reply).toEqual({
      emotion: 'neutral',
      action: 'idle',
      expression: 'neutral',
      text: '好耶',
    });
    expect(parseModelReply('我是佳尹').mode).toBe('failed');
    expect(parseModelReply('{"text":"   "}').mode).toBe('failed');
  });
});
