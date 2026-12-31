import { z } from 'zod';

/**
 * 后端设定：全部来自环境变量，每一项都有默认值，不设定也能直接启动（使用演示台词）。
 * 例：DAILY_MESSAGE_LIMIT=200 npm run dev
 *
 * 也可以把设定写在 backend/.env（照 backend/.env.example 复制一份再填）。
 * 这个文件已被 .gitignore 排除，API Key 只放在这里，不要提交。
 */
if (!process.env.VITEST) {
  try {
    // Node.js 22 内建：读取当前文件夹（backend/）的 .env；已经设定的环境变量不会被覆盖
    process.loadEnvFile();
  } catch {
    // 没有 .env 就全部用默认值
  }
}

/** 环境变量里的 true / false（z.coerce.boolean 会把 "false" 也当成 true，所以自己写） */
const boolString = (fallback: 'true' | 'false') =>
  z
    .enum(['true', 'false', '1', '0'])
    .default(fallback)
    .transform((value) => value === 'true' || value === '1');

export const EnvSchema = z.object({
  /** production = 正式环境：不会把验证码随接口回传 */
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  /** 监听的地址与端口 */
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().positive().default(3001),
  /** SQLite 数据库文件的位置（相对于 backend/ 文件夹） */
  DATABASE_PATH: z.string().default('./data/animavox.db'),
  /** 每个用户每天最多能发几句话（超过回 QUOTA_EXCEEDED） */
  DAILY_MESSAGE_LIMIT: z.coerce.number().int().positive().default(100),
  /** 每次请模型回复时，带上最近多少条对话当上下文 */
  CONTEXT_WINDOW: z.coerce.number().int().positive().default(20),
  /** 登录后几天内不用重新登录 */
  SESSION_DAYS: z.coerce.number().int().positive().default(30),
  /** 邮箱验证码几分钟内有效 */
  EMAIL_CODE_TTL_MINUTES: z.coerce.number().int().positive().default(10),
  /** 等模型回复最久多少毫秒（超过回 SERVICE_UNSTABLE） */
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),

  /* ---------- 模型（不填 LLM_PROVIDER 就继续用演示台词） ---------- */
  /** mock = 演示台词；qwen = 千问（OpenAI 兼容接口） */
  LLM_PROVIDER: z.enum(['mock', 'qwen']).default('mock'),
  QWEN_API_KEY: z.string().default(''),
  /** 盲测用的是阿里云百炼北京：https://dashscope.aliyuncs.com/compatible-mode/v1 */
  QWEN_BASE_URL: z.string().url().default('https://dashscope.aliyuncs.com/compatible-mode/v1'),
  /** 平台出了日期快照后，把这里改成快照名就能固定版本 */
  QWEN_MODEL: z.string().default('qwen3.8-flash'),
  /** 以下四项默认值与盲测完全相同，改了就等于换了一个没测过的设定 */
  QWEN_ENABLE_THINKING: boolString('true'),
  QWEN_REASONING_EFFORT: z.string().default('low'),
  QWEN_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.7),
  QWEN_TOP_P: z.coerce.number().gt(0).max(1).default(0.95),
  QWEN_MAX_TOKENS: z.coerce.number().int().positive().default(2048),
  /** 人设文件所在的文件夹（放在仓库以外）。用千问时必填 */
  PERSONA_DIR: z.string().default(''),
  /** 每个角色的人设文件名 */
  PERSONA_FILE_LIJIAYING: z.string().default('Jayin_Li_Prompt.txt'),
  PERSONA_FILE_YUCHENGNUO: z.string().default('Yuchengnuo_Prompt.txt'),
  /** 模型调用日志（每次一行 JSON，不含对话内容）；空字符串 = 不写 */
  LLM_CALL_LOG: z.string().default('./data/llm_calls.jsonl'),

  /* ---------- 寄信（不填 SMTP_HOST 就继续把验证码印在日志里） ---------- */
  SMTP_HOST: z.string().default(''),
  SMTP_PORT: z.coerce.number().int().positive().default(465),
  /** 465 端口用 true；587 端口用 false */
  SMTP_SECURE: boolString('true'),
  SMTP_USER: z.string().default(''),
  /** 邮箱的授权码或应用专用密码（不是登录密码） */
  SMTP_PASS: z.string().default(''),
  /** 寄件人，例如 AnimaVox <you@example.com>；不填就用 SMTP_USER */
  MAIL_FROM: z.string().default(''),
});

export type Env = z.infer<typeof EnvSchema>;

export const env = EnvSchema.parse(process.env);
