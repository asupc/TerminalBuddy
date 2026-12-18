const STATUSBAR_POPOVER_OPEN_EVENT = 'tb-statusbar-popover-open';

/** 广播某个底部状态栏浮层已打开，其余浮层收到后自动关闭，实现互斥。 */
export function notifyStatusBarPopoverOpen(sourceId: string): void {
  window.dispatchEvent(new CustomEvent<string>(STATUSBAR_POPOVER_OPEN_EVENT, { detail: sourceId }));
}

/** 订阅其它状态栏浮层的打开事件；当打开方不是自己时回调 onOtherOpen。 */
export function subscribeStatusBarPopoverOpen(
  selfId: string,
  onOtherOpen: () => void,
): () => void {
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<string>).detail;
    if (detail && detail !== selfId) {
      onOtherOpen();
    }
  };
  window.addEventListener(STATUSBAR_POPOVER_OPEN_EVENT, handler);
  return () => window.removeEventListener(STATUSBAR_POPOVER_OPEN_EVENT, handler);
}
