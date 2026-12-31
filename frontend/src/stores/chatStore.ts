import type { Conversation, Message } from '@shared';
import { create } from 'zustand';
import { chatApi, type ChatApi } from '../services/api/chatApi';
import type { RequestError, RequestErrorCode } from '../services/api/errors';
import { createId } from '../utils/id';

/** loading = 正在读取对话记录；ready = 可以发送；waiting = 等角色回复 */
type ChatStatus = 'loading' | 'ready' | 'waiting';

/** 提示的原因：请求失败的分类，或 unanswered（最后一句话还没有回复）。文字在 src/i18n */
export type NoticeReason = RequestErrorCode | 'unanswered';

/** 显示在消息列表底部的提示。error = 红色的出错提示；stopped = 灰色的一般提示 */
export interface ChatNotice {
  kind: 'error' | 'stopped';
  reason: NoticeReason;
  /** 要不要显示「重试」 */
  canRetry: boolean;
}

interface ChatState {
  /** 目前对话的角色 */
  characterId: string | null;
  /** 这个角色的全部历史对话（最近的排最前） */
  conversations: Conversation[];
  /** 目前打开的对话；null = 还没发出第一句话的新对话 */
  conversationId: string | null;
  messages: Message[];
  status: ChatStatus;
  notice: ChatNotice | null;
  /** 已经按了删除、还在等后端完成的对话：这段期间不能再打开 */
  deletingIds: string[];

  /** 切换到某个角色：读出和 TA 的历史对话，并打开最近的一个 */
  openCharacter: (characterId: string) => Promise<void>;
  /** 开一个新对话（发出第一句话时才真的建立） */
  startNewConversation: () => void;
  selectConversation: (conversationId: string) => Promise<void>;
  deleteConversation: (conversationId: string) => Promise<void>;
  send: (text: string) => Promise<void>;
  /** 提示上的「重试」：把失败的那个操作对原本的对象再做一次（重送那句话、重读或重删那个对话） */
  retry: () => Promise<void>;
  /** 停止等待目前的回复 */
  stop: () => void;
  dismissNotice: () => void;
  /** 登出时清空，下一位登录的人不会看到上一位的对话 */
  clear: () => void;
}

const EMPTY = {
  characterId: null,
  conversations: [],
  conversationId: null,
  messages: [],
  status: 'loading',
  notice: null,
} satisfies Partial<ChatState>;

/** 请求失败 → 提示。用户自己按停止的不算出错 */
function toNotice(error: unknown): ChatNotice {
  const { code, retryable } = error as RequestError;
  return { kind: code === 'aborted' ? 'stopped' : 'error', reason: code, canRetry: retryable };
}

