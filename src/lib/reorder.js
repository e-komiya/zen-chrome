// 1軸のドラッグ並べ替え + キーボード並べ替え。
// ガイド (drag-and-drop) 準拠: 専用ハンドル、pointer capture、要素は複製せず
// 移動、ドロップ位置マーカーは ::after で描画、release 時に moveBefore で 1 回だけ移動。

const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

function moveNode(container, item, ref) {
  if ('moveBefore' in Element.prototype) {
    container.moveBefore(item, ref);
  } else if (ref) {
    ref.before(item);
  } else {
    container.append(item);
  }
}

/** FLIP: 変更前後の位置差分を translate で打ち消してから 0 へ戻す。 */
function withFlip(list, mutate) {
  const before = new Map();
  for (const child of list.children) before.set(child, child.getBoundingClientRect());

  mutate();

  if (reducedMotion()) return;
  for (const child of list.children) {
    const start = before.get(child);
    if (!start) continue;
    const end = child.getBoundingClientRect();
    const dx = start.left - end.left;
    const dy = start.top - end.top;
    if (!dx && !dy) continue;
    child.animate(
      [{ translate: `${dx}px ${dy}px` }, { translate: '0 0' }],
      { duration: 170, easing: 'cubic-bezier(.2,.7,.3,1)' },
    );
  }
}

