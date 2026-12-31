import {
  SendMessageRequestSchema,
  SendMessageResponseSchema,
  type Conversation,
  type Message,
  type SendMessageResponse,
} from '@shared';
import type { FastifyPluginAsync } from 'fastify';
import { assertCharacter, type CharacterId } from '../characters';
import { parseBody, requireUser, type AppDeps } from '../context';
import { transaction } from '../db/database';
import { ApiError, invalidInput, notFound } from '../errors';
import type { LlmInput, ModelReply } from '../services/llm/types';
import {
  addUsage,
  contextFor,
  countUserMessages,
  findConversation,
  findMessage,
  findReplyTo,
  findUserById,
  insertReply,
  insertUserMessage,
  touchConversation,
  usageToday,
  type StoredUser,
} from '../store';

/** 每日额度按北京时间（UTC+8）的日期计算，回传例如 '2026-11-13' */
function dayKey(date: Date): string {
  return new Date(date.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
}

/** 一个用户正在等回复的句子：clientMessageId → 算在哪一天的额度，以及那一次处理 */
type Waiting = Map<string, { day: string; done: Promise<void> }>;

/** 回传前照接口约定检查一次：谁说的话不会放错栏位，不合法的情绪、动作、表情换成默认值 */
function respond(
  conversation: Conversation,
  userMessage: Message,
  reply: Message,
): SendMessageResponse {
  return SendMessageResponseSchema.parse({ conversation, userMessage, reply });
}

/** POST /api/chat：送出一句话，拿到角色的回复（接口约定 v1 第四、五、六节） */
export function chatRoutes(deps: AppDeps): FastifyPluginAsync {
  const { db, env, llm } = deps;

  /**
   * 每个用户正在等模型回复的句子。
   * 用来预留额度，并让同时送来的同一句话共用一次模型调用。后端只跑一个进程，放在内存里就够。
   */
  const inFlight = new Map<string, Waiting>();

  /**
   * 请模型回复。等太久回 SERVICE_UNSTABLE；其他失败一律回 MODEL_UNAVAILABLE。
   * 时间到就不再等，并通知适配器取消；就算适配器不理会、之后才给回复，也不会采用。
   */
  async function askModel(input: LlmInput): Promise<ModelReply> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('timeout'));
      }, env.LLM_TIMEOUT_MS);
    });
    try {
      const reply = await Promise.race([llm.reply(input, controller.signal), timeout]);
      if (!reply.text.trim()) {
        throw new ApiError('MODEL_UNAVAILABLE', '模型没有回出文字');
      }
      return reply;
    } catch (error) {
      if (controller.signal.aborted) {
        throw new ApiError('SERVICE_UNSTABLE', '等待模型回复超时');
      }
      throw error instanceof ApiError ? error : new ApiError('MODEL_UNAVAILABLE', '模型连接失败');
    } finally {
      clearTimeout(timer);
    }
  }

  /** 第 6、7 步：带上最近的对话请模型回复，存下回复并计入额度 */
  async function answer(
    user: StoredUser,
    conversation: Conversation,
    userMessageId: string,
    day: string,
  ): Promise<void> {
    /* ---------- 6. 带上最近的对话，请模型回复 ---------- */
    const history = contextFor(db, {
      userId: user.id,
      conversationId: conversation.id,
      userMessageId,
      limit: env.CONTEXT_WINDOW,
    });
    const reply = await askModel({
      characterId: conversation.characterId as CharacterId,
      username: user.username,
      // 角色的回复连同情绪、动作、表情一起带上，模型才看得到自己之前回的完整 JSON
      history: history.map(({ role, content, emotion, action, expression }) => ({
        role,
        content,
        emotion,
        action,
        expression,
      })),
    });

    /* ---------- 7. 存下回复；真的存进去了才计入今天的额度 ---------- */
    // 等模型的期间，用户可能已经删掉帐号或这个对话，也可能撤回了训练同意，所以重新读一次
    const latestUser = findUserById(db, user.id);
    if (!latestUser || !findConversation(db, user.id, conversation.id)) {
      throw notFound('这个对话已经被删除');
    }
    // 回复与额度一起写入：任何一步失败就都不算，重试时才不会拿到没计入额度的回复
    const repliedAt = new Date().toISOString();
    transaction(db, () => {
      const isNewReply = insertReply(db, {
        userId: user.id,
        conversationId: conversation.id,
        replyTo: userMessageId,
        reply,
        trainingAllowed: latestUser.trainingConsent,
        now: repliedAt,
      });
      if (isNewReply) {
        addUsage(db, user.id, day);
        touchConversation(db, { userId: user.id, id: conversation.id, now: repliedAt });
      }
    });
  }

  return async (app) => {
    app.post('/api/chat', async (request): Promise<SendMessageResponse> => {
      /* ---------- 1. 要登录；内容要合格；characterId 必填而且要有这个角色 ---------- */
      const user = requireUser(request, deps);
      const input = parseBody(SendMessageRequestSchema, request.body);
      assertCharacter(input.characterId);

      /* ---------- 2. 对话要是自己的，而且属于这个角色 ---------- */
      const conversation = findConversation(db, user.id, input.conversationId);
      if (!conversation) {
        throw notFound('找不到这个对话');
      }
      if (conversation.characterId !== input.characterId) {
        throw invalidInput('这个对话不属于这个角色', 'characterId');
      }

      /* ---------- 3. 去重：这个 clientMessageId 以前送过吗？ ---------- */
      let userMessage = findMessage(db, user.id, input.clientMessageId);
      if (userMessage) {
        if (userMessage.conversationId !== conversation.id || userMessage.role !== 'user') {
          throw invalidInput('clientMessageId 已经用在别的消息上', 'clientMessageId');
        }
        if (userMessage.content !== input.content) {
          throw invalidInput('同一个 clientMessageId 的内容和上次不同', 'clientMessageId');
        }
        // 送过、也已经有回复：把原本的回复再回一次，不重新产生
        const existingReply = findReplyTo(db, user.id, userMessage.id);
        if (existingReply) {
          return respond(conversation, userMessage, existingReply);
        }
        // 送过、但还没有回复（上次失败）：继续往下重新请模型回复，这就是「重试」
      }

      /* ---------- 4. 今天的额度还有吗？正在等回复的句子也先占着，同时送出多句才不会超过 ---------- */
      const now = new Date();
      const day = dayKey(now);
      const waiting: Waiting = inFlight.get(user.id) ?? new Map();
      let answering = waiting.get(input.clientMessageId)?.done;
      // 只算今天送出的：跨过零点时，昨天还在等的那句仍算昨天的额度
      const reserved = [...waiting.values()].filter((item) => item.day === day).length;
      if (!answering && usageToday(db, user.id, day) + reserved >= env.DAILY_MESSAGE_LIMIT) {
        throw new ApiError('QUOTA_EXCEEDED', '今天的对话额度已经用完');
      }

      /* ---------- 5. 第一次送：存下用户这句话（对话的第一句同时当标题，取前 24 个字） ---------- */
      if (!userMessage) {
        const isFirst = countUserMessages(db, user.id, conversation.id) === 0;
        transaction(db, () => {
          insertUserMessage(db, {
            id: input.clientMessageId,
            userId: user.id,
            conversationId: conversation.id,
            content: input.content,
            trainingAllowed: user.trainingConsent,
            now: now.toISOString(),
          });
          touchConversation(db, {
            userId: user.id,
            id: conversation.id,
            now: now.toISOString(),
            ...(isFirst ? { title: input.content.replace(/\s+/g, ' ').slice(0, 24) } : {}),
          });
        });
        userMessage = findMessage(db, user.id, input.clientMessageId)!;
      }

      /* ---------- 6–7. 请模型回复并存下；同一句话正在处理中就等那一次的结果 ---------- */
      if (!answering) {
        answering = answer(user, conversation, userMessage.id, day).finally(() => {
          // 到这里已经计入额度（或失败了），不用再占着
          waiting.delete(input.clientMessageId);
          if (waiting.size === 0) {
            inFlight.delete(user.id);
          }
        });
        waiting.set(input.clientMessageId, { day, done: answering });
        inFlight.set(user.id, waiting);
      }
      await answering;

      /* ---------- 8. 回传：最新的对话资料（标题、时间）、用户这句话、角色的回复 ---------- */
      return respond(
        findConversation(db, user.id, conversation.id)!,
        userMessage,
        findReplyTo(db, user.id, userMessage.id)!,
      );
    });
  };
}
