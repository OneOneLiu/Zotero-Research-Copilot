export interface SmartScrollState {
  isPinnedToBottom: boolean;
  savedScrollTop: number;
}

export interface SmartScrollController {
  readonly state: SmartScrollState;
  isPinned(): boolean;
  pinToBottom(): void;
  unpin(): void;
  scrollToBottom(): void;
  mutatePreservingScroll<T>(fn: () => T): T;
  syncAfterRender(fallbackScrollTop?: number, forcePin?: boolean): void;
  destroy(): void;
}

/**
 * Zero-blind-spot sticky-to-bottom scroll controller for streaming chat containers.
 *
 * Key guarantees:
 * 1. Auto-scrolls during streaming ONLY while `state.isPinnedToBottom` is true.
 * 2. Immediately unpins on ANY upward user intent:
 *    - Mouse wheel / trackpad `deltaY < 0` (even sub-pixel gestures, capture phase)
 *    - Scrollbar drag / track click (including slow <= 1px/frame drags at high refresh rates)
 *    - Touch swipe downward (panning upward)
 *    - Keyboard `ArrowUp` / `PageUp` / `Home`
 * 3. Respects Firefox/Gecko APZ smooth wheel animations by never overwriting `scrollTop`
 *    during an active wheel gesture while unpinned.
 * 4. Re-pins ONLY when the user actively scrolls DOWN into `repinThresholdPx` of the bottom,
 *    presses `End`, or explicitly submits a new turn (`pinToBottom()`).
 */
