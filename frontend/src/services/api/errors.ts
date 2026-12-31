import type { ApiErrorCode, ApiErrorReason } from '@shared';

/**
 * 请求失败的分类；界面照它显示对应语言的提示（文字在 src/i18n 的 notice.reasons）。
 * - 后端按接口约定回的五种错误码（改成小写）
 * - 前端自己判断的四种：
 *   aborted = 用户按了「停止」；timeout = 等太久；
 *   network = 连不上后端；invalid_response = 后端回的内容不符合约定
 */
export type RequestErrorCode =
  | 'api_error'
  | 'model_unavailable'
  | 'service_unstable'
  | 'quota_exceeded'
  | 'unauthorized'
  | 'aborted'
  | 'timeout'
  | 'network'
  | 'invalid_response';

/** 后端的错误码 → 前端的分类 */
export const SERVER_ERROR_CODES: Record<ApiErrorCode, RequestErrorCode> = {
  API_ERROR: 'api_error',
  MODEL_UNAVAILABLE: 'model_unavailable',
  SERVICE_UNSTABLE: 'service_unstable',
  QUOTA_EXCEEDED: 'quota_exceeded',
  UNAUTHORIZED: 'unauthorized',
};

/** 重试也没用的几种；后端有回 retryable 时以后端为准 */
const NOT_RETRYABLE: readonly RequestErrorCode[] = ['api_error', 'quota_exceeded', 'unauthorized'];

/** 所有请求失败都是这一种错误（由 client.ts 统一转换），界面只需要认它 */
export class RequestError extends Error {
  readonly code: RequestErrorCode;
  /** API_ERROR 的细分原因与出错的栏位，登录、注册等表单用来显示对应的提示 */
  readonly reason: ApiErrorReason | undefined;
  readonly field: string | undefined;
  /** 原样再送一次有没有机会成功；界面据此决定要不要显示「重试」 */
  readonly retryable: boolean;

  constructor(
    code: RequestErrorCode,
    options: { reason?: ApiErrorReason; field?: string; retryable?: boolean } = {},
  ) {
    super(code);
    this.code = code;
    this.reason = options.reason;
    this.field = options.field;
    this.retryable = options.retryable ?? !NOT_RETRYABLE.includes(code);
  }
}
