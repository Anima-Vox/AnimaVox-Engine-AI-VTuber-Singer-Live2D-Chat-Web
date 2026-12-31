import { buildApp } from './app';
import { createConsoleMailer, type Mailer } from './auth/mailer';
import { createSmtpMailer } from './auth/smtpMailer';
import { env } from './config/env';
import { openDatabase } from './db/database';
import { createMockAdapter } from './services/llm/mockAdapter';
import { createQwenAdapter } from './services/llm/qwenAdapter';
import type { LlmAdapter } from './services/llm/types';
import { logger } from './utils/logger';

/**
 * 后端的入口（npm run dev / npm run start 执行的就是这个文件）：
 * 打开数据库 → 准备寄信与模型 → 建立应用 → 开始监听。
 * 用哪个模型、用不用真的寄信，全看 backend/.env（见 .env.example）。
 */

function createLlm(): LlmAdapter {
  if (env.LLM_PROVIDER === 'mock') {
    logger.info('模型：演示台词（LLM_PROVIDER=mock）');
    return createMockAdapter();
  }
  if (!env.QWEN_API_KEY || !env.PERSONA_DIR) {
    throw new Error(
      'LLM_PROVIDER=qwen 时，QWEN_API_KEY 与 PERSONA_DIR 都必须填写（见 backend/.env.example）',
    );
  }
  const adapter = createQwenAdapter({
    apiKey: env.QWEN_API_KEY,
    baseUrl: env.QWEN_BASE_URL,
    model: env.QWEN_MODEL,
    personaDir: env.PERSONA_DIR,
    personaFiles: {
      lijiaying: env.PERSONA_FILE_LIJIAYING,
      yuchengnuo: env.PERSONA_FILE_YUCHENGNUO,
    },
    enableThinking: env.QWEN_ENABLE_THINKING,
    reasoningEffort: env.QWEN_REASONING_EFFORT,
    temperature: env.QWEN_TEMPERATURE,
    topP: env.QWEN_TOP_P,
    maxTokens: env.QWEN_MAX_TOKENS,
    callLogPath: env.LLM_CALL_LOG,
    logger: { info: (m) => logger.info(m), warn: (m) => logger.warn(m) },
  });
  logger.info(`模型：${env.QWEN_MODEL}（${env.QWEN_BASE_URL}）`);
  for (const p of adapter.personaInfo()) {
    // 佳尹的人设应为 b73dfe0c…（与盲测同一份）；对不上就表示文件被改过或复制时变了
    logger.info(`人设 ${p.characterId}：${p.file}  SHA-256 ${p.sha256}`);
  }
  return adapter;
}

function createMailer(): Mailer {
  if (!env.SMTP_HOST) {
    logger.warn('寄信：未设定 SMTP_HOST，验证码只会印在后端日志里');
    return createConsoleMailer(logger);
  }
  logger.info(`寄信：SMTP ${env.SMTP_HOST}:${env.SMTP_PORT}`);
  return createSmtpMailer({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE,
    user: env.SMTP_USER,
    pass: env.SMTP_PASS,
    from: env.MAIL_FROM,
    ttlMinutes: env.EMAIL_CODE_TTL_MINUTES,
  });
}

const app = await buildApp(
  {
    db: openDatabase(env.DATABASE_PATH),
    env,
    mailer: createMailer(),
    llm: createLlm(),
  },
  { loggerInstance: logger },
);

await app.listen({ port: env.PORT, host: env.HOST });
