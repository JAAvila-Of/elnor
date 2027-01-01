// One controller per document. prepare may await data and code. Only
// the current visit gets to run its synchronous publication callback.
export function startPageNavigation({
  root, selector = 'a[href]', prepare, onError, confirmLeave, eager = false
}) {
  let position = Number.isSafeInteger(history.state?.elnor) ? history.state.elnor : 0;
  let current;
  let resume;
  let guarded = false;
  let pending;
  let retry = false;
  let stopped = false;
  history.replaceState({...history.state, elnor:position}, '');

  function remember({url, local}, replace) {
    const index = replace ? position : position + 1;
    const state = {elnor:index, local};
    if (replace) history.replaceState(state, '', url);
    else history.pushState(state, '', url);
    position = index;
  }

  async function visit(target, push = false) {
    current?.controller.abort();
    const controller = new AbortController();
    current = {controller, target, committed:!push || eager};
    const {signal} = controller;
    const {url, local} = target;
    retry = false;
    async function read() {
      const response = await fetch(url, {
        signal, mode:'same-origin', redirect:'error', headers:{Accept:'application/json'}
      });
      signal.throwIfAborted();
      if (!response.ok) throw Object.assign(Error('Page unavailable'), {status:response.status});
      const data = await response.json();
      signal.throwIfAborted();
      return data;
    }
    try {
      if (push && eager) remember(target, false);
      const publish = await prepare({url, local, signal, read});
      if (signal.aborted) return;
      if (push && !eager) remember(target, false);
      publish();
    } catch (error) {
      if (signal.aborted) return;
      retry = true;
      if (onError) onError(error);
      else if (url.href === location.href) location.reload();
      else location.assign(url.href);
    } finally {
      if (current?.controller === controller) current = undefined;
    }
  }

  function follow(target) {
    if (target.delta) history.go(target.delta);
    else if (target.replace) {
      remember(target, true);
      void visit(target);
    } else void visit(target, true);
  }

  function request(target) {
    if (stopped || pending) return;
    if (!guarded) return follow(target);
    pending = target;
    confirmLeave();
  }

  function click(event) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey ||
        event.ctrlKey || event.altKey || event.shiftKey) return;
    const link = event.target.closest?.(selector);
    if (!link || !root.contains(link) || !link.matches('a[href]') || link.target ||
        link.hasAttribute('download') || link.href.includes('#') || link.relList.contains('external')) return;
    const url = new URL(link.href);
    if (!isLocal(url)) return;
    event.preventDefault();
    if (url.href !== location.href) request({url});
    else if (retry && !pending) void visit({url});
  }

  function traverse({state}) {
    if (!Number.isSafeInteger(state?.elnor)) return;
    const delta = state.elnor - position;
    if (!delta) {
      if (pending) confirmLeave();
      return;
    }
    if (guarded) {
      // Restore the edited entry before prompting. Further traversals
      // must not retarget the confirmation that is already visible.
      pending ??= {delta};
      history.go(-delta);
      return;
    }
    position = state.elnor;
    void visit({url:new URL(location.href), local:state.local});
  }

  function isLocal(url) {
    return url.protocol === location.protocol && url.origin === location.origin && !url.username && !url.password;
  }

  function hide(event) {
    // A deferred click has not changed the document URL. Only resume
    // a load whose destination already owns the visible history entry.
    resume = event.persisted && current?.committed ? current.target : undefined;
    current?.controller.abort();
  }
  function restore(event) {
    const target = resume;
    resume = undefined;
    if (event.persisted && target?.url.href === location.href) void visit(target);
  }
  root.addEventListener('click', click);
  window.addEventListener('popstate', traverse);
  window.addEventListener('pagehide', hide);
  window.addEventListener('pageshow', restore);
  return {
    guard(value) {
      if (value && !confirmLeave) throw Error('A guarded page needs confirmLeave');
      guarded = value;
      if (!value) pending = undefined;
    },
    decide(discard) {
      const target = pending;
      pending = undefined;
      if (discard && target && !stopped) {
        guarded = false;
        follow(target);
      }
    },
    local(path, local, {replace = false} = {}) {
      const url = new URL(path, location.href);
      if (!isLocal(url)) throw Error('Expected a local page');
      request({url, local, replace});
    },
    dispose() {
      stopped = true;
      pending = undefined;
      resume = undefined;
      current?.controller.abort();
      root.removeEventListener('click', click);
      window.removeEventListener('popstate', traverse);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', restore);
    }
  };
}