export function attachReorder(list, { onCommit, announce = () => {} } = {}) {
  let drag = null;

  const items = () => [...list.children];
  const gapBetween = (a, b) => (b && a ? b.top - a.bottom : 6);

  function clearMarker() {
    list.removeAttribute('data-drop');
    list.style.removeProperty('--drop-y');
    list.style.removeProperty('--drop-left');
    list.style.removeProperty('--drop-width');
  }

  /** clientY から挿入先ノードを決める。位置が変わらない場合は null。 */
  function resolveDrop(clientY, item) {
    const others = items().filter((li) => li !== item);
    const bounds = list.getBoundingClientRect();
    const y = Math.min(Math.max(clientY, bounds.top), bounds.bottom);

    let index = others.length;
    for (let i = 0; i < others.length; i += 1) {
      const rect = others[i].getBoundingClientRect();
      if (y < rect.top + rect.height / 2) {
        index = i;
        break;
      }
    }

    const ref = others[index] ?? null;
    const isNoop = ref === item.nextElementSibling || (ref === null && item.nextElementSibling === null);

    const prev = others[index - 1];
    const next = others[index];
    let markerY;
    if (prev && next) markerY = (prev.getBoundingClientRect().bottom + next.getBoundingClientRect().top) / 2;
    else if (prev) markerY = prev.getBoundingClientRect().bottom + gapBetween(prev.getBoundingClientRect(), null) / 2;
    else if (next) markerY = next.getBoundingClientRect().top - 3;
    else markerY = bounds.top + 4;

    return {
      ref,
      isNoop,
      marker: {
        y: markerY,
        left: next ? next.getBoundingClientRect().left : bounds.left + 4,
        width: next ? next.getBoundingClientRect().width : bounds.width - 8,
      },
    };
  }

  function paintMarker(marker) {
    list.setAttribute('data-drop', '');
    list.style.setProperty('--drop-y', `${marker.y}px`);
    list.style.setProperty('--drop-left', `${marker.left}px`);
    list.style.setProperty('--drop-width', `${marker.width}px`);
  }

  /** スクロール境界付近でリスト（と祖先）を自動スクロールする。 */
  function startAutoScroll(getPointerY) {
    let raf = 0;
    let last = performance.now();

    const scrollerOf = (node) => {
      for (let el = node; el; el = el.parentElement) {
        const style = getComputedStyle(el);
        if (/(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight) return el;
      }
      return null;
    };

    const step = (now) => {
      const dt = Math.min(now - last, 48);
      last = now;
      const scroller = scrollerOf(list);
      if (drag && scroller) {
        const bounds = list.getBoundingClientRect();
        const zone = Math.min(bounds.height / 3, 64);
        const y = getPointerY();
        let speed = 0;
        if (y < bounds.top + zone) speed = -1 + (y - (bounds.top + zone)) / zone;
        else if (y > bounds.bottom - zone) speed = 1 - (bounds.bottom - zone - y) / zone;
        if (speed) {
          const before = scroller.scrollTop;
          scroller.scrollTop += Math.max(-1, Math.min(1, speed)) * 0.6 * (dt / 16);
          if (scroller.scrollTop !== before && drag) {
            // スクロール後もドラッグ中の要素はポインタの下に残す
            drag.item.style.translate = `0 ${drag.pointerY - drag.startY + (scroller.scrollTop - drag.startScroll)}px`;
            const spot = resolveDrop(drag.pointerY, drag.item);
            if (spot.isNoop) clearMarker();
            else paintMarker(spot.marker);
            drag.spot = spot;
          }
        }
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }

  // ---- ポインタ操作 ----

  list.addEventListener('pointerdown', (event) => {
    const handle = event.target.closest('.drag-handle');
    if (!handle || !list.contains(handle)) return;
    if (event.button !== 0) return;

    const item = handle.closest('li');
    if (!item) return;

    event.preventDefault();
    handle.setPointerCapture(event.pointerId);

    const scroller = list.closest('main, body') ?? document.body;
    drag = {
      item,
      handle,
      pointerId: event.pointerId,
      startY: event.clientY,
      pointerY: event.clientY,
      startScroll: (() => {
        for (let el = item.parentElement; el; el = el.parentElement) {
          if (el.scrollHeight > el.clientHeight && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) return el.scrollTop;
        }
        return scroller.scrollTop ?? 0;
      })(),
      spot: null,
      stopScroll: null,
    };

    drag.stopScroll = startAutoScroll(() => drag?.pointerY ?? 0);
    item.classList.add('is-moving', 'is-grabbed');
    list.classList.add('is-dragging');
  });

  list.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    event.preventDefault();

    drag.pointerY = event.clientY;

    let scrolled = 0;
    for (let el = drag.item.parentElement; el; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) {
        scrolled = el.scrollTop;
        break;
      }
    }
    drag.item.style.translate = `0 ${event.clientY - drag.startY + (scrolled - drag.startScroll)}px`;

    const spot = resolveDrop(event.clientY, drag.item);
    drag.spot = spot;
    if (spot.isNoop) clearMarker();
    else paintMarker(spot.marker);
  });

  function endDrag(commit) {
    if (!drag) return;
    const { item, handle, pointerId, spot, stopScroll } = drag;
    const pointerIdToRelease = pointerId;

    stopScroll?.();
    clearMarker();
    list.classList.remove('is-dragging');
    item.classList.remove('is-grabbed');

    // 進行中の translate を確定させてから最終位置を測る
    item.getAnimations().forEach((animation) => animation.finish());
    const from = item.getBoundingClientRect();
    item.style.translate = '';
    item.classList.remove('is-moving');

    if (commit && spot && !spot.isNoop) {
      withFlip(list, () => moveNode(list, item, spot.ref));
    }

    if (!reducedMotion()) {
      const to = item.getBoundingClientRect();
      const dx = from.left - to.left;
      const dy = from.top - to.top;
      if (dx || dy) {
        item.animate(
          [{ translate: `${dx}px ${dy}px` }, { translate: '0 0' }],
          { duration: 170, easing: 'cubic-bezier(.2,.7,.3,1)' },
        );
      }
    }

    drag = null;
    if (handle.hasPointerCapture(pointerIdToRelease)) handle.releasePointerCapture(pointerIdToRelease);
    if (commit) commitOrder();
  }

  list.addEventListener('pointerup', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    event.preventDefault();
    endDrag(true);
  });

  list.addEventListener('pointercancel', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    endDrag(false);
  });

  list.addEventListener('lostpointercapture', () => {
    if (drag) endDrag(false);
  });

  list.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && drag) {
      event.preventDefault();
      endDrag(false);
    }
  });

  function commitOrder() {
    onCommit?.(items().map((li) => li.dataset.id).filter(Boolean));
  }

  // ---- キーボード操作（grab-move-drop） ----

  let grabbed = null; // { item, handle, originIndex }

  function endKeyboard(commit) {
    if (!grabbed) return;
    const { item, handle, originIndex } = grabbed;
    grabbed = null;
    handle.setAttribute('aria-pressed', 'false');
    item.classList.remove('is-grabbed');

    if (!commit) {
      const current = items().indexOf(item);
      if (current !== originIndex) {
        // 掴んだ位置に戻すには、自分を除いた並びで originIndex の要素の前に置く。
        // （items() は自分を含むので、そのまま originIndex で引くと 1 つずれる）
        const others = items().filter((li) => li !== item);
        const ref = others[originIndex] ?? null;
        withFlip(list, () => moveNode(list, item, ref));
        announce('並べ替えをキャンセルしました');
      }
    } else {
      const index = items().indexOf(item);
      announce(`${ItemLabel(item)} を ${index + 1} 番目に移動しました`);
      commitOrder();
    }

    item.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    handle.focus({ preventScroll: true });
  }

  const ItemLabel = (item) => item.querySelector('.title')?.textContent?.trim() || 'ピン';

  list.addEventListener('keydown', (event) => {
    const handle = event.target.closest('.drag-handle');
    if (!handle || !list.contains(handle)) return;
    const item = handle.closest('li');
    if (!item) return;

    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      if (grabbed) {
        endKeyboard(true);
      } else {
        grabbed = { item, handle, originIndex: items().indexOf(item) };
        item.classList.add('is-grabbed');
        handle.setAttribute('aria-pressed', 'true');
        item.scrollIntoView({ block: 'nearest' });
        announce(`掴みました。上下キーで移動、Space で確定、Escape で取り消し`);
      }
      return;
    }

    if (!grabbed) return;

    if (event.key === 'Escape') {
      event.preventDefault();
      endKeyboard(false);
      return;
    }

    const delta = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
    if (!delta) return;
    event.preventDefault();

    const all = items();
    const index = all.indexOf(item);
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= all.length) {
      announce('これ以上は移動できません');
      return;
    }

    const ref = delta === 1 ? all[targetIndex].nextElementSibling : all[targetIndex];
    withFlip(list, () => moveNode(list, item, ref ?? null));
    item.classList.remove('is-grabbed');
    item.classList.add('is-grabbed');
    item.scrollIntoView({ block: 'nearest' });
    handle.focus({ preventScroll: true });
    announce(`${ItemLabel(item)} を ${targetIndex + 1} 番目に移動しました`);
  });

  // 掴んだままフォーカスが外れたら確定扱い
  list.addEventListener('focusout', (event) => {
    if (grabbed && !list.contains(event.relatedTarget)) endKeyboard(true);
  });
}
