// Avisos acessíveis (role=status/alert), com ação opcional.
import { h } from "./dom.js";

const MAX_TOASTS = 4;

function container() {
  let box = document.getElementById("toasts");
  if (!box) {
    box = h("div", { id: "toasts", className: "toasts" });
    document.body.append(box);
  }
  return box;
}

/**
 * toast("mensagem", { kind: "info"|"ok"|"warn"|"error", timeout: ms (0 = fixo),
 *   action: { label, onClick }, id }) -> { close() }
 * Com `id`, um aviso com o mesmo id é substituído (evita duplicados).
 */
export function toast(message, { kind = "info", timeout = 5000, action = null, id = null } = {}) {
  const box = container();
  if (id) box.querySelector(`[data-toast-id="${CSS.escape(id)}"]`)?.remove();
  const el = h("div", {
    className: "toast",
    dataset: { kind, ...(id ? { toastId: id } : {}) },
    attrs: { role: kind === "error" ? "alert" : "status" },
  });
  const close = () => el.remove();
  el.append(h("p", { text: message }));
  if (action) {
    el.append(
      h("button", {
        type: "button",
        className: "btn btn-small btn-primary",
        text: action.label,
        on: {
          click: () => {
            close();
            action.onClick?.();
          },
        },
      }),
    );
  }
  el.append(
    h("button", {
      type: "button",
      className: "toast-close",
      text: "×",
      attrs: { "aria-label": "Fechar aviso" },
      on: { click: close },
    }),
  );
  box.append(el);
  while (box.children.length > MAX_TOASTS) box.firstElementChild.remove();
  if (timeout > 0) setTimeout(close, kind === "error" ? timeout * 1.6 : timeout);
  return { close };
}

// Saindo da página (navegação/recarga): o navegador cancela downloads e leituras em andamento
// e as promessas rejeitam ("Sem conexão…", "Load failed"). Não é erro para o usuário: ignorar.
let leaving = false;
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    leaving = true;
  });
  window.addEventListener("beforeunload", () => {
    leaving = true;
  });
  window.addEventListener("pageshow", () => {
    leaving = false; // voltou pelo bfcache
  });
}
export const isLeavingPage = () => leaving;

export function showError(err, fallback = "Algo deu errado.") {
  if (err?.name === "AbortError" || leaving) return;
  console.error(err);
  const msg = typeof err === "string" ? err : err?.message || fallback;
  toast(msg, { kind: "error" });
}