/** 对话的状态与操作。api 可以换成假的（测试用） */
export function createChatStore(api: ChatApi) {
  /** 正在等回复的那个请求；按「停止」时用它中断 */
  let controller: AbortController | null = null;

  /*
   * 三个序号，用来认出「迟到的旧结果」：送出请求时记下当时的数字，回来时数字变了就不套用。
   */
  /** 登录的人：登出就加一 */
  let session = 0;
  /** 画面上打开的对话：切换角色、切换对话、开新对话、登出都加一 */
  let view = 0;
  /** 对话列表：每次读取、删除、登出都加一，只有最后一次读到的才算数 */
  let listing = 0;

  /** 目前这个提示的「重试」要做的事；跟着提示一起换掉 */
  let retryAction: (() => Promise<void>) | null = null;

  /** 用户离开目前的对话（切换、开新对话、登出）：中断请求，迟到的回复也不再显示 */
  function leaveView(): number {
    controller?.abort();
    controller = null;
    retryAction = null;
    view += 1;
    return view;
  }

  return create<ChatState>()((set, get) => {
    /** 显示提示，并记下按「重试」时要做什么 */
    function showNotice(notice: ChatNotice, retry: () => Promise<void>) {
      retryAction = notice.canRetry ? retry : null;
      set({ notice });
    }

    function hideNotice() {
      retryAction = null;
      set({ notice: null });
    }

    /**
     * 记下目前的提示，回传「把它放回来」的函数。
     * 别的操作失败时会暂时盖掉原本的提示；放回来时画面若已经不同，就只是清掉提示。
     */
    function rememberNotice(): () => void {
      const { notice, messages } = get();
      const retry = retryAction;
      const seenView = view;
      const lastId = messages.at(-1)?.id;
      return () => {
        const state = get();
        const isSame =
          seenView === view && state.status === 'ready' && state.messages.at(-1)?.id === lastId;
        retryAction = isSame ? retry : null;
        set({ notice: isSame ? notice : null });
      };
    }

    /** 重新读对话列表（标题与排序在送出消息后会变）；回传列表，已经过期就回 null */
    async function refreshConversations(characterId: string): Promise<Conversation[] | null> {
      listing += 1;
      const mine = listing;
      const conversations = await api.listConversations(characterId);
      if (mine !== listing || get().characterId !== characterId) {
        return null;
      }
      set({ conversations });
      return conversations;
    }

    /** 读出一个对话的全部消息并显示 */
    async function showConversation(conversationId: string): Promise<void> {
      const mine = leaveView();
      set({ conversationId, messages: [], status: 'loading', notice: null });
      try {
        const messages = await api.listMessages(conversationId);
        // 读取期间用户可能已经切到别的对话（也可能切走又切回来）
        if (mine === view) {
          set({ messages, status: 'ready' });
          // 最后一句话还没有回复（上次失败或按了停止）：提示可以重试
          const { characterId } = get();
          const last = messages.at(-1);
          if (characterId && last?.role === 'user') {
            showNotice({ kind: 'stopped', reason: 'unanswered', canRetry: true }, () =>
              requestReply(characterId, last),
            );
          }
        }
      } catch (error) {
        if (mine === view) {
          set({ status: 'ready' });
          showNotice(toNotice(error), () => showConversation(conversationId));
        }
      }
    }

    /**
     * 把用户的一句话送给后端并等回复。
     * message.id 就是 clientMessageId：重试时用同一个 id 再送一次，后端不会重复写入。
     */
    async function requestReply(characterId: string, message: Message): Promise<void> {
      controller?.abort();
      const current = new AbortController();
      controller = current;
      hideNotice();
      set({ status: 'waiting' });

      try {
        // 新对话的第一句：先请后端建立对话
        let conversationId = get().conversationId;
        if (!conversationId) {
          conversationId = (await api.createConversation(characterId)).id;
          if (controller !== current) {
            return;
          }
          set({ conversationId });
        }

        const result = await api.sendMessage(
          { conversationId, characterId, clientMessageId: message.id, content: message.content },
          current.signal,
        );
        if (controller !== current) {
          return;
        }
        // 把先显示的那句换成后端存下的版本，再接上角色的回复
        const messages = get().messages.map((item) =>
          item.id === message.id ? result.userMessage : item,
        );
        set({ messages: [...messages, result.reply], status: 'ready' });
        // 对话的标题与排序变了：更新列表（失败也不影响这次对话）
        await refreshConversations(characterId).catch(() => undefined);
      } catch (error) {
        if (controller === current) {
          set({ status: 'ready' });
          showNotice(toNotice(error), () => requestReply(characterId, message));
        }
      } finally {
        if (controller === current) {
          controller = null;
        }
      }
    }

    return {
      ...EMPTY,
      deletingIds: [],

      openCharacter: async (characterId) => {
        const mine = leaveView();
        set({ ...EMPTY, characterId });

        try {
          const conversations = await refreshConversations(characterId);
          // 读取期间用户可能已经切到别的角色、按了「新对话」或登出：列表照样更新，但不自动打开旧对话
          if (!conversations || mine !== view) {
            return;
          }
          const latest = conversations.find((item) => !get().deletingIds.includes(item.id));
          if (latest) {
            await showConversation(latest.id);
          } else {
            set({ status: 'ready' });
          }
        } catch (error) {
          if (mine === view) {
            set({ status: 'ready' });
            showNotice(toNotice(error), () => get().openCharacter(characterId));
          }
        }
      },

      startNewConversation: () => {
        leaveView();
        set({ conversationId: null, messages: [], status: 'ready', notice: null });
      },

      selectConversation: async (conversationId) => {
        // 正在读取或等回复时点目前的对话：不用做事；其他时候点它 = 重新读取
        if (conversationId === get().conversationId && get().status !== 'ready') {
          return;
        }
        // 正在删除的对话不能再打开
        if (get().deletingIds.includes(conversationId)) {
          return;
        }
        await showConversation(conversationId);
      },

      deleteConversation: async (conversationId) => {
        const { characterId, deletingIds } = get();
        if (deletingIds.includes(conversationId)) {
          return;
        }
        const startedSession = session;
        // 期间登出、换人登录或切到别的角色，就不再动画面
        const isStale = () => startedSession !== session || get().characterId !== characterId;
        const finish = () => {
          if (startedSession === session) {
            set({ deletingIds: get().deletingIds.filter((id) => id !== conversationId) });
          }
        };
        set({ deletingIds: [...deletingIds, conversationId] });

        // 删的是目前打开的对话：先回到新对话
        if (conversationId === get().conversationId) {
          get().startNewConversation();
        }
        try {
          await api.deleteConversation(conversationId);
        } catch (error) {
          finish();
          if (isStale()) {
            return;
          }
          // 删除的提示会盖掉原本的提示（例如额度用完）：重试时先放回来，再删一次
          const restoreNotice = rememberNotice();
          showNotice(toNotice(error), async () => {
            restoreNotice();
            await get().deleteConversation(conversationId);
          });
          // 可能是别的装置已经删掉了：以后端的列表为准
          if (characterId) {
            await refreshConversations(characterId).catch(() => undefined);
          }
          return;
        }
        finish();
        if (isStale()) {
          return;
        }
        // 等待期间又打开了它（例如切走角色再切回来）：回到新对话
        if (get().conversationId === conversationId) {
          get().startNewConversation();
        }
        // 马上从列表拿掉；更早送出的列表请求这时才回来也不算数，已删的不会再出现
        listing += 1;
        set({ conversations: get().conversations.filter((item) => item.id !== conversationId) });
        if (characterId) {
          await refreshConversations(characterId).catch(() => undefined);
        }
      },

      send: async (text) => {
        const content = text.trim();
        const { characterId, conversationId, status } = get();
        // 正在读取或等回复时不能发送（所以连按两次也只会发出一句）
        if (!content || !characterId || status !== 'ready') {
          return;
        }
        // 先把用户这句话显示出来，再送给后端
        const message: Message = {
          id: createId(),
          conversationId: conversationId ?? '',
          role: 'user',
          content,
          createdAt: new Date().toISOString(),
        };
        set({ messages: [...get().messages, message] });
        await requestReply(characterId, message);
      },

      retry: async () => {
        if (get().status === 'ready') {
          await retryAction?.();
        }
      },

      stop: () => {
        controller?.abort();
      },

      dismissNotice: hideNotice,

      clear: () => {
        leaveView();
        session += 1;
        listing += 1;
        set({ ...EMPTY, deletingIds: [] });
      },
    };
  });
}

export const useChatStore = createChatStore(chatApi);
