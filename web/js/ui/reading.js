// Leitura atual: cada nova leitura (câmera, imagem, lote, PDF) cancela a anterior, e só a
// mais recente pode escrever no resultado ou falar. Uma AbortController por leitura.

let current = { id: 0, kind: null, ctrl: null };
const cancelHooks = new Map(); // kind -> fn() chamada quando a leitura daquele tipo é cancelada

export function onReadingCancelled(kind, fn) {
  cancelHooks.set(kind, fn);
}

export function beginReading(kind) {
  const prev = current;
  if (prev.ctrl && !prev.ctrl.signal.aborted) {
    prev.ctrl.abort();
    cancelHooks.get(prev.kind)?.();
  }
  const ctrl = new AbortController();
  current = { id: prev.id + 1, kind, ctrl };
  return { id: current.id, kind, signal: ctrl.signal };
}

/** Ainda é a leitura mais recente e não foi cancelada. */
export function isCurrent(token) {
  return current.id === token.id && !token.signal.aborted;
}

/** Ainda é a leitura mais recente (pode ter sido cancelada pelo usuário). */
export function isLatest(token) {
  return current.id === token.id;
}

/** Encerra a leitura; devolve true se ela era a mais recente. */
export function endReading(token) {
  if (current.id !== token.id) return false;
  current.ctrl = null;
  return true;
}

export function cancelReading(kind) {
  if (current.kind === kind && current.ctrl && !current.ctrl.signal.aborted) {
    current.ctrl.abort();
    cancelHooks.get(kind)?.();
  }
}

export function activeKind() {
  return current.ctrl ? current.kind : null;
}