export function createSmartScrollController(
  container: HTMLElement,
  existingState?: SmartScrollState,
  repinThresholdPx = 20,
): SmartScrollController {
  const state: SmartScrollState = existingState ?? {
    isPinnedToBottom: true,
    savedScrollTop: 0,
  };

  let programmaticDepth = 0;
  let lastProgrammaticScrollTop = -1;
  let lastObservedScrollTop = container.scrollTop || state.savedScrollTop || 0;
  let lastUserUnpinAt = 0;
  let lastWheelAt = 0;
  let isPointerOnScrollbar = false;
  let touchLastY: number | null = null;

  const getDistFromBottom = (): number =>
    Math.max(0, container.scrollHeight - container.scrollTop - container.clientHeight);

  const setScrollTopProgrammatic = (targetTop: number): void => {
    programmaticDepth++;
    try {
      container.scrollTop = targetTop;
      const actual = container.scrollTop;
      lastProgrammaticScrollTop = actual;
      lastObservedScrollTop = actual;
      if (container.clientHeight > 0) {
        state.savedScrollTop = actual;
      }
    } finally {
      programmaticDepth--;
    }
  };

  const scrollToBottom = (): void => {
    if (isPointerOnScrollbar) return;
    setScrollTopProgrammatic(container.scrollHeight);
  };

  const pinToBottom = (): void => {
    state.isPinnedToBottom = true;
    lastUserUnpinAt = 0;
    scrollToBottom();
  };

  const unpinFromUser = (): void => {
    state.isPinnedToBottom = false;
    lastUserUnpinAt = Date.now();
    lastProgrammaticScrollTop = -1;
    if (container.clientHeight > 0) {
      state.savedScrollTop = container.scrollTop;
    }
  };

  const mutatePreservingScroll = <T>(fn: () => T): T => {
    const shouldFollowBottom = state.isPinnedToBottom && !isPointerOnScrollbar;
    const hasLayout = container.clientHeight > 0;
    const anchorTop = hasLayout ? container.scrollTop : state.savedScrollTop;

    const result = fn();

    if (shouldFollowBottom && state.isPinnedToBottom && !isPointerOnScrollbar) {
      scrollToBottom();
    } else if (!isPointerOnScrollbar && hasLayout) {
      // Avoid writing scrollTop during an active wheel gesture so Firefox APZ smooth scrolling isn't cancelled
      const wheelActive = Date.now() - lastWheelAt < 250;
      if (!wheelActive) {
        const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
        const desired = Math.max(0, Math.min(maxScroll, anchorTop));
        if (Math.abs(container.scrollTop - desired) > 1) {
          setScrollTopProgrammatic(desired);
        } else {
          lastObservedScrollTop = container.scrollTop;
          state.savedScrollTop = container.scrollTop;
        }
      }
    }
    return result;
  };

  const syncAfterRender = (fallbackScrollTop?: number, forcePin = false): void => {
    if (forcePin) {
      pinToBottom();
      return;
    }
    if (state.isPinnedToBottom && !isPointerOnScrollbar) {
      scrollToBottom();
      return;
    }
    if (!isPointerOnScrollbar && container.clientHeight > 0) {
      const baseTop = fallbackScrollTop !== undefined ? fallbackScrollTop : state.savedScrollTop;
      const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
      setScrollTopProgrammatic(Math.max(0, Math.min(maxScroll, baseTop)));
    }
  };

  const onWheel = (ev: WheelEvent): void => {
    lastWheelAt = Date.now();
    if (ev.deltaY < 0) {
      unpinFromUser();
    } else if (
      ev.deltaY > 0 &&
      Date.now() - lastUserUnpinAt > 150 &&
      getDistFromBottom() <= repinThresholdPx
    ) {
      state.isPinnedToBottom = true;
    }
  };

  const onMouseDown = (ev: MouseEvent): void => {
    if (ev.target !== container) return;
    let nearRightScrollbar = ev.offsetX >= container.clientWidth;
    if (!nearRightScrollbar && typeof container.getBoundingClientRect === "function") {
      const rect = container.getBoundingClientRect();
      if (rect.width > 0 && ev.clientX >= rect.right - 20 && ev.clientX <= rect.right + 4) {
        nearRightScrollbar = true;
      }
    }
    if (nearRightScrollbar) {
      isPointerOnScrollbar = true;
    }
  };

  const onMouseUp = (): void => {
    if (isPointerOnScrollbar) {
      isPointerOnScrollbar = false;
      if (container.clientHeight > 0) {
        state.isPinnedToBottom = getDistFromBottom() <= repinThresholdPx;
        state.savedScrollTop = container.scrollTop;
        lastObservedScrollTop = container.scrollTop;
      }
    }
  };

  const onTouchStart = (ev: TouchEvent): void => {
    if (ev.touches && ev.touches.length > 0) {
      touchLastY = ev.touches[0].clientY;
    }
  };

  const onTouchMove = (ev: TouchEvent): void => {
    if (touchLastY !== null && ev.touches && ev.touches.length > 0) {
      const curY = ev.touches[0].clientY;
      // Finger moving down scrolls content up
      if (curY - touchLastY > 2) {
        unpinFromUser();
      }
      touchLastY = curY;
    }
  };

  const onTouchEnd = (): void => {
    touchLastY = null;
  };

  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === "ArrowUp" || ev.key === "PageUp" || ev.key === "Home") {
      unpinFromUser();
    } else if (ev.key === "End") {
      state.isPinnedToBottom = true;
    }
  };

  const onScroll = (): void => {
    if (programmaticDepth > 0) return;
    if (container.clientHeight <= 0) return;

    const curTop = container.scrollTop;
    const prevTop = lastObservedScrollTop;
    const isProgrammaticEcho =
      lastProgrammaticScrollTop >= 0 && Math.abs(curTop - lastProgrammaticScrollTop) <= 1.5;
    const distFromBottom = getDistFromBottom();

    if (!isProgrammaticEcho) {
      if (
        curTop < prevTop - 0.5 ||
        (state.isPinnedToBottom && lastProgrammaticScrollTop >= 0 && curTop < lastProgrammaticScrollTop - 1.5) ||
        distFromBottom > repinThresholdPx
      ) {
        state.isPinnedToBottom = false;
        if (curTop < prevTop - 0.5) {
          lastUserUnpinAt = Date.now();
        }
      } else if (
        !state.isPinnedToBottom &&
        curTop > prevTop + 0.5 &&
        distFromBottom <= repinThresholdPx &&
        Date.now() - lastUserUnpinAt > 150
      ) {
        state.isPinnedToBottom = true;
      }
      lastProgrammaticScrollTop = -1;
    }

    lastObservedScrollTop = curTop;
    state.savedScrollTop = curTop;
  };

  const doc = container.ownerDocument;
  const capturePassive: AddEventListenerOptions = { capture: true, passive: true };
  container.addEventListener("wheel", onWheel, capturePassive);
  container.addEventListener("mousedown", onMouseDown, capturePassive);
  container.addEventListener("touchstart", onTouchStart, capturePassive);
  container.addEventListener("touchmove", onTouchMove, capturePassive);
  container.addEventListener("touchend", onTouchEnd, capturePassive);
  container.addEventListener("keydown", onKeyDown, capturePassive);
  container.addEventListener("scroll", onScroll, { passive: true });
  doc?.addEventListener("mouseup", onMouseUp, capturePassive);

  const destroy = (): void => {
    container.removeEventListener("wheel", onWheel, true);
    container.removeEventListener("mousedown", onMouseDown, true);
    container.removeEventListener("touchstart", onTouchStart, true);
    container.removeEventListener("touchmove", onTouchMove, true);
    container.removeEventListener("touchend", onTouchEnd, true);
    container.removeEventListener("keydown", onKeyDown, true);
    container.removeEventListener("scroll", onScroll);
    doc?.removeEventListener("mouseup", onMouseUp, true);
  };

  return {
    state,
    isPinned: () => state.isPinnedToBottom,
    pinToBottom,
    unpin: unpinFromUser,
    scrollToBottom,
    mutatePreservingScroll,
    syncAfterRender,
    destroy,
  };
}
