import { model3DAbortError } from "./model3d-preview";

type Kind = "background" | "viewer";
interface Ticket {
  kind: Kind;
  signal: AbortSignal;
  preempt: () => void;
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
  cancel: () => void;
}

// A lease is released only after loading has settled AND all GPU objects are disposed.
// Aborting a fetch alone does not release it: GLTF parsing may still be in progress.
export class Model3DRendererBudget {
  private active: Ticket | null = null;
  private queue: Ticket[] = [];

  acquire(kind: Kind, signal: AbortSignal, preempt: () => void): Promise<() => void> {
    if (signal.aborted) return Promise.reject(model3DAbortError());
    return new Promise((resolve, reject) => {
      const ticket: Ticket = {
        kind, signal, preempt, resolve, reject,
        cancel: () => {
          this.queue = this.queue.filter((item) => item !== ticket);
          signal.removeEventListener("abort", ticket.cancel);
          reject(model3DAbortError());
          this.pump();
        }
      };
      signal.addEventListener("abort", ticket.cancel, { once: true });
      this.queue.push(ticket);
      if (kind === "viewer" && this.active?.kind === "background") this.active.preempt();
      this.pump();
    });
  }

  private pump() {
    if (this.active) return;
    const index = this.queue.findIndex((ticket) => ticket.kind === "viewer");
    const ticket = this.queue.splice(index < 0 ? 0 : index, 1)[0];
    if (!ticket) return;
    ticket.signal.removeEventListener("abort", ticket.cancel);
    if (ticket.signal.aborted) {
      ticket.reject(model3DAbortError());
      this.pump();
      return;
    }
    this.active = ticket;
    let released = false;
    ticket.resolve(() => {
      if (released) return;
      released = true;
      this.active = null;
      this.pump();
    });
  }
}

export const model3DRendererBudget = new Model3DRendererBudget();
