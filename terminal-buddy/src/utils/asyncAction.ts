import { useAppStore } from '../stores/appStore';

/** 统一把未知异常转为可读错误文案，替代各处重复的 typeof error === 'string' 判空链。 */
export function formatErrorMessage(error: unknown, fallback = '操作失败'): string {
  if (typeof error === 'string' && error.trim()) return error;
  if (error instanceof Error && error.message.trim()) return error.message;
  const text = String(error ?? '').trim();
  return text && text !== '[object Object]' ? text : fallback;
}

/**
 * 统一执行异步操作并在成功/失败时自动弹 Toast，消除重复的 try/catch + showToast 样板。
 */
export async function runWithToast<T>(
  task: () => Promise<T>,
  options?: {
    success?: string;
    errorPrefix?: string;
  },
): Promise<T | undefined> {
  const showToast = useAppStore.getState().showToast;
  try {
    const result = await task();
    if (options?.success) {
      showToast(options.success, 'success');
    }
    return result;
  } catch (error) {
    const detail = formatErrorMessage(error);
    showToast(options?.errorPrefix ? `${options.errorPrefix}: ${detail}` : detail, 'error');
    return undefined;
  }
}

/** 统一格式化会话 token 总量（用于历史面板与底部历史浮层）。 */
export function formatSessionTokens(input: number, output: number): string {
  const total = input + output;
  if (total <= 0) return '';
  return total >= 1000 ? `${Math.round(total / 1000)}k tok` : `${total} tok`;
}
